#!/usr/bin/env python3
"""Локальный чат с OpenAI-совместимым API.

Python 3.8+, без сторонних библиотек.

Linux/macOS:
    export ROUTMY_API_KEY="sk_..."
    python chat.py

Windows PowerShell:
    $env:ROUTMY_API_KEY="sk_..."
    python chat.py

Адрес:
    http://127.0.0.1:8000

Необязательные переменные окружения:
    ROUTMY_BASE_URL=https://api.rout.my/v1
    CHAT_HOST=127.0.0.1
    CHAT_PORT=8000
    CHAT_DATA=/path/to/chat_data
    CHAT_API_TIMEOUT=300

Переопределение маршрутов image-моделей, если этого требует шлюз:
    CHAT_IMAGE_ROUTES='{"gemini-3-pro-image":"chat"}'

Допустимые маршруты:
    chat    -> POST /chat/completions
    images  -> POST /images/generations
               либо /images/edits при наличии референсов

Настройки маршрутов необходимо сверять с документацией вашего шлюза.
Автоматических повторов и переключений маршрута нет.
"""

import argparse
import base64
import binascii
import ipaddress
import itertools
import json
import math
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import web_search
from app_update import UpdateError, revision, update
from key_vault import STORAGE_KIND, key_path, load_key, save_key, delete_key
from image_context import image_prompt
from attachment_store import (
    AttachmentStore,
    MAX_UPLOAD_BYTES,
    MAX_ATTACHMENTS,
    MAX_EXPANDED_BYTES,
    MAX_API_BODY,
    PREVIEW_RE,
    spend_text,
    check_api_size,
)

# ----------------------------------------------------------------------
# Конфигурация
# ----------------------------------------------------------------------

ROOT = Path(__file__).resolve().parent
KEY_PATH = key_path(ROOT)
ENV_KEY = os.environ.get("ROUTMY_API_KEY", "").strip()
API_KEY = ENV_KEY or load_key(KEY_PATH)
WEB_TYPES = {
    "index.html": "text/html",
    "chat.css": "text/css",
    "appearance.css": "text/css",
    "studio.css": "text/css",
    "theme-init.js": "text/javascript",
    "history.js": "text/javascript",
    "stream.js": "text/javascript",
    "chat.js": "text/javascript",
    "appearance.js": "text/javascript",
    "studio.js": "text/javascript",
}
BASE = os.environ.get(
    "ROUTMY_BASE_URL", "https://api.rout.my/v1"
).rstrip("/")

HOST = os.environ.get("CHAT_HOST", "127.0.0.1")
PORT = int(os.environ.get("CHAT_PORT", "8000"))
API_TIMEOUT = int(os.environ.get("CHAT_API_TIMEOUT", "300"))
REASONING_EFFORTS = {"none", "minimal", "low", "medium", "high", "xhigh", "max"}

DATA = os.environ.get("CHAT_DATA") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "chat_data"
)
CHATS = os.path.join(DATA, "chats")
ASSETS = os.path.join(DATA, "assets")
DIAGNOSTICS = os.path.join(DATA, "diagnostics")
INDEX = os.path.join(DATA, "index.json")
SETTINGS = os.path.join(DATA, "settings.json")

MAX_BODY = 100 * 1024 * 1024
MAX_UPSTREAM = 120 * 1024 * 1024
MAX_IMAGE = MAX_UPLOAD_BYTES
MAX_MESSAGES = 1000
UA = "local-chat/4.0"

LOCK = threading.RLock()
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
ASSET_RE = re.compile(r"^[a-f0-9]{32}\.(png|jpg|webp|gif)$")
DIAG_RE = re.compile(r"^[a-f0-9]{32}$")

IMAGE_MIMES = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
}
EXT_MIMES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "webp": "image/webp",
    "gif": "image/gif",
}

for directory in (DATA, CHATS, ASSETS, DIAGNOSTICS):
    os.makedirs(directory, exist_ok=True)
ATTACHMENTS = AttachmentStore(DATA)

# Ограничиваем параллельную загрузку/распаковку.
UPLOAD_SLOTS = threading.BoundedSemaphore(2)

from models_catalog import (
    MODELS,
    MODEL_MAP,
    IMG_IDS,
    default_image_route,
    model_health_snapshot,
    records_from_api,
)

# Живой каталог моделей. Последний успешный ответ сохраняется, поэтому запуск
# продолжает работать даже при временной недоступности шлюза.
MODEL_CACHE = os.path.join(DATA, "models-cache.json")
MODEL_LOCK = threading.RLock()
MODEL_LAST_REFRESH = 0.0
MODEL_POLL_SECONDS = 60
MODEL_NEXT_POLL = 0.0
MODEL_SOURCE = "bundled"
MODEL_FIRST_PAGE = True
MODEL_IDS = set()
OTHER_MODELS = []
MODEL_HEALTH = None
MODEL_HEALTH_URL = "https://status.rout.my/api/custom/model-health?period=24h"
PUBLIC_MODELS_URL = "https://rout.my/api/public/models"
PUBLIC_PLANS_URL = "https://rout.my/api/public/landing/plans"

def _read_model_cache():
    try:
        value = read_json(MODEL_CACHE, {})
        return value if isinstance(value, dict) else {}
    except Exception:
        return {}

def _write_model_cache(payload):
    try:
        write_json(MODEL_CACHE, payload)
    except OSError:
        pass

def load_model_health():
    # Публичная статистика никогда не получает ключ пользователя.
    try:
        request = urllib.request.Request(MODEL_HEALTH_URL, headers={"User-Agent": UA, "Accept": "application/json"})
        with urllib.request.urlopen(request, timeout=5) as response:
            data = json.loads(read_limited(response, 4 * 1024 * 1024))
        return model_health_snapshot(data, time.time())
    except Exception as exc:
        print("[models] health unavailable: %s" % safe_detail(exc, 300), flush=True)
        return None


