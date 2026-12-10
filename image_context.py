"""Adapt a conversation to the single prompt accepted by the Images API."""

def image_prompt(messages):
    if not messages or messages[-1]["role"] != "user":
        raise ValueError("Последним сообщением должно быть описание изображения")

    current = messages[-1]["content"]
    references = []
    if isinstance(current, list):
        lines = []
        for part in current:
            if part["type"] == "text":
                lines.append(part["text"])
            elif part["type"] == "image_url":
                references.append(part["image_url"]["url"])
            else:
                raise ValueError("Для /images поддерживаются только текст и изображения")
        current = "\n".join(lines)
    if not current.strip():
        raise ValueError("Введите описание изображения")

    labels = {"user": "Пользователь", "assistant": "Ассистент", "system": "Инструкция"}
    history = []
    for message in messages[:-1]:
        content = message["content"]
        if isinstance(content, list):
            content = "\n".join(part["text"] for part in content if part["type"] == "text")
        if content.strip():
            history.append(labels[message["role"]] + ": " + content)

    if history:
        current = ("Контекст переписки:\n" + "\n\n".join(history)
                   + "\n\nТекущий запрос на изображение:\n" + current)
    return current, references
