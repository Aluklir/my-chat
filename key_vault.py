"""Local API credential storage for Windows and Termux."""

import os
from pathlib import Path
import stat
import sys
import tempfile


STORAGE_KIND = "dpapi" if sys.platform == "win32" else "private_file"


def key_path(root):
    if STORAGE_KIND == "dpapi":
        return root / "api_key.dpapi"
    return Path.home() / ".my-chat" / "api.key"


if sys.platform == "win32":
    import ctypes
    import ctypes.wintypes

    class DATA_BLOB(ctypes.Structure):
        _fields_ = [("cbData", ctypes.wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_byte))]

    def _blob(data):
        buffer = ctypes.create_string_buffer(data)
        return DATA_BLOB(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_byte))), buffer

    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    crypt32.CryptProtectData.argtypes = [ctypes.POINTER(DATA_BLOB), ctypes.wintypes.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.wintypes.DWORD, ctypes.POINTER(DATA_BLOB)]
    crypt32.CryptProtectData.restype = ctypes.wintypes.BOOL
    crypt32.CryptUnprotectData.argtypes = [ctypes.POINTER(DATA_BLOB), ctypes.POINTER(ctypes.wintypes.LPWSTR), ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.wintypes.DWORD, ctypes.POINTER(DATA_BLOB)]
    crypt32.CryptUnprotectData.restype = ctypes.wintypes.BOOL
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p


def _dpapi(data, protect):
    source, source_buffer = _blob(data)
    target = DATA_BLOB()
    if protect:
        ok = crypt32.CryptProtectData(ctypes.byref(source), "Local Chat API key", None, None, None, 0, ctypes.byref(target))
    else:
        ok = crypt32.CryptUnprotectData(ctypes.byref(source), None, None, None, None, 0, ctypes.byref(target))
    if not ok:
        error_code = ctypes.get_last_error()
        raise OSError(error_code, ctypes.FormatError(error_code))
    try:
        return ctypes.string_at(target.pbData, target.cbData)
    finally:
        kernel32.LocalFree(target.pbData)


def _check_private_directory(directory):
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise OSError("Для ключа нужна личная папка ~/.my-chat с правами 700.")


def save_key(path, key):
    path = Path(path)
    data = key.encode("utf-8")
    if STORAGE_KIND == "dpapi":
        data = b"LCK1" + _dpapi(data, True)
    else:
        path.parent.mkdir(mode=0o700, exist_ok=True)
        _check_private_directory(path.parent)
    # mkstemp creates a private file (0600 on POSIX) before any key bytes are written.
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".my-chat-", suffix=".key")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def load_key(path):
    path = Path(path)
    try:
        if STORAGE_KIND == "private_file":
            _check_private_directory(path.parent)
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    return ""
                return stream.read().decode("utf-8")
        data = path.read_bytes()
        return _dpapi(data[4:], False).decode("utf-8") if data.startswith(b"LCK1") else ""
    except (OSError, UnicodeError):
        return ""


def delete_key(path):
    path = Path(path)
    try:
        if STORAGE_KIND == "private_file":
            _check_private_directory(path.parent)
        path.unlink()
    except FileNotFoundError:
        pass
