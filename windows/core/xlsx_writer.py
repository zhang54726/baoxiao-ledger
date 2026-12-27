"""Render the ledger into a copy of the company template.

v1.1.0 计算口径（与安卓端 export.js 保持一致）：
1) 样表按「类别顺序、一笔一行」，不同类别不再挤在同一行；
2) 报销明细与样表同源：住宿按天合并封顶、餐补补一行；
3) 写之前清空 B7:G7，模板示例行程不会残留；
4) 截图页按 A5 竖版两行多列排版，图片等比缩放。
"""
from __future__ import annotations

import copy
import datetime
import math
import pathlib
import shutil

from openpyxl import load_workbook
from openpyxl.drawing.image import Image as XLImage
from openpyxl.drawing.spreadsheet_drawing import AnchorMarker, TwoCellAnchor
from openpyxl.styles import PatternFill
from openpyxl.utils import get_column_letter

from . import settings
from .store import CAT_NAME, HOTEL_CAP

# 程序填的、但允许手改的格子用浅黄底标出来
EDITABLE_FILL = PatternFill("solid", fgColor="FFF2CC")

MAX_ROWS = 32                       # 模板 7..38 行
MONEY_COLS = {9, 13, 18, 21, 24, 27, 30, 33}
# 模板数值/日期列很窄（如合计 AI=8.28、日期 B=7.75、张数 P=3.7），
# 给它们设安全下限，写完数据后再按实际显示长度向上微调，避免 Excel 显示 ######。
SAMPLE_MIN = {
    2: 11, 3: 8.5, 5: 11, 6: 8.5, 9: 14, 10: 9, 13: 14, 14: 9,
    15: 10, 16: 9, 18: 14, 19: 9, 21: 14, 22: 9, 24: 14, 25: 9,
    27: 14, 28: 9, 30: 14, 31: 9, 33: 14, 34: 9, 35: 17,
}

# A5 竖版截图页：12 个小列，每页 2 行
COLS = 12
COL_CHARS = 5.4
ROW_MM = 97
LAND_ROW_MM = 61
MM2PX = 96 / 25.4


def _clean_cell(ws, row: int, col: int):
    c = ws.cell(row=row, column=col)
    c.value = None
    return c


def _unmerge_data_rows(ws, first=7, last=38, max_col=34):
    """The template accidentally merged A7:B14 … H7:H14; make the rows writable."""
    targets = [r for r in list(ws.merged_cells.ranges)
               if r.min_row >= first and r.max_row <= last and r.min_col <= max_col]
    for rng in targets:
        tl = ws.cell(rng.min_row, rng.min_col)
        style = copy.copy(tl._style)
        ws.unmerge_cells(str(rng))
        for r in range(rng.min_row, rng.max_row + 1):
            for c in range(rng.min_col, rng.max_col + 1):
                ws.cell(r, c)._style = copy.copy(style)


def _write_params(ws, meta: dict):
    """One place to fill: BA1:BB5; everything else is a formula."""
    rows = [("项目名称", meta.get("name", "")),
            ("费用承担部门", meta.get("cost_dept", "")),
            ("部门", meta.get("dept", "")),
            ("姓名", meta.get("person", "")),
            ("售前/售中/售后", meta.get("stage", ""))]
    for i, (label, value) in enumerate(rows, start=1):
        ws.cell(i, 53).value = label          # BA
        ws.cell(i, 54).value = value          # BB
    ws.column_dimensions["BA"].width = 15
    ws.column_dimensions["BB"].width = 30

    ws["D2"] = "=BB1"                          # 费用承担项目
    ws["D3"] = "=BB2"                          # 费用承担部门
    ws["B2"] = "=BB3"                          # 部门
    ws["B3"] = "=BB4"                          # 姓名
    ws["O2"] = "=BB5"                          # 阶段
    task = meta.get("task") or ""
    ws["G2"] = task if task.strip() else "=BB1"   # 出差任务：默认跟随项目名，可覆盖


