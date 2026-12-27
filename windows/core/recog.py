"""Turn a payment screenshot / e-invoice into candidate line items.

Layouts are calibrated against the six real screenshots embedded in the
company template (see README section 2).  One image may contain several
payments: 12306 lists two tickets per screen, the Didi hitch trip table has
two rows.
"""
from __future__ import annotations

import pathlib
import re
import hashlib
from typing import Iterable

_ocr = None
_ocr_api = ""


def _engine():
    global _ocr, _ocr_api
    if _ocr is None:
        try:
            # Win10/11 portable（Python 3.12）：RapidOCR 3.x，默认 PP-OCRv6 small det+cls+rec
            from rapidocr import RapidOCR
            _ocr = RapidOCR()
            _ocr_api = "v3"
        except ImportError:
            # Win7 兼容版（Python 3.8）保留旧 rapidocr_onnxruntime
            from rapidocr_onnxruntime import RapidOCR
            _ocr = RapidOCR()
            _ocr_api = "legacy"
    return _ocr


# ---------------------------------------------------------------- extraction
def _lines_from_image(path: pathlib.Path) -> list[dict]:
    raw = _engine()(str(path))
    if hasattr(raw, "txts"):
        # rapidocr >=3.x returns RapidOCROutput with boxes/txts/scores
        boxes = getattr(raw, "boxes", None)
        txts = getattr(raw, "txts", None)
        scores = getattr(raw, "scores", None)
        rows = zip(boxes if boxes is not None else [],
                   txts if txts is not None else [],
                   scores if scores is not None else [])
    else:
        res, _ = raw
        rows = res or []
    out = []
    for box, text, score in rows:
        ys = [p[1] for p in box]
        xs = [p[0] for p in box]
        out.append({"y": sum(ys) / 4, "x": sum(xs) / 4, "t": text.strip(), "s": score})
    out.sort(key=lambda d: (round(d["y"] / 12), d["x"]))
    return out


def _lines_from_pdf(path: pathlib.Path) -> list[dict]:
    try:
        from pypdf import PdfReader
    except ImportError:
        return []
    out, y = [], 0.0
    try:
        reader = PdfReader(str(path))
        for page in reader.pages[:4]:
            text = page.extract_text() or ""
            for raw in text.splitlines():
                t = raw.strip()
                if t:
                    out.append({"y": y, "x": 0.0, "t": t, "s": 1.0})
                    y += 10
    except Exception:
        return []
    return out


def extract(path: pathlib.Path) -> tuple[str, list[dict]]:
    """Return (kind, lines). kind in {image, pdf}."""
    if path.suffix.lower() == ".pdf":
        return "pdf", _lines_from_pdf(path)
    return "image", _lines_from_image(path)


# ------------------------------------------------------------------ patterns
RE_ORDER = re.compile(r"订单号[:：]?\s*([A-Z]{1,3}\d{5,})")
RE_PSGR = re.compile(r"乘车人[:：]?\s*([\u4e00-\u9fa5]{2,4})")
RE_TRAIN = re.compile(r"(?<![A-Za-z0-9])([GDCZTKS]\d{1,4})(?![0-9])")
RE_TIME = re.compile(r"(?<!\d)([0-2]?\d:[0-5]\d(?::[0-5]\d)?)(?!\d)")
RE_MONEY = re.compile(r"[¥￥]\s*(\d{1,6}(?:[.,]\d{1,2})?)")
RE_MINUS = re.compile(r"[-\u2212\u2013\u2014]\s*(\d{1,6}[.,]\d{1,2})")
RE_CN_DATE = re.compile(r"(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日")
RE_TRADE = re.compile(r"(?:交易单号|转账单号|商户单号|订单号|流水号)[:：]?\s*(\d{6,34})")
RE_RIDE_DATE = re.compile(r"乘车日期[:：]?\s*(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日")
RE_ISO_DATE = re.compile(r"(20\d{2})[-./](\d{1,2})[-./](\d{1,2})")
RE_SEAT = re.compile(r"([一二]?等座)")
RE_STATION = re.compile(r"^[\u4e00-\u9fa5]{2,6}$")
RE_NUM_ONLY = re.compile(r"^\s*(\d{1,6}(?:[.,]\d{1,2})?)\s*$")   # 老模型会把 ￥ 认丢，只剩数字

