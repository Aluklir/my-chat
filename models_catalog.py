"""Каталог из таблицы пользователя.

Наличие модели в каталоге не подтверждает её доступность на шлюзе.
Free, Pro и Not in public plans намеренно исключены.
"""

import json
import math

ROWS = """
anthropic/claude-haiku-5.5|Chat|0.5|Basic
anthropic/claude-haiku-5.5@cc|Chat|0.5|Basic
anthropic/claude-sonnet-4.6|Chat|4|Plus
anthropic/claude-sonnet-4.6@cc|Chat|4|Plus
anthropic/claude-sonnet-5|Chat|6|Plus
anthropic/claude-sonnet-5.5|Chat|6|Plus
anthropic/claude-sonnet-5.5@cc|Chat|4|Plus
anthropic/claude-sonnet-5.5@main|Chat|6|Plus
anthropic/claude-sonnet-5@cc|Chat|4|Plus
anthropic/claude-sonnet-5@main|Chat|6|Plus
anthropic/claude-sonnet-5@muffin|Chat|6|Plus
baai/bge-m3-embedding|Embeddings|0.1|Basic
bytedance/seedream-5.0|Images|0.65|Basic
deepseek/deepseek-v4-pro-0813|Chat|0.8|Basic
deepseek/deepseek-v4.1-flash-1017|Chat|1|Basic
deepseek/deepseek-v4.1-flash-1017-fast|Chat|2|Basic
deepseek/deepseek-v4.1-flash-1017-latency|Chat|2|Basic
deepseek/deepseek-v4.1-flash-1017@free|Chat|0|Basic
deepseek/deepseek-v4.1-flash-1017@main|Chat|1|Basic
deepseek/deepseek-v4.1-flash-1017@uncensored|Chat|1.5|Basic
google/gemini-2.5-pro|Chat|4|Plus
google/gemini-3-pro-image|Images|25|Plus
google/gemini-3.1-flash-image-preview|Images|17.5|Plus
google/gemini-3.1-flash-lite-image|Images|8.75|Basic
google/gemini-3.1-pro-preview|Chat|5|Plus
google/gemini-3.5-flash-lite|Chat|1|Basic
google/gemini-3.6-flash|Chat|2.75|Basic
google/gemini-3.7-flash|Chat|1.4|Basic
google/gemini-3.8-flash|Chat|1.4|Basic
google/gemini-3.8-flash-tts|Chat|3.4|Basic
google/gemini-4-argon|Chat|4.5|Plus
google/gemini-4-argon@direct|Chat|6|Plus
google/gemini-4-argon@test|Chat|4.5|Plus
google/gemini-4-carbon|Chat|4.5|Plus
google/gemini-4-carbon@direct|Chat|6|Plus
google/gemini-4-carbon@test|Chat|4.5|Plus
google/gemini-4-hydrogen|Chat|2.25|Basic
google/gemini-4-hydrogen@ag|Chat|3|Basic
google/gemini-4-hydrogen@test|Chat|2.25|Basic
google/gemini-4-neon|Chat|6|Plus
google/gemini-4-neon@test|Chat|6|Plus
google/gemma-4-26b-a4b-it|Chat|0.8|Basic
google/gemma-4-31b-it|Chat|0.8|Basic
google/nano-banana-2.1|Images|8.75|Basic
minimax/minimax-m3|Chat|1|Basic
minimax/minimax-m3.1-flash|Chat|0.5|Basic
mistralai/mistral-large-4|Chat|1.75|Basic
moonshotai/kimi-k2.6|Chat|1.5|Basic
moonshotai/kimi-k2.7-code|Chat|1.65|Basic
moonshotai/kimi-k3|Chat|6|Plus
moonshotai/kimi-k3-fw|Chat|4|Basic
moonshotai/kimi-k3.1-pro|Chat|4|Plus
moonshotai/kimi-k3.1-pro-latency|Chat|3|Basic
novelai/nai-diffusion-4-5-curated|Images|5|Basic
novelai/nai-diffusion-4-5-full|Images|5|Basic
novelai/nai-diffusion-4-full|Images|5|Basic
novelai/nai-diffusion-5-curated|Images|15.5|Basic
novelai/nai-diffusion-5-full|Images|15.5|Basic
openai/gpt-5.6-luna|Chat|0|Basic
openai/gpt-5.6-luna@main|Chat|0|Basic
openai/gpt-5.6-luna@std|Chat|0|Basic
openai/gpt-5.6-sol|Chat|5|Plus
openai/gpt-5.6-sol@std|Chat|5|Plus
openai/gpt-5.6-terra|Chat|2|Plus
openai/gpt-5.6-terra@main|Chat|2|Plus
openai/gpt-5.6-terra@std|Chat|2|Plus
openai/gpt-6-astra|Chat|10|Plus
openai/gpt-6-astra@std|Chat|10|Plus
openai/gpt-6-sol|Chat|2|Basic
openai/gpt-6-sol@std|Chat|2|Basic
openai/gpt-6.1-sol|Chat|2|Basic
openai/gpt-6.1-sol@main|Chat|2|Basic
openai/gpt-6.1-sol@std|Chat|2|Basic
openai/gpt-6.1-terra|Chat|1|Basic
openai/gpt-6.1-terra@std|Chat|1|Basic
openai/gpt-6.2-astra|Chat|10|Plus
openai/gpt-6.2-astra@main|Chat|10|Plus
openai/gpt-6.2-astra@std|Chat|10|Plus
openai/gpt-6.2-sol|Chat|2|Basic
openai/gpt-6.2-sol@main|Chat|2|Basic
openai/gpt-6.2-sol@std|Chat|2|Basic
openai/gpt-image-2.5-flare|Images|27.5|Plus
openai/gpt-image-2.5-sunburst|Images|27.5|Plus
openai/gpt-image-2.6-flare|Images|27.5|Plus
openai/gpt-image-2.6-sunburst|Images|27.5|Plus
perplexity/pplx-decider-flash-v1.2|System One|0.1|Basic
perplexity/pplx-decider-v1.2|System One|0.2|Basic
perplexity/sonar|Chat|1.25|Basic
perplexity/sonar-pro|Chat|4.75|Plus
perplexity/sonar-reasoning-pro|Chat|3.25|Basic
qwen/qwen3-embedding-8b|Embeddings|0.1|Basic
qwen/qwen3.8-2.4t-a95b|Chat|1.5|Basic
qwen/qwen3.8-max|Chat|1.5|Basic
qwen/qwen4-max|Chat|2.5|Basic
thinkingmachines/inkling|Chat|2|Basic
typesafe/jev-latest|System One|0.2|Basic
x-ai/grok-4.20-non-reasoning|Chat|1.5|Basic
x-ai/grok-4.20-reasoning|Chat|1.5|Basic
x-ai/grok-4.3|Chat|1.5|Basic
x-ai/grok-4.5|Chat|2|Basic
x-ai/grok-4.6|Chat|2|Basic
x-ai/grok-4.7|Chat|2|Basic
x-ai/grok-imagine-image-2.0|Images|0.5|Basic
xiaomi/mimo-v2.6-flash|Chat|0.7|Basic
xiaomi/mimo-v2.6-pro|Chat|1|Basic
z-ai/glm-5.1|Chat|2|Basic
z-ai/glm-5.2|Chat|2|Basic
z-ai/glm-5.3|Chat|2|Basic
z-ai/glm-5.3-flashx|Chat|1.5|Basic
z-ai/glm-5.3-latency|Chat|2|Basic
z-ai/glm-5.3@main|Chat|2|Basic
z-ai/glm-5.4|Chat|2|Basic
"""


