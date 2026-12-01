#!/bin/bash
# Aria build-time smoke test (packaging/smoke_test.sh).
#
# Guards the two failure classes that bit us and can only be caught here:
#   1. Self-sufficiency — every bundled binary must satisfy its own library
#      dependencies (via RUNPATH), so the AppImage never asks the user to
#      hand-install a system package.
#   2. Host-tool immunity — the launcher calls host utilities (cat/tee/uname,
#      ...). With the app's library search path active, the bundle must not
#      shadow host libraries in a way that breaks those tools. This is the
#      exact class of the 2026-10 crash (host coreutils began requiring a newer
#      libsystemd symbol than the bundled copy).
#   3. Optional — if a Qt runtime is installed, `Aria-core --check-qt` must not
#      abort in hardware mode. On headless build machines the probe uses Qt's
#      offscreen platform so it still exercises WebEngine instead of dying for
#      lack of a display.
#
# Usage: smoke_test.sh --appdir <AppDir> [--runtime <qt-runtime-dir>]
# Exit: 0 = all pass; 1 = hard failure; 2 = passed, but optional checks skipped.
set -u

APPDIR=""
RT="${ARIA_QT_RUNTIME:-${XDG_DATA_HOME:-$HOME/.local/share}/Aria/qt-runtime}"
while [ $# -gt 0 ]; do
    case "$1" in
        --appdir)  APPDIR="$2"; shift 2 ;;
        --runtime) RT="$2"; shift 2 ;;
        *) echo "smoke_test: unknown arg: $1" >&2; exit 1 ;;
    esac
done
if [ -z "$APPDIR" ] || [ ! -d "$APPDIR" ]; then
    echo "smoke_test: --appdir <path> is required" >&2
    exit 1
fi

BIN="$APPDIR/usr/bin"
fail=0
skipped=0

echo "== Aria smoke test (appdir=$APPDIR) =="

# Build machines (CI containers) often have no display server. Without a
# platform plugin Qt aborts before WebEngine can be tested, so use the
# offscreen plugin when headless. An explicit QT_QPA_PLATFORM still wins.
PROBE_GL_MODE=hardware
if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ] && [ -z "${QT_QPA_PLATFORM:-}" ]; then
    export QT_QPA_PLATFORM=offscreen
    PROBE_GL_MODE=software
    echo "  headless: using Qt offscreen platform and software GL for the probe"
fi

# Chromium refuses to start as root without --no-sandbox. CI containers run as
# root; normal desktop users do not, so this only affects build-time probes.
if [ "$(id -u)" = "0" ] && [[ " ${QTWEBENGINE_CHROMIUM_FLAGS:-} " != *" --no-sandbox "* ]]; then
    export QTWEBENGINE_CHROMIUM_FLAGS="${QTWEBENGINE_CHROMIUM_FLAGS:-} --no-sandbox"
    echo "  running as root: adding --no-sandbox to the WebEngine probe"
fi

# 1) Bundled binaries resolve their own dependencies with an EMPTY
#    LD_LIBRARY_PATH (i.e. purely via RUNPATH).
for f in Aria-core mpv ffmpeg ffprobe; do
    if [ ! -e "$BIN/$f" ]; then
        echo "  SKIP $f (not bundled)"
        skipped=1
        continue
    fi
    if env -u LD_LIBRARY_PATH ldd "$BIN/$f" 2>/dev/null | grep -q "not found"; then
        echo "  FAIL $f has unresolved libraries:"
        env -u LD_LIBRARY_PATH ldd "$BIN/$f" 2>/dev/null | grep "not found" | sed 's/^/      /'
        fail=1
    else
        echo "  ok   $f resolves via RUNPATH"
    fi
done

# Prefer the runtime bundled in the AppDir (the shipped default); else a
# per-user on-demand runtime if one is present.
RT_BUNDLED="$APPDIR/usr/lib/qt-runtime"
if [ -f "$RT_BUNDLED/.version" ]; then
    PROBE_RT="$RT_BUNDLED"
elif [ -f "$RT/.version" ]; then
    PROBE_RT="$RT"
else
    PROBE_RT=""
fi

# 2) Host-tool immunity. Build the same ordering the launcher uses
#    (Qt runtime -> system dirs -> bundled fallback) and confirm host
#    utilities still run with it.
APP_LIB="${PROBE_RT:+$PROBE_RT/PyQt6/Qt6/lib:$PROBE_RT}"
for d in /lib64 /usr/lib64 /lib/x86_64-linux-gnu /usr/lib/x86_64-linux-gnu \
         /lib /usr/lib "$APPDIR/usr/lib" "$APPDIR/usr/lib/python-standalone/lib"; do
    [ -d "$d" ] && APP_LIB="${APP_LIB:+$APP_LIB:}$d"
done
for tool in cat tee uname; do
    command -v "$tool" >/dev/null 2>&1 || continue
    case "$tool" in
        uname) LD_LIBRARY_PATH="$APP_LIB" "$tool" -rs </dev/null >/dev/null 2>&1 ;;
        *)     LD_LIBRARY_PATH="$APP_LIB" "$tool" </dev/null >/dev/null 2>&1 ;;
    esac
    if [ "$?" = "0" ]; then
        echo "  ok   host '$tool' runs under the app library path"
    else
        echo "  FAIL host '$tool' failed under the app library path (bundled lib shadowing?)"
        fail=1
    fi
done

# 3) Optional: real Qt WebEngine probe through the frozen app, using the
#    runtime the AppImage ships with.
if [ -n "$PROBE_RT" ] && [ -d "$PROBE_RT/PyQt6" ]; then
    echo "  probing Qt WebEngine ($PROBE_GL_MODE mode) via $PROBE_RT..."
    TO=( )
    command -v timeout >/dev/null 2>&1 && TO=(timeout 90)
    out="$(LD_LIBRARY_PATH="$APP_LIB" ARIA_QT_RUNTIME="$PROBE_RT" ARIA_GL_MODE="$PROBE_GL_MODE" \
            "${TO[@]}" "$BIN/Aria-core" --check-qt 2>&1)"
    rc=$?
    if [ "$rc" = "0" ]; then
        case "$out" in
            *ARIA_WEBGL=1*) echo "  ok   $PROBE_GL_MODE probe rc=0 ARIA_WEBGL=1" ;;
            *)              echo "  ok   $PROBE_GL_MODE probe rc=0 (WebGL unavailable)" ;;
        esac
    else
        echo "  FAIL $PROBE_GL_MODE probe rc=$rc (abort/crash?)"
        printf '%s\n' "$out" | tail -5 | sed 's/^/      /'
        fail=1
    fi
else
    echo "  SKIP Qt probe (no bundled runtime at $RT_BUNDLED and none at $RT)"
    skipped=1
fi

if [ "$fail" = "0" ]; then
    echo "== smoke test: PASS =="
    [ "$skipped" = "0" ] && exit 0 || exit 2
fi
echo "== smoke test: FAIL =="
exit 1
