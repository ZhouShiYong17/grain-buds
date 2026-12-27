"""Windows DPAPI (CryptProtectData) via ctypes — protects key material with the
current Windows user's credentials. No third-party dependency.

On non-Windows platforms (development only) a clearly-labelled fallback stores
keys with restrictive permissions; `is_os_protected()` reports False so the UI
never claims OS protection that does not exist.
"""
from __future__ import annotations

import ctypes
import sys

_IS_WINDOWS = sys.platform == "win32"
CRYPTPROTECT_UI_FORBIDDEN = 0x01


def is_os_protected() -> bool:
    return _IS_WINDOWS


if _IS_WINDOWS:
    from ctypes import wintypes

    class _DATA_BLOB(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    _crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _crypt32.CryptProtectData.argtypes = [
        ctypes.POINTER(_DATA_BLOB), wintypes.LPCWSTR, ctypes.POINTER(_DATA_BLOB),
        ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(_DATA_BLOB),
    ]
    _crypt32.CryptProtectData.restype = wintypes.BOOL
    _crypt32.CryptUnprotectData.argtypes = [
        ctypes.POINTER(_DATA_BLOB), ctypes.POINTER(wintypes.LPWSTR), ctypes.POINTER(_DATA_BLOB),
        ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(_DATA_BLOB),
    ]
    _crypt32.CryptUnprotectData.restype = wintypes.BOOL
    _kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    _kernel32.LocalFree.restype = ctypes.c_void_p

    def _blob(data: bytes) -> tuple[_DATA_BLOB, ctypes.Array]:
        buf = ctypes.create_string_buffer(data, len(data))
        return _DATA_BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), buf

    def protect(data: bytes, entropy: bytes = b"") -> bytes:
        in_blob, _b1 = _blob(data)
        ent_blob, _b2 = _blob(entropy)
        out = _DATA_BLOB()
        ok = _crypt32.CryptProtectData(ctypes.byref(in_blob), "FinanceManager", ctypes.byref(ent_blob),
                                       None, None, CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(out))
        if not ok:
            raise OSError(ctypes.get_last_error(), "CryptProtectData failed")
        try:
            return ctypes.string_at(out.pbData, out.cbData)
        finally:
            _kernel32.LocalFree(ctypes.cast(out.pbData, ctypes.c_void_p))

    def unprotect(data: bytes, entropy: bytes = b"") -> bytes:
        in_blob, _b1 = _blob(data)
        ent_blob, _b2 = _blob(entropy)
        out = _DATA_BLOB()
        ok = _crypt32.CryptUnprotectData(ctypes.byref(in_blob), None, ctypes.byref(ent_blob),
                                         None, None, CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(out))
        if not ok:
            raise OSError(ctypes.get_last_error(), "CryptUnprotectData failed (key belongs to another Windows user/PC?)")
        try:
            return ctypes.string_at(out.pbData, out.cbData)
        finally:
            _kernel32.LocalFree(ctypes.cast(out.pbData, ctypes.c_void_p))

else:  # pragma: no cover - development fallback only
    def protect(data: bytes, entropy: bytes = b"") -> bytes:
        return b"PLAIN:" + data

    def unprotect(data: bytes, entropy: bytes = b"") -> bytes:
        if not data.startswith(b"PLAIN:"):
            raise OSError("unsupported key format on this platform")
        return data[6:]