BLOCKS = {                       # 名称列 / 金额列 / 张数列
    "rail":  (8, 9, 10),         # H I J
    "car":   (20, 21, 22),       # T U V
    "ent":   (23, 24, 25),       # W X Y
    "mat":   (26, 27, 28),       # Z AA AB
    "exp":   (29, 30, 31),       # AC AD AE
    "other": (32, 33, 34),       # AF AG AH
}
BLOCK_COLS = {
    "rail": (8, 10), "hotel": (11, 14), "meal": (15, 19), "car": (20, 22),
    "ent": (23, 25), "mat": (26, 28), "exp": (29, 31), "other": (32, 34),
}


def _kind(cat: str, names: list[str]) -> str:
    """名称/种类列只写短标签，不写整条摘要。"""
    joined = " ".join(names)
    if cat in ("rail", "car"):
        if "顺风车" in joined:
            return "顺风车"
        if any(w in joined for w in ("打车", "滴滴", "网约", "出租车")):
            return "打车费"
        return "高铁" if cat == "rail" else "汽车费用"
    return {"exp": "快递费", "ent": "招待费", "mat": "项目材料"}.get(cat, "其他费用")


def _collect_buckets(store) -> dict:
    """每个分类一个桶；写表时各类从第 7 行开始各占自己的列，列内连续。"""
    buckets: dict[str, list[dict]] = {k: [] for k in
        ("rail", "hotel", "meal", "car", "ent", "mat", "exp", "other")}
    for it in store.items():
        if it["cat"] == "hotel":
            continue
        cat = it["cat"] if it["cat"] in buckets else "other"
        buckets[cat].append({
            "cat": cat,
            "amount": round(float(it["amount"] or 0), 2),
            "count": int(it["count"] or 0),
            "label": (it.get("name") or "").strip() or _kind(cat, [it.get("memo") or ""]),
            "date": it.get("date") or "",
        })

    for d in store.hotel_days():
        buckets["hotel"].append({"cat": "hotel", "amount": d["capped"], "count": d["count"],
                                 "label": "住宿", "date": d["date"], "nights": 1})

    meal = store.meal()
    if meal["amount"]:
        trip = store.trip()
        buckets["meal"].append({"cat": "meal", "amount": round(float(meal["amount"]), 2), "count": 0,
                                "label": "一日三餐", "date": trip.get("dep_date") or "",
                                "nights": meal.get("days") or 1, "is_manual": not meal.get("auto")})
    return buckets


CAT_ORDER = ["rail", "hotel", "meal", "car", "ent", "mat", "exp", "other"]


def _clear_data_area(ws, first=7, last=38):
    """清 A..AI，包括模板自带的示例行程和序号。"""
    for r in range(first, last + 1):
        for c in range(1, 36):
            ws.cell(r, c).value = None


def _unhide_input_area(ws, last_col: int = 35):
    for col in range(1, last_col + 1):
        letter = get_column_letter(col)
        dim = ws.column_dimensions.get(letter)
        minimum = SAMPLE_MIN.get(col, 14 if col in MONEY_COLS else 7)
        if dim is None:
            ws.column_dimensions[letter].width = minimum
        else:
            if dim.hidden:
                dim.hidden = False
            if not dim.width or dim.width < minimum:
                dim.width = minimum


def _visual_len(text: str) -> int:
    return sum(2 if ord(ch) > 0xFF else 1 for ch in str(text))


