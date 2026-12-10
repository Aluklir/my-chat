"""Локальное хранение вложений и безопасное чтение ZIP.

Python 3.8+, без сторонних библиотек.
"""

import base64
import codecs
import json
import os
import re
import secrets
import shutil
import stat
import tempfile
import zipfile


MIB = 1024 * 1024

MAX_UPLOAD_BYTES = 100 * MIB
MAX_ATTACHMENTS = 500
MAX_ZIP_ENTRIES = 500
MAX_EXPANDED_BYTES = 100 * MIB

# Это предохранитель по символам, не точный подсчёт токенов.
MAX_TEXT_CHARS = int(
    os.environ.get("CHAT_MAX_TEXT_CHARS", "2000000")
)

# Локальный предел исходящего JSON-запроса.
# 100 МиБ бинарных данных в base64 занимают примерно 133,4 МиБ.
MAX_API_BODY = int(
    os.environ.get("CHAT_MAX_API_BODY", str(150 * MIB))
)

ID_RE = re.compile(r"^[a-f0-9]{32}$")
PREVIEW_RE = re.compile(
    r"^/api/uploads/([a-f0-9]{32})/preview/([0-9]{1,3})$"
)

TEXT_EXTENSIONS = {
    ".txt", ".text", ".md", ".markdown", ".rst", ".log",
    ".csv", ".tsv", ".json", ".jsonl", ".ndjson",
    ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
    ".xml", ".html", ".htm", ".css", ".scss", ".sass",
    ".less", ".svg",
    ".py", ".pyw", ".pyi", ".js", ".mjs", ".cjs",
    ".jsx", ".ts", ".tsx", ".vue", ".svelte",
    ".java", ".kt", ".kts", ".scala",
    ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp",
    ".cs", ".go", ".rs", ".rb", ".php",
    ".swift", ".m", ".mm", ".sql",
    ".sh", ".bash", ".zsh", ".fish", ".ps1",
    ".bat", ".cmd", ".r", ".lua", ".pl",
    ".ex", ".exs", ".erl", ".hrl", ".hs",
    ".dart", ".ipynb", ".tex", ".bib",
    ".properties", ".gradle", ".cmake",
    ".gitignore", ".gitattributes", ".editorconfig",
}

TEXT_NAMES = {
    "dockerfile", "makefile", "cmakelists.txt",
    "readme", "license", "licence", "notice",
    ".gitignore", ".gitattributes", ".editorconfig",
}

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}

ARCHIVE_EXTENSIONS = {
    ".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".xz",
}

IMAGE_MIMES = {
    "image/png", "image/jpeg", "image/webp", "image/gif",
}


def image_mime(header):
    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if header.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if (
        len(header) >= 12
        and header[:4] == b"RIFF"
        and header[8:12] == b"WEBP"
    ):
        return "image/webp"
    return None


def safe_archive_name(name):
    # Файлы сохраняются под числовыми именами, а не путями из ZIP.
    # Дополнительно отклоняем опасные и неоднозначные пути.
    if not isinstance(name, str) or not name:
        raise ValueError("Пустое имя внутри ZIP")

    if any(ord(char) < 32 for char in name):
        raise ValueError("Управляющие символы в имени файла ZIP")

    normalized = name.replace("\\", "/")
    if normalized.startswith("/") or ":" in normalized:
        raise ValueError("Абсолютные пути внутри ZIP запрещены")

    if ".." in normalized.split("/"):
        raise ValueError("Пути с '..' внутри ZIP запрещены")

    if len(normalized) > 1000:
        raise ValueError("Слишком длинное имя внутри ZIP")

    return normalized


