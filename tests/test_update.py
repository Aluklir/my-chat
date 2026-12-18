import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from app_update import UpdateError, update
from key_vault import STORAGE_KIND, key_path, load_key, save_key


ROOT = Path(__file__).resolve().parents[1]


class TermuxStartupTests(unittest.TestCase):
    def test_key_storage_loads_without_windows_bindings(self):
        with patch.object(sys, "platform", "android"), patch.dict(sys.modules, {"ctypes.wintypes": None}):
            vault = runpy.run_path(str(ROOT / "key_vault.py"))
            self.assertEqual(vault["STORAGE_KIND"], "private_file")
            self.assertEqual(vault["key_path"](ROOT), Path.home() / ".my-chat" / "api.key")

    @unittest.skipIf(os.name == "nt", "requires POSIX file permissions")
    def test_private_key_permissions(self):
        with tempfile.TemporaryDirectory() as folder:
            key = Path(folder) / ".my-chat" / "api.key"
            save_key(key, "sample")
            self.assertEqual(load_key(key), "sample")
            self.assertEqual(key.stat().st_mode & 0o777, 0o600)
            self.assertEqual(key.parent.stat().st_mode & 0o777, 0o700)
            key.chmod(0o644)
            self.assertEqual(load_key(key), "")
            key.parent.chmod(0o755)
            with self.assertRaises(OSError):
                save_key(key, "replacement")


def git(folder, *args):
    return subprocess.check_output(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", *args],
        cwd=str(folder), encoding="utf-8", stderr=subprocess.PIPE,
    ).strip()


class UpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        folder = Path(tmp.name)
        self.home = folder / "home"
        self.home.mkdir()
        self.source = folder / "source"
        self.install = folder / "install"
        self.source.mkdir()
        git(self.source, "init", "-b", "main")
        for name in ("chat.py", "app_update.py", "attachment_store.py", "image_context.py",
                     "models_catalog.py", "web_search.py", "key_vault.py", ".gitignore"):
            shutil.copy2(ROOT / name, self.source / name)
        shutil.copytree(ROOT / "web", self.source / "web")
        git(self.source, "add", ".")
        git(self.source, "commit", "-m", "Original version")
        git(folder, "clone", str(self.source), str(self.install))

    def request(self, path, body=None, method=None, headers=None):
        request = Request(self.base + path, method=method,
                          data=None if body is None else json.dumps(body).encode(),
                          headers={"Content-Type": "application/json", **(headers or {})})
        with urlopen(request, timeout=8) as response:
            return response.read()

    def wait_version(self, expected):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            try:
                if json.loads(self.request("/api/version"))["version"] == expected:
                    return
            except (URLError, OSError):
                pass
            time.sleep(0.1)
        self.fail("Сервер не запустил ожидаемую версию " + expected)

    def start_chat(self, env_key=""):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        self.base = "http://127.0.0.1:" + str(port)
        process = subprocess.Popen(
            [sys.executable, str(self.install / "chat.py")],
            cwd=str(self.install), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            env=dict(os.environ, CHAT_HOST="127.0.0.1", CHAT_PORT=str(port),
                     CHAT_DATA=str(self.install / "chat_data"), ROUTMY_API_KEY=env_key,
                     ROUTMY_BASE_URL="http://127.0.0.1:1/v1",
                     HOME=str(self.home), USERPROFILE=str(self.home)),
            start_new_session=os.name != "nt",
        )

        def stop():
            if process.poll() is None:
                if os.name == "nt":
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(process.pid)],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                else:
                    os.killpg(process.pid, signal.SIGTERM)
                process.wait(timeout=8)
        self.addCleanup(stop)
        self.wait_version(git(self.install, "rev-parse", "HEAD"))
        return stop

    def key_status(self):
        return json.loads(self.request("/api/key-status"))

    def test_update_restarts_and_preserves_local_data(self):
        self.start_chat()
        self.request("/api/chats/test", {"messages": [{"role": "user", "content": "hello"}]}, "PUT")
        self.request("/api/settings", {"about": "test"}, "PUT")
        self.request("/api/key", {"key": "test-key-before-update"})
        self.assertEqual(self.key_status(), {"configured": True, "source": "vault", "storage": STORAGE_KIND})
        key = key_path(self.install) if os.name == "nt" else self.home / ".my-chat" / "api.key"
        saved = key.read_bytes()
        if os.name == "nt":
            self.assertTrue(saved.startswith(b"LCK1"))
            self.assertNotIn(b"test-key-before-update", saved)
        with (self.source / "web" / "index.html").open("a", encoding="utf-8") as page:
            page.write("<!-- update test -->")
        git(self.source, "commit", "-am", "Second version")
        target = git(self.source, "rev-parse", "HEAD")
        with self.assertRaises(HTTPError) as error:
            self.request("/api/update", {}, headers={"Origin": "https://example.invalid"})
        self.assertEqual(error.exception.code, 400)
        error.exception.close()
        result = json.loads(self.request("/api/update", {}))
        self.assertEqual(result, {"restarting": True, "version": target})
        self.wait_version(target)
        page = self.request("/")
        self.assertIn(b"<!-- update test -->", page)
        self.assertIn(target.encode(), page)
        self.assertEqual(json.loads(self.request("/api/chats/test"))["messages"][0]["content"], "hello")
        self.assertEqual(json.loads(self.request("/api/settings")), {"about": "test"})
        self.assertEqual(key.read_bytes(), saved)
        self.assertEqual(load_key(key), "test-key-before-update")
        self.assertEqual(self.key_status()["source"], "vault")
        self.request("/api/key", method="DELETE")
        self.assertFalse(key.exists())
        self.assertFalse(self.key_status()["configured"])
        self.assertEqual(json.loads(self.request("/api/update", {})), {"restarting": False, "version": target})

    def test_environment_key_priority(self):
        stop = self.start_chat(env_key="from-environment")
        self.request("/api/key", {"key": "from-settings"})
        self.assertEqual(self.key_status()["source"], "environment")
        stop()
        self.start_chat()
        self.assertEqual(self.key_status()["source"], "vault")

    @unittest.skipUnless(os.environ.get("CHAT_TEST_PREVIOUS_REVISION"), "requires two published revisions")
    def test_published_update(self):
        previous = os.environ["CHAT_TEST_PREVIOUS_REVISION"]
        target = git(ROOT, "rev-parse", "HEAD")
        self.assertNotEqual(previous, target)
        git(self.install, "remote", "set-url", "origin", git(ROOT, "remote", "get-url", "origin"))
        git(self.install, "fetch", "origin", "main")
        git(self.install, "checkout", "-B", "main", previous)
        stop = self.start_chat()
        if os.name == "nt":
            self.request("/api/key", {"key": "windows-before-update"})
        result = json.loads(self.request("/api/update", {}))
        self.assertEqual(result, {"restarting": True, "version": target})
        self.wait_version(target)
        self.assertEqual(self.key_status()["storage"], STORAGE_KIND)
        if os.name == "nt":
            self.assertEqual(self.key_status()["source"], "vault")
        self.request("/api/key", {"key": "saved-after-update"})
        stop()
        self.start_chat()
        self.assertEqual(self.key_status()["source"], "vault")
        self.request("/api/key", method="DELETE")
        self.assertFalse(self.key_status()["configured"])

    def test_conflicts_and_unavailable_remote(self):
        original = git(self.install, "rev-parse", "HEAD")
        chat = self.install / "chat.py"
        chat.write_text("# local changes", encoding="utf-8")
        with self.assertRaisesRegex(UpdateError, "локальные изменения"):
            update(self.install)
        self.assertEqual(chat.read_text(encoding="utf-8"), "# local changes")
        git(self.install, "restore", "chat.py")
        git(self.install, "remote", "set-url", "origin", str(self.install.parent / "offline"))
        with self.assertRaisesRegex(UpdateError, "Не удалось получить"):
            update(self.install)
        self.assertEqual(git(self.install, "rev-parse", "HEAD"), original)