_AMOUNT_WORDS = ("发票金额", "价税合计", "合计", "实付", "票价", "支付")
_CAT_BY_WORD = [
    ("rail", ("铁路", "客票", "高铁", "动车", "二等座", "12306", "火车站", "机票",
              "航班", "登机牌", "国航", "东航", "南航", "川航", "海航", "携程",
              "去哪儿", "飞猪", "航空")),
    ("hotel", ("住宿", "酒店", "宾馆", "民宿", "公寓", "间夜", "房费", "如家", "汉庭",
               "锦江", "亚朵", "全季", "维也纳", "格林豪泰", "民宿", "客栈")),
    ("car", ("滴滴", "网约车", "出租车", "顺风车", "打车", "高德", "曹操", "首汽",
             "里程", "加油", "中石化", "中石油", "壳牌", "高速", "ETC", "停车",
             "过路费", "汽车")),
    ("exp", ("快递", "顺丰", "中通", "圆通", "韵达", "申通", "京东物流", "中国邮政", "EMS")),
    ("ent", ("招待", "宴请", "KTV", "餐饮", "饭店", "餐厅", "酒楼", "火锅", "烧烤",
             "美团", "饿了么", "外卖", "美食", "餐费", "咖啡", "星巴克", "麦当劳", "肯德基")),
    ("mat", ("材料", "五金", "耗材", "标准件", "轴承", "电缆", "工具")),
]


def _guess_cat(text: str, default: str = "other") -> tuple[str, bool]:
    """(类别, 是否真的认出来了)。没认出来就等于给了个默认值，界面要标色提醒。"""
    for cat, words in _CAT_BY_WORD:
        if any(w in text for w in words):
            return cat, True
    return default, False


def _f(raw: str) -> float:
    s = str(raw or "").strip().replace("，", "").replace(" ", "")
    # 千分位：1,100.00 / 1,100 → 去掉逗号；其余把逗号当小数点（少见）
    if re.match(r"^\d{1,3}(?:,\d{3})+(?:\.\d+)?$", s):
        s = s.replace(",", "")
    else:
        s = s.replace(",", ".")
    try:
        return round(float(s), 2)
    except Exception:
        return 0.0


def _iso(y, m, d) -> str:
    return f"{int(y):04d}-{int(m):02d}-{int(d):02d}"


