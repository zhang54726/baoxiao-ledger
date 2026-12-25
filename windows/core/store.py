"""Per-project SQLite ledger plus the money rules."""
from __future__ import annotations

import datetime
import json
import pathlib
import sqlite3

HOTEL_CAP = 200.0
FULL_DAY = 100.0
DEPART_TIERS = ((600, 100.0), (840, 80.0), (1440, 40.0))
RETURN_TIERS = ((600, 20.0), (840, 60.0), (1440, 100.0))

CATS = [
    ("rail", "城际交通费"), ("hotel", "住宿费"), ("meal", "误餐费"), ("car", "汽车费用"),
    ("ent", "招待费"), ("mat", "项目材料"), ("exp", "快递费"), ("other", "其他费用"),
]
CAT_NAME = dict(CATS)

SCHEMA = """
CREATE TABLE IF NOT EXISTS trip(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT, dep_date TEXT, dep_time TEXT, arr_date TEXT, arr_time TEXT,
  from_where TEXT, to_where TEXT, meal_override REAL, sort INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS files(
  sha TEXT PRIMARY KEY, name TEXT, ext TEXT, orig TEXT, thumb TEXT, label TEXT,
  w INTEGER, h INTEGER, size INTEGER, created TEXT, kind TEXT DEFAULT 'shot'
);
CREATE TABLE IF NOT EXISTS items(
  id INTEGER PRIMARY KEY AUTOINCREMENT, trip_id INTEGER DEFAULT 1,
  date TEXT, cat TEXT, name TEXT, amount REAL, amount_ocr REAL,
  count INTEGER DEFAULT 1, memo TEXT, sha TEXT, shas TEXT, dedupe TEXT, created TEXT,
  kind TEXT DEFAULT 'shot'
);
"""


def _now() -> str:
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _minute(hhmm: str | None) -> int:
    try:
        h, m = (hhmm or "09:00").split(":")[:2]
        return int(h) * 60 + int(m)
    except Exception:
        return 540


def _tier(table, minute):
    for limit, value in table:
        if minute < limit:
            return value
    return table[-1][1]


def _days(a: str | None, b: str | None) -> int:
    try:
        d1 = datetime.date.fromisoformat(a)
        d2 = datetime.date.fromisoformat(b)
        return max(1, (d2 - d1).days + 1)
    except Exception:
        return 1


