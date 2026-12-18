import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app import autostart


class AutostartTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="aria-autostart-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.config_home = self.root / "config"
        self._env = patch.dict("os.environ", {"XDG_CONFIG_HOME": str(self.config_home)}, clear=False)
        self._env.start()
        self.addCleanup(self._env.stop)

    def test_enable_writes_desktop_entry(self):
        with patch.object(autostart, "_launcher_command", return_value=["/tmp/Aria.AppImage"]):
            ok, error = autostart.set_enabled(True)
        self.assertTrue(ok, error)
        path = autostart.desktop_path()
        self.assertTrue(path.is_file())
        text = path.read_text(encoding="utf-8")
        self.assertIn("Exec=\"/tmp/Aria.AppImage\"", text)
        self.assertIn("X-GNOME-Autostart-enabled=true", text)

    def test_disable_removes_desktop_entry(self):
        with patch.object(autostart, "_launcher_command", return_value=["/tmp/Aria.AppImage"]):
            self.assertTrue(autostart.set_enabled(True)[0])
        self.assertTrue(autostart.set_enabled(False)[0])
        self.assertFalse(autostart.desktop_path().exists())

    def test_missing_launcher_fails_without_writing(self):
        with patch.object(autostart, "_launcher_command", return_value=None):
            ok, error = autostart.set_enabled(True)
        self.assertFalse(ok)
        self.assertIn("launcher", error)
        self.assertFalse(autostart.desktop_path().exists())


if __name__ == "__main__":
    unittest.main()
