#!/bin/bash
# Strip unused Qt6/WebEngine files from a PyInstaller bundle to shrink it.
#
# Usage: strip_qt.sh <path-to-_internal/PyQt6/Qt6>
#
# Only removes modules NOT linked by QtWebEngineCore/QtQuick and NOT used by
# Aria. Verified against the ldd dependency graph (libQt6Positioning is kept —
# WebEngineCore links it; only its GPS plugins go).
#
# Tested after every change: the AppImage must still launch, serve the
# frontend, and load WebEngine without error.

set -euo pipefail

QT6="${1:?usage: strip_qt.sh <Qt6 dir>}"
[ -d "$QT6" ] || { echo "Qt6 dir not found: $QT6" >&2; exit 1; }

echo "Stripping Qt6 in: $QT6"

# ── Qt libraries ────────────────────────────────────────────────────
# Quick3D modules (WebEngine never imports them)
rm -f "$QT6"/lib/libQt6Quick3D*.so* "$QT6"/lib/libQt6ShaderTools.so* || true
# QtPdf (Aria renders PDFs in JS via pdf.worker.min.mjs)
rm -f "$QT6"/lib/libQt6Pdf*.so* || true
# Extra QtQuick Controls2 styles (keep base + Basic, used by WebEngine's UI)
rm -f "$QT6"/lib/libQt6QuickControls2Fusion*.so* \
      "$QT6"/lib/libQt6QuickControls2Imagine*.so* \
      "$QT6"/lib/libQt6QuickControls2Material*.so* \
      "$QT6"/lib/libQt6QuickControls2Universal*.so* || true
# QML dialogs + remote objects + spatial audio (unused)
rm -f "$QT6"/lib/libQt6QuickDialogs2*.so* \
      "$QT6"/lib/libQt6RemoteObjects*.so* \
      "$QT6"/lib/libQt6SpatialAudio.so* || true

# ── Qt translations (53MB) — keep only English ──────────────────────
find "$QT6/translations" -type f -name '*.qm' ! -name 'qt_en.qm' ! -name 'qtwebengine_en.qm' -delete 2>/dev/null || true

# ── QML modules ─────────────────────────────────────────────────────
rm -rf "$QT6"/qml/QtQuick3D \
       "$QT6"/qml/QtTest \
       "$QT6"/qml/QtTextToSpeech \
       "$QT6"/qml/QtPositioning \
       "$QT6"/qml/QtSensors \
       "$QT6"/qml/QtRemoteObjects \
       "$QT6"/qml/QtWebSockets || true

# ── Plugins ─────────────────────────────────────────────────────────
# GPS/location backends (keep libQt6Positioning, it's linked by WebEngineCore)
rm -rf "$QT6"/plugins/position || true
# No printing in Aria
rm -rf "$QT6"/plugins/printsupport || true
# Embedded/headless platform plugins (desktop needs xcb + wayland)
rm -f "$QT6"/plugins/platforms/libqeglfs.so \
      "$QT6"/plugins/platforms/libqlinuxfb.so \
      "$QT6"/plugins/platforms/libqminimalegl.so \
      "$QT6"/plugins/platforms/libqvnc.so \
      "$QT6"/plugins/platforms/libqwebgl.so || true
# Unused image formats (keep jpeg/png-in-core/gif/ico/svg/webp)
rm -f "$QT6"/plugins/imageformats/libqtiff.so \
      "$QT6"/plugins/imageformats/libqicns.so \
      "$QT6"/plugins/imageformats/libqpdf.so \
      "$QT6"/plugins/imageformats/libqtga.so \
      "$QT6"/plugins/imageformats/libqwbmp.so || true
# Embedded EGL device integrations (desktop uses xcb/wayland GL)
rm -rf "$QT6"/plugins/egldeviceintegrations || true

echo "Stripping complete."