def _display_text(cell) -> str:
    v = cell.value
    if v is None:
        return ""
    if isinstance(v, str) and v.startswith("="):
        return ""                                    # 公式由 Excel 计算，列宽用固定下限兜底
    fmt = str(getattr(cell, "number_format", "") or "General")
    if isinstance(v, (datetime.datetime, datetime.date)):
        return "12-31-26" if any(ch in fmt.lower() for ch in "ymd") else str(v)
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        if '##":"##' in fmt:
            n = int(round(v))
            return f"{n // 100:02d}:{n % 100:02d}"
        dec = 2 if "0.00" in fmt else (1 if "0.0" in fmt else 0)
        num = abs(float(v))
        s = f"{num:,.{dec}f}" if ("#,##" in fmt or ",##" in fmt) else f"{num:.{dec}f}"
        return ("-" if v < 0 else "") + s
    return str(v)


def _autofit(ws, first_row: int, last_row: int, cols, mins: dict | None = None, cap: float = 24):
    """只放宽不缩小：保留模板宽度，按实际显示文本长度扩充，并设上限避免拉坏版式。"""
    mins = mins or {}
    for col in cols:
        letter = get_column_letter(col)
        dim = ws.column_dimensions.get(letter)
        if dim is None:
            dim = ws.column_dimensions[letter]
        if dim.hidden:
            continue
        target = max(float(dim.width or 0), float(mins.get(col, 0) or 0))
        for row in range(first_row, last_row + 1):
            txt = _display_text(ws.cell(row, col))
            if not txt:
                continue
            need = _visual_len(txt) + 2.2
            target = max(target, min(need, cap))
        dim.width = math.ceil(target * 2) / 2


def _hide_empty_blocks(ws, entries: list[dict]):
    used = {e["cat"] for e in entries}
    for cat, (from_col, to_col) in BLOCK_COLS.items():
        if cat in used:
            continue
        for c in range(from_col, to_col + 1):
            ws.column_dimensions[get_column_letter(c)].hidden = True


def _fill_rows(ws, buckets: dict, first: int = 7, last: int = 38):
    """每个分类从第 7 行开始在自己的列里往下排；同一行可以有多个分类。"""
    used = min(max((len(buckets[k]) for k in CAT_ORDER), default=0), MAX_ROWS)
    for i in range(used):
        row = first + i
        ws.cell(row, 1).value = i + 1
        for cat in CAT_ORDER:
            entries = buckets[cat]
            if i >= len(entries):
                continue
            e = entries[i]
            if cat == "hotel":
                ws.cell(row, 11).value = e.get("nights") or 1
                ws.cell(row, 12).value = HOTEL_CAP
                ws.cell(row, 13).value = e["amount"] or None
                ws.cell(row, 14).value = e["count"] or None
            elif cat == "meal":
                ws.cell(row, 15).value = "一日三餐"
                ws.cell(row, 16).value = e.get("nights") or 1
                ws.cell(row, 17).value = round(e["amount"] / max(e.get("nights") or 1, 1), 2)
                ws.cell(row, 18).value = e["amount"] or None
                ws.cell(row, 19).value = 0
            else:
                name_col, amt_col, cnt_col = BLOCKS.get(cat, BLOCKS["other"])
                ws.cell(row, name_col).value = e["label"] or None
                ws.cell(row, amt_col).value = e["amount"] or None
                ws.cell(row, cnt_col).value = e["count"] or None
        ws.cell(row, 35).value = (
            f"=SUM(AG{row},AD{row},AA{row},X{row},U{row},R{row},M{row},I{row})")

    _set_row_visibility(ws, first, last, used)
    return used


def _pick(names: list[str], prefer: tuple[str, ...] = ()) -> str:
    for p in prefer:
        for n in names:
            if p in n:
                return p
    return (names[0][:18] if names else "")