def refresh_models(force=False, reuse_plans=False):
    global MODELS, MODEL_MAP, IMG_IDS, MODEL_LAST_REFRESH, MODEL_SOURCE, MODEL_IDS
    global MODEL_NEXT_POLL, OTHER_MODELS, MODEL_HEALTH
    with MODEL_LOCK:
        if not force and time.monotonic() < MODEL_NEXT_POLL:
            return MODELS
        try:
            request = urllib.request.Request(
                BASE + "/models", headers={"User-Agent": UA}, method="GET"
            )
            if API_KEY:
                request.add_header("Authorization", "Bearer " + API_KEY)
            with urllib.request.urlopen(request, timeout=8) as response:
                raw = read_limited(response, 10 * 1024 * 1024)
            value = json.loads(raw)
            entries = value.get("data", []) if isinstance(value, dict) else []
            if not isinstance(entries, list) or not entries:
                raise ValueError("Неизвестный формат /models")
            old = {item["id"]: item for item in MODELS + OTHER_MODELS}
            plans = {}
            ids = {item["id"] for item in entries
                   if isinstance(item, dict) and isinstance(item.get("id"), str)}
            if BASE == "https://api.rout.my/v1" and (
                not reuse_plans or MODEL_SOURCE != "live" or ids - MODEL_IDS
            ):
                plans = load_public_plans()
            live = records_from_api(entries, old, plans)
            usable = [item for item in live if item["type"] in ("Chat", "Images")]
            if not usable:
                raise ValueError("Нет поддерживаемых моделей в /models")
            MODELS = usable
            OTHER_MODELS = [item for item in live if item["type"] not in ("Chat", "Images")]
            MODEL_IDS = ids
            MODEL_SOURCE = "live"
            MODEL_LAST_REFRESH = time.time()
            _write_model_cache({"updated": MODEL_LAST_REFRESH, "models": MODELS, "other": OTHER_MODELS})
        except Exception as exc:
            if MODEL_SOURCE == "bundled":
                cached = _read_model_cache()
                items = cached.get("models")
                if isinstance(items, list) and items and all(isinstance(item, dict) and isinstance(item.get("id"), str) for item in items):
                    MODELS = items
                    other = cached.get("other")
                    if isinstance(other, list):
                        OTHER_MODELS = [m for m in other if isinstance(m, dict) and isinstance(m.get("id"), str)]
                    updated = cached.get("updated")
                    MODEL_LAST_REFRESH = updated if type(updated) in (float, int) and 0 < updated <= time.time() else 0
                    MODEL_SOURCE = "cache"
            elif MODEL_SOURCE == "live":
                MODEL_SOURCE = "cache"
            if MODEL_SOURCE == "cache":
                # Сохраняем каталог и цены, но старые статусы уже не достоверны.
                MODELS = [dict(item, available=None, route_status=None, live=False) for item in MODELS]
                OTHER_MODELS = [dict(item, available=None, route_status=None, live=False) for item in OTHER_MODELS]
            print("[models] refresh failed: %s" % safe_detail(exc, 300), flush=True)
        MODEL_HEALTH = load_model_health() if BASE == "https://api.rout.my/v1" else None
        summaries = MODEL_HEALTH["models"] if MODEL_HEALTH else {}
        MODELS = [dict(m, health=summaries.get(m["id"])) for m in MODELS]
        OTHER_MODELS = [dict(m, health=summaries.get(m["id"])) for m in OTHER_MODELS
                        if not m.get("monitor_only")]
        # Статистика не расширяет список допустимых адресатов /api/chat.
        known = {m["id"] for m in MODELS + OTHER_MODELS}
        missing = [{"id": name} for name in summaries if name not in known]
        OTHER_MODELS.extend(dict(m, type="Other", monitor_only=True, health=summaries[m["id"]])
                            for m in records_from_api(missing))
        MODEL_NEXT_POLL = time.monotonic() + MODEL_POLL_SECONDS
        MODEL_MAP = {item["id"]: item for item in MODELS}
        IMG_IDS = {item["id"] for item in MODELS if item.get("img")}
        return MODELS


def load_public_plans():
    plan_info = {}
    try:
        public_request = urllib.request.Request(PUBLIC_MODELS_URL, headers={"User-Agent": UA})
        with urllib.request.urlopen(public_request, timeout=5) as response:
            public_data = json.loads(read_limited(response, 4 * 1024 * 1024))
        plans_request = urllib.request.Request(PUBLIC_PLANS_URL, headers={"User-Agent": UA})
        with urllib.request.urlopen(plans_request, timeout=5) as response:
            plans_data = json.loads(read_limited(response, 2 * 1024 * 1024))
        plans = sorted((item for item in plans_data.get("plans", [])
                        if isinstance(item, dict) and not item.get("sales_closed")),
                       key=lambda item: item["rank"])
        public_models = public_data.get("models", []) if isinstance(public_data, dict) else []
        for item in public_models:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            rank = item.get("min_plan_rank")
            if rank is None or not plans:
                continue
            plan = next((p for p in plans if p["rank"] >= rank), {})
            plan_info[item["name"]] = {
                "plan": plan.get("title") or "Вне публичных тарифов",
                "daily_tokens": plan.get("daily_tokens"),
            }
    except Exception as exc:
        print("[models] public plan data unavailable: %s" % safe_detail(exc, 300), flush=True)
    return plan_info


def visit_models(poll=False):
    global MODEL_FIRST_PAGE
    with MODEL_LOCK:
        # Фоновые проверки всех вкладок используют один результат в течение минуты.
        if poll:
            refresh_models(reuse_plans=True)
        elif not (MODEL_FIRST_PAGE and MODEL_SOURCE == "live" and time.time() - MODEL_LAST_REFRESH < 20):
            refresh_models(force=True, reuse_plans=True)
        MODEL_FIRST_PAGE = False
        return {
            "models": MODELS, "stale": MODEL_SOURCE != "live",
            "other": OTHER_MODELS,
            "health_updated": MODEL_HEALTH["updated"] if MODEL_HEALTH else None,
            "health_unavailable": BASE == "https://api.rout.my/v1" and MODEL_HEALTH is None,
            "approximate": bool(MODEL_HEALTH and MODEL_HEALTH["approximate"]),
            "updated": MODEL_LAST_REFRESH,
            "poll_after": max(1, math.ceil(MODEL_NEXT_POLL - time.monotonic())),
        }


try:
    configured_routes = json.loads(
        os.environ.get("CHAT_IMAGE_ROUTES", "{}")
    )
    if not isinstance(configured_routes, dict):
        raise ValueError("ожидается JSON-объект")

    IMAGE_ROUTES = {}

    for name, route in configured_routes.items():
        # Совместимость со старыми настройками без provider/.
        identifier = name
        if identifier not in IMG_IDS:
            matches = [
                item for item in IMG_IDS
                if item.split("/", 1)[-1] == name
            ]
            if len(matches) == 1:
                identifier = matches[0]

        if identifier not in IMG_IDS or route not in ("chat", "images"):
            raise ValueError(
                "неизвестная image-модель или маршрут: %s" % name
            )

        IMAGE_ROUTES[identifier] = route

except (ValueError, TypeError) as exc:
    raise SystemExit("Неверная CHAT_IMAGE_ROUTES: %s" % exc)


# ----------------------------------------------------------------------
# Файлы и общие функции
# ----------------------------------------------------------------------

def read_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as file:
            return json.load(file)
    except (OSError, ValueError):
        return default