# Дополнительные текстовые форматы разработки.
TEXT_EXTENSIONS.update({
    # JavaScript, TypeScript, шаблоны.
    ".mts", ".cts", ".astro", ".mdx", ".ejs", ".eta",
    ".hbs", ".handlebars", ".mustache", ".pug", ".jade",
    ".njk", ".nunjucks", ".jinja", ".jinja2", ".j2",
    ".twig", ".liquid", ".erb", ".haml", ".slim",

    # C/C++, Objective-C, .NET.
    ".hh", ".hxx", ".ipp", ".inl", ".tpp", ".ixx",
    ".cppm", ".cuh", ".cu", ".ino",
    ".fs", ".fsx", ".fsi", ".vb", ".vbs",
    ".csproj", ".fsproj", ".vbproj", ".sln", ".slnx",
    ".props", ".targets", ".resx", ".razor", ".cshtml",
    ".vbhtml", ".xaml", ".axaml",

    # JVM, Ruby, Perl.
    ".groovy", ".gvy", ".clj", ".cljs", ".cljc", ".edn",
    ".sbt", ".gemspec", ".rake", ".ru", ".pm", ".t",
    ".pod", ".raku", ".rakumod",

    # Другие языки.
    ".zig", ".zon", ".nim", ".nims", ".nix", ".d",
    ".di", ".v", ".sv", ".svh", ".vhd", ".vhdl",
    ".ml", ".mli", ".re", ".rei", ".rkt", ".scm",
    ".ss", ".lisp", ".lsp", ".cl", ".el", ".elm",
    ".purs", ".pde", ".pas", ".pp", ".dpr", ".lpr",
    ".jl", ".rmd", ".rproj", ".f", ".for", ".f77",
    ".f90", ".f95", ".f03", ".f08", ".cob", ".cbl",
    ".tcl", ".tk", ".awk", ".sed", ".sol", ".vy",
    ".move", ".gd", ".gdshader", ".gql", ".graphql",

    # Схемы, API, базы данных.
    ".proto", ".prisma", ".avdl", ".avsc", ".thrift",
    ".capnp", ".wsdl", ".xsd", ".dtd", ".xsl", ".xslt",
    ".http", ".rest", ".surql", ".cql", ".psql",

    # DevOps, сборка, конфигурация.
    ".tf", ".tfvars", ".hcl", ".tfbackend",
    ".bzl", ".bazel", ".mk", ".mak", ".make",
    ".just", ".task", ".dockerfile", ".containerfile",
    ".psm1", ".psd1", ".nuspec", ".service", ".socket",
    ".timer", ".target", ".desktop", ".plist",
    ".reg", ".rules", ".policy", ".spec",
    ".env", ".dotenv", ".rc", ".cnf", ".config",
    ".jsonc", ".json5", ".lock", ".sum", ".mod",
    ".yarnrc", ".npmrc", ".nvmrc", ".browserslistrc",

    # Документация, патчи, графика как исходный текст.
    ".adoc", ".asciidoc", ".org", ".wiki", ".textile",
    ".diff", ".patch", ".rej", ".orig",
    ".mermaid", ".mmd", ".dot", ".gv",
    ".glsl", ".vert", ".frag", ".geom", ".tesc",
    ".tese", ".comp", ".wgsl", ".hlsl", ".fx",
    ".shader", ".metal", ".qss", ".qml",
    ".tscn", ".tres", ".godot", ".import",
})

TEXT_NAMES.update({
    "containerfile", "dockerfile", "makefile", "gnumakefile",
    "justfile", "taskfile", "rakefile", "gemfile",
    "gemfile.lock", "guardfile", "procfile", "vagrantfile",
    "jenkinsfile", "brewfile", "berksfile", "podfile",
    "podfile.lock", "fastfile", "appfile", "dangerfile",
    "build", "workspace", "module.bazel",
    "meson.build", "meson_options.txt",
    "cargo.lock", "go.mod", "go.sum",
    "pipfile", "pipfile.lock", "poetry.lock", "uv.lock",
    "yarn.lock", "bun.lock",
    ".env", ".envrc", ".npmrc", ".yarnrc", ".nvmrc",
    ".node-version", ".python-version", ".ruby-version",
    ".tool-versions", ".browserslistrc",
    ".eslintrc", ".prettierrc", ".babelrc",
    ".stylelintrc", ".lintstagedrc", ".pylintrc",
    ".flake8", ".coveragerc", ".dockerignore",
    ".gitmodules", ".gitkeep", ".gitattributes",
    ".gitignore", ".gitconfig", ".mailmap",
    ".ignore", ".rgignore", ".fdignore",
    "codeowners", "copying", "authors", "changelog",
    "changes", "contributing", "security",
})

# Например: Dockerfile.dev, .env.local, .prettierrc.json.
TEXT_NAME_PREFIXES = (
    "dockerfile.", "containerfile.", "makefile.",
    ".env.", ".eslintrc.", ".prettierrc.",
    ".babelrc.", ".stylelintrc.",
)


def kind_for_name(name):
    basename = name.replace("\\", "/").rsplit("/", 1)[-1].lower()
    extension = os.path.splitext(basename)[1]

    if extension in IMAGE_EXTENSIONS:
        return "image"
    if extension == ".pdf":
        return "pdf"
    if extension in ARCHIVE_EXTENSIONS:
        return None
    if (
        extension in TEXT_EXTENSIONS
        or basename in TEXT_NAMES
        or basename.startswith(TEXT_NAME_PREFIXES)
    ):
        return "text"
    return None