def _fill_detail(ws, entries: list[dict], project: str, mapcfg: dict):
    cfg = mapcfg["detail_sheet"]
    start = cfg["first_data_row"]
    for r in range(start, start + 60):
        for c in range(1, 8):
            _clean_cell(ws, r, c)
    row = start
    for n, e in enumerate(entries, start=1):
        ws.cell(row, 1).value = n
        ws.cell(row, 2).value = CAT_NAME.get(e["cat"], e["cat"])
        if e["cat"] == "hotel":
            memo = f"{e.get('date') or ''} 住宿".strip()
        elif e["cat"] == "meal":
            memo = f"餐补 {e.get('nights') or 1} 天（{'手动覆盖' if e.get('is_manual') else '自动计算'}）"
        else:
            memo = f"{e.get('date') or ''} {e.get('label') or ''}".strip()
        ws.cell(row, 3).value = memo
        ws.cell(row, 4).value = e["amount"] or 0
        ws.cell(row, 5).value = project
        row += 1
    ws.cell(row, 2).value = "合计"
    ws.cell(row, 4).value = f"=SUM(D{start}:D{row - 1})"
    try:
        ws.print_area = f"A1:E{row}"
        ws.page_setup.orientation = "portrait"
        ws.sheet_properties.pageSetUpPr.fitToPage = True
        ws.page_setup.fitToWidth = 1
        ws.page_setup.fitToHeight = 0
    except Exception:
        pass
    _autofit(ws, start, row, range(1, 6), {2: 12, 4: 14}, 26)


MIN_ROWS = 6          # 模板原本露出来的行数（第 7~12 行）


def _set_row_visibility(ws, first_row: int, last_row: int, used: int):
    keep = max(int(used), MIN_ROWS)
    for row in range(first_row, last_row + 1):
        dim = ws.row_dimensions.get(row)
        hide = row >= first_row + keep
        if dim is None:
            if hide:
                ws.row_dimensions[row].hidden = True
        else:
            dim.hidden = hide


def _fill_trip_row(ws, trip: dict, row: int = 7):
    """把行程卡里的出发/到达写进详表第 7 行，报销单靠公式自动跟过来。"""
    if not trip:
        return
    def date_obj(value):
        try:
            return datetime.datetime.strptime(value, "%Y-%m-%d")
        except Exception:
            return None
    def hhmm(value):
        try:
            h, m = (value or "").split(":")[:2]
            return int(h) * 100 + int(m)
        except Exception:
            return None
    dep, arr = date_obj(trip.get("dep_date")), date_obj(trip.get("arr_date"))
    if dep:
        ws.cell(row, 2).value = dep
    if hhmm(trip.get("dep_time")) is not None:
        ws.cell(row, 3).value = hhmm(trip.get("dep_time"))
    if (trip.get("from_where") or "").strip():
        ws.cell(row, 4).value = trip["from_where"].strip()
    if arr:
        ws.cell(row, 5).value = arr
    if hhmm(trip.get("arr_time")) is not None:
        ws.cell(row, 6).value = hhmm(trip.get("arr_time"))
    if (trip.get("to_where") or "").strip():
        ws.cell(row, 7).value = trip["to_where"].strip()


FORM_TRIP_REFS = {
    "A7": ("B7", None), "C7": ("C7", None), "D7": ("D7", None),
    "E7": ("E7", None), "G7": ("F7", None), "H7": ("G7", None),
}


def _restore_form_trip(ws, sheet_name: str):
    src = f"'{sheet_name}'"
    for target, (ref, _fmt) in FORM_TRIP_REFS.items():
        ws[target].value = f'=IF({src}!{ref}="","",{src}!{ref})'


SHORT_LABEL = {
    "rail": "高铁票", "hotel": "住宿费", "meal": "餐补",
    "car": "打车费", "ent": "招待费", "mat": "项目材料",
    "exp": "快递费", "other": "其他费用",
}


def _short_label(cat: str, memo: str) -> str:
    if cat == "car" and "顺风车" in (memo or ""):
        return "顺风车"
    return SHORT_LABEL.get(cat, "其他费用")


_DIGITS = "零壹贰叁肆伍陆柒捌玖"
_UNITS = ("", "拾", "佰", "仟")


