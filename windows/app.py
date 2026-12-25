"""差旅报销台账 · 局域网服务

双击 start.bat -> 电脑上打开 http://127.0.0.1:8765
               手机（同一 WiFi）扫码打开 http://<电脑IP>:8765

数据全部落在 data/projects/<项目名>/ 下，拷走即备份。
"""
from __future__ import annotations

import sys
# pythonw / --noconsole 启动时 stdout 是 None，print 会直接抛异常
if sys.stdout is None:
    import io as _io
    sys.stdout = _io.StringIO()
if sys.stderr is None:
    import io as _io
    sys.stderr = _io.StringIO()

import datetime
import io
import json
import os
import threading
import time
import pathlib
import re
import secrets
import shutil
import socket
import tempfile
import zipfile

try:                                  # 冻结成 exe 后 idna 编解码器可能没注册，
    import encodings.idna             # 导致 socket.getaddrinfo 报 unknown encoding: idna
except Exception:
    pass

from flask import (Flask, g, jsonify, make_response, redirect, request,
                   send_file, send_from_directory)

from core import recog, settings, xlsx_writer
from core.imgutil import image_size, make_a5_pdf, make_thumb, sha256_file
from core.store import CAT_NAME, Store

app = Flask(__name__, static_folder=str(settings.STATIC), static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 200 * 1024 * 1024

IMAGE_EXT = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".heic", ".heif"}
PDF_EXT = {".pdf"}

ACCESS_FILE = settings.DATA / "access.json"
PUBLIC_PREFIX = ("/static/", "/login", "/manifest.webmanifest", "/sw.js",
                 "/favicon.ico", "/icon-192.png", "/icon-512.png", "/qr.png",
                 "/app/", "/webapp/")


# ------------------------------------------------------------------- access
def access_token(rotate: bool = False) -> str:
    """六位访问口令，第一次启动自动生成，存在 config/access.json。"""
    cfg = {}
    if ACCESS_FILE.exists():
        try:
            cfg = json.loads(ACCESS_FILE.read_text(encoding="utf-8"))
        except Exception:
            cfg = {}
    if rotate or not cfg.get("token"):
        cfg["token"] = secrets.token_hex(3)          # 6 位十六进制
        ACCESS_FILE.parent.mkdir(parents=True, exist_ok=True)
        ACCESS_FILE.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    return cfg["token"]


@app.before_request
def _guard():
    path = request.path
    if path.startswith(PUBLIC_PREFIX):
        return None
    # 本机（跑服务的这台电脑）直接放行；口令只拦手机/局域网其他设备
    if request.remote_addr in ("127.0.0.1", "::1"):
        return None
    token = access_token()
    if request.cookies.get("k") == token:
        return None
    if request.args.get("k") == token:
        g.set_cookie = True
        return None
    if path.startswith("/api/"):
        return jsonify({"ok": False, "error": "需要访问口令", "need_pin": True}), 401
    return make_response(LOGIN_HTML.replace("{err}", ""), 401)


@app.after_request
def _no_cache(resp):
    """局域网工具，页面和脚本一律不许缓存——否则改了代码浏览器还跑旧版。"""
    path = request.path
    if path == "/" or path.startswith("/static/") or path in (
            "/sw.js", "/manifest.webmanifest", "/qr.png",
            "/icon-192.png", "/icon-512.png"):
        resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        resp.headers["Pragma"] = "no-cache"
    return resp


@app.after_request
def _set_cookie(resp):
    if getattr(g, "set_cookie", False):
        resp.set_cookie("k", access_token(), max_age=3600 * 24 * 365, samesite="Lax")
    return resp