# ------------------------------------------------------------------ layouts
def _layout_rail12306(lines: list[dict]) -> list[dict]:
    """Cards are delimited by 订单号 lines; 乘车日期 applies to the next card(s)."""
    idx = [i for i, ln in enumerate(lines) if RE_ORDER.search(ln["t"])]
    items = []
    last_date = ""
    for n, start in enumerate(idx):
        end = idx[n + 1] if n + 1 < len(idx) else len(lines)
        card = lines[start:end]
        blob = " ".join(c["t"] for c in card)

        order = RE_ORDER.search(lines[start]["t"]).group(1)
        psgr = RE_PSGR.search(blob)
        train = RE_TRAIN.search(blob)
        money = RE_MONEY.search(blob)

        date = ""
        for j in range(start, max(-1, start - 14), -1):
            m = RE_RIDE_DATE.search(lines[j]["t"])
            if m:
                date = _iso(*m.groups())
                break
        if not date:
            m = RE_ISO_DATE.search(blob)
            if m:
                date = _iso(*m.groups())
        if not date:
            date = last_date or _today()
        last_date = date

        # stations sit on the same text row as the seat number (二等座 16车 11D号)
        seat = next((c for c in card if RE_SEAT.search(c["t"])), None)
        frm = to = ""
        if seat:
            same_row = [c for c in card if abs(c["y"] - seat["y"]) <= 34]
            names = [c["t"] for c in same_row
                     if RE_STATION.match(c["t"]) and c is not seat]
            names.sort(key=lambda t: 0)
            if names:
                frm, to = names[0], (names[-1] if len(names) > 1 else "")

        memo = " ".join(x for x in [
            train.group(1) if train else "",
            f"{frm}→{to}" if frm and to else frm,
            f"· {psgr.group(1)}" if psgr else "",
        ] if x) or "铁路客票"

        amount = _f(money.group(1)) if money else 0.0
        if amount <= 0:
            # 老版 OCR 会把 ￥ 认成"夫"或直接丢掉，退一步找纯数字行
            for c in card:
                mm = RE_NUM_ONLY.match(c["t"])
                if mm:
                    val = _f(mm.group(1))
                    if 0 < val < 100000:
                        amount = val
                        break
        if amount <= 0:                      # 被底部按钮挡住的半张卡片
            continue
        items.append({
            "date": date,
            "cat": "rail",
            "amount": amount,
            "count": 1,
            "memo": memo,
            "dedupe": f"{order}|{psgr.group(1) if psgr else ''}|{train.group(1) if train else ''}",
        })
    return items


def _layout_didi_invoice(lines: list[dict]) -> list[dict]:
    blob = " ".join(ln["t"] for ln in lines)
    amount, date = 0.0, ""
    for i, ln in enumerate(lines):
        if "发票金额" in ln["t"]:
            m = RE_MONEY.search(ln["t"])
            if not m:
                for nxt in lines[i + 1:i + 4]:
                    m = RE_MONEY.search(nxt["t"])
                    if m:
                        break
            if not m:
                for prv in lines[max(0, i - 4):i]:
                    m = RE_MONEY.search(prv["t"])
                    if m:
                        break
            if m:
                amount = _f(m.group(1))
    m = re.search(r"申请时间[\s\S]{0,30}?(20\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})", blob)
    if not m:
        m = re.search(r"(20\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})", blob)
    if m:
        date = _iso(*m.groups())
    if not amount:
        for ln in lines:
            mm = RE_MONEY.search(ln["t"])
            if mm:
                amount = _f(mm.group(1))
                break
    memo = "滴滴 客运服务费"
    if "行程" in blob:
        memo = "滴滴 企业版行程"
    return [{"date": date or _today(), "cat": "car", "amount": amount, "count": 1,
             "memo": memo, "dedupe": f"DIDI|{date or _today()}|{_dedupe_sig(blob, lines)}|{amount:.2f}"}]


def _layout_didi_hitch(lines: list[dict]) -> list[dict]:
    """Whole trip table = one entry (operator's call: 统一算, 不按行拆)."""
    blob = " ".join(ln["t"] for ln in lines)
    total, n_trip, date = 0.0, 0, _today()
    m = re.search(r"合计\s*(\d{1,6}(?:[.,]\d{1,2})?)\s*元", blob)
    if m:
        total = _f(m.group(1))
    m = re.search(r"共\s*(\d+)\s*笔行程", blob)
    if m:
        n_trip = int(m.group(1))
    span = ""
    m = re.search(r"起止日期[:：]?\s*(20\d{2})-(\d{1,2})-(\d{1,2})\s*至\s*(20\d{2})-(\d{1,2})-(\d{1,2})", blob)
    if m:
        date = _iso(m.group(1), m.group(2), m.group(3))
        span = f"{int(m.group(2)):02d}-{int(m.group(3)):02d}~{int(m.group(5)):02d}-{int(m.group(6)):02d}"
    if not total:
        for ln in lines:
            mm = RE_MONEY.search(ln["t"])
            if mm:
                total = _f(mm.group(1))
    memo = f"顺风车 {n_trip} 笔 {span}".strip()
    return [{"date": date, "cat": "car", "amount": total, "count": 1,
             "memo": memo or "顺风车", "dedupe": f"HITCH|{date}|{_dedupe_sig(blob, lines)}|{total:.2f}"}]


