"""Windows DPAPI-backed storage for the local API credential."""

import os
import sys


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
    if sys.platform != "win32":
        raise OSError("Encrypted API-key storage requires Windows DPAPI")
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


def save_key(path, key):
    encrypted = _dpapi(key.encode("utf-8"), True)
    temporary = path + ".tmp"
    with open(temporary, "wb") as stream:
        stream.write(b"LCK1" + encrypted)
    os.replace(temporary, path)


def load_key(path):
    try:
        with open(path, "rb") as stream:
            data = stream.read()
        if not data.startswith(b"LCK1"):
            return ""
        return _dpapi(data[4:], False).decode("utf-8")
    except (OSError, UnicodeError):
        return ""


def delete_key(path):
    try:
        os.remove(path)
    except FileNotFoundError:
        pass
