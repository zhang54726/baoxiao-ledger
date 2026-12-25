"""Paths and template-map configuration.

源码运行：资源与数据都在会话目录。
打包运行（PyInstaller）：资源在 _internal/，数据放 exe 同级，方便拷走备份。
"""
from __future__ import annotations

import json
import pathlib
import re
import sys
import unicodedata

FROZEN = bool(getattr(sys, "frozen", False))
if FROZEN:
    BASE = pathlib.Path(sys.executable).resolve().parent        # 数据放这里
    RES = pathlib.Path(getattr(sys, "_MEIPASS", BASE))          # 只读资源放这里
else:
    BASE = RES = pathlib.Path(__file__).resolve().parent.parent

ROOT = BASE
DATA = BASE / "data"
PROJECTS = DATA / "projects"
STATIC = RES / "static"
TEMPLATES = RES / "template"
CONFIG = RES / "config" / "template_map.json"

_BAD = re.compile(r'[\\/:*?"<>|\r\n\t]+')


def load_map() -> dict:
    with open(CONFIG, encoding="utf-8") as fh:
        return json.load(fh)


def safe_name(text: str, fallback: str = "project") -> str:
    s = unicodedata.normalize("NFKC", (text or "").strip())
    s = _BAD.sub("_", s).strip(" .")
    return s[:60] or fallback


def project_dir(name: str) -> pathlib.Path:
    return PROJECTS / safe_name(name)


def unique_project_dir(name: str) -> pathlib.Path:
    base = safe_name(name)
    p = PROJECTS / base
    n = 2
    while p.exists():
        p = PROJECTS / f"{base}_{n}"
        n += 1
    return p


def template_path() -> pathlib.Path:
    files = sorted(TEMPLATES.glob("*.xlsx"))
    if not files:
        raise FileNotFoundError("template/*.xlsx 不存在")
    return files[0]
