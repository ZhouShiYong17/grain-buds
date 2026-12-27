"""PDF access: encryption handling (in-memory only), text-layer words, OCR fallback."""
from __future__ import annotations

import logging
from collections.abc import Callable

import numpy as np
import pymupdf

from app.importing import ocr
from app.importing.layout import Line, Word, group_lines

log = logging.getLogger("fm.pdf")
MAX_PAGES = 300
OCR_DPI = 220


class PasswordRequired(Exception):
    pass


class WrongPassword(Exception):
    pass


class PdfError(Exception):
    pass


def is_encrypted(data: bytes) -> bool:
    try:
        with pymupdf.open(stream=data, filetype="pdf") as doc:
            return bool(doc.needs_pass)
    except Exception:
        return False


def open_pdf(data: bytes, password: str | None = None) -> pymupdf.Document:
    """Open a PDF from memory. Passwords are never logged or persisted; decryption happens in RAM."""
    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except Exception as exc:
        raise PdfError("the PDF is malformed or unreadable") from exc
    if doc.needs_pass:
        if not password:
            doc.close()
            raise PasswordRequired()
        if not doc.authenticate(password):
            doc.close()
            raise WrongPassword()
    if doc.page_count == 0:
        doc.close()
        raise PdfError("the PDF has no pages")
    if doc.page_count > MAX_PAGES:
        doc.close()
        raise PdfError(f"the PDF has more than {MAX_PAGES} pages")
    return doc


def _sideways(w) -> bool:
    """Text printed down the margin (a bank's legal name, a form code) reads as a tall, narrow word. It never
    belongs to the transaction table, but would otherwise join whichever row it crosses ("29.20 Corporation")."""
    x0, y0, x1, y1, text = w[:5]
    return len(text) >= 4 and (y1 - y0) > 2 * (x1 - x0)


def _off_axis_lines(tp: pymupdf.TextPage) -> set[tuple[int, int]]:
    """(block, line) numbers of text running in a different direction from most of the page. DBS prints its
    registration numbers down the left margin as one rotated line whose words are short ("No.", "Reg", "DBS",
    "/"), too short for `_sideways` to judge, yet they join the row they cross and hide its date. Comparing with
    the page's dominant direction, not with horizontal, keeps a page that is rotated as a whole readable."""
    lines, weight = [], {}
    for b in tp.extractDICT()["blocks"]:
        for n, ln in enumerate(b.get("lines", [])):
            d = (round(ln["dir"][0], 1), round(ln["dir"][1], 1))
            chars = sum(len(s["text"].strip()) for s in ln["spans"])
            lines.append(((b["number"], n), d))
            weight[d] = weight.get(d, 0) + chars
    if len(weight) < 2:
        return set()
    main = max(weight, key=weight.get)
    return {key for key, d in lines if d[0] * main[0] + d[1] * main[1] < 0.9}


def page_words(page: pymupdf.Page) -> list[Word]:
    tp = page.get_textpage(flags=pymupdf.TEXTFLAGS_WORDS)
    off_axis = _off_axis_lines(tp)
    return [Word(w[0], w[1], w[2], w[3], w[4]) for w in page.get_text("words", textpage=tp)
            if not _sideways(w) and (w[5], w[6]) not in off_axis]


def extract_lines(doc: pymupdf.Document, allow_ocr: bool = True,
                  progress: Callable[[str], None] | None = None) -> tuple[list[list[Line]], list[dict], str]:
    """Return lines per page, per-page info and the overall extraction method (text|ocr|mixed)."""
    pages: list[list[Line]] = []
    info: list[dict] = []
    methods = set()
    for i, page in enumerate(doc):
        words = page_words(page)
        has_text = len([w for w in words if any(ch.isalnum() for ch in w.text)]) >= 8
        conf = None
        if has_text:
            methods.add("text")
            lines = group_lines(words, i + 1)
        elif allow_ocr and ocr.available():
            if progress:
                progress(f"OCR page {i + 1} of {doc.page_count}")
            pix = page.get_pixmap(dpi=OCR_DPI)
            img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
            if pix.n == 4:
                img = img[:, :, :3]
            owords, conf = ocr.recognize(np.ascontiguousarray(img))
            # scale OCR pixel coordinates back to PDF points so geometry matches text PDFs
            scale = 72.0 / OCR_DPI
            for w in owords:
                w.x0, w.y0, w.x1, w.y1 = w.x0 * scale, w.y0 * scale, w.x1 * scale, w.y1 * scale
            lines = group_lines(owords, i + 1)
            methods.add("ocr")
        else:
            lines = []
        pages.append(lines)
        info.append({"page": i + 1, "has_text_layer": has_text, "ocr_used": not has_text and bool(lines),
                     "ocr_confidence": conf, "width": page.rect.width, "height": page.rect.height})
    method = "mixed" if len(methods) > 1 else (methods.pop() if methods else "none")
    return pages, info, method


def image_lines(data: bytes) -> tuple[list[list[Line]], list[dict], str]:
    img = ocr.load_image(data)
    words, conf = ocr.recognize(img)
    # normalise pixel geometry to a 612pt-wide page so column tolerances match PDFs
    if words:
        width = max(w.x1 for w in words) or 1.0
        scale = 612.0 / max(width, 1.0)
        for w in words:
            w.x0, w.y0, w.x1, w.y1 = w.x0 * scale, w.y0 * scale, w.x1 * scale, w.y1 * scale
    lines = group_lines(words, 1)
    return [lines], [{"page": 1, "has_text_layer": False, "ocr_used": True, "ocr_confidence": conf,
                      "width": float(img.shape[1]), "height": float(img.shape[0])}], "ocr"
