import hashlib
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from app import updater


class _UpdateHandler(BaseHTTPRequestHandler):
    def _body(self):
        return self.server.files.get(self.path, b"")

    def do_HEAD(self):
        body = self._body()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()

    def do_GET(self):
        body = self._body()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


class UpdaterTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _UpdateHandler)
        cls.server.files = {}
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = "http://127.0.0.1:%d" % cls.server.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.target = self.root / "Aria-x86_64.AppImage"
        self.target.write_bytes(b"old appimage")
        self.target.chmod(0o755)
        self.image = b"\x7fELF" + (b"x" * (2 * 1024 * 1024))
        self.sha = hashlib.sha256(self.image).hexdigest()
        self.server.files = {
            "/Aria-x86_64.AppImage": self.image,
            "/Aria-x86_64.AppImage.sha256": (self.sha + "  Aria-x86_64.AppImage\n").encode(),
        }
        self.release = {
            "tag": "v9.9.9",
            "version": "9.9.9",
            "notes": "## Features\n- Faster lyrics\n- Fixed updates",
            "imageUrl": self.base_url + "/Aria-x86_64.AppImage",
            "shaUrl": self.base_url + "/Aria-x86_64.AppImage.sha256",
            "releaseUrl": "https://gitlab.com/MisterCD-Linux/Aria/-/releases/v9.9.9",
            "releasedAt": "",
        }

    def tearDown(self):
        self.temp.cleanup()

    def test_version_key_orders_releases(self):
        self.assertGreater(updater._version_key("v1.10.0"), updater._version_key("1.9.9"))
        self.assertEqual(updater._version_key("v1.2"), updater._version_key("1.2.0"))

    def test_release_payload_extracts_appimage_and_checksum(self):
        payload = updater._release_payload({
            "tag_name": "v9.9.9",
            "description": "notes",
            "assets": {"links": [
                {"name": "Aria AppImage", "url": "https://gitlab.com/a/Aria-x86_64.AppImage"},
                {"name": "SHA-256", "url": "https://gitlab.com/a/Aria-x86_64.AppImage.sha256"},
            ]},
        })
        self.assertEqual(payload["version"], "9.9.9")
        self.assertTrue(payload["imageUrl"].endswith(".AppImage"))
        self.assertTrue(payload["shaUrl"].endswith(".sha256"))

    def test_check_for_update_reports_installable_release(self):
        with patch.dict(os.environ, {"APPIMAGE": str(self.target)}), \
             patch.object(updater, "fetch_latest_release", return_value=self.release), \
             patch.object(updater, "_content_length", return_value=4096):
            result = updater.check_for_update("1.2.0")
        self.assertTrue(result["ok"])
        self.assertTrue(result["updateAvailable"])
        self.assertTrue(result["canInstall"])
        self.assertEqual(result["latest"], "9.9.9")
        self.assertEqual(result["size"], 4096)

    def test_check_for_update_without_appimage_is_not_installable(self):
        with patch.dict(os.environ, {"APPIMAGE": ""}), \
             patch.object(updater, "fetch_latest_release", return_value=self.release):
            result = updater.check_for_update("1.2.0")
        self.assertTrue(result["updateAvailable"])
        self.assertFalse(result["canInstall"])
        self.assertIn("AppImage", result["installReason"])

    def test_install_replaces_target_atomically(self):
        progress = []
        with patch.dict(os.environ, {"APPIMAGE": str(self.target)}), \
             patch.object(updater, "fetch_latest_release", return_value=self.release):
            result = updater.install_update(progress=lambda done, total: progress.append((done, total)))
        self.assertTrue(result["ok"])
        self.assertTrue(result["installed"])
        self.assertEqual(result["version"], "9.9.9")
        self.assertEqual(self.target.read_bytes(), self.image)
        self.assertEqual(stat.S_IMODE(self.target.stat().st_mode) & stat.S_IXUSR, stat.S_IXUSR)
        self.assertFalse(self.target.with_name(self.target.name + ".part").exists())
        self.assertTrue(progress)
        self.assertEqual(progress[-1][0], len(self.image))

    def test_install_rejects_bad_checksum_and_preserves_target(self):
        self.server.files["/Aria-x86_64.AppImage.sha256"] = (hashlib.sha256(b"wrong").hexdigest() + "\n").encode()
        with patch.dict(os.environ, {"APPIMAGE": str(self.target)}), \
             patch.object(updater, "fetch_latest_release", return_value=self.release):
            with self.assertRaises(updater.UpdateError):
                updater.install_update()
        self.assertEqual(self.target.read_bytes(), b"old appimage")
        self.assertFalse(self.target.with_name(self.target.name + ".part").exists())

    def test_install_can_be_cancelled_and_preserves_target(self):
        cancel = threading.Event()
        with patch.dict(os.environ, {"APPIMAGE": str(self.target)}), \
             patch.object(updater, "fetch_latest_release", return_value=self.release):
            with self.assertRaises(updater.UpdateCancelled):
                updater.install_update(cancel_event=cancel, progress=lambda *_: cancel.set())
        self.assertEqual(self.target.read_bytes(), b"old appimage")
        self.assertFalse(self.target.with_name(self.target.name + ".part").exists())

    def test_install_falls_back_to_download_folder(self):
        fallback = self.root / "downloads"
        fallback.mkdir()
        with patch.dict(os.environ, {"APPIMAGE": str(self.target)}), \
             patch.object(updater, "fetch_latest_release", return_value=self.release), \
             patch.object(updater, "_download_destination", return_value=(fallback, False)):
            result = updater.install_update()
        self.assertTrue(result["ok"])
        self.assertFalse(result["installed"])
        self.assertEqual(Path(result["path"]).read_bytes(), self.image)
        self.assertEqual(self.target.read_bytes(), b"old appimage")

    def test_fetch_release_notes_uses_release_description(self):
        with patch.object(updater, "_json", return_value={"description": "notes"}):
            result = updater.fetch_release_notes("1.2.0")
        self.assertTrue(result["ok"])
        self.assertEqual(result["notes"], "notes")
        self.assertEqual(result["tag"], "v1.2.0")

    def test_restart_helper_waits_and_launches_clean(self):
        marker = self.root / "launched.txt"
        fake_appimage = self.root / "Fake.AppImage"
        fake_appimage.write_text(
            "#!/bin/sh\nprintf '%s' \"${LD_LIBRARY_PATH:-clean}\" > \"$ARIA_TEST_MARKER\"\n"
        )
        fake_appimage.chmod(0o755)
        caller = self.root / "caller.py"
        caller.write_text(
            "import os, sys\n"
            "sys.path.insert(0, %r)\n"
            "from app import updater\n"
            "updater.launch_after_exit(sys.argv[1], parent_pid=os.getpid())\n" % str(Path(__file__).resolve().parents[1])
        )
        env = os.environ.copy()
        env["ARIA_TEST_MARKER"] = str(marker)
        env["LD_LIBRARY_PATH"] = "/tmp/aria-test-bogus"
        subprocess.run([sys.executable, str(caller), str(fake_appimage)], env=env, timeout=15, check=True)
        deadline = time.time() + 15
        while time.time() < deadline and not marker.exists():
            time.sleep(0.05)
        self.assertTrue(marker.exists())
        self.assertEqual(marker.read_text(), "clean")


if __name__ == "__main__":
    unittest.main()