def write_json(path, obj):
    fd, temporary = tempfile.mkstemp(
        prefix=".chat-", dir=os.path.dirname(path)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(obj, file, ensure_ascii=False)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.remove(temporary)


def load_index():
    existing = read_json(INDEX)
    if isinstance(existing, dict):
        return existing

    result = {}
    for name in os.listdir(CHATS):
        if not name.endswith(".json") or not ID_RE.fullmatch(name[:-5]):
            continue
        chat = read_json(os.path.join(CHATS, name), {})
        if isinstance(chat, dict):
            result[name[:-5]] = {
                "title": chat.get("title") or "Новый чат",
                "updated": chat.get("updated", 0),
            }

    write_json(INDEX, result)
    return result


def safe_detail(value, limit=2400):
    text = str(value)
    if API_KEY:
        text = text.replace(API_KEY, "[API KEY]")
    text = re.sub(
        r"data:[^,\s]+,[A-Za-z0-9+/=_\-\s]+",
        "[embedded data]",
        text,
    )
    # Защита от случайного вывода большой base64-строки без data:.
    text = re.sub(r"[A-Za-z0-9+/=_-]{400,}", "[long data]", text)
    return text[:limit]


def error_text(raw):
    if isinstance(raw, bytes):
        text = raw.decode("utf-8", "replace")
    else:
        text = str(raw)
    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            error = obj.get("error", obj)
            if isinstance(error, dict):
                text = error.get("message") or json.dumps(
                    error, ensure_ascii=False
                )
            else:
                text = str(error)
    except (ValueError, TypeError):
        pass
    return safe_detail(text)


def read_limited(response, limit=MAX_UPSTREAM):
    content = response.read(limit + 1)
    if len(content) > limit:
        raise ValueError("Ответ API превышает допустимый размер")
    return content


def upstream(path, payload=None, timeout=API_TIMEOUT,
             raw=None, content_type=None):
    if not API_KEY:
        raise ValueError("Добавьте API-ключ в настройках или задайте ROUTMY_API_KEY.")
    if raw is not None:
        data = raw
    elif payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    else:
        data = None
    if data is not None and len(data) > MAX_API_BODY:
        raise ValueError(
            "Подготовленный запрос превышает CHAT_MAX_API_BODY. "
            "API-запрос не отправлен."
        )
    request = urllib.request.Request(
        BASE + path,
        data=data,
        method="POST" if data is not None else "GET",
        headers={
            "Authorization": "Bearer " + API_KEY,
            "Content-Type": content_type or "application/json",
            "User-Agent": UA,
        },
    )
    return urllib.request.urlopen(request, timeout=timeout)


# ----------------------------------------------------------------------
# Изображения и локальные ресурсы
# ----------------------------------------------------------------------

def valid_image_url(value):
    if not isinstance(value, str):
        return None
    value = value.strip()
    if PREVIEW_RE.fullmatch(value):
        return value

    if value.startswith("/api/assets/"):
        filename = value[len("/api/assets/"):]
        return value if ASSET_RE.fullmatch(filename) else None

    if re.match(r"^https?://", value, re.I):
        try:
            parsed = urllib.parse.urlsplit(value)
            if parsed.hostname and not any(c.isspace() for c in value):
                return value
        except ValueError:
            pass
        return None

    if re.fullmatch(
        r"data:image/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+",
        value,
        re.I,
    ):
        return re.sub(r"\s+", "", value)

    return None


def detect_image_mime(blob):
    if blob.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if blob.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if blob.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(blob) >= 12 and blob[:4] == b"RIFF" and blob[8:12] == b"WEBP":
        return "image/webp"
    return None


def decode_image_data(url):
    match = re.fullmatch(
        r"data:(image/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)",
        url,
        re.I,
    )
    if not match:
        raise ValueError("Неподдерживаемый data URL изображения")

    encoded = re.sub(r"\s+", "", match.group(2))
    if len(encoded) > (MAX_IMAGE * 4 // 3 + 16):
        raise ValueError("Изображение слишком большое")

    try:
        blob = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise ValueError("Повреждён base64 изображения")

    if len(blob) > MAX_IMAGE:
        raise ValueError("Изображение слишком большое")

    mime = detect_image_mime(blob)
    if not mime:
        raise ValueError(
            "Данные не похожи на поддерживаемое PNG/JPEG/WebP/GIF"
        )
    return mime, blob


def asset_bytes(url):
    if not isinstance(url, str) or not url.startswith("/api/assets/"):
        raise ValueError("Неверный адрес локального изображения")
    filename = url[len("/api/assets/"):]
    if not ASSET_RE.fullmatch(filename):
        raise ValueError("Неверное имя изображения")

    path = os.path.join(ASSETS, filename)
    try:
        with open(path, "rb") as file:
            blob = file.read(MAX_IMAGE + 1)
    except OSError:
        raise ValueError("Локальное изображение не найдено")

    if len(blob) > MAX_IMAGE:
        raise ValueError("Изображение слишком большое")

    mime = detect_image_mime(blob)
    if not mime:
        raise ValueError("Неверный формат локального изображения")
    return mime, blob


def image_to_data_url(url):
    if PREVIEW_RE.fullmatch(url):
        mime, blob = ATTACHMENTS.preview(url)
    elif url.startswith("/api/assets/"):
        mime, blob = asset_bytes(url)
    else:
        return url

    return "data:%s;base64,%s" % (
        mime, base64.b64encode(blob).decode("ascii")
    )


def save_generated_image(url):
    if not url.startswith("data:"):
        return url

    mime, blob = decode_image_data(url)
    filename = secrets.token_hex(16) + "." + IMAGE_MIMES[mime]
    path = os.path.join(ASSETS, filename)
    with open(path, "xb") as file:
        file.write(blob)
    return "/api/assets/" + filename


# ----------------------------------------------------------------------
# Разбор image-ответов
# ----------------------------------------------------------------------

def parse_images(data):
    """Извлекает изображения из распространённых форматов.

    Не запускает новые запросы и не исполняет tool_calls.
    Произвольные ссылки в обычном тексте не считаются картинками.
    """
    images = []
    texts = []
    image_seen = set()
    text_seen = set()

    def add_image(value):
        url = valid_image_url(value)
        if url and url not in image_seen:
            image_seen.add(url)
            images.append(url)

    def add_text(value):
        if isinstance(value, str) and value and value not in text_seen:
            text_seen.add(value)
            texts.append(value)

    def add_b64(value, mime):
        if not isinstance(value, str) or not value.strip():
            return
        mime = str(mime or "image/png").lower()
        if mime == "image/jpg":
            mime = "image/jpeg"
        if mime in IMAGE_MIMES:
            add_image("data:" + mime + ";base64," + value)

    def walk(node, image_context=False, depth=0):
        if depth > 24:
            return

        if isinstance(node, list):
            for child in node:
                walk(child, image_context, depth + 1)
            return

        if isinstance(node, str):
            if image_context:
                add_image(node)
            else:
                add_text(node)
            return

        if not isinstance(node, dict):
            return

        kind = str(node.get("type") or "").lower()
        mime = (
            node.get("mimeType")
            or node.get("mime_type")
            or node.get("media_type")
            or node.get("mime")
        )
        own_image = image_context or (
            "image" in kind
            or isinstance(mime, str) and mime.startswith("image/")
            or any(k in node for k in (
                "image_url", "b64_json", "inlineData", "inline_data"
            ))
        )

        for key in ("text", "output_text", "refusal", "revised_prompt"):
            if isinstance(node.get(key), str):
                add_text(node[key])

        image_url = node.get("image_url")
        if isinstance(image_url, dict):
            add_image(image_url.get("url"))
        else:
            add_image(image_url)

        if own_image:
            add_image(node.get("url"))
            add_image(node.get("uri"))
            add_image(node.get("file_uri"))
            add_image(node.get("fileUri"))

        if isinstance(node.get("b64_json"), str):
            fmt = str(
                node.get("output_format")
                or data.get("output_format")
                or "png"
            ).lower()
            if fmt == "jpg":
                fmt = "jpeg"
            add_b64(node["b64_json"], "image/" + fmt)

        for key in ("inlineData", "inline_data"):
            inline = node.get(key)
            if isinstance(inline, dict):
                add_b64(
                    inline.get("data"),
                    inline.get("mimeType")
                    or inline.get("mime_type")
                    or "image/png",
                )

        if own_image:
            if isinstance(node.get("data"), str):
                add_b64(node["data"], mime or "image/png")
            if isinstance(node.get("base64"), str):
                add_b64(node["base64"], mime or "image/png")
            if isinstance(node.get("image_base64"), str):
                add_b64(node["image_base64"], mime or "image/png")

            # Responses-style image_generation_call.
            if kind == "image_generation_call":
                result = node.get("result")
                if isinstance(result, str):
                    fmt = node.get("output_format") or "png"
                    add_b64(result, "image/" + str(fmt))

        for key in (
            "images", "image", "attachments", "file", "files",
            "source", "fileData", "file_data",
        ):
            if key in node:
                walk(node[key], True, depth + 1)

        for key in ("content", "parts", "message", "output"):
            if key in node:
                walk(node[key], own_image, depth + 1)

        if isinstance(node.get("data"), (list, dict)):
            walk(node["data"], own_image, depth + 1)

    walk(data.get("data", []), True)
    walk(data.get("images", []), True)
    walk(data.get("image", []), True)

    for choice in data.get("choices") or []:
        if isinstance(choice, dict):
            walk(choice.get("message") or {})
            if isinstance(choice.get("text"), str):
                add_text(choice["text"])

    for candidate in data.get("candidates") or []:
        if isinstance(candidate, dict):
            walk(candidate.get("content") or {})

    if "output" in data:
        walk(data["output"])
    if "content" in data:
        walk(data["content"])

    for key in ("text", "output_text"):
        add_text(data.get(key))

    text = "\n".join(texts)

    def markdown_image(match):
        add_image(match.group(1))
        return ""

    text = re.sub(
        r"!\[[^\]]*\]\(\s*<?"
        r"(https?://[^\s)>]+|data:image/[^)\s]+)"
        r">?(?:\s+[\"'][^\"']*[\"'])?\s*\)",
        markdown_image,
        text,
    )

    def embedded_image(match):
        add_image(match.group(0))
        return ""

    text = re.sub(
        r"data:image/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+",
        embedded_image,
        text,
        flags=re.I,
    )

    # Чистая строка-ссылка с расширением изображения.
    remaining = []
    for line in text.splitlines():
        value = line.strip()
        if re.fullmatch(
            r"https?://[^\s]+\.(?:png|jpe?g|webp|gif)(?:\?[^\s]*)?",
            value,
            re.I,
        ):
            add_image(value)
        else:
            remaining.append(line)

    return images, "\n".join(remaining).strip()


# ----------------------------------------------------------------------
# Диагностика без сохранения промтов, base64 и подписанных URL
# ----------------------------------------------------------------------

def response_shape(value, key="", depth=0):
    if depth >= 16:
        return "<depth limit>"

    if isinstance(value, dict):
        result = {}
        items = list(value.items())
        for name, item in items[:80]:
            result[name] = response_shape(item, name, depth + 1)
        if len(items) > 80:
            result["..."] = "<more keys>"
        return result

    if isinstance(value, list):
        result = [
            response_shape(item, key, depth + 1)
            for item in value[:10]
        ]
        if len(value) > 10:
            result.append("<%d more items>" % (len(value) - 10))
        return result

    if isinstance(value, str):
        if key in {
            "type", "role", "finish_reason", "finishReason",
            "mimeType", "mime_type", "media_type", "object",
            "model", "status", "blockReason",
        }:
            return safe_detail(value, 180)

        if value.startswith("data:"):
            return "<data URL; characters=%d>" % len(value)

        if re.match(r"^https?://", value, re.I):
            return "<URL; characters=%d>" % len(value)

        return "<string; characters=%d>" % len(value)

    return value


def message_summary(messages):
    result = []
    for message in messages[:100]:
        content = message.get("content")
        if isinstance(content, str):
            result.append({
                "role": message.get("role"),
                "text_characters": len(content),
            })
        else:
            types = [
                part.get("type", "?")
                for part in content or []
                if isinstance(part, dict)
            ]
            result.append({
                "role": message.get("role"),
                "part_types": types,
            })
    return result


def save_diagnostic(model, path, messages, response,
                    http_status=None, request_id=None, note=None):
    identifier = secrets.token_hex(16)
    record = {
        "id": identifier,
        "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "model": model,
        "endpoint": path,
        "http_status": http_status,
        "upstream_request_id": safe_detail(request_id or "", 200),
        "request_messages": message_summary(messages),
        "response_shape": response_shape(response),
        "note": safe_detail(note or ""),
    }
    if isinstance(response, dict):
        for key in ("id", "model", "object"):
            if isinstance(response.get(key), str):
                record["response_" + key] = safe_detail(response[key], 200)
        if isinstance(response.get("usage"), dict):
            record["usage"] = response_shape(response["usage"])

    try:
        with LOCK:
            write_json(os.path.join(DIAGNOSTICS, identifier + ".json"), record)
    except OSError as exc:
        print("[diagnostic] Cannot save:", safe_detail(exc), flush=True)
        return None

    print(
        "[diagnostic] %s model=%s endpoint=%s"
        % (identifier, model, path),
        flush=True,
    )
    return identifier


# ----------------------------------------------------------------------
# Валидация и подготовка запросов
# ----------------------------------------------------------------------

def prepare_messages(messages):
    if not isinstance(messages, list) or not messages:
        raise ValueError("Нет сообщений")
    if len(messages) > MAX_MESSAGES:
        raise ValueError("Слишком много сообщений")

    output = []
    text_budget = {"text": 0}

    for message in messages:
        if not isinstance(message, dict):
            raise ValueError("Неверный формат сообщения")

        role = message.get("role")
        if role not in ("system", "user", "assistant"):
            raise ValueError("Неверная роль сообщения")

        content = message.get("content")

        if isinstance(content, str):
            spend_text(text_budget, content)
            output.append({"role": role, "content": content})
            continue

        if not isinstance(content, list):
            raise ValueError("content должен быть строкой или списком")

        parts = []
        attachment_count = 0
        source_bytes = 0
        expanded_bytes = 0

        def account(count, source_size, expanded_size):
            nonlocal attachment_count, source_bytes, expanded_bytes

            attachment_count += count
            source_bytes += source_size
            expanded_bytes += expanded_size

            if attachment_count > MAX_ATTACHMENTS:
                raise ValueError(
                    "В одном сообщении разрешено не более 500 файлов, "
                    "включая содержимое ZIP"
                )
            if source_bytes > MAX_UPLOAD_BYTES:
                raise ValueError(
                    "Исходные вложения одного сообщения больше 100 МиБ"
                )
            if expanded_bytes > MAX_EXPANDED_BYTES:
                raise ValueError(
                    "Распакованные вложения одного сообщения "
                    "больше 100 МиБ"
                )

        for part in content:
            if not isinstance(part, dict):
                raise ValueError("Неверная часть сообщения")

            kind = part.get("type")

            if kind == "text":
                text = part.get("text")
                spend_text(text_budget, text)
                parts.append({"type": "text", "text": text})

            elif kind == "local_file":
                if role != "user":
                    raise ValueError(
                        "Локальные вложения разрешены только "
                        "в пользовательских сообщениях"
                    )

                identifier = part.get("id")
                manifest = ATTACHMENTS.manifest(identifier)

                # Не доверяем размерам, присланным браузером:
                # используем собственное описание сохранённого файла.
                account(
                    manifest["fileCount"],
                    manifest["size"],
                    manifest["expandedSize"],
                )

                parts.extend(
                    ATTACHMENTS.expand(identifier, text_budget)
                )

            elif kind == "image_url":
                image = part.get("image_url")
                url = image.get("url") if isinstance(image, dict) else image
                url = valid_image_url(url)

                if not url:
                    raise ValueError("Неверный адрес изображения")

                converted = image_to_data_url(url)

                if converted.startswith("data:"):
                    mime, blob = decode_image_data(converted)
                    image_size = len(blob)
                else:
                    # Внешние ссылки локально не скачиваются.
                    image_size = 0

                account(1, image_size, image_size)

                parts.append({
                    "type": "image_url",
                    "image_url": {"url": converted},
                })

            elif kind == "file":
                # Совместимость с ранее сохранёнными PDF-вложениями.
                attachment = part.get("file")
                if not isinstance(attachment, dict):
                    raise ValueError("Неверное файловое вложение")

                file_data = attachment.get("file_data")
                filename = attachment.get("filename")
                prefix = "data:application/pdf;base64,"

                if (
                    not isinstance(file_data, str)
                    or not file_data.startswith(prefix)
                    or not isinstance(filename, str)
                ):
                    raise ValueError(
                        "Поддерживаются PDF в формате data URL"
                    )

                encoded = file_data[len(prefix):]
                if len(encoded) > 4 * ((MAX_UPLOAD_BYTES + 2) // 3):
                    raise ValueError("PDF больше 100 МиБ")

                try:
                    blob = base64.b64decode(encoded, validate=True)
                except (ValueError, binascii.Error):
                    raise ValueError("Повреждён base64 PDF")

                if b"%PDF-" not in blob[:1024]:
                    raise ValueError("Неверный PDF")

                account(1, len(blob), len(blob))

                parts.append({
                    "type": "file",
                    "file": {
                        "filename": filename[:200],
                        "file_data": file_data,
                    },
                })
            else:
                raise ValueError(
                    "Неподдерживаемая часть сообщения: %s" % kind
                )

        output.append({"role": role, "content": parts})

    if not any(message["role"] == "user" for message in output):
        raise ValueError("Нет пользовательского сообщения")

    return output

def multipart_image_edit(model, prompt, image_urls):
    """Стандартный multipart для image edits.

    Поддержку /images/edits и названия полей нужно проверять у шлюза.
    Внешние URL сервер сам не скачивает.
    """
    boundary = "----localchat" + secrets.token_hex(20)
    chunks = []

    def field(name, value):
        chunks.extend([
            ("--" + boundary + "\r\n").encode(),
            ('Content-Disposition: form-data; name="%s"\r\n\r\n'
             % name).encode(),
            value.encode("utf-8"),
            b"\r\n",
        ])

    field("model", model)
    field("prompt", prompt)

    field_name = "image" if len(image_urls) == 1 else "image[]"
    for number, url in enumerate(image_urls, 1):
        if not url.startswith("data:"):
            raise ValueError(
                "Для /images/edits нужен загруженный файл, а не внешняя "
                "ссылка. Скачайте референс и прикрепите его как файл."
            )

        mime, blob = decode_image_data(url)
        filename = "reference-%d.%s" % (number, IMAGE_MIMES[mime])
        chunks.extend([
            ("--" + boundary + "\r\n").encode(),
            (
                'Content-Disposition: form-data; name="%s"; filename="%s"\r\n'
                % (field_name, filename)
            ).encode(),
            ("Content-Type: " + mime + "\r\n\r\n").encode(),
            blob,
            b"\r\n",
        ])

    chunks.append(("--" + boundary + "--\r\n").encode())
    body = b"".join(chunks)
    if len(body) > MAX_API_BODY:
        raise ValueError("Запрос редактирования слишком большой")

    return body, "multipart/form-data; boundary=" + boundary


# ----------------------------------------------------------------------
# HTTP-сервер
# ----------------------------------------------------------------------

def completion_events(response):
    """Normalize both Chat Completions response formats without buffering streamed text."""
    if "text/event-stream" not in response.headers.get("Content-Type", "").lower():
        data = json.loads(read_limited(response))
        if data.get("error"):
            raise ValueError(error_text(json.dumps(data, ensure_ascii=False)))
        for choice in data.get("choices", []):
            choice["delta"] = choice.pop("message", {})
        yield data
        return

    lines = []
    finished = False
    for raw in itertools.chain(response, [b"\n"]):
        line = raw.decode("utf-8").rstrip("\r\n")
        if line.startswith("data:"):
            lines.append(line[5:].lstrip())
        elif not line and lines:
            data = "\n".join(lines)
            lines.clear()
            if data.strip() == "[DONE]":
                return
            event = json.loads(data)
            if event.get("error"):
                raise ValueError(error_text(data))
            finished = finished or any(c.get("finish_reason") for c in event.get("choices", []))
            yield event
    if not finished:
        raise ValueError("Поток ответа оборвался до подтверждения завершения.")


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def log_message(self, *args):
        pass

    def path_only(self):
        return urllib.parse.urlsplit(self.path).path

    def send_body(self, code, body, ctype="application/json; charset=utf-8"):
        data = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def json(self, code, obj):
        self.send_body(code, json.dumps(obj, ensure_ascii=False))

    def fail(self, code, message, diagnostic_id=None):
        error = {"message": safe_detail(message)}
        if diagnostic_id:
            error["diagnostic_id"] = diagnostic_id
        self.json(code, {"error": error})

    def check_origin(self):
        # Защита от вызовов локального API посторонними веб-страницами.
        if self.headers.get("Sec-Fetch-Site") == "cross-site":
            raise ValueError("Запрос с постороннего сайта запрещён")

        origin = self.headers.get("Origin")
        if origin:
            parsed = urllib.parse.urlsplit(origin)
            if (
                parsed.scheme not in ("http", "https")
                or parsed.netloc.lower() != self.headers.get("Host", "").lower()
            ):
                raise ValueError("Недопустимый Origin")

    def read_json_body(self):
        self.check_origin()

        content_type = self.headers.get("Content-Type", "")
        if not content_type.lower().startswith("application/json"):
            raise ValueError("Ожидается Content-Type: application/json")

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise ValueError("Неверный Content-Length")

        if length <= 0 or length > MAX_BODY:
            raise ValueError("Пустой или слишком большой запрос")

        raw = self.rfile.read(length)
        if len(raw) != length:
            raise ValueError("Запрос передан не полностью")

        obj = json.loads(raw)
        if not isinstance(obj, dict):
            raise ValueError("Ожидается JSON-объект")
        return obj

    def chat_id(self):
        path = self.path_only()
        prefix = "/api/chats/"
        identifier = path[len(prefix):] if path.startswith(prefix) else ""
        return identifier if ID_RE.fullmatch(identifier) else None

    def do_GET(self):
        path = self.path_only()
        parsed_request = urllib.parse.urlsplit(self.path)
        if path in ("/", "/index.html") or path.startswith("/web/"):
            name = path[5:] if path.startswith("/web/") else "index.html"
            if name not in WEB_TYPES:
                return self.fail(404, "Файл интерфейса не найден")
            try:
                content = (ROOT / "web" / name).read_bytes()
            except OSError:
                return self.fail(500, "Не удалось прочитать web/" + name)
            if name == "index.html":
                content = content.replace(b"__APP_REVISION__", (self.server.revision or "").encode("ascii"))
            return self.send_body(200, content, WEB_TYPES[name] + "; charset=utf-8")
        if path == "/api/version":
            return self.json(200, {"version": self.server.revision})
        if path.startswith("/api/uploads/"):
            try:
                mime, blob = ATTACHMENTS.preview(path)
                return self.send_body(200, blob, mime)
            except (ValueError, OSError) as exc:
                return self.fail(404, exc)

        if path == "/api/models":
            params = urllib.parse.parse_qs(parsed_request.query)
            poll = params.get("poll") == ["1"]
            if poll or params.get("visit") == ["1"]:
                try:
                    self.check_origin()
                except ValueError as exc:
                    return self.fail(403, exc)
                return self.json(200, visit_models(poll=poll))
            force = params.get("refresh") == ["1"]
            if force:
                refresh_models(force=True)
            return self.json(200, MODELS)
        if path == "/api/models/status":
            return self.json(200, {
                "source": MODEL_SOURCE,
                "updated": MODEL_LAST_REFRESH,
                "count": len(MODELS),
                "catalog_count": len(MODELS) + len(OTHER_MODELS),
                "health_count": len(MODEL_HEALTH["models"]) if MODEL_HEALTH else 0,
                "health_updated": MODEL_HEALTH["updated"] if MODEL_HEALTH else None,
                "mode": "poll",
                "poll_seconds": MODEL_POLL_SECONDS,
            })
        if path == "/api/search":
            return self.web_search(parsed_request.query)

        if path == "/api/key-status":
            return self.json(200, {
                "configured": bool(API_KEY),
                "source": "environment" if ENV_KEY else "vault" if API_KEY else "none",
                "storage": STORAGE_KIND,
            })

        if path == "/api/settings":
            settings = read_json(SETTINGS, {})
            return self.json(200, settings if isinstance(settings, dict) else {})

        if path == "/api/model-info":
            return self.model_info()

        if path == "/api/chats":
            with LOCK:
                index = load_index()
                chats = [
                    dict(value, id=identifier)
                    for identifier, value in index.items()
                    if isinstance(value, dict)
                ]
            chats.sort(key=lambda item: item.get("updated", 0), reverse=True)
            return self.json(200, chats)

        if path.startswith("/api/assets/"):
            filename = path[len("/api/assets/"):]
            if not ASSET_RE.fullmatch(filename):
                return self.fail(404, "Изображение не найдено")
            try:
                mime, blob = asset_bytes(path)
                return self.send_body(200, blob, mime)
            except ValueError as exc:
                return self.fail(404, exc)

        if path.startswith("/api/diagnostics/"):
            identifier = path[len("/api/diagnostics/"):]
            if not DIAG_RE.fullmatch(identifier):
                return self.fail(404, "Диагностика не найдена")
            record = read_json(
                os.path.join(DIAGNOSTICS, identifier + ".json")
            )
            if not isinstance(record, dict):
                return self.fail(404, "Диагностика не найдена")
            return self.json(200, record)

        identifier = self.chat_id()
        if identifier:
            with LOCK:
                chat = read_json(os.path.join(CHATS, identifier + ".json"))
            if isinstance(chat, dict):
                return self.json(200, chat)

        self.fail(404, "Не найдено")

    def do_PUT(self):
        try:
            body = self.read_json_body()
            if self.path_only() == "/api/settings":
                with LOCK:
                    write_json(SETTINGS, body)
                return self.json(200, {"ok": True})

            identifier = self.chat_id()
            if not identifier:
                return self.fail(404, "Не найдено")

            if not isinstance(body.get("messages"), list):
                raise ValueError("Нет списка сообщений")

            body["id"] = identifier
            body["updated"] = int(time.time() * 1000)
            with LOCK:
                write_json(os.path.join(CHATS, identifier + ".json"), body)
                index = load_index()
                index[identifier] = {
                    "title": str(body.get("title") or "Новый чат")[:200],
                    "updated": body["updated"],
                }
                write_json(INDEX, index)
            self.json(200, {"ok": True})
        except (ValueError, TypeError) as exc:
            self.fail(400, exc)
        except OSError as exc:
            self.fail(500, "Не удалось сохранить: " + str(exc))

    def do_DELETE(self):
        global API_KEY
        try:
            self.check_origin()
            if self.path_only() == "/api/key":
                with LOCK:
                    delete_key(KEY_PATH)
                    API_KEY = ENV_KEY
                return self.json(200, {"ok": True})
            identifier = self.chat_id()
            if not identifier:
                return self.fail(404, "Не найдено")

            with LOCK:
                path = os.path.join(CHATS, identifier + ".json")
                if os.path.exists(path):
                    os.remove(path)
                index = load_index()
                index.pop(identifier, None)
                write_json(INDEX, index)
            self.json(200, {"ok": True})
        except ValueError as exc:
            self.fail(403, exc)
        except OSError as exc:
            self.fail(500, exc)

    def model_info(self):
        try:
            with upstream("/models", timeout=30) as response:
                raw = read_limited(response, 10 * 1024 * 1024)
            data = json.loads(raw)
            entries = data.get("data", []) if isinstance(data, dict) else []
            if not isinstance(entries, list):
                raise ValueError("Неизвестный формат /models")

            ids = {
                item.get("id") for item in entries
                if isinstance(item, dict) and isinstance(item.get("id"), str)
            }
            found = [
                item for item in entries
                if isinstance(item, dict) and (
                    item.get("id") in IMG_IDS
                    or "image" in str(item.get("id", "")).lower()
                    or "image" in str(item.get("endpoints", "")).lower()
                )
            ]
            self.json(200, {
                "base": BASE,
                "available_ids": sorted(ids),
                "image_models": found,
                "configured_routes": {
                    identifier: IMAGE_ROUTES.get(
                        identifier,
                        default_image_route(identifier)
                    )
                    for identifier in sorted(IMG_IDS)
                },
                "note": (
                    "Наличие в /models не подтверждает поддержку "
                    "всех параметров и image-эндпоинтов."
                ),
            })
        except urllib.error.HTTPError as exc:
            self.fail(exc.code, "GET /models: " + error_text(exc.read(65536)))
        except Exception as exc:
            self.fail(502, "GET /models: " + str(exc))

    def web_search(self, query_string):
        params = urllib.parse.parse_qs(query_string or "")
        query = (params.get("q") or [""])[0].strip()
        if len(query) < 2:
            return self.fail(400, "Введите минимум два символа для поиска.")
        if len(query) > 240:
            return self.fail(400, "Поисковый запрос слишком длинный.")
        try:
            return self.json(200, web_search.search(web_search.search_query(query, API_KEY)))
        except ValueError as exc:
            return self.fail(502, exc)

    def image(self, model, messages):
        route = IMAGE_ROUTES.get(
            model, default_image_route(model)
        )
        path = "/chat/completions"
        payload = None
        raw_body = None
        content_type = None

        try:
            if route == "chat":
                payload = {
                    "model": model,
                    "messages": messages,
                    "stream": False,
                    "modalities": ["image", "text"],
                }
            else:
                prompt, references = image_prompt(messages)

                if references:
                    path = "/images/edits"
                    raw_body, content_type = multipart_image_edit(
                        model, prompt, references
                    )
                else:
                    path = "/images/generations"
                    payload = {"model": model, "prompt": prompt}

        except ValueError as exc:
            return self.fail(400, exc)

        print("[image] %s POST %s" % (model, path), flush=True)

        response_data = None
        status = None
        request_id = None

        try:
            with upstream(
                path,
                payload,
                raw=raw_body,
                content_type=content_type,
            ) as response:
                status = response.status
                request_id = (
                    response.headers.get("x-request-id")
                    or response.headers.get("request-id")
                    or response.headers.get("x-goog-request-id")
                )
                raw = read_limited(response)

            try:
                response_data = json.loads(raw)
            except ValueError:
                diagnostic = save_diagnostic(
                    model, path, messages,
                    {"non_json_body": raw.decode("utf-8", "replace")},
                    status, request_id, "Ожидался JSON",
                )
                return self.fail(
                    502,
                    "API вернул не JSON. Повтор не выполнялся.",
                    diagnostic,
                )

            if not isinstance(response_data, dict):
                diagnostic = save_diagnostic(
                    model, path, messages, response_data,
                    status, request_id, "Ожидался JSON-объект",
                )
                return self.fail(
                    502, "API вернул неизвестную структуру.", diagnostic
                )

            if response_data.get("error"):
                diagnostic = save_diagnostic(
                    model, path, messages, response_data,
                    status, request_id, "Ошибка внутри JSON",
                )
                return self.fail(
                    502,
                    error_text(json.dumps(response_data, ensure_ascii=False)),
                    diagnostic,
                )

            images, text = parse_images(response_data)
            saved = []
            rejected = []

            for image in images:
                try:
                    saved.append(save_generated_image(image))
                except (ValueError, OSError) as exc:
                    rejected.append(safe_detail(exc, 300))

            note = (
                "Извлечено изображений: %d; сохранено: %d; отклонено: %d"
                % (len(images), len(saved), len(rejected))
            )
            diagnostic = save_diagnostic(
                model, path, messages, response_data,
                status, request_id, note,
            )

            if not saved:
                explanation = (
                    "API вернул ответ, но пригодное изображение не найдено.\n"
                    "Возможны два случая: шлюз передал только текст либо "
                    "изображение находится в неподдерживаемом поле.\n"
                    "Откройте «Диагностика ответа» для проверки структуры.\n"
                    "Автоматический повтор не выполнялся."
                )
                if text:
                    explanation += "\n\nТекст API: " + text[:600]
                if rejected:
                    explanation += "\n\nОтклонённые данные: " + "; ".join(rejected)
                return self.fail(502, explanation, diagnostic)

            if any(url.startswith(("http://", "https://")) for url in saved):
                rejected.append("Провайдер вернул ссылку с возможным сроком действия. Скачайте изображение для постоянного хранения.")
            self.json(200, {
                "content": text,
                "images": saved,
                "usage": response_data.get("usage")
                         or response_data.get("usageMetadata"),
                "diagnostic_id": diagnostic,
                "warnings": rejected,
            })

        except urllib.error.HTTPError as exc:
            detail = error_text(exc.read(65536))
            diagnostic = save_diagnostic(
                model, path, messages,
                {"http_error": detail},
                exc.code,
                exc.headers.get("x-request-id") if exc.headers else None,
                "HTTP error",
            )
            self.fail(
                exc.code,
                "%s\nPOST %s\nHTTP %s: %s\nПовтор не выполнялся."
                % (model, path, exc.code, detail),
                diagnostic,
            )
        except (TimeoutError, socket.timeout) as exc:
            diagnostic = save_diagnostic(
                model, path, messages, response_data,
                status, request_id, "Timeout: " + str(exc),
            )
            self.fail(
                504,
                "Истекло время ожидания. Генерация могла продолжиться "
                "на стороне провайдера. Повтор не выполнялся.",
                diagnostic,
            )
        except Exception as exc:
            diagnostic = save_diagnostic(
                model, path, messages, response_data,
                status, request_id, str(exc),
            )
            self.fail(
                502,
                "%s\nPOST %s\n%s\nАвтоматический повтор не выполнялся."
                % (model, path, safe_detail(exc)),
                diagnostic,
            )

    def text_chat(self, model, messages, temperature, mode, query, effort):
        if not API_KEY:
            return self.fail(400, "Добавьте API-ключ в настройках.")
        started = False

        def emit(event):
            nonlocal started
            if not started:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("X-Accel-Buffering", "no")
                self.end_headers()
                started = True
            data = event if isinstance(event, str) else json.dumps(event, ensure_ascii=False)
            self.wfile.write(("data: " + data + "\n\n").encode("utf-8"))
            self.wfile.flush()

        def report(code, message):
            if effort and re.search(r"reasoning|effort|thinking", str(message), re.I):
                message = "Проверьте поддержку уровня рассуждения у модели. Попробуйте «Авто».\n" + str(message)
            if started:
                emit({"error": {"message": safe_detail(message)}})
            else:
                self.fail(code, message)

        def lookup(phrase):
            emit({"searching": True})
            result = web_search.search(phrase)
            emit({"searchQuery": result["query"], "searchProvider": result["source"],
                  "sources": [{"title": r["title"], "url": r["url"]} for r in result["results"]]})
            return result

        payload = {"model": model, "messages": messages, "stream": True}
        if BASE == "https://api.rout.my/v1":
            payload["stream_options"] = {"include_usage": True}
        if effort:
            payload["reasoning_effort"] = effort
        if temperature is not None:
            payload["temperature"] = temperature
        try:
            if mode == "direct":
                payload["messages"] = web_search.with_results(messages, lookup(query))
            elif mode == "tool":
                payload["tools"] = [web_search.TOOL]
                payload["messages"] = web_search.with_instructions(messages, web_search.INSTRUCTIONS)
                try:
                    response = upstream("/chat/completions", payload)
                except urllib.error.HTTPError as exc:
                    with exc:
                        detail = error_text(exc.read(65536))
                    if (exc.code not in (400, 422) or not re.search(r"tools?|function.call", detail, re.I)
                            or (effort and re.search(r"reasoning|effort|thinking", detail, re.I))):
                        return report(exc.code, detail)
                    # Only retry a pre-generation rejection of the tool parameter.
                    emit({"searchWarning": "Модель отклонила инструмент поиска. Для поиска выберите «Всегда»."})
                    payload["messages"] = messages
                else:
                    with response:
                        call = web_search.read_call(completion_events(response), emit)
                    if not call:
                        return emit("[DONE]")
                    phrase = web_search.call_query(call, API_KEY)
                    result = lookup(phrase)
                    payload["messages"] += [
                        {"role": "assistant", "content": "", "tool_calls": [call]},
                        {"role": "tool", "tool_call_id": call["id"],
                         "content": json.dumps(result, ensure_ascii=False)},
                    ]
                del payload["tools"]

            with upstream("/chat/completions", payload) as response:
                for event in completion_events(response):
                    emit(event)
            emit("[DONE]")
        except (BrokenPipeError, ConnectionResetError):
            return
        except urllib.error.HTTPError as exc:
            with exc:
                report(exc.code, "%s\nHTTP %s: %s" % (model, exc.code, error_text(exc.read(65536))))
        except Exception as exc:
            report(502, exc)

    def update_application(self):
        try:
            host = urllib.parse.urlsplit("//" + self.headers.get("Host", "")).hostname
            if host not in ("127.0.0.1", "localhost", "::1") or not ipaddress.ip_address(self.client_address[0]).is_loopback:
                return self.fail(403, "Откройте чат на устройстве с запущенным сервером через 127.0.0.1.")
            self.read_json_body()
        except (ValueError, TypeError) as exc:
            return self.fail(400, exc)
        if not self.server.update_lock.acquire(blocking=False):
            return self.fail(409, "Обновление уже выполняется.")
        try:
            target = update(ROOT)
            restart = target != self.server.revision
            self.server.restart_requested = restart
            try:
                self.json(200, {"version": target, "restarting": restart})
            finally:
                if restart:
                    self.server.shutdown()
        except UpdateError as exc:
            self.fail(409, exc)
        finally:
            self.server.update_lock.release()

    def do_POST(self):
        global API_KEY
        path = self.path_only()

        if path == "/api/update":
            return self.update_application()

        if path == "/api/uploads":
            if not UPLOAD_SLOTS.acquire(blocking=False):
                self.close_connection = True
                return self.fail(
                    429,
                    "Сервер уже обрабатывает две загрузки. "
                    "Повторите после их завершения.",
                )

            try:
                attachment = ATTACHMENTS.receive(self)
                return self.json(200, attachment)
            except (ValueError, TypeError) as exc:
                self.close_connection = True
                return self.fail(400, exc)
            except (TimeoutError, socket.timeout):
                self.close_connection = True
                return self.fail(408, "Истекло время загрузки файла")
            except OSError as exc:
                self.close_connection = True
                return self.fail(
                    500, "Не удалось сохранить вложение: " + str(exc)
                )
            except Exception as exc:
                self.close_connection = True
                return self.fail(
                    500, "Ошибка обработки вложения: " + safe_detail(exc)
                )
            finally:
                UPLOAD_SLOTS.release()

        if path == "/api/key":
            try:
                body = self.read_json_body()
                key = body.get("key")
                if not isinstance(key, str) or not key.strip():
                    raise ValueError("API key must not be empty")
                with LOCK:
                    save_key(KEY_PATH, key.strip())
                    API_KEY = ENV_KEY or key.strip()
                return self.json(200, {"ok": True})
            except (ValueError, OSError) as exc:
                return self.fail(400, exc)

        if path != "/api/chat":
            return self.fail(404, "Не найдено")

        try:
            body = self.read_json_body()

            model = body.get("model")
            if not isinstance(model, str) or model not in MODEL_MAP:
                raise ValueError(
                    "Модель отсутствует в разрешённом списке"
                )

            messages = prepare_messages(body.get("messages"))

            mode, query = web_search.search_mode(
                body["messages"], body.get("web_search", "auto"), API_KEY
            ) if model not in IMG_IDS else ("off", "")

            effort = body.get("reasoning_effort", "auto")
            if not isinstance(effort, str) or (effort != "auto" and effort not in REASONING_EFFORTS):
                raise ValueError("Неизвестный уровень рассуждения. Выберите «Авто».")
            if effort == "auto":
                effort = None

            temperature = body.get("temperature")
            if temperature is not None:
                if (
                    type(temperature) not in (int, float)
                    or not math.isfinite(temperature)
                    or not 0 <= temperature <= 2
                ):
                    raise ValueError(
                        "Температура должна быть от 0 до 2"
                    )

            # Предварительная проверка до обращения к платному API.
            check_api_size({
                "model": model,
                "messages": messages,
                "stream": False,
                "temperature": temperature,
                "modalities": ["image", "text"],
            })

        except (ValueError, TypeError) as exc:
            return self.fail(400, exc)
        except Exception as exc:
            return self.fail(500, exc)

        if model in IMG_IDS:
            return self.image(model, messages)

        return self.text_chat(model, messages, temperature, mode, query, effort)



def open_chat_tab(url):
    try:
        if webbrowser.open_new_tab(url):
            return
    except (OSError, webbrowser.Error):
        pass
    print("Откройте чат в браузере вручную: %s" % url, flush=True)


def main(open_browser=False):
    parsed = urllib.parse.urlsplit(BASE)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        print("Неверный ROUTMY_BASE_URL.")
        sys.exit(1)

    if HOST not in ("127.0.0.1", "localhost", "::1"):
        print(
            "ВНИМАНИЕ: сервер не имеет авторизации. "
            "Не открывайте его в интернет."
        )

    if ":" in HOST:
        class LocalServer(ThreadingHTTPServer):
            address_family = socket.AF_INET6
    else:
        LocalServer = ThreadingHTTPServer

    # Перед перезапуском дождаться активных запросов и сохранения данных.
    LocalServer.daemon_threads = False

    server = LocalServer((HOST, PORT), Handler)
    try:
        server.revision = revision(ROOT)
    except UpdateError:
        server.revision = None
    server.update_lock = threading.Lock()
    server.restart_requested = False
    # Первый вход использует загруженный при старте каталог.
    refresh_models(force=True)
    host = {"0.0.0.0": "127.0.0.1", "": "127.0.0.1", "::": "::1"}.get(HOST, HOST)
    url = "http://%s:%d/" % ("[%s]" % host if ":" in host else host, server.server_port)
    print("Чат: " + url, flush=True)
    print("API:", BASE)
    print("Чаты:", CHATS)
    print("Изображения:", ASSETS)
    print("Диагностика:", DIAGNOSTICS)
    print("Автоматические повторы генераций отключены.")
    print("Остановка: Ctrl+C")

    try:
        if open_browser:
            threading.Thread(target=open_chat_tab, args=(url,), daemon=True).start()
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nОстановлено.")
    finally:
        server.server_close()
    return 75 if server.restart_requested else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Локальный чат")
    parser.add_argument("--open-browser", action="store_true", help="открыть чат в браузере по умолчанию")
    parser.add_argument("--serve", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.serve:
        sys.exit(main(open_browser=args.open_browser))
    # Один родительский процесс и новый интерпретатор для каждой версии.
    command = [sys.executable, str(ROOT / "chat.py"), "--serve"]
    try:
        result = subprocess.call(command + (["--open-browser"] if args.open_browser else []))
        while result == 75:
            result = subprocess.call(command)
        sys.exit(result)
    except KeyboardInterrupt:
        pass