def _layout_rail_pdf(lines: list[dict]) -> list[dict]:
    """铁路电子客票 PDF：票价 + 乘车日期 + 车次 + 起止站。

    这类是"票据即凭证"，必须记账；和增值税发票不是一回事。
    """
    blob = " ".join(ln["t"] for ln in lines)
    total = 0.0
    for pat in (r"票价[:：]?\s*[¥￥]\s*(\d{1,6}\.\d{2})", r"[¥￥]\s*(\d{1,6}\.\d{2})"):
        m = re.search(pat, blob)
        if m:
            total = _f(m.group(1))
            break
    date = ""
    # 优先取「乘车日期 2026年11月08日 17:04开」这种带时刻的，别拿开票日期
    m = re.search(r"(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日[^\n]{0,8}\d{1,2}[:：]\d{2}", blob)
    if not m:
        m = re.search(r"乘车日期[:：]?\s*(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日", blob)
    if not m:
        m = re.search(r"(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日", blob)
    if m:
        date = _iso(*m.groups())
    train = RE_TRAIN.search(blob)
    stations = re.findall(r"([\u4e00-\u9fa5]{2,6})\s*站", blob)
    route = ""
    if len(stations) >= 2:
        route = f"{stations[0]}→{stations[1]}"
    memo = " ".join(x for x in [train.group(1) if train else "", route] if x) or "铁路客票"
    m = re.search(r"电子客票号[:：]?\s*(\d{10,30})", blob)
    ticket_no = m.group(1) if m else ""
    return [{"date": date or _today(), "cat": "rail", "cat_auto": True,
             "amount": total, "count": 1, "memo": memo,
             "dedupe": f"RAIL|{ticket_no}" if ticket_no else f"RAIL|{date}|{_dedupe_sig(blob, lines)}|{total:.2f}"}]


def _layout_vat(lines: list[dict]) -> list[dict]:
    """电子发票（普票/专票）：价税合计（小写）¥110.00 这种。

    重点是别把 20 位发票号码当成金额——必须带小数点、且不超过 6 位整数。
    """
    blob = " ".join(ln["t"] for ln in lines)
    total = 0.0
    m = re.search(r"[（(]\s*小写\s*[）)]\s*[¥￥]?\s*([\d,]{1,12}\.\d{2})", blob)
    if not m:
        m = re.search(r"价税合计[^\n]{0,40}?[¥￥]\s*([\d,]{1,12}\.\d{2})", blob)
    if m:
        total = _f(m.group(1).replace(",", ""))
    if not total:
        cands = [_f(x) for x in re.findall(r"[¥￥]\s*(\d{1,6}\.\d{2})", blob)]
        cands = [c for c in cands if 0 < c < 1_000_000]
        total = max(cands) if cands else 0.0
    if total >= 1_000_000:            # 明显是串行号，不是钱
        total = 0.0
    date = _today()
    m = RE_ISO_DATE.search(blob)
    if m:
        date = _iso(*m.groups())
    cat, cat_auto = _guess_cat(blob, "other")
    inv = ""
    m = re.search(r"发票号码[:：]?\s*(\d{15,22})", blob)
    if m:
        inv = m.group(1)
    seller = ""
    m = re.search(r"销售方信息[\s\S]{0,40}?名称[:：]\s*(\S{2,30})", blob)
    if m:
        seller = m.group(1)
    return [{"date": date, "cat": cat, "cat_auto": cat_auto, "amount": total, "count": 1,
             "memo": (seller or "电子发票")[:28],
             "dedupe": f"INV|{inv}" if inv else f"VAT|{date}|{_dedupe_sig(blob, lines)}|{total:.2f}"}]


