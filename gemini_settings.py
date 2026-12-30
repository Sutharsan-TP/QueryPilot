"""A current-user Windows credential for optional Gemini requests."""

import ctypes
import os
import tempfile
import threading
from ctypes import wintypes

_KEY_FILE = None
_LOCK = threading.RLock()
_MAX_BLOB = 8192


class DataBlob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]


def windows_crypt(data, *, decrypt=False):
    if os.name != "nt":
        raise OSError("Windows credential protection is unavailable.")
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    protect = crypt32.CryptUnprotectData if decrypt else crypt32.CryptProtectData
    protect.argtypes = [ctypes.POINTER(DataBlob), ctypes.c_void_p, ctypes.c_void_p,
                        ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DataBlob)]
    protect.restype = wintypes.BOOL
    release = kernel32.LocalFree
    release.argtypes = [ctypes.c_void_p]
    release.restype = ctypes.c_void_p
    buffer = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    source = DataBlob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte)))
    target = DataBlob()
    if not protect(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(target)):
        raise OSError("Windows could not access the encrypted credential.")
    try:
        return ctypes.string_at(target.data, target.size)
    finally:
        release(target.data)


def configure_windows_storage(profile):
    global _KEY_FILE
    with _LOCK:
        _KEY_FILE = profile / "gemini-key.dpapi" if os.name == "nt" else None


def valid_key(key):
    return isinstance(key, str) and 1 <= len(key) <= 256 and all(33 <= ord(char) <= 126 for char in key)


def _saved_configuration():
    if _KEY_FILE is None:
        return None, False
    try:
        with _KEY_FILE.open("rb") as handle:
            blob = handle.read(_MAX_BLOB + 1)
        if not blob or len(blob) > _MAX_BLOB:
            return None, True
        key = windows_crypt(blob,decrypt=True).decode("ascii")
        return (key, False) if valid_key(key) else (None, True)
    except FileNotFoundError:
        return None, False
    except (OSError, UnicodeError):
        return None, True


def configuration():
    with _LOCK:
        saved, failed = _saved_configuration()
        env = os.getenv("GEMINI_API_KEY", "").strip()
        confirmed = os.getenv("QUERYPILOT_GEMINI_FREE_PROJECT") == "1"
        effective = saved or (env if valid_key(env) else "")
        return effective, {
            "key_configured": bool(effective),
            "free_project_confirmed": bool(saved) or confirmed,
            "saved_key": bool(saved),
            "storage_error": failed,
            "settings_available": _KEY_FILE is not None,
        }


def update_configuration(payload):
    with _LOCK:
        if _KEY_FILE is None:
            raise ValueError("Saving a key requires the Windows desktop app.")
        if payload.get("action") == "remove":
            _KEY_FILE.unlink(missing_ok=True)
        elif payload.get("action") == "save":
            value = payload.get("key")
            key = value.strip() if isinstance(value,str) else ""
            if not valid_key(key):
                raise ValueError("Enter a valid Gemini API key without spaces.")
            if payload.get("free_project") is not True:
                raise ValueError("Confirm the Google project has billing disabled.")
            encrypted = windows_crypt(key.encode("ascii"))
            if not encrypted or len(encrypted) > _MAX_BLOB:
                raise OSError("Windows could not encrypt the credential.")
            _KEY_FILE.parent.mkdir(parents=True,exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=_KEY_FILE.parent,delete=False) as handle:
                temporary = type(_KEY_FILE)(handle.name)
                try:
                    handle.write(encrypted)
                    handle.close()
                    temporary.replace(_KEY_FILE)
                finally:
                    temporary.unlink(missing_ok=True)
        else:
            raise ValueError("Unknown Gemini settings action.")
        return configuration()[1]