def decode_text(blob, name):
    try:
        if blob.startswith((codecs.BOM_UTF32_LE, codecs.BOM_UTF32_BE)):
            text = blob.decode("utf-32")
        elif blob.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
            text = blob.decode("utf-16")
        else:
            text = blob.decode("utf-8-sig")
    except UnicodeError:
        raise ValueError(
            "%s: текст должен быть в UTF-8 либо UTF-16/UTF-32 с BOM"
            % name
        )

    if any(
        ord(char) < 32 and char not in "\t\r\n\f"
        for char in text
    ):
        raise ValueError("%s: файл содержит бинарные данные" % name)

    return text


def spend_text(budget, text):
    if not isinstance(text, str):
        raise ValueError("Неверный текст сообщения")

    budget["text"] += len(text)
    if budget["text"] > MAX_TEXT_CHARS:
        raise ValueError(
            "Текст запроса и истории превышает локальный предел "
            "%s символов. Уберите ненужные файлы, начните новый чат "
            "или осознанно измените CHAT_MAX_TEXT_CHARS. "
            "Содержимое не обрезалось."
            % format(MAX_TEXT_CHARS, ",")
        )


def check_api_size(payload):
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    if len(encoded) > MAX_API_BODY:
        raise ValueError(
            "После подготовки вложений запрос больше локального "
            "предела %.0f МиБ. Уменьшите вложения или историю. "
            "Запрос к API не отправлен."
            % (MAX_API_BODY / MIB)
        )