def _layout_pay(lines: list[dict]) -> list[dict]:
    """支付宝 / 微信「账单详情」：大号负数金额 + 支付成功 + 交易单号。

    实测样本：
        -12.00 / 扫二维码付款-给示例用户 / 转账时间 2026年12月01日18:15:42 / 转账单号 1000…0001
        -21.00 / 美团 / 支付时间 2026年11月29日14:18:30 / 交易单号 4500…0002
    """
    blob = " ".join(ln["t"] for ln in lines)

    amt, amt_idx = None, None
    for i, ln in enumerate(lines):                 # 大号负数排在最前，取第一个
        m = RE_MINUS.search(ln["t"])
        if m:
            amt, amt_idx = _f(m.group(1)), i
            break
    if amt is None:
        for ln in lines:
            m = RE_MONEY.search(ln["t"])
            if m:
                amt = _f(m.group(1))
                break

    merchant = ""
    if amt_idx is not None and amt_idx + 1 < len(lines):
        merchant = lines[amt_idx + 1]["t"].strip()
    for junk in ("扫二维码付款-给", "扫二维码付款", "转账给", "付款给"):
        if merchant.startswith(junk):
            merchant = merchant[len(junk):]
    if not merchant:
        for ln in lines:
            if "商品" in ln["t"] and len(ln["t"]) > 6:
                merchant = ln["t"].split("商品")[-1].strip(" :：")
                break

    date = ""
    m = RE_CN_DATE.search(blob)
    if m:
        date = _iso(*m.groups())
    if not date:
        m = RE_ISO_DATE.search(blob)
        if m:
            date = _iso(*m.groups())

    trade = ""
    LABEL = re.compile(r"(?:交易单号|转账单号|商户单号|流水号)")
    for i, ln in enumerate(lines):
        if not LABEL.search(ln["t"]):
            continue
        digits, y0 = "", ln["y"]
        m = re.search(r"(\d{6,34})", ln["t"])
        if m:
            digits = m.group(1)
        else:                                       # 标签和号码同一行但被切成两块
            for ln2 in lines:
                if ln2 is ln or abs(ln2["y"] - ln["y"]) > 45:
                    continue
                t2 = ln2["t"].strip()
                if ln2["x"] > ln["x"] and re.fullmatch(r"\d{4,34}", t2):
                    digits, y0 = t2, ln2["y"]
                    break
        if digits:                                  # 长单号会折行，接着往下拼
            for ln3 in lines:
                if not (0 < ln3["y"] - y0 < 100):
                    continue
                t3 = ln3["t"].strip()
                if re.fullmatch(r"\d{1,6}", t3):
                    digits += t3
                    y0 = ln3["y"]
                    if len(digits) >= 30:
                        break
            trade = digits
            break

    cat, cat_auto = _guess_cat(merchant + " " + blob, "other")
    return [{
        "date": date or _today(),
        "cat": cat,
        "cat_auto": cat_auto,
        "amount": amt or 0.0,
        "count": 1,
        "memo": (merchant or "支付")[:24],
        "dedupe": f"PAY|{trade}" if len(trade) >= 10 else f"PAY|{date}|{_dedupe_sig(blob, lines)}|{amt:.2f}",
    }]


# ------------------------------------------------------------------ dispatch
def _detect(lines: list[dict]) -> str:
    blob = " ".join(ln["t"] for ln in lines)
    if "顺风车" in blob and ("行程单" in blob or "里程" in blob):
        return "didi_hitch"
    if "发票详情" in blob or "发票金额" in blob:
        return "didi_invoice"
    if "乘车人" in blob or ("12306" in blob) or ("已开发票" in blob and "票价" in blob):
        return "rail12306"
    if ("交易详情" in blob or "账单详情" in blob or "支付成功" in blob
            or "交易单号" in blob or "转账单号" in blob):
        return "pay"
    if "铁路电子客票" in blob or "电子客票" in blob:
        return "railpdf"                      # 票据本身就是凭证，要记账
    if "价税合计" in blob:
        return "vat"
    return "unknown"


