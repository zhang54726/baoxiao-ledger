"""Image helpers: hashing, compression, thumbnails."""
from __future__ import annotations

import hashlib
import pathlib

from PIL import Image

try:                                   # iPhone 直接传 HEIC 也能读
    from pillow_heif import register_heif_opener
    register_heif_opener()
except Exception:
    pass

MAX_EDGE = 1800
QUALITY = 92


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def image_size(path: pathlib.Path) -> tuple[int, int]:
    try:
        with Image.open(path) as im:
            return im.size
    except Exception:
        return (0, 0)


def make_thumb(src: pathlib.Path, dst: pathlib.Path,
               max_edge: int = MAX_EDGE, quality: int = QUALITY) -> tuple[int, int]:
    """Long side -> max_edge, keep aspect. Screenshots stay legible at q92."""
    with Image.open(src) as im:
        im = im.convert("RGB")
        w, h = im.size
        scale = min(1.0, max_edge / max(w, h))
        if scale < 1.0:
            im = im.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.LANCZOS)
        dst.parent.mkdir(parents=True, exist_ok=True)
        im.save(dst, "JPEG", quality=quality, optimize=True, progressive=True)
        return im.size


A5_DPI = 200                                   # A5 = 148×210mm
A5_W = round(148 / 25.4 * A5_DPI)              # 1165 px
A5_H = round(210 / 25.4 * A5_DPI)              # 1654 px


def _pdf_pages(path: pathlib.Path, margin: int = 40) -> list:
    """把 PDF 每一页渲染成 A5 画布（白底、等比居中）。"""
    import pypdfium2 as pdfium
    out = []
    pdf = pdfium.PdfDocument(str(path))
    try:
        for i in range(len(pdf)):
            page = pdf[i]
            try:
                w, h = page.get_size()
                if not w or not h:
                    continue
                landscape = w > h
                W, H = (A5_H, A5_W) if landscape else (A5_W, A5_H)
                # pypdfium2 的 scale 是相对 72dpi 的倍数：输出像素 = 点 × scale
                scale = min((W - margin * 2) / w, (H - margin * 2) / h)
                img = page.render(scale=scale).to_pil().convert("RGB")
                canvas = Image.new("RGB", (W, H), "white")
                canvas.paste(img, ((W - img.width) // 2, (H - img.height) // 2))
                out.append(canvas)
            finally:
                page.close()
    finally:
        pdf.close()
    return out


def make_a5_pdf(paths: list, out_path: pathlib.Path, margin: int = 40) -> int:
    """把一堆票据（图片或 PDF）排成 A5 竖版 PDF；PDF 每一页单独一页。"""
    pages = []
    for p in paths:
        p = pathlib.Path(p)
        if not p.exists():
            continue
        if p.suffix.lower() == ".pdf":
            try:
                pages.extend(_pdf_pages(p, margin))
            except Exception:
                continue
            continue
        try:
            with Image.open(p) as im:
                im = im.convert("RGB")
                landscape = im.width > im.height
                W, H = (A5_H, A5_W) if landscape else (A5_W, A5_H)
                canvas = Image.new("RGB", (W, H), "white")
                box_w, box_h = W - margin * 2, H - margin * 2
                scale = min(box_w / im.width, box_h / im.height)
                new = im.resize((max(1, round(im.width * scale)),
                                 max(1, round(im.height * scale))), Image.LANCZOS)
                canvas.paste(new, ((W - new.width) // 2, (H - new.height) // 2))
                pages.append(canvas)
        except Exception:
            continue
    if not pages:
        return 0
    out_path.parent.mkdir(parents=True, exist_ok=True)
    pages[0].save(out_path, "PDF", resolution=A5_DPI, save_all=True,
                  append_images=pages[1:], quality=88)
    return len(pages)
