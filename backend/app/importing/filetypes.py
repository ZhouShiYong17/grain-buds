"""Content-based file type validation (never trust the extension alone)."""
from __future__ import annotations

import io
import zipfile

MAX_FILE_BYTES = 50 * 1024 * 1024
ALLOWED_EXT = {".pdf", ".csv", ".txt", ".xlsx", ".xls", ".jpg", ".jpeg", ".png", ".webp"}


class FileRejected(ValueError):
    pass


def sniff(data: bytes, filename: str) -> str:
    """Return one of pdf|xlsx|xls|csv|image. Raises FileRejected."""
    name = (filename or "").lower()
    ext = name[name.rfind("."):] if "." in name else ""
    if len(data) == 0:
        raise FileRejected("the file is empty")
    if len(data) > MAX_FILE_BYTES:
        raise FileRejected("file exceeds the 50 MB limit")
    if ext and ext not in ALLOWED_EXT:
        raise FileRejected(f"unsupported file type {ext}")
    head = data[:16]
    if data[:1024].lstrip().startswith(b"%PDF-") or head.startswith(b"%PDF-"):
        return "pdf"
    if head.startswith(b"\x89PNG\r\n\x1a\n") or head.startswith(b"\xff\xd8\xff") or (head[:4] == b"RIFF" and data[8:12] == b"WEBP"):
        return "image"
    if head.startswith(b"PK\x03\x04"):
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                names = set(z.namelist())
                if "[Content_Types].xml" in names and any(n.startswith("xl/") for n in names):
                    if any(n.lower().endswith("vbaproject.bin") for n in names):
                        raise FileRejected("macro-enabled workbooks are not accepted")
                    return "xlsx"
        except zipfile.BadZipFile as exc:
            raise FileRejected("corrupted spreadsheet archive") from exc
        raise FileRejected("zip archives are not supported")
    if head.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        return "xls"
    if ext in (".exe", ".dll", ".bat", ".cmd", ".ps1", ".js", ".vbs") or head.startswith(b"MZ"):
        raise FileRejected("executable content rejected")
    # text (CSV): must decode and contain delimiters
    sample = data[:65536]
    for enc in ("utf-8-sig", "utf-16", "gb18030", "cp1252"):
        try:
            txt = sample.decode(enc)
        except UnicodeDecodeError:
            continue
        if "\x00" in txt:
            continue
        if any(d in txt for d in (",", ";", "\t", "|")) and "\n" in txt or txt.count(",") >= 2:
            return "csv"
    raise FileRejected("unrecognised file content (expected PDF, CSV, Excel or image)")


def decode_text(data: bytes) -> str:
    for enc in ("utf-8-sig", "utf-16", "gb18030", "cp1252", "latin-1"):
        try:
            t = data.decode(enc)
            if "\x00" not in t:
                return t
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")