LAYOUT_NAMES = {
    "rail12306": "铁路12306 已开发票",
    "railpdf": "铁路电子客票 PDF",
    "didi_invoice": "滴滴 发票详情",
    "didi_hitch": "滴滴顺风车 行程单",
    "pay": "支付宝/微信 账单详情",
    "vat": "电子发票",
    "invoice": "发票（仅存档）",
    "unknown": "未识别版式",
}


def _today() -> str:
    import datetime
    return datetime.date.today().isoformat()


def _dedupe_sig(blob: str, lines: list[dict]) -> str:
    """Fallback duplicate key for payments without a transaction number.

    Prefer the transaction time (including seconds). If OCR cannot find a
    time, use a short content hash so two different screenshots with the same
    amount are never treated as the same payment.
    """
    key_re = re.compile(r"(?:支付|付款|交易|创建|下单|乘车|出发|行程|开票|受理|申请|完成|退款)时间|时间[:：]")
    texts = [str(ln.get("t") or "") for ln in (lines or [])]
    for i, text in enumerate(texts):
        if not key_re.search(text):
            continue
        for candidate in (text, texts[i + 1] if i + 1 < len(texts) else "",
                          texts[i - 1] if i > 0 else ""):
            m = RE_TIME.search(candidate)
            if m:
                return m.group(1)
    m = RE_TIME.search(blob)
    if m:
        return m.group(1)
    return "h" + hashlib.sha1(blob.encode("utf-8", "ignore")).hexdigest()[:10]


def _placeholder(note: str) -> dict:
    """识别不出来也要给一行，用户直接填金额和类别即可。"""
    return {"date": _today(), "cat": "other", "amount": 0.0, "count": 1,
            "memo": note, "dedupe": "", "manual": True}


def recognize(path: pathlib.Path) -> dict:
    """-> {layout, layout_name, items[], note}"""
    kind, lines = extract(path)
    if not lines:
        return {"layout": "unknown", "layout_name": "无可读文本",
                "items": [_placeholder("没读到文字，请手填金额")],
                "note": "图片太糊或是扫描件，已给一行空记录，填金额和类别即可。",
                "kind": kind}

    layout = _detect(lines)
    fn = {
        "rail12306": _layout_rail12306,
        "railpdf": _layout_rail_pdf,
        "didi_invoice": _layout_didi_invoice,
        "didi_hitch": _layout_didi_hitch,
        "pay": _layout_pay,
        "vat": _layout_vat,
    }.get(layout)
    items = fn(lines) if fn else []
    for it in items:
        if not it.get("date"):
            it["date"] = _today()
        it.setdefault("cat_auto", True)

    note = ""
    if layout == "unknown":
        money = []
        for ln in lines:
            money += [(_f(x), ln["t"]) for x in RE_MONEY.findall(ln["t"])]
            money += [(_f(x), ln["t"]) for x in RE_MINUS.findall(ln["t"])]
        if money:
            amt = money[0][0]          # 取第一个带 ¥ 的金额，不再取票面最大值
            cat, cat_auto = _guess_cat(" ".join(l["t"] for l in lines), "other")
            items = [{"date": _today(), "cat": cat, "cat_auto": cat_auto,
                      "amount": amt, "count": 1, "memo": "待核对（只取了票面最大金额）",
                      "dedupe": "", "manual": True}]
            note = "未匹配到已知版式，只取了票面最大金额，请核对。"
        else:
            items = [_placeholder("未识别，请手填金额")]
            note = "未匹配到已知版式，也没找到金额，已给一行空记录。"

    if not items:                                  # 版式认出来了但一笔都没抽到
        items = [_placeholder("未抽到明细，请手填金额")]
        note = note or "识别到版式但没抽到金额，已给一行空记录。"

    return {"layout": layout, "layout_name": LAYOUT_NAMES.get(layout, layout),
            "items": items, "note": note, "kind": kind}