LOGIN_HTML = """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>差旅报销台账 · 入口</title>
<style>body{font:15px/1.6 "Microsoft YaHei UI",system-ui;background:#f4f5f7;margin:0;
display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
.box{background:#fff;border:1px solid #e4e7ec;border-radius:14px;padding:22px;width:320px;
box-shadow:0 8px 30px rgba(16,24,40,.08)}h1{font-size:17px;margin:0 0 6px}
p{color:#6b7280;font-size:12.5px;margin:0 0 16px}input{width:100%;height:44px;font-size:18px;
letter-spacing:4px;text-align:center;border:1px solid #e4e7ec;border-radius:9px;padding:0 10px}
button{width:100%;height:44px;margin-top:12px;border:0;border-radius:9px;background:#2f6bff;
color:#fff;font-size:15px;font-weight:600}</style></head><body>
<form class="box" method="get" action="/">
  <h1>差旅报销台账</h1>
  <p>请输入电脑控制台上显示的 6 位口令</p>
  <input name="k" inputmode="text" autocomplete="off" placeholder="●●●●●●" autofocus>
  <button>进入</button>
  {err}
</form></body></html>"""


def lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("223.5.5.5", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        try:
            return socket.gethostbyname(socket.gethostname())
        except Exception:
            return "127.0.0.1"


# --------------------------------------------------------------------- utils
def _store(pid: str) -> Store:
    folder = settings.PROJECTS / pid
    if not folder.exists():
        raise FileNotFoundError(pid)
    st = Store(folder)
    opened = getattr(g, "_stores", None)
    if opened is None:
        opened = []
        g._stores = opened
    opened.append(st)
    return st


@app.teardown_appcontext
def _close_stores(exc=None):
    for st in getattr(g, "_stores", []) or []:
        st.close()


def _err(msg: str, code: int = 400):
    return jsonify({"ok": False, "error": msg}), code


@app.errorhandler(FileNotFoundError)
def _nf(e):
    return _err(f"项目不存在：{e}", 404)


# -------------------------------------------------------------------- static
@app.get("/")
def index():
    return send_from_directory("static", "index.html")


# ---- 离线版（webapp/）预览入口，只为在手机上试装，正式发布用静态托管 ----
WEBAPP = "webapp"


@app.get("/app/")
def webapp_index():
    return send_from_directory(WEBAPP, "index.html")


@app.get("/app/<path:fname>")
def webapp_asset(fname):
    return send_from_directory(WEBAPP, fname)


@app.get("/webapp/<path:fname>")
def webapp_file(fname):
    return send_from_directory(WEBAPP, fname)


_SUBOPTIONS = None


@app.get("/api/options")
def sub_options():
    """大类 → 子类，直接读模板里那几列下拉选项（AT/AV/AX/AY/AZ）。"""
    global _SUBOPTIONS
    if _SUBOPTIONS is not None:
        return jsonify({"ok": True, "options": _SUBOPTIONS})
    try:
        from openpyxl import load_workbook
        mapcfg = settings.load_map()
        wb = load_workbook(settings.template_path(), data_only=True)
        ws = wb[mapcfg["sheets"]["input"]]

        def col(idx, start=7, end=41):
            out = []
            for r in range(start, end):
                v = ws.cell(r, idx).value
                if isinstance(v, str) and v.strip() and v.strip() not in out:
                    out.append(v.strip())
            return out

        _SUBOPTIONS = {
            "rail": col(48),      # AV 城际交通费种类
            "car": col(50),       # AX 汽车费用类型
            "ent": col(51),       # AY 招待费名称
            "other": col(52),     # AZ 其他费用
            "meal": col(46),      # AT 餐补类型
            "hotel": [], "mat": [], "exp": [],
        }
    except Exception:
        _SUBOPTIONS = {"rail": [], "car": [], "ent": [], "other": [], "meal": [],
                       "hotel": [], "mat": [], "exp": []}
    return jsonify({"ok": True, "options": _SUBOPTIONS})


@app.get("/api/projects")
def list_projects():
    out = []
    for p in sorted(settings.PROJECTS.glob("*")):
        if not (p / "project.json").exists():
            continue
        st = None
        try:
            st = Store(p)
            s = st.summary()
            out.append({"id": p.name, "meta": st.meta(),
                        "total": s["total"], "count": s["count"],
                        "items": len(st.items())})
        except Exception:
            continue
        finally:
            if st is not None:
                st.close()                     # 不关的话删项目删不掉
    return jsonify({"ok": True, "projects": out})


@app.post("/api/projects")
def create_project():
    data = request.get_json(force=True) or {}
    name = (data.get("name") or "").strip()
    if not name:
        return _err("项目名称不能为空")
    folder = settings.unique_project_dir(name)
    st = Store(folder)
    st.save_meta(
        name=name,
        cost_dept=data.get("cost_dept") or "",
        dept=data.get("dept") or "",
        person=data.get("person") or "",
        stage=data.get("stage") or "售前",
        task=data.get("task") or "",
        created=datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
        template=settings.template_path().name,
    )
    t = st.trip()
    st.update_trip(t["id"],
                   label=data.get("label") or "行程一",
                   dep_date=data.get("dep_date") or "",
                   dep_time=data.get("dep_time") or "09:00",
                   arr_date=data.get("arr_date") or "",
                   arr_time=data.get("arr_time") or "18:00",
                   from_where=data.get("from_where") or "",
                   to_where=data.get("to_where") or "")
    return jsonify({"ok": True, "id": folder.name, "payload": st.as_payload()})


@app.get("/api/projects/<pid>")
def get_project(pid):
    st = _store(pid)
    return jsonify({"ok": True, "id": pid, "payload": st.as_payload()})


@app.patch("/api/projects/<pid>")
def patch_project(pid):
    st = _store(pid)
    data = request.get_json(force=True) or {}
    st.save_meta(**data)
    return jsonify({"ok": True, "payload": st.as_payload()})


# ------------------------------------------------------------------ trip/edit
@app.put("/api/projects/<pid>/trip/<int:tid>")
def put_trip(pid, tid):
    st = _store(pid)
    data = request.get_json(force=True) or {}
    if "meal_override" in data and data["meal_override"] in ("", None):
        data["meal_override"] = None
    st.update_trip(tid, **data)
    return jsonify({"ok": True, "payload": st.as_payload()})


# --------------------------------------------------------------------- upload
def _invoice_label(path: pathlib.Path, ext: str, fname: str) -> str:
    """发票预览名：消费概要 + 金额；识别不出来就用文件名。"""
    amount, name = 0.0, ""
    try:
        if ext == ".pdf":
            lines = recog._lines_from_pdf(path)
            text = "\n".join((l.get("t") or l.get("text") or "") for l in lines)
            m = re.search(
                r"[壹贰叁肆伍陆柒捌玖拾佰仟万零]{2,}[圆元]?[^\d¥￥]{0,4}[¥￥]\s*(\d{1,6}(?:\.\d{1,2})?)",
                text)
            if m:
                amount = float(m.group(1))
            if not amount:
                m = re.search(r"[¥￥]\s*(\d{1,6}\.\d{2})", text)
                if m:
                    amount = float(m.group(1))
            parts = pathlib.Path(fname or "").stem.split("_")
            if len(parts) >= 3:
                name = parts[2]
        else:
            res = recog.recognize(path)
            its = res.get("items") or []
            if its:
                amount = float(its[0].get("amount") or 0)
                name = (its[0].get("memo") or "").strip()
            if not name:
                name = res.get("layout_name") or ""
    except Exception:
        pass
    if not name:
        name = pathlib.Path(fname or "发票").stem[:16]
    return f"{name} ¥{amount:.2f}" if amount else name


@app.post("/api/projects/<pid>/upload")
def upload(pid):
    st = _store(pid)
    fh = request.files.get("file")
    if not fh:
        return _err("没有收到文件")
    kind = request.form.get("kind") or "shot"          # shot=付款截图 invoice=发票
    ext = pathlib.Path(fh.filename or "paste.png").suffix.lower() or ".png"
    if ext not in IMAGE_EXT | PDF_EXT:
        return _err(f"不支持的格式：{ext}")

    tmp = pathlib.Path(tempfile.mkstemp(suffix=ext)[1])
    fh.save(str(tmp))
    sha = sha256_file(tmp)
    known = st.file(sha)

    orig_dir = st.folder / "原始"
    orig_dir.mkdir(exist_ok=True)
    orig_name = f"{sha[:8]}{ext}"
    orig_path = orig_dir / orig_name
    if not orig_path.exists():
        shutil.copyfile(tmp, orig_path)

    thumb_rel = None
    w = h = 0
    if ext in IMAGE_EXT:
        w, h = image_size(tmp)
        thumb_dir = st.folder / "缩略"
        thumb_dir.mkdir(exist_ok=True)
        thumb_path = thumb_dir / f"{sha[:8]}.jpg"
        try:
            w, h = make_thumb(tmp, thumb_path)
            thumb_rel = f"缩略/{thumb_path.name}"
        except Exception:
            thumb_rel = None

    def _save_file(kind_final: str, label: str = ""):
        st.add_file(sha=sha, name=fh.filename or orig_name, ext=ext.lstrip("."),
                    orig=f"原始/{orig_name}", thumb=thumb_rel, label=label, w=w, h=h,
                    size=tmp.stat().st_size, kind=kind_final)

    def _invoice_response(note: str, label: str = ""):
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        return jsonify({
            "ok": True, "sha": sha, "kind": "invoice", "file_dup": bool(known),
            "name": fh.filename or orig_name, "ext": ext.lstrip("."), "w": w, "h": h,
            "thumb": thumb_rel, "layout": "invoice", "layout_name": "发票（仅存档）",
            "items": [], "note": note, "label": label,
        })

    # 入口点了「上传发票」：直接存档，不识别
    if kind == "invoice":
        label = _invoice_label(tmp, ext, fh.filename or "")
        _save_file("invoice", label)
        return _invoice_response("发票已存档，不单独记一笔；它只是这一笔的票据。", label)

    # PDF 从「付款截图」入口进来时，也按发票存档，不要当截图
    if ext in PDF_EXT:
        label = _invoice_label(tmp, ext, fh.filename or "")
        _save_file("invoice", label)
        return _invoice_response("PDF 按发票存档，不单独记账。", label)

    try:
        result = recog.recognize(tmp)
    except Exception as exc:                      # OCR 抽风不能把上传搞挂
        today = datetime.date.today().isoformat()
        result = {"layout": "unknown", "layout_name": "识别不可用",
                  "items": [{"date": today, "cat": "other", "amount": 0.0,
                             "count": 1, "memo": "未识别，请手填金额",
                             "dedupe": "", "manual": True, "cat_auto": False}],
                  "note": f"识别不可用（{exc}），已给一行空记录，填金额即可。"}

    # 不管从哪个入口进来，只要认出是电子发票，就只当票据，不算一笔
    if result.get("layout") == "vat":
        label = _invoice_label(tmp, ext, fh.filename or "")
        _save_file("invoice", label)
        return _invoice_response("识别为电子发票，已按发票存档，不单独记账。", label)

    _save_file("shot")
    try:
        tmp.unlink(missing_ok=True)               # Windows 上 cv2 偶尔还占着句柄
    except OSError:
        pass

    existing = {(i.get("dedupe") or "") for i in st.items() if i.get("dedupe")}
    for it in result.get("items", []):
        it["dup"] = bool(it.get("dedupe")) and it["dedupe"] in existing
    return jsonify({
        "ok": True,
        "sha": sha,
        "kind": "shot",
        "file_dup": bool(known),
        "name": fh.filename or orig_name,
        "ext": ext.lstrip("."),
        "w": w, "h": h,
        "thumb": thumb_rel,
        "layout": result.get("layout"),
        "layout_name": result.get("layout_name"),
        "items": result.get("items", []),
        "note": result.get("note", ""),
    })


@app.delete("/api/projects/<pid>/file/<sha>")
def drop_file(pid, sha):
    st = _store(pid)
    if not st.file(sha):
        return _err("文件不存在", 404)
    if not st.drop_file(sha):
        return _err("这张已经入账了，先去流水里删掉对应记录")
    return jsonify({"ok": True})


@app.get("/api/projects/<pid>/thumb/<sha>")
def thumb(pid, sha):
    st = _store(pid)
    f = st.file(sha)
    if not f or not f.get("thumb"):
        return _err("没有缩略图", 404)
    return send_file(st.folder / f["thumb"], mimetype="image/jpeg")


@app.get("/api/projects/<pid>/file/<sha>")
def raw_file(pid, sha):
    st = _store(pid)
    f = st.file(sha)
    if not f:
        return _err("没有这个文件", 404)
    return send_file(st.folder / f["orig"])


# ---------------------------------------------------------------------- items
@app.post("/api/projects/<pid>/items")
def add_items(pid):
    st = _store(pid)
    data = request.get_json(force=True) or {}
    items = data.get("items") or []
    if not items:
        return _err("没有要入账的记录")
    t = st.trip()
    seen = {(i.get("dedupe") or "") for i in st.items() if i.get("dedupe")}
    rows = st.items()
    kept, skipped = [], []
    for it in items:
        d = it.get("dedupe") or ""
        if d and d in seen:
            skipped.append(it)
            continue
        day = it.get("date") or ""
        amt = float(it.get("amount") or 0)
        dup = any((r.get("date") or "") == day
                  and (r.get("cat") or "") == (it.get("cat") or "")
                  and abs(float(r.get("amount") or 0) - amt) < 0.005
                  for r in rows + kept)
        if dup:
            skipped.append(it)
            continue
        kept.append(it)
        if d:
            seen.add(d)
    ids = st.add_items(kept, trip_id=t["id"]) if kept else []
    return jsonify({"ok": True, "ids": ids, "skipped": len(skipped), "payload": st.as_payload()})


@app.post("/api/projects/<pid>/merge")
def merge_items(pid):
    st = _store(pid)
    data = request.get_json(force=True) or {}
    ids = data.get("ids") or []
    if len(ids) < 2:
        return _err("至少选两笔才能合并")
    row = st.merge_items(ids)
    if not row:
        return _err("没找到要合并的记录")
    return jsonify({"ok": True, "payload": st.as_payload()})


@app.patch("/api/projects/<pid>/items/<int:iid>")
def patch_item(pid, iid):
    st = _store(pid)
    data = request.get_json(force=True) or {}
    st.update_item(iid, **data)
    return jsonify({"ok": True, "payload": st.as_payload()})


@app.delete("/api/projects/<pid>/items/<int:iid>")
def del_item(pid, iid):
    st = _store(pid)
    st.delete_item(iid)
    return jsonify({"ok": True, "payload": st.as_payload()})


# --------------------------------------------------------------------- export
@app.post("/api/projects/<pid>/build")
def build(pid):
    st = _store(pid)
    if not st.items():
        return _err("还没有记录，先记一笔")
    path = xlsx_writer.build(st)
    return jsonify({"ok": True, "file": str(path), "name": path.name})


@app.post("/api/projects/<pid>/pdf")
def export_pdf(pid):
    """只导出合并后的 A5 票据 PDF。"""
    st = _store(pid)
    imgs = []
    for f in st.files_in_order():
        if f.get("kind") != "invoice":          # 只合发票，不要截图
            continue
        ext = (f.get("ext") or "").lower()
        if ext == "pdf":
            src = st.folder / (f.get("orig") or "")
            if src.exists():
                imgs.append(src)
        elif f.get("thumb"):
            p = st.folder / f["thumb"]
            if p.exists():
                imgs.append(p)
    if not imgs:
        return _err("还没有可合成的票据")
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M")
    name = settings.safe_name(st.meta().get("name", "项目"))
    out = st.folder / "导出" / f"{name}_票据A5_{stamp}.pdf"
    pages = make_a5_pdf(imgs, out)
    if not pages:
        return _err(f"合成失败：{len(imgs)} 个票据都没能转成图片，检查文件格式")
    return send_file(out, mimetype="application/pdf", as_attachment=True,
                     download_name=out.name)


@app.post("/api/projects/<pid>/export")
def export(pid):
    st = _store(pid)
    if not st.items():
        return _err("还没有记录")
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M")
    name = settings.safe_name(st.meta().get("name", "项目"))
    xlsx = xlsx_writer.build(st, st.folder / "导出" / f"{name}_台账_{stamp}.xlsx")

    # 票据合成一个 A5 PDF（按上传顺序；PDF 每一页单独排一张 A5）
    imgs = []
    for f in st.files_in_order():
        if f.get("kind") != "invoice":          # 只合发票，不要截图
            continue
        ext = (f.get("ext") or "").lower()
        if ext == "pdf":
            src = st.folder / (f.get("orig") or "")
            if src.exists():
                imgs.append(src)
        elif f.get("thumb"):
            p = st.folder / f["thumb"]
            if p.exists():
                imgs.append(p)
    pdf_path = st.folder / "导出" / f"{name}_票据A5_{stamp}.pdf"
    try:
        pages = make_a5_pdf(imgs, pdf_path)
    except Exception:
        pages = 0

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.write(xlsx, xlsx.name)
        if pages and pdf_path.exists():
            z.write(pdf_path, pdf_path.name)
        for p in sorted((st.folder / "原始").glob("*")):
            if p.is_file():
                z.write(p, f"票据/{p.name}")
        listing = ["序号\t日期\t类别\t摘要\t金额\t张数\t文件", ]
        for n, it in enumerate(st.items(), start=1):
            f = st.file(it["sha"]) if it.get("sha") else {}
            listing.append("\t".join([
                str(n), it["date"] or "", CAT_NAME.get(it["cat"], it["cat"]),
                (it.get("memo") or "").replace("\t", " "), f"{float(it['amount'] or 0):.2f}",
                str(it.get("count") or 0), (f or {}).get("name", "")]))
        z.writestr("票据清单.tsv", "\n".join(listing))
    buf.seek(0)
    return send_file(buf, mimetype="application/zip",
                     as_attachment=True, download_name=f"{name}_报销_{stamp}.zip")


@app.delete("/api/projects/<pid>")
def delete_project(pid):
    folder = settings.PROJECTS / pid
    if not folder.exists():
        return _err("项目不存在", 404)
    for st in getattr(g, "_stores", []) or []:     # 先放手，否则 Windows 删不掉
        st.close()
    g._stores = []
    try:
        shutil.rmtree(folder)
    except Exception as exc:
        return _err(f"删除失败：{exc}")
    return jsonify({"ok": True})


@app.post("/api/projects/<pid>/package")
def package(pid):
    """把整个项目打包：账本 + 原件 + 已生成的表格。"""
    st = _store(pid)
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M")
    name = settings.safe_name(st.meta().get("name", "项目"))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for p in sorted(st.folder.rglob("*")):
            if p.is_file():
                z.write(p, f"{st.folder.name}/{p.relative_to(st.folder).as_posix()}")
    buf.seek(0)
    return send_file(buf, mimetype="application/zip", as_attachment=True,
                     download_name=f"{name}_数据包_{stamp}.zip")


@app.get("/api/projects/<pid>/json")
def export_json(pid):
    """只导出 JSON（记录 + 文件索引），方便排查或二次处理。"""
    st = _store(pid)
    data = st.as_payload()
    name = settings.safe_name(st.meta().get("name", "项目"))
    buf = io.BytesIO(json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8"))
    buf.seek(0)
    return send_file(buf, mimetype="application/json", as_attachment=True,
                     download_name=f"{name}.json")


@app.get("/api/projects/<pid>/download/<path:fname>")
def download(pid, fname):
    st = _store(pid)
    p = st.folder / "导出" / fname
    if not p.exists():
        return _err("文件不存在", 404)
    return send_file(p, as_attachment=True, download_name=p.name)


# ----------------------------------------------------------------------- PWA
STATIC_DIR = settings.STATIC


def _static_file(name: str):
    p = STATIC_DIR / name
    if not p.exists():
        return _err("文件不存在", 404)
    return send_file(p)


@app.get("/icon-192.png")
def icon192():
    return _static_file("icon-192.png")


@app.get("/icon-512.png")
def icon512():
    return _static_file("icon-512.png")


@app.get("/qr.png")
def qr_png():
    return _static_file("qr.png")


@app.get("/manifest.webmanifest")
def manifest():
    p = STATIC_DIR / "manifest.webmanifest"
    return send_file(p, mimetype="application/manifest+json")


@app.get("/sw.js")
def service_worker():
    resp = send_file(STATIC_DIR / "sw.js", mimetype="application/javascript")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/api/ping")
def ping():
    """网页心跳：页面关了就不再刷新，守护线程超时后自动退出。"""
    global _last_ping
    _last_ping = time.time()
    return jsonify({"ok": True})


_first_served = False


@app.get("/api/net")
def net_info():
    """手机端要用的地址：局域网 IP + 口令，页面上显示成二维码。"""
    global _first_served
    first = not _first_served          # 服务启动后第一次打开页面
    _first_served = True
    ip = lan_ip()
    port = globals().get("PORT", 8765)
    return jsonify({"ok": True, "ip": ip, "port": port, "first": first,
                    "url": f"http://{ip}:{port}/?k={access_token()}",
                    "local": f"http://127.0.0.1:{port}"})


def _make_qr(path: pathlib.Path, text: str):
    try:
        import qrcode
        img = qrcode.make(text, box_size=8, border=2)
        img.save(path)
        return True
    except Exception:
        return False


def _port_in_use(port: int) -> bool:
    """Windows 上 SO_REUSEADDR 会让 bind 探测误判，所以直接试着连一下。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.35)
        return s.connect_ex(("127.0.0.1", port)) == 0


def _pick_port(preferred: int = 8765, tries: int = 30) -> int:
    """8765 被占（比如源码版还开着）就往后找，别让用户看到一堆报错。"""
    for port in range(preferred, preferred + tries):
        if not _port_in_use(port):
            return port
    return preferred


def _open_browser_when_ready(port: int, timeout: float = 40.0):
    import time
    import webbrowser
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.6):
                webbrowser.open(f"http://127.0.0.1:{port}/")
                return
        except OSError:
            time.sleep(0.4)


def main():
    settings.PROJECTS.mkdir(parents=True, exist_ok=True)
    settings.DATA.mkdir(parents=True, exist_ok=True)
    port = _pick_port()
    globals()["PORT"] = port
    token = access_token()
    ip = lan_ip()
    url = f"http://{ip}:{port}/?k={token}"
    try:
        _make_qr(STATIC_DIR / "qr.png", url)
    except Exception:
        pass

    bar = "=" * 60
    print(bar)
    print("  差旅报销台账 已启动（这个黑窗口别关，关了服务就停）")
    print(f"  电脑访问   http://127.0.0.1:{port}/")
    print(f"  手机访问   {url}")
    print(f"  访问口令   {token}")
    print("  手机需与电脑连同一 WiFi；首次可能弹防火墙，选「专用网络」允许")
    print(bar)
    if port != 8765:
        print(f"  提示：8765 被占用，已自动改用 {port}")

    import threading
    threading.Thread(target=_open_browser_when_ready, args=(port,), daemon=True).start()

    threading.Thread(target=_watchdog, daemon=True).start()

    try:
        app.run(host="0.0.0.0", port=port, debug=False, threaded=True)
    except OSError as exc:
        print(f"\n  端口 {port} 启动失败：{exc}")
        print("  多半是别的程序占着，关掉它再试。")
        import sys as _sys
        if _sys.stdin and _sys.stdin.isatty():
            input("  按回车关闭…")


def _watchdog():
    """超过 45 秒没有任何网页心跳，就自己退出（关网页即停服务）。"""
    global _last_ping
    while True:
        time.sleep(5)
        if _last_ping and time.time() - _last_ping > 45:
            os._exit(0)


if __name__ == "__main__":
    main()