def load_catalog():
    records = []
    seen = set()

    for line in ROWS.strip().splitlines():
        identifier, kind, multiplier, tier = line.strip().split("|")

        if tier not in ("Basic", "Plus"):
            raise ValueError("Недопустимый тариф: " + tier)

        if identifier in seen:
            raise ValueError("Повтор модели: " + identifier)
        seen.add(identifier)

        provider, name = identifier.split("/", 1)
        base, separator, variant = name.partition("@")

        records.append({
            "id": identifier,
            "name": name,
            "base": base,
            "provider": provider,
            "variant": variant if separator else "",
            "type": kind,
            "mult": float(multiplier),
            "tier": tier,
            "img": kind == "Images",
            "available": None,
            "route_status": None,
        })

    return records


CATALOG = load_catalog()

# Только типы, для которых в интерфейсе реализована отправка.
MODELS = [
    record for record in CATALOG
    if record["type"] in ("Chat", "Images")
]
MODEL_MAP = {record["id"]: record for record in MODELS}
IMG_IDS = {record["id"] for record in MODELS if record["img"]}


def default_image_route(identifier):
    # Предположения интерфейса, не сведения о возможностях шлюза.
    # Любую image-модель можно переопределить через CHAT_IMAGE_ROUTES.
    return "chat" if identifier.startswith("google/") else "images"