class AttachmentStore:
    def __init__(self, data_directory):
        self.root = os.path.join(data_directory, "uploads")
        os.makedirs(self.root, exist_ok=True)

    def _directory(self, identifier):
        if not isinstance(identifier, str) or not ID_RE.fullmatch(identifier):
            raise ValueError("Неверный идентификатор вложения")
        return os.path.join(self.root, identifier)

    def manifest(self, identifier):
        directory = self._directory(identifier)
        try:
            with open(
                os.path.join(directory, "manifest.json"),
                encoding="utf-8",
            ) as file:
                manifest = json.load(file)
        except (OSError, ValueError):
            raise ValueError(
                "Вложение не найдено или повреждено. Прикрепите его заново."
            )

        if not isinstance(manifest, dict):
            raise ValueError("Повреждено описание вложения")
        return manifest

    def _copy_member(self, source, destination, expected_size, budget):
        written = 0
        with open(destination, "xb") as output:
            while True:
                chunk = source.read(MIB)
                if not chunk:
                    break

                written += len(chunk)
                budget["expanded"] += len(chunk)

                if (
                    written > expected_size
                    or budget["expanded"] > MAX_EXPANDED_BYTES
                ):
                    raise ValueError(
                        "Распакованный ZIP превышает разрешённый объём"
                    )
                output.write(chunk)

        if written != expected_size:
            raise ValueError("Размер файла ZIP не совпадает с описанием")

    def _entry(self, directory, disk_name, display_name, kind):
        path = os.path.join(directory, disk_name)

        with open(path, "rb") as file:
            header = file.read(1024)

        if kind == "image":
            mime = image_mime(header)
            if not mime:
                raise ValueError(
                    "%s: данные не похожи на PNG/JPEG/WebP/GIF"
                    % display_name
                )
        elif kind == "pdf":
            if b"%PDF-" not in header:
                raise ValueError("%s: неверный PDF" % display_name)
            mime = "application/pdf"
        elif kind == "text":
            # Проверяем файл до сохранения манифеста.
            # UTF-32 требует до четырёх байтов на символ плюс BOM.
            read_limit = min(
                MAX_UPLOAD_BYTES,
                max(0, MAX_TEXT_CHARS) * 4 + 4,
            )

            with open(path, "rb") as file:
                blob = file.read(read_limit + 1)

            if len(blob) > read_limit:
                raise ValueError(
                    "%s: текстовый файл превышает локальный предел. "
                    "Файл не добавлен; содержимое не обрезалось."
                    % display_name
                )

            text = decode_text(blob, display_name)

            if len(text) > MAX_TEXT_CHARS:
                raise ValueError(
                    "%s: текст больше %s символов. Файл не добавлен."
                    % (display_name, format(MAX_TEXT_CHARS, ","))
                )

            mime = "text/plain"

        else:
            raise ValueError(
                "%s: неизвестный тип вложения" % display_name
            )

        return {
            "disk": disk_name,
            "name": display_name,
            "kind": kind,
            "mime": mime,
            "size": os.path.getsize(path),
        }

    def receive(self, handler):
        """Принимает один файл как application/octet-stream."""
        handler.check_origin()

        content_type = handler.headers.get("Content-Type", "")
        if content_type.split(";", 1)[0].strip().lower() != (
            "application/octet-stream"
        ):
            raise ValueError("Ожидается application/octet-stream")

        if handler.headers.get("Transfer-Encoding"):
            raise ValueError("Нужен запрос с Content-Length")

        try:
            length = int(handler.headers.get("Content-Length", "-1"))
        except ValueError:
            raise ValueError("Неверный Content-Length")

        if length < 0 or length > MAX_UPLOAD_BYTES:
            raise ValueError("Файл превышает 100 МиБ")

        name = handler.headers.get("X-File-Name", "")
        # Имя передаётся браузером через encodeURIComponent.
        from urllib.parse import unquote
        name = unquote(name)
        name = name.replace("\\", "/").rsplit("/", 1)[-1]

        if (
            not name
            or len(name) > 250
            or any(ord(char) < 32 for char in name)
        ):
            raise ValueError("Неверное имя файла")

        identifier = secrets.token_hex(16)
        temporary = tempfile.mkdtemp(prefix=".upload-", dir=self.root)
        final_directory = self._directory(identifier)
        old_timeout = handler.connection.gettimeout()

        try:
            handler.connection.settimeout(120)

            original = os.path.join(temporary, "original.bin")
            remaining = length

            with open(original, "xb") as output:
                while remaining:
                    chunk = handler.rfile.read(min(MIB, remaining))
                    if not chunk:
                        raise ValueError("Файл передан не полностью")
                    output.write(chunk)
                    remaining -= len(chunk)

            is_archive = name.lower().endswith(".zip")
            if not is_archive:
                is_archive = zipfile.is_zipfile(original)

            entries = []
            skipped = []

            if is_archive:
                with zipfile.ZipFile(original) as archive:
                    members = archive.infolist()
                    if len(members) > MAX_ZIP_ENTRIES:
                        raise ValueError(
                            "ZIP содержит больше 500 записей "
                            "(включая записи каталогов)"
                        )

                    expanded_size = 0
                    file_count = 0
                    checked = []

                    for info in members:
                        member_name = safe_archive_name(info.filename)

                        if info.flag_bits & 1:
                            raise ValueError(
                                "ZIP с паролем не поддерживается"
                            )

                        mode = (info.external_attr >> 16) & 0xFFFF
                        file_type = stat.S_IFMT(mode)
                        if file_type not in (
                            0, stat.S_IFREG, stat.S_IFDIR
                        ):
                            raise ValueError(
                                "Ссылки и специальные файлы в ZIP запрещены"
                            )

                        if info.is_dir():
                            continue

                        if info.file_size < 0:
                            raise ValueError("Неверный размер файла ZIP")

                        file_count += 1
                        expanded_size += info.file_size
                        checked.append((info, member_name))

                    if expanded_size > MAX_EXPANDED_BYTES:
                        raise ValueError(
                            "Распакованный ZIP больше 100 МиБ"
                        )

                    budget = {"expanded": 0}

                    for number, (info, member_name) in enumerate(checked):
                        kind = kind_for_name(member_name)
                        if kind is None:
                            skipped.append(member_name)
                            continue

                        disk_name = "part-%04d.bin" % number
                        destination = os.path.join(temporary, disk_name)

                        with archive.open(info) as source:
                            self._copy_member(
                                source, destination, info.file_size, budget
                            )

                        entries.append(self._entry(
                            temporary, disk_name, member_name, kind
                        ))

                if not entries:
                    raise ValueError(
                        "В ZIP нет поддерживаемых текстовых файлов, "
                        "PNG/JPEG/WebP/GIF или PDF"
                    )
            else:
                kind = kind_for_name(name)
                if kind is None:
                    raise ValueError(
                        "Неподдерживаемый формат. Используйте ZIP, "
                        "текст/исходный код, PDF, PNG/JPEG/WebP/GIF."
                    )

                expanded_size = length
                file_count = 1
                entries.append(self._entry(
                    temporary, "original.bin", name, kind
                ))

            manifest = {
                "id": identifier,
                "name": name,
                "size": length,
                "archive": is_archive,
                "expandedSize": expanded_size,
                "fileCount": file_count,
                "entries": entries,
                "skipped": skipped,
            }

            with open(
                os.path.join(temporary, "manifest.json"),
                "w",
                encoding="utf-8",
            ) as output:
                json.dump(manifest, output, ensure_ascii=False)

            os.replace(temporary, final_directory)

            result = {
                "type": "upload",
                "id": identifier,
                "name": name,
                "size": length,
                "expandedSize": expanded_size,
                "fileCount": file_count,
                "readableCount": len(entries),
                "archive": is_archive,
                "skipped": skipped,
                "files": [
                    {"name": entry["name"], "kind": entry["kind"]}
                    for entry in entries
                ],
            }

            if not is_archive and entries[0]["kind"] == "image":
                result["preview"] = (
                    "/api/uploads/%s/preview/0" % identifier
                )

            return result

        except (
            zipfile.BadZipFile,
            zipfile.LargeZipFile,
            RuntimeError,
            NotImplementedError,
            EOFError,
        ) as exc:
            raise ValueError("Не удалось прочитать ZIP: %s" % exc)
        finally:
            try:
                handler.connection.settimeout(old_timeout)
            except OSError:
                pass
            shutil.rmtree(temporary, ignore_errors=True)

    def expand(self, identifier, budget):
        """Готовит части OpenAI-совместимого сообщения."""
        manifest = self.manifest(identifier)
        directory = self._directory(identifier)
        parts = []

        if manifest.get("archive"):
            skipped = manifest.get("skipped") or []
            report = (
                "Вложенный ZIP: %s\n"
                "Передано поддерживаемых файлов: %d.\n"
                % (manifest["name"], len(manifest["entries"]))
            )
            if skipped:
                report += (
                    "Следующие файлы не переданы модели "
                    "(неподдерживаемый формат или вложенный архив):\n"
                    + "\n".join(skipped)
                    + "\n"
                )
            spend_text(budget, report)
            parts.append({"type": "text", "text": report})

        for entry in manifest["entries"]:
            path = os.path.join(directory, entry["disk"])
            label = "Содержимое вложенного файла: %s" % entry["name"]

            spend_text(budget, label)
            parts.append({"type": "text", "text": label})

            if entry["kind"] == "text":
                remaining = MAX_TEXT_CHARS - budget["text"]
                # UTF-8/16/32: не читаем заведомо огромный текст целиком.
                read_limit = max(0, remaining) * 4 + 4
                with open(path, "rb") as file:
                    blob = file.read(read_limit + 1)

                if len(blob) > read_limit:
                    raise ValueError(
                        "%s: текст не помещается в локальный предел "
                        "контекста. Содержимое не обрезалось."
                        % entry["name"]
                    )

                text = decode_text(blob, entry["name"])
                spend_text(budget, text)
                parts.append({"type": "text", "text": text})
                continue

            with open(path, "rb") as file:
                blob = file.read(MAX_UPLOAD_BYTES + 1)

            if len(blob) > MAX_UPLOAD_BYTES:
                raise ValueError("Сохранённое вложение слишком большое")

            data_url = "data:%s;base64,%s" % (
                entry["mime"],
                base64.b64encode(blob).decode("ascii"),
            )

            if entry["kind"] == "image":
                parts.append({
                    "type": "image_url",
                    "image_url": {"url": data_url},
                })
            else:
                parts.append({
                    "type": "file",
                    "file": {
                        "filename": entry["name"],
                        "file_data": data_url,
                    },
                })

        return parts

    def preview(self, url):
        match = PREVIEW_RE.fullmatch(url)
        if not match:
            raise ValueError("Неверный адрес превью")

        identifier, index = match.groups()
        manifest = self.manifest(identifier)
        index = int(index)

        if index >= len(manifest["entries"]):
            raise ValueError("Изображение не найдено")

        entry = manifest["entries"][index]
        if entry["kind"] != "image":
            raise ValueError("Вложение не является изображением")

        path = os.path.join(self._directory(identifier), entry["disk"])
        with open(path, "rb") as file:
            blob = file.read(MAX_UPLOAD_BYTES + 1)

        if (
            len(blob) > MAX_UPLOAD_BYTES
            or image_mime(blob[:32]) not in IMAGE_MIMES
        ):
            raise ValueError("Неверные данные изображения")

        return entry["mime"], blob