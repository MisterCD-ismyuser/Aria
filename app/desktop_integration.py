"""Per-user XDG menu entry for the AppImage.

AppImages normally carry a .desktop file inside the AppDir and rely on the
user (or an external tool) to integrate them. Aria instead installs a per-user
menu entry automatically on every launch from an AppImage:

  ~/.local/bin/aria                     -> symlink to the running AppImage
  ~/.local/share/applications/aria.desktop
  ~/.local/share/icons/hicolor/scalable/apps/aria.svg

The desktop entry points at the ~/.local/bin/aria symlink rather than the
AppImage path directly, so moving the AppImage only needs the symlink to be
re-pointed. Each launch validates the symlink against $APPIMAGE (exported by
the AppImage runtime) and rewrites anything that changed. Idempotent, safe to
run every start, and a no-op when not running from an AppImage.
"""

import logging
import os
import shutil
import subprocess
import sys
from pathlib import Path

from app._binaries import clean_env
from app.file_associations import desktop_mime_types

logger = logging.getLogger(__name__)

DESKTOP_NAME = "aria.desktop"
LAUNCHER_NAME = "aria"
ICON_NAME = "aria.svg"

_DESKTOP_TEMPLATE = """\
[Desktop Entry]
Type=Application
Name=Aria
GenericName=Music Player
Comment=Music, audiobook, and internet radio player
Exec={launcher} %U
Icon=aria
Categories=AudioVideo;Audio;Player;
Terminal=false
MimeType={mime_types}
Keywords=music;audiobook;radio;player;
StartupNotify=true
StartupWMClass=aria
"""


def _xdg_data_home() -> Path:
    return Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share")))


def _bin_dir() -> Path:
    return Path(os.environ.get("XDG_BIN_HOME", str(Path.home() / ".local" / "bin")))


def _appimage_path() -> Path | None:
    """Return the running AppImage path, or None when not launched from one."""
    raw = os.environ.get("APPIMAGE")
    if raw and Path(raw).is_file():
        return Path(raw)
    return None


def _source_icon() -> Path | None:
    if getattr(sys, "_MEIPASS", None):
        cand = Path(sys._MEIPASS) / "icons" / "Thumbnail.svg"
        if cand.is_file():
            return cand
    cand = Path(__file__).resolve().parent.parent / "icons" / "Thumbnail.svg"
    return cand if cand.is_file() else None


def _notify_icons_changed() -> None:
    """Ask KDE apps to drop cached icon pixmaps without restarting Plasma."""
    if not shutil.which("dbus-send"):
        return
    try:
        subprocess.run(
            [
                "dbus-send", "--session", "--type=signal",
                "/KIconLoader", "org.kde.KIconLoader.iconChanged", "int32:0",
            ],
            capture_output=True,
            timeout=5,
            env=clean_env(),
        )
    except Exception:
        pass


def _refresh_icon_cache(icon_dir: Path) -> None:
    for cmd in (
        ["gtk-update-icon-cache", "-f", "-t", str(icon_dir)],
    ):
        try:
            subprocess.run(
                cmd,
                capture_output=True,
                timeout=20,
                env=clean_env(),
            )
        except Exception:
            pass
    for name in ("kbuildsycoca6", "kbuildsycoca5"):
        exe = shutil.which(name)
        if not exe:
            continue
        try:
            subprocess.run(
                [exe, "--noincremental"],
                capture_output=True,
                timeout=20,
                env=clean_env(),
            )
        except Exception:
            pass
        break
    _notify_icons_changed()


def _refresh_caches(apps_dir: Path, icon_dir: Path) -> None:
    try:
        subprocess.run(
            ["update-desktop-database", str(apps_dir)],
            capture_output=True,
            timeout=10,
            env=clean_env(),
        )
    except Exception:
        pass
    _refresh_icon_cache(icon_dir)


def install_icon_svg(svg: str) -> bool:
    """Install a themed SVG as the launcher icon used by the desktop shell."""
    icon_dir = _xdg_data_home() / "icons" / "hicolor" / "scalable" / "apps"
    icon_file = icon_dir / ICON_NAME
    try:
        data = svg.encode("utf-8")
        if icon_file.is_file() and icon_file.read_bytes() == data:
            return False
        icon_dir.mkdir(parents=True, exist_ok=True)
        tmp = icon_file.with_name(icon_file.name + ".tmp")
        tmp.write_bytes(data)
        tmp.replace(icon_file)
    except Exception as e:
        logger.warning("[Desktop] failed to install themed icon: %s", e)
        return False
    _refresh_icon_cache(icon_dir)
    return True


def ensure_menu_entry() -> bool:
    """Install/refresh the per-user menu entry. Returns True if (re)created."""
    image = _appimage_path()
    if image is None:
        return False

    bin_dir = _bin_dir()
    apps_dir = _xdg_data_home() / "applications"
    icon_dir = _xdg_data_home() / "icons" / "hicolor" / "scalable" / "apps"
    launcher = bin_dir / LAUNCHER_NAME
    desktop_file = apps_dir / DESKTOP_NAME
    icon_file = icon_dir / ICON_NAME

    changed = False

    # 1. Launcher symlink -> current AppImage.
    try:
        if launcher.is_symlink() and os.readlink(str(launcher)) == str(image):
            pass
        else:
            bin_dir.mkdir(parents=True, exist_ok=True)
            tmp = launcher.with_name(launcher.name + ".tmp")
            tmp.symlink_to(image)
            tmp.replace(launcher)
            changed = True
    except Exception as e:
        logger.warning("[Desktop] failed to link launcher: %s", e)

    # 2. Icon.
    src_icon = _source_icon()
    if src_icon is not None:
        try:
            if not icon_file.is_file():
                icon_dir.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_icon, icon_file)
                changed = True
        except Exception as e:
            logger.warning("[Desktop] failed to install icon: %s", e)

    # 3. .desktop entry pointing at the stable launcher.
    try:
        content = _DESKTOP_TEMPLATE.format(
            launcher=launcher,
            mime_types=desktop_mime_types(),
        )
        if desktop_file.is_file() and desktop_file.read_text(encoding="utf-8") == content:
            pass
        else:
            apps_dir.mkdir(parents=True, exist_ok=True)
            desktop_file.write_text(content, encoding="utf-8")
            os.chmod(desktop_file, 0o755)
            changed = True
    except Exception as e:
        logger.warning("[Desktop] failed to write menu entry: %s", e)

    # 4. Refresh desktop/icon caches (best effort).
    if changed:
        _refresh_caches(apps_dir, icon_dir)

    return changed