def records_from_api(entries, previous=None, plan_info=None):
    """Преобразует живой ответ /models в безопасный каталог интерфейса.

    Шлюзы OpenAI-совместимого типа возвращают разные дополнительные поля,
    поэтому тип определяется по нескольким распространённым признакам.
    Неподдерживаемые сейчас embedding/video/audio записи сохраняются только
    в model-info, а в чат попадают текстовые и image-модели.
    """
    previous = previous or {}
    plan_info = plan_info or {}
    result = []
    seen = set()
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str):
            continue
        identifier = entry["id"].strip()
        if not identifier or identifier in seen or "/" not in identifier:
            continue
        seen.add(identifier)
        blob = json.dumps(entry, ensure_ascii=False).lower()
        endpoints = entry.get("endpoints") if isinstance(entry.get("endpoints"), list) else []
        endpoint_text = " ".join(str(item).lower() for item in endpoints)
        kind = str(entry.get("type") or entry.get("model_type") or "").lower()
        if any(word in endpoint_text or word in blob or word in kind for word in ("embedding", "embed")):
            model_type = "Embeddings"
        elif any(word in endpoint_text or word in blob or word in kind for word in ("image", "vision", "diffusion")):
            model_type = "Images"
        elif any(word in endpoint_text or word in blob or word in kind for word in ("video", "audio", "tts", "speech", "systemone")):
            model_type = "Other"
        else:
            model_type = "Chat"
        provider, name = identifier.split("/", 1)
        base, separator, variant = name.partition("@")
        known = previous.get(identifier) or MODEL_MAP.get(identifier)
        route = entry.get("route") if isinstance(entry.get("route"), dict) else {}
        plan = (
            plan_info.get(identifier)
            or plan_info.get(route.get("base_model"))
            or plan_info.get(provider + "/" + base)
            or {}
        )
        limits = entry.get("limits") if isinstance(entry.get("limits"), dict) else {}
        context_tokens = (
            entry.get("context_length") or entry.get("context_window")
            or entry.get("max_input_tokens") or limits.get("context")
            or limits.get("input_tokens")
        )
        output_tokens = (
            entry.get("max_output_tokens") or entry.get("output_tokens")
            or entry.get("max_completion_tokens") or entry.get("max_tokens")
            or limits.get("max_output_tokens") or limits.get("output_tokens")
        )
        def token_number(value):
            try:
                value = int(value)
                return value if value > 0 else None
            except (TypeError, ValueError):
                return None
        context_tokens = token_number(context_tokens)
        output_tokens = token_number(output_tokens)
        multiplier = entry.get("token_multiplier")
        try:
            multiplier = None if isinstance(multiplier, bool) else float(multiplier)
            if multiplier is not None and (not math.isfinite(multiplier) or multiplier < 0):
                multiplier = None
        except (TypeError, ValueError, OverflowError):
            multiplier = None
        if identifier == "rplab/preset":
            multiplier = None
        # У вариантов одной модели независимые статусы. Не переносим их
        # с базовой модели или из предыдущего ответа при отсутствии поля.
        available = entry.get("is_available")
        status = route.get("status")
        status = status.strip().lower() if isinstance(status, str) else None
        result.append({
            "id": identifier, "name": name, "base": base,
            "provider": provider, "variant": variant if separator else "",
            "type": model_type, "mult": multiplier,
            "tier": plan.get("plan") or (known.get("tier", "Unknown") if known else "Unknown"),
            "plan": plan.get("plan") or (known.get("tier") if known else "Unknown"),
            "daily_tokens": plan.get("daily_tokens", (known or {}).get("daily_tokens")),
            "img": model_type == "Images",
            "available": available if isinstance(available, bool) else None,
            "route_status": status or None,
            "live": True,
            "context_tokens": context_tokens or (known or {}).get("context_tokens"),
            "max_output_tokens": output_tokens or (known or {}).get("max_output_tokens"),
        })
    return result
