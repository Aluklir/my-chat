"""Update the local installation from its configured Git remote."""

import os
import re
import subprocess


class UpdateError(Exception):
    pass


def git(root, *args):
    try:
        return subprocess.run(
            ["git", *args], cwd=str(root), stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            encoding="utf-8", errors="replace", timeout=60,
            env=dict(os.environ, GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never"),
        )
    except FileNotFoundError:
        raise UpdateError("Установите Git. В Termux выполните pkg install git.")
    except subprocess.TimeoutExpired:
        raise UpdateError("Git не ответил за минуту. Проверьте соединение и повторите обновление.")
    except OSError as exc:
        raise UpdateError("Не удалось запустить Git: " + str(exc))


def revision(root):
    if not (root / ".git").exists():
        return None
    result = git(root, "rev-parse", "--verify", "HEAD")
    return result.stdout.strip() if result.returncode == 0 else None


def update(root):
    current = revision(root)
    if not current:
        raise UpdateError("Для обновлений нужна копия, установленная через git clone. См. инструкцию в README.")
    if git(root, "symbolic-ref", "--quiet", "--short", "HEAD").stdout.strip() != "main":
        raise UpdateError("Обновление доступно в ветке main. Проверьте текущую ветку в Git.")
    status = git(root, "status", "--porcelain", "--untracked-files=no")
    if status.returncode or status.stdout:
        raise UpdateError("Проверьте git status и сохраните локальные изменения приложения перед обновлением.")
    if git(root, "remote", "get-url", "origin").returncode:
        raise UpdateError("У этой копии не настроен адрес репозитория origin.")
    fetched = git(root, "fetch", "--no-tags", "origin", "refs/heads/main")
    if fetched.returncode:
        raise UpdateError("Не удалось получить main из origin. Проверьте интернет и адрес git remote -v.")
    target = git(root, "rev-parse", "--verify", "FETCH_HEAD^{commit}").stdout.strip()
    if not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", target):
        raise UpdateError("Не удалось определить полученную версию.")
    if target != current:
        if git(root, "merge-base", "--is-ancestor", current, target).returncode:
            raise UpdateError("Локальная история main отличается от опубликованной. Проверьте её в Git.")
        merged = git(root, "-c", "merge.autoStash=false", "merge", "--ff-only", "--no-overwrite-ignore", target)
        if merged.returncode:
            raise UpdateError("Git не смог применить обновление. Проверьте git status и возможные конфликты файлов.")
    return target
