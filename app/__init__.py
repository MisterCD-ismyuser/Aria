"""Aria Desktop — PyQt6 wrapper with native Auto-Time backend."""

# SINGLE SOURCE OF TRUTH for the app version. Change ONLY this line.
# Everything else derives from it:
#   - Qt's app version: main.py -> setApplicationVersion(__version__)
#   - About page:       web_bridge.get_app_version() -> bridge.getAppVersion()
#   - package.json:     synced from here by build_appimage.sh
__version__ = "1.4.0"
USER_AGENT = f"Aria/{__version__}"
