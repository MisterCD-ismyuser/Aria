"""XDG autostart entry for launching Aria at login."""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

DESKTOP_NAME = "aria.desktop"


def _config_home() -> Path:
    return Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config")))


def _bin_dir() -> Path:
    return Path(os.environ.get("XDG_BIN_HOME", str(Path.home() / ".local" / "bin")))


def desktop_path() -> Path:
    return _config_home() / "autostart" / DESKTOP_NAME


def _desktop_exec_arg(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("`", "\\`").replace("$", "\\$") + '"'


def _launcher_command() -> list[str] | None:
    appimage = os.environ.get("APPIMAGE", "").strip()
    if appimage and Path(appimage).is_file():
        launcher = _bin_dir() / "aria"
        if launcher.is_file():
            return [str(launcher)]
        return [appimage]

    installed = shutil.which("aria") or shutil.which("Aria")
    if installed:
        return [installed]

    main_py = Path(__file__).resolve().parent.parent / "main.py"
    if main_py.is_file() and sys.executable:
        return [sys.executable, str(main_py)]
    return None


def _desktop_entry(command: list[str]) -> str:
    exec_line = " ".join(_desktop_exec_arg(part) for part in command)
    return (
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=Aria\n"
        "Comment=Start Aria when you log in\n"
        f"Exec={exec_line}\n"
        "Icon=aria\n"
        "Terminal=false\n"
        "Hidden=false\n"
        "X-GNOME-Autostart-enabled=true\n"
    )


def set_enabled(enabled: bool) -> tuple[bool, str]:
    path = desktop_path()
    if not enabled:
        try:
            path.unlink(missing_ok=True)
            return True, ""
        except OSError as e:
            return False, str(e)

    command = _launcher_command()
    if not command:
        return False, "Could not determine the Aria launcher path."

    tmp = path.with_name(path.name + ".tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(_desktop_entry(command), encoding="utf-8")
        os.chmod(tmp, 0o644)
        tmp.replace(path)
        return True, ""
    except OSError as e:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        return False, str(e)