def upper_money(value: float) -> str:
    n = int(round((float(value or 0)) * 100))
    yi, wan = n // 10 ** 10, (n // 10 ** 6) % 10000
    yuan = (n // 100) % 10000
    jiao, fen = (n // 10) % 10, n % 10

    def seg(x: int) -> str:
        out, zero = "", False
        for i in range(3, -1, -1):
            d = (x // 10 ** i) % 10
            if d == 0:
                zero = True
            else:
                if zero and out:
                    out += "零"
                out += _DIGITS[d] + _UNITS[i]
                zero = False
        return out

    s = ""
    if yi:
        s += seg(yi) + "亿"
    if wan:
        s += ("零" if s and wan < 1000 else "") + seg(wan) + "万"
    if yuan:
        s += ("零" if s and yuan < 1000 else "") + seg(yuan)
    s = (s or "零") + "圆"
    if jiao:
        s += _DIGITS[jiao] + "角"
    elif fen:
        s += "零"
    if fen:
        s += _DIGITS[fen] + "分"
    elif not jiao:
        s += "整"
    return s


def _fill_signers(ws, meta: dict):
    person = (meta.get("person") or "").strip()
    ws["I16"] = person or "手填"
    ws["I17"] = ""
    for ref in ("I16", "I17"):
        ws[ref].fill = EDITABLE_FILL


# --------------------------------------------------------------- 截图页
def _prepare_grid(ws):
    ws._images = []
    for col in range(1, COLS + 1):
        ws.column_dimensions[get_column_letter(col)].width = COL_CHARS
    for r in range(1, 401):
        ws.row_dimensions[r].height = ROW_MM / 25.4 * 72
    ws.page_setup.paperSize = 11            # A5
    ws.page_setup.orientation = "portrait"
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.print_options.horizontalCentered = True
    ws.page_margins.left = 0.2
    ws.page_margins.right = 0.2
    ws.page_margins.top = 0.2
    ws.page_margins.bottom = 0.2
    try:
        ws.print_area = "A1:L2"
    except Exception:
        pass


def _picture_files(store) -> list[pathlib.Path]:
    used = set()
    for it in store.items():
        if it.get("sha"):
            used.add(it["sha"])
        for s in (it.get("shas") or []):
            used.add(s)
    pics: list[pathlib.Path] = []
    for f in store.files_in_order():
        if f.get("kind") == "invoice":          # 发票只进 A5 票据 PDF，不进 Excel 截图页
            continue
        if f["sha"] not in used:
            continue
        if not f.get("thumb"):
            continue
        thumb = pathlib.Path(f["thumb"])
        if not thumb.is_absolute():
            thumb = store.folder / thumb
        if thumb.exists():
            pics.append(thumb)
    return pics


def _add_picture(ws, path: pathlib.Path, col: int, row: int,
                 col2: int, row2: int):
    """用 twoCellAnchor（左上/右下两个单元格）锚定，和安卓版 export.js 一致。

    WPS / Excel 对 oneCellAnchor 的 ext 缩放支持不一致，会导致图片按原始尺寸
    溢出版心，所以这里不再用 OneCellAnchor。
    """
    img = XLImage(str(path))
    img.anchor = TwoCellAnchor(
        _from=AnchorMarker(col=col, row=row),
        to=AnchorMarker(col=col2, row=row2))
    ws.add_image(img)


def _embed_images(ws, store) -> int:
    """两行多列：竖图 3 列 × 2 行/页，1~2 张时放大；横图单独整行。"""
    pics = _picture_files(store)
    if not pics:
        return 0

    def size(p):
        try:
            im = XLImage(str(p))
            return im.width or 1, im.height or 1
        except Exception:
            return 1080, 2400

    portraits = [p for p in pics if size(p)[1] >= size(p)[0]]
    landscapes = [p for p in pics if size(p)[1] < size(p)[0]]

    layouts = []
    if len(portraits) == 1:
        layouts.append({"kind": "one", "items": portraits})
    elif len(portraits) == 2:
        layouts.append({"kind": "two", "items": portraits})
    else:
        for i in range(0, len(portraits), 6):
            layouts.append({"kind": "grid", "items": portraits[i:i + 6]})
    for i in range(0, len(landscapes), 2):
        layouts.append({"kind": "land", "items": landscapes[i:i + 2]})

    row_cursor = 0
    placed = 0
    for layout in layouts:
        if layout["kind"] == "land":
            ws.row_dimensions[row_cursor + 1].height = LAND_ROW_MM / 25.4 * 72
            ws.row_dimensions[row_cursor + 2].height = LAND_ROW_MM / 25.4 * 72
        for k, p in enumerate(layout["items"]):
            if layout["kind"] == "one":         # 1 张：居中放大，占 8 列 × 2 行
                _add_picture(ws, p, 2, row_cursor, 10, row_cursor + 2)
            elif layout["kind"] == "two":       # 2 张：并排，各 4 列 × 1 行
                _add_picture(ws, p, 2 + k * 4, row_cursor,
                             6 + k * 4, row_cursor + 1)
            elif layout["kind"] == "grid":      # 3 列 × 2 行，每页最多 6 张
                r, c = divmod(k, 3)
                _add_picture(ws, p, c * 4, row_cursor + r,
                             c * 4 + 4, row_cursor + r + 1)
            else:                               # 横图：整行 12 列 × 1 行
                _add_picture(ws, p, 0, row_cursor + k,
                             COLS, row_cursor + k + 1)
            placed += 1
        row_cursor += 2

    try:
        ws.print_area = f"A1:L{max(row_cursor, 2)}"
    except Exception:
        pass
    return placed


def build(store, out_path: pathlib.Path | None = None) -> pathlib.Path:
    mapcfg = settings.load_map()
    tpl = settings.template_path()
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M")
    if out_path is None:
        out_path = store.folder / "导出" / f"{store.meta().get('name','台账')}_台账_{stamp}.xlsx"
    out_path = pathlib.Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(tpl, out_path)

    wb = load_workbook(out_path, data_only=False)
    for name in ("消费截图", "表1"):
        if name in wb.sheetnames:
            del wb[name]
    try:
        wb.calculation.fullCalcOnLoad = True
    except Exception:
        pass

    buckets = _collect_buckets(store)
    entries = [e for cat in CAT_ORDER for e in buckets[cat]]

    ws_in = wb[mapcfg["sheets"]["input"]]
    _unhide_input_area(ws_in)
    _unmerge_data_rows(ws_in)
    _write_params(ws_in, store.meta())
    _clear_data_area(ws_in)
    _fill_trip_row(ws_in, store.trip())
    _fill_rows(ws_in, buckets)
    _hide_empty_blocks(ws_in, entries)
    _autofit(ws_in, 7, 38, range(1, 36), SAMPLE_MIN, 24)

    form = wb[mapcfg["sheets"]["form"]]
    if form["I12"].value in (0, "0", None):
        form["I12"] = "项目材料"
    _restore_form_trip(form, mapcfg["sheets"]["input"])
    _fill_signers(form, store.meta())
    total = store.summary()["total"]
    form[mapcfg["form_sheet"]["total_upper_cell"]] = upper_money(total)
    # 报销单是合并单元格版式：只放宽日期/金额/张数列，不按单格文字拉宽
    for col, min_width in ((1, 11), (5, 11), (10, 16), (11, 10)):
        letter = get_column_letter(col)
        dim = form.column_dimensions.get(letter)
        if dim is None:
            dim = form.column_dimensions[letter]
        if not dim.width or dim.width < min_width:
            dim.width = min_width

    detail = wb[mapcfg["sheets"]["detail"]]
    detail.sheet_state = "hidden"
    _fill_detail(detail, entries, store.meta().get("name", ""), mapcfg)

    attach = wb[mapcfg["sheets"]["attach"]]
    _prepare_grid(attach)
    _embed_images(attach, store)

    wb.save(out_path)
    return out_path
