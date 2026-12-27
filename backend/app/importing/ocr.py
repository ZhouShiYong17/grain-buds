"""Local OCR (RapidOCR / ONNX Runtime, PP-OCR models bundled; English + Chinese). CPU only."""
from __future__ import annotations

import io
import logging
import threading

import numpy as np
from PIL import Image, ImageOps

from app.importing.layout import Word

log = logging.getLogger("fm.ocr")
_engine = None
_lock = threading.Lock()


class OCRUnavailable(RuntimeError):
    pass


def available() -> bool:
    try:
        import rapidocr_onnxruntime  # noqa: F401
        return True
    except Exception:
        return False


def _get_engine():
    global _engine
    with _lock:
        if _engine is None:
            try:
                from rapidocr_onnxruntime import RapidOCR
            except Exception as exc:  # pragma: no cover
                raise OCRUnavailable(str(exc)) from exc
            _engine = RapidOCR()
        return _engine


def load_image(data: bytes) -> np.ndarray:
    img = Image.open(io.BytesIO(data))
    img = ImageOps.exif_transpose(img)
    if img.mode not in ("RGB", "L"):
        img = img.convert("RGB")
    return np.array(img)


def _deskew(gray: np.ndarray) -> np.ndarray:
    try:
        import cv2
    except Exception:  # pragma: no cover
        return gray
    thr = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU)[1]
    ys, xs = np.where(thr > 0)
    if len(xs) < 500:
        return gray
    # minAreaRect expects (x, y) points; its angle range differs between OpenCV versions, so normalise
    # to (-45, 45] and confirm the direction with the horizontal projection profile (text rows are
    # sharpest when level).
    angle = cv2.minAreaRect(np.column_stack((xs, ys)).astype(np.float32))[-1]
    while angle > 45:
        angle -= 90
    while angle <= -45:
        angle += 90
    if abs(angle) < 0.3 or abs(angle) > 15:
        return gray
    small_w = min(1000, thr.shape[1])
    small = cv2.resize(thr, (small_w, max(1, int(thr.shape[0] * small_w / thr.shape[1]))), interpolation=cv2.INTER_AREA)

    def sharpness(a: float) -> float:
        sh, sw = small.shape[:2]
        rot = cv2.warpAffine(small, cv2.getRotationMatrix2D((sw / 2, sh / 2), a, 1.0), (sw, sh),
                             flags=cv2.INTER_NEAREST, borderValue=0)
        return float(rot.sum(axis=1, dtype=np.float64).var())

    angle = max((angle, -angle, 0.0), key=sharpness)
    if angle == 0.0:
        return gray
    h, w = gray.shape[:2]
    m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
    return cv2.warpAffine(gray, m, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)


def preprocess(img: np.ndarray) -> np.ndarray:
    try:
        import cv2
    except Exception:  # pragma: no cover
        return img
    gray = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY) if img.ndim == 3 else img
    h, w = gray.shape[:2]
    if max(h, w) < 1600:  # upscale small photos
        scale = 1600 / max(h, w)
        gray = cv2.resize(gray, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_CUBIC)
    gray = _deskew(gray)
    gray = cv2.normalize(gray, None, 0, 255, cv2.NORM_MINMAX)
    return cv2.cvtColor(gray, cv2.COLOR_GRAY2RGB)


def recognize(img: np.ndarray, try_rotations: bool = True) -> tuple[list[Word], float]:
    """Return words (text-line boxes) and mean confidence."""
    engine = _get_engine()
    prepared = preprocess(img)
    best: tuple[list[Word], float] = ([], 0.0)
    rotations = (0, 90, 270, 180) if try_rotations else (0,)
    for rot in rotations:
        im = prepared if rot == 0 else np.ascontiguousarray(np.rot90(prepared, k=rot // 90))
        result, _ = engine(im)
        words: list[Word] = []
        for box, text, score in result or []:
            xs = [p[0] for p in box]
            ys = [p[1] for p in box]
            words.append(Word(float(min(xs)), float(min(ys)), float(max(xs)), float(max(ys)), str(text), float(score)))
        mean = float(np.mean([w.conf for w in words])) if words else 0.0
        if len(words) > len(best[0]) * 1.2 or (words and mean > best[1] + 0.1 and len(words) >= len(best[0])):
            best = (words, mean)
        if len(words) >= 15 and mean >= 0.8:
            break  # good enough orientation
    return best