class Store:
    def __init__(self, folder: pathlib.Path):
        self.folder = pathlib.Path(folder)
        self.folder.mkdir(parents=True, exist_ok=True)
        (self.folder / "原始").mkdir(exist_ok=True)
        (self.folder / "导出").mkdir(exist_ok=True)
        self.meta_path = self.folder / "project.json"
        self.db_path = self.folder / "records.db"
        self._conn = None
        self._init()

    # ---------------------------------------------------------------- basics
    def _init(self):
        c = sqlite3.connect(self.db_path)
        c.row_factory = sqlite3.Row
        c.executescript(SCHEMA)
        cols = {r[1] for r in c.execute("PRAGMA table_info(items)").fetchall()}
        if "kind" not in cols:                       # 老库补列：截图 / 发票
            c.execute("ALTER TABLE items ADD COLUMN kind TEXT DEFAULT 'shot'")
        if "shas" not in cols:                       # 合并后保留多张截图
            c.execute("ALTER TABLE items ADD COLUMN shas TEXT")
        fcols = {r[1] for r in c.execute("PRAGMA table_info(files)").fetchall()}
        if "kind" not in fcols:
            c.execute("ALTER TABLE files ADD COLUMN kind TEXT DEFAULT 'shot'")
        if "label" not in fcols:
            c.execute("ALTER TABLE files ADD COLUMN label TEXT")
        c.commit()
        self._conn = c
        if not c.execute("SELECT 1 FROM trip LIMIT 1").fetchone():
            c.execute(
                "INSERT INTO trip(label, dep_date, dep_time, arr_date, arr_time,"
                " from_where, to_where, sort) VALUES(?,?,?,?,?,?,?,0)",
                ("行程一", "", "09:00", "", "18:00", "", ""),
            )
            c.commit()

    @property
    def conn(self) -> sqlite3.Connection:
        return self._conn

    def close(self):
        """不关的话 Windows 会一直占着 records.db，删项目删不掉。"""
        try:
            if self._conn is not None:
                self._conn.close()
        finally:
            self._conn = None

    def meta(self) -> dict:
        if self.meta_path.exists():
            return json.loads(self.meta_path.read_text(encoding="utf-8"))
        return {}

    def save_meta(self, **kw) -> dict:
        m = self.meta()
        m.update({k: v for k, v in kw.items() if v is not None})
        self.meta_path.write_text(json.dumps(m, ensure_ascii=False, indent=2), encoding="utf-8")
        return m

    # ----------------------------------------------------------------- trips
    def trips(self) -> list[dict]:
        rows = self.conn.execute("SELECT * FROM trip ORDER BY sort, id").fetchall()
        return [dict(r) for r in rows]

    def trip(self, trip_id: int | None = None) -> dict:
        rows = self.trips()
        if not rows:
            return {}
        if trip_id is None:
            return rows[0]
        for r in rows:
            if r["id"] == trip_id:
                return r
        return rows[0]

    def update_trip(self, trip_id: int, **kw) -> dict:
        allowed = {k: v for k, v in kw.items() if k in
                   ("label", "dep_date", "dep_time", "arr_date", "arr_time",
                    "from_where", "to_where", "meal_override")}
        if allowed:
            sets = ", ".join(f"{k}=?" for k in allowed)
            self.conn.execute(f"UPDATE trip SET {sets} WHERE id=?",
                              (*allowed.values(), trip_id))
            self.conn.commit()
        return self.trip(trip_id)

    # ----------------------------------------------------------------- files
    def file(self, sha: str) -> dict | None:
        r = self.conn.execute("SELECT * FROM files WHERE sha=?", (sha,)).fetchone()
        return dict(r) if r else None

    def files_in_order(self) -> list[dict]:
        """按上传先后——发票和截图不排序，就按你传的顺序贴着走。"""
        rows = self.conn.execute("SELECT * FROM files ORDER BY rowid").fetchall()
        return [dict(r) for r in rows]

    def drop_file(self, sha: str) -> bool:
        """移掉一整个文件（没入账的才允许）。"""
        if any(i.get("sha") == sha for i in self.items()):
            return False
        f = self.file(sha)
        if not f:
            return True
        for rel in (f.get("orig"), f.get("thumb")):
            if rel:
                try:
                    (self.folder / rel).unlink(missing_ok=True)
                except OSError:
                    pass
        self.conn.execute("DELETE FROM files WHERE sha=?", (sha,))
        self.conn.commit()
        return True

    def add_file(self, **kw):
        kw.setdefault("created", _now())
        kw.setdefault("kind", "shot")
        keys = ("sha", "name", "ext", "orig", "thumb", "label", "w", "h", "size", "created", "kind")
        vals = [kw.get(k) for k in keys]
        self.conn.execute(
            f"INSERT OR REPLACE INTO files({','.join(keys)}) VALUES({','.join('?' * len(keys))})",
            vals)
        self.conn.commit()

    # ----------------------------------------------------------------- items
    def items(self) -> list[dict]:
        rows = self.conn.execute(
            "SELECT * FROM items ORDER BY date, id").fetchall()
        out = []
        for r in rows:
            d = dict(r)
            raw = d.get("shas")
            if raw:
                try:
                    d["shas"] = json.loads(raw)
                except Exception:
                    d["shas"] = []
            else:
                d["shas"] = []
            out.append(d)
        return out

    def add_items(self, items: list[dict], trip_id: int = 1) -> list[int]:
        ids = []
        for it in items:
            cur = self.conn.execute(
                "INSERT INTO items(trip_id, date, cat, name, amount, amount_ocr,"
                " count, memo, sha, shas, dedupe, created, kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (trip_id, it.get("date") or self._today(), it.get("cat") or "other",
                 it.get("name") or "", float(it.get("amount") or 0),
                 it.get("amount_ocr"),
                 int(it.get("count") if it.get("count") is not None else 1),
                 it.get("memo") or "", it.get("sha") or "",
                 json.dumps(it.get("shas") or [], ensure_ascii=False),
                 it.get("dedupe") or "", _now(), it.get("kind") or "shot"))
            ids.append(cur.lastrowid)
        self.conn.commit()
        return ids

    def update_item(self, item_id: int, **kw) -> dict | None:
        allowed = {k: v for k, v in kw.items() if k in
                   ("date", "cat", "name", "amount", "count", "memo", "sha", "shas", "dedupe")}
        if "shas" in allowed:
            allowed["shas"] = json.dumps(allowed["shas"] or [], ensure_ascii=False)
        if allowed:
            sets = ", ".join(f"{k}=?" for k in allowed)
            self.conn.execute(f"UPDATE items SET {sets} WHERE id=?", (*allowed.values(), item_id))
            self.conn.commit()
        r = self.conn.execute("SELECT * FROM items WHERE id=?", (item_id,)).fetchone()
        return dict(r) if r else None

    def delete_item(self, item_id: int):
        self.conn.execute("DELETE FROM items WHERE id=?", (item_id,))
        self.conn.commit()

    def merge_items(self, ids: list[int]) -> dict | None:
        """把选中的几笔并成一笔：金额相加、张数相加、说明拼接，留最早那条。"""
        ids = [int(i) for i in ids]
        if len(ids) < 2:
            return None
        rows = [dict(r) for r in self.conn.execute(
            f"SELECT * FROM items WHERE id IN ({','.join('?' * len(ids))}) ORDER BY id", ids)]
        if len(rows) < 2:
            return None
        keep, rest = rows[0], rows[1:]
        amount = round(sum(float(r["amount"] or 0) for r in rows), 2)
        count = sum(int(r["count"] or 0) for r in rows)
        memos = []
        for r in rows:
            m = (r.get("memo") or "").strip()
            if m and m not in memos:
                memos.append(m)
        memo = " / ".join(memos)[:80]
        shas = []
        for r in rows:
            try:
                extra = json.loads(r.get("shas") or "[]")
            except Exception:
                extra = []
            for s in [r.get("sha")] + extra:
                if s and s not in shas:
                    shas.append(s)
        self.conn.execute(
            "UPDATE items SET amount=?, count=?, memo=?, amount_ocr=?, dedupe='',"
            " sha=?, shas=? WHERE id=?",
            (amount, count, memo, amount, shas[0] if shas else "",
             json.dumps(shas, ensure_ascii=False), keep["id"]))
        for r in rest:
            self.conn.execute("DELETE FROM items WHERE id=?", (r["id"],))
        self.conn.commit()
        row = self.conn.execute("SELECT * FROM items WHERE id=?", (keep["id"],)).fetchone()
        return dict(row) if row else None

    def clear_items(self):
        self.conn.execute("DELETE FROM items")
        self.conn.commit()

    # ----------------------------------------------------------------- rules
    @staticmethod
    def _today() -> str:
        return datetime.date.today().isoformat()

    def trip_days(self, trip: dict | None = None) -> int:
        t = trip or self.trip()
        return _days(t.get("dep_date"), t.get("arr_date"))

    def meal(self, trip: dict | None = None) -> dict:
        t = trip or self.trip()
        if t.get("meal_override") not in (None, ""):
            try:
                return {"amount": round(float(t["meal_override"]), 2), "auto": False,
                        "days": self.trip_days(t), "depart": None, "return": None}
            except ValueError:
                pass
        days = self.trip_days(t)
        dep = _tier(DEPART_TIERS, _minute(t.get("dep_time")))
        ret = _tier(RETURN_TIERS, _minute(t.get("arr_time")))
        amount = max(dep, ret) if days <= 1 else dep + (days - 2) * FULL_DAY + ret
        return {"amount": round(amount, 2), "auto": True, "days": days,
                "depart": dep, "return": ret}

    def hotel_days(self) -> list[dict]:
        """Same-day hotel entries merge into one day, then cap at 200/night."""
        buckets: dict[str, list[dict]] = {}
        for it in self.items():
            if it["cat"] == "hotel":
                buckets.setdefault(it["date"], []).append(it)
        out = []
        for date in sorted(buckets):
            rows = buckets[date]
            raw = round(sum(float(r["amount"] or 0) for r in rows), 2)
            out.append({
                "date": date,
                "raw": raw,
                "capped": round(min(raw, HOTEL_CAP), 2),
                "count": sum(int(r["count"] or 0) for r in rows),
                "n": len(rows),
                "items": [r["id"] for r in rows],
            })
        return out

    def summary(self) -> dict:
        trip = self.trip()
        meal = self.meal(trip)
        data = {k: {"name": n, "amount": 0.0, "count": 0, "n": 0} for k, n in CATS}
        for it in self.items():
            cat = it["cat"] if it["cat"] in data else "other"
            amount = float(it["amount"] or 0)
            if cat == "hotel":
                continue  # handled per-day below
            data[cat]["amount"] += amount
            data[cat]["count"] += int(it["count"] or 0)
            data[cat]["n"] += 1
        days = self.hotel_days()
        data["hotel"]["amount"] = round(sum(d["capped"] for d in days), 2)
        data["hotel"]["count"] = sum(d["count"] for d in days)
        data["hotel"]["n"] = len(days)
        data["meal"]["amount"] = meal["amount"]
        data["meal"]["count"] = 0
        data["meal"]["n"] = 1
        total = round(sum(v["amount"] for v in data.values()), 2)
        all_items = self.items()
        rows = (len([i for i in all_items if i["cat"] != "hotel"])
                + len(days) + (1 if meal["amount"] else 0))
        return {
            "cats": data,
            "total": total,
            "count": sum(v["count"] for v in data.values()),
            "items": len(all_items) + (1 if meal["amount"] else 0),
            "rows": rows,
            "meal": meal,
            "hotel_days": days,
            "days": self.trip_days(trip),
        }

    def as_payload(self) -> dict:
        trip = self.trip()
        rows = []
        for it in self.items():
            f = self.file(it["sha"]) if it["sha"] else None
            rows.append({**it, "thumb": (f or {}).get("thumb"),
                         "ext": (f or {}).get("ext"), "name_file": (f or {}).get("name")})
        files = self.files_in_order()
        return {
            "meta": self.meta(),
            "trip": trip,
            "trips": self.trips(),
            "items": rows,
            "summary": self.summary(),
            "folder": str(self.folder),
            "file_count": len(files),
            "invoice_count": sum(1 for f in files if f.get("kind") == "invoice"),
            "files": [{"sha": f.get("sha"), "name": f.get("name"),
                       "label": f.get("label") or "", "kind": f.get("kind") or "shot",
                       "thumb": f.get("thumb"), "ext": f.get("ext")}
                      for f in files],
        }
