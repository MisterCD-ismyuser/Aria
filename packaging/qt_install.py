#!/usr/bin/env python3
"""Install/upgrade the on-demand Qt runtime for Aria.

Runs under the bundled standalone Python (the one at $APPDIR/usr/bin/python)
so it never depends on the frozen app or a system Python. Pure stdlib (plus
the wheel downloads are done by urllib so real byte-level progress can be
reported to the launcher's progress dialog — pip suppresses progress frames
when its output is not a TTY).

Flow:
  1. resolve()   — pick the newest compatible PyQt6-WebEngine and the
                   matching full wheel set (PyQt6, PyQt6-Qt6, PyQt6-sip,
                   PyQt6-WebEngine-Qt6) from PyPI, summing exact byte sizes.
  2. download()  — stream each wheel with urllib, writing P:<percent> and
                   S:<status> lines to $ARIA_QT_PROGRESS_FILE (a FIFO).
  3. install()   — pip install --no-index from the local wheels into the
                   per-user runtime dir, then write the .version marker.

Version selection: newest stable PyQt6-WebEngine whose wheels load on the
running system's glibc (parsed from each wheel's manylinux tag, not guessed),
with the launcher skipping already-failed versions via --exclude.

Usage:
    qt_install.py install                          # newest compatible
    qt_install.py install --exclude 6.11.0,6.10.0  # skip failed versions
    qt_install.py install --target-version 6.11.0  # exact version
"""

import argparse
import ctypes
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

PACKAGE = "PyQt6-WebEngine"
PYPI_JSON = "https://pypi.org/pypi/{pkg}/json"
STABLE_RE = re.compile(r"^\d+\.\d+(\.\d+)?$")
# The complete set of packages Aria needs at runtime. The mini-resolver only
# resolves within this family (they are the only deps of these wheels).
FAMILY = {"PyQt6", "PyQt6-Qt6", "PyQt6-WebEngine", "PyQt6-WebEngine-Qt6", "PyQt6-sip"}
UA = {"User-Agent": "aria-qt-installer/1.0"}
CHUNK = 1 << 16

_CUR_TMP = None
_pf_fd = None


# ── Progress channel (FIFO) ──────────────────────────────────────────

def _pf_open() -> None:
    global _pf_fd
    pf = os.environ.get("ARIA_QT_PROGRESS_FILE")
    if not pf:
        return
    try:
        # O_NONBLOCK so a missing reader never blocks the install.
        _pf_fd = os.open(pf, os.O_WRONLY | os.O_NONBLOCK)
    except OSError:
        _pf_fd = None


def _pf(prefix: str, value) -> None:
    if _pf_fd is None:
        return
    try:
        os.write(_pf_fd, f"{prefix}:{value}\n".encode())
    except OSError:
        pass


def _on_term(signum, frame) -> None:
    if _CUR_TMP:
        shutil.rmtree(_CUR_TMP, ignore_errors=True)
    sys.exit(1)


# ── System info ──────────────────────────────────────────────────────

def running_glibc() -> tuple[int, int] | None:
    try:
        # gnu_get_libc_version returns a char*; without an explicit restype
        # ctypes assumes int and .decode() raises, silently disabling the
        # glibc floor check on EVERY host (it always returned None before).
        libc = ctypes.CDLL(None)
        libc.gnu_get_libc_version.restype = ctypes.c_char_p
        parts = libc.gnu_get_libc_version().decode().split(".")
        return (int(parts[0]), int(parts[1]))
    except Exception:
        return None


def version_key(version: str) -> tuple[int, ...]:
    return tuple(int(x) for x in re.split(r"[^0-9]+", version) if x.isdigit())


def platform_glibc(filename: str) -> tuple[int, int] | None:
    """Minimum glibc a wheel needs, parsed from its manylinux platform tag.

    The tag is authoritative (it's what pip uses), so no version tables are
    needed. Legacy tags: manylinux1 -> 2.5, manylinux2010 -> 2.12,
    manylinux2014 -> 2.17. Returns None if the tag can't be read.
    """
    m = re.search(r"manylinux_(\d+)_(\d+)", filename)
    if m:
        return (int(m.group(1)), int(m.group(2)))
    if "manylinux2014" in filename:
        return (2, 17)
    if "manylinux2010" in filename:
        return (2, 12)
    if "manylinux1" in filename:
        return (2, 5)
    return None


def runtime_dir() -> Path:
    env = os.environ.get("ARIA_QT_RUNTIME")
    if env:
        return Path(env)
    data = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(data) / "Aria" / "qt-runtime"


# ── Version matching ─────────────────────────────────────────────────

_OP_ORDER = (">=", "<=", "==", "!=", ">", "<", "~=")


def _match_clause(op: str, clause_version: str, vk: tuple[int, ...]) -> bool:
    cv = version_key(clause_version) if clause_version else ()
    if op == ">=":
        return vk >= cv
    if op == "<=":
        return vk <= cv
    if op == "==":
        return vk == cv
    if op == "!=":
        return vk != cv
    if op == ">":
        return vk > cv
    if op == "<":
        return vk < cv
    if op == "~=":  # compatible release — treat as >= (family never uses it)
        return vk >= cv
    return True


def spec_matches(spec: str, version: str) -> bool:
    """Match a pip specifier string like '>=6.2.0' or '<6.12.0,>=6.11.0'."""
    vk = version_key(version)
    for clause in spec.split(","):
        clause = clause.strip()
        if not clause:
            continue
        op = next((o for o in _OP_ORDER if clause.startswith(o)), None)
        if op is None:
            continue
        rest = clause[len(op):].strip()
        if rest.endswith(".*"):
            rest = rest[:-2]
            if op == "==" and vk[:len(version_key(rest))] != version_key(rest):
                return False
            continue
        if not _match_clause(op, rest, vk):
            return False
    return True


def stable_versions(data) -> list[str]:
    return [v for v in data.get("releases", {}) if STABLE_RE.match(v)]


def best_version(data, spec: str | None = None,
                 older_than: str | None = None, target: str | None = None) -> str | None:
    best = None
    for v in stable_versions(data):
        if target and v != target:
            continue
        if older_than and version_key(v) >= version_key(older_than):
            continue
        if spec and not spec_matches(spec, v):
            continue
        if best is None or version_key(v) > version_key(best):
            best = v
    return best


def pick_wheel(data, version: str) -> dict:
    """Pick the x86_64 manylinux wheel best suited to the running CPython.

    Scores by the wheel's python/abi tags: exact `cp<major><minor>` wins,
    then `abi3` (ABI-stable), then pure `py3`/`py2.py3`. Version-specific
    wheels for another CPython (e.g. cp310-cp310 under 3.12) are rejected.
    """
    want_cp = f"cp{sys.version_info.major}{sys.version_info.minor}"

    def score(fn: str):
        parts = fn.split("-")
        if len(parts) < 5:
            return None
        py, abi, plat = parts[-3], parts[-2], parts[-1]
        if not (plat.startswith("manylinux") or plat.startswith("linux")) or "x86_64" not in plat:
            return None
        if py.startswith("cp"):
            if py == want_cp:
                return 30
            if abi == "abi3":
                return 25
            return None
        if py in ("py3", "py2.py3"):
            return 20 if abi == "none" else 10
        return None

    best, best_score = None, -1
    for f in data["releases"].get(version, []):
        if f.get("packagetype") != "bdist_wheel":
            continue
        s = score(f["filename"])
        if s is not None and s > best_score:
            best, best_score = f, s
    if best is None:
        raise RuntimeError(f"no x86_64 manylinux wheel for {version}")
    return best


# ── Resolver ─────────────────────────────────────────────────────────

def fetch_json(pkg: str, timeout: int = 25) -> dict:
    req = urllib.request.Request(PYPI_JSON.format(pkg=pkg), headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.load(resp)


def resolve(older_than: str | None = None, target_version: str | None = None,
            excluded: set[str] | None = None) -> dict | None:
    """Return {package: (version, wheel)} for the full Qt wheel set, or None.

    Walks PyQt6-WebEngine versions newest-first, skipping excluded ones, and
    accepts the first whose ENTIRE wheel set loads on the running glibc.
    """
    excluded = excluded or set()
    glibc = running_glibc()
    top = fetch_json(PACKAGE)
    for v in sorted(stable_versions(top), key=version_key, reverse=True):
        if target_version and v != target_version:
            continue
        if older_than and version_key(v) >= version_key(older_than):
            continue
        if v in excluded:
            continue
        # Cheap pre-filter: the top package's own wheel floor.
        try:
            wf = pick_wheel(top, v)
        except RuntimeError:
            continue
        floor = platform_glibc(wf["filename"])
        if glibc and floor and glibc < floor:
            continue
        try:
            selected = resolve_set(v, glibc)
        except RuntimeError:
            continue
        if selected:
            return selected
    return None


def resolve_set(top_version: str, glibc: tuple[int, int] | None) -> dict | None:
    """BFS-resolve the wheel set for one PyQt6-WebEngine version, validating
    that every wheel loads on the running glibc. Raises RuntimeError if any
    wheel needs a newer glibc or no matching version exists."""
    top_key = version_key(top_version)
    minor_lo = f"{top_key[0]}.{top_key[1]}.0"
    minor_hi = f"{top_key[0]}.{top_key[1] + 1}.0"
    selected: dict[str, tuple[str, dict]] = {}
    queue: list[tuple[str, str]] = [(PACKAGE, f"=={top_version}")]
    while queue:
        name, spec = queue.pop()
        if name not in FAMILY or name in selected:
            continue
        data = fetch_json(name)
        v = best_version(data, spec=spec)
        if v is None:
            raise RuntimeError(f"no {name} version satisfies {spec!r}")
        wheel = pick_wheel(data, v)
        floor = platform_glibc(wheel["filename"])
        if glibc and floor and glibc < floor:
            raise RuntimeError(f"{name} {wheel['filename']} needs glibc {floor[0]}.{floor[1]}")
        selected[name] = (v, wheel)
        for line in data["info"].get("requires_dist") or []:
            line = line.split(";")[0].strip()
            m = re.match(r"([A-Za-z0-9_.\-]+)\s*(.*)", line)
            if not m:
                continue
            dep, dspec = m.group(1), m.group(2).strip()
            if dep in FAMILY:
                if dep != "PyQt6-sip":
                    # PyQt6's own deps are loosely AND sometimes incorrectly
                    # ranged (e.g. PyQt6>=6.2.0, or a 6.10 wheel requiring
                    # Qt6 6.11). The top version's minor line is the only
                    # authoritative pairing, so replace the range entirely.
                    dspec = f">={minor_lo},<{minor_hi}"
                queue.append((dep, dspec or ">=0"))
    return selected


# ── Download + install ───────────────────────────────────────────────

def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def download(wheels: list, tmpdir: Path) -> None:
    total = sum(wf["size"] for _, wf in wheels)
    done = 0
    n = len(wheels)
    for i, (name, wf) in enumerate(wheels):
        _pf("S", f"Downloading {wf['filename']} ({i + 1}/{n})...")
        dest = tmpdir / wf["filename"]
        expected = str((wf.get("digests") or {}).get("sha256") or "")
        expected_size = int(wf.get("size") or 0)
        last_error = ""
        for attempt in range(3):
            try:
                req = urllib.request.Request(wf["url"], headers=UA)
                with urllib.request.urlopen(req, timeout=60) as resp, open(dest, "wb") as out:
                    while True:
                        chunk = resp.read(CHUNK)
                        if not chunk:
                            break
                        out.write(chunk)
                        done += len(chunk)
                        _pf("P", int(done * 99 / total))
                actual_size = dest.stat().st_size
                actual_hash = _file_sha256(dest)
                if expected and actual_hash != expected:
                    last_error = f"checksum mismatch ({actual_hash} != {expected})"
                elif expected_size and actual_size != expected_size:
                    last_error = f"size mismatch ({actual_size} != {expected_size})"
                else:
                    break
            except Exception as exc:
                last_error = str(exc)
            dest.unlink(missing_ok=True)
            if attempt < 2:
                print(
                    f"[qt-install] {wf['filename']} download failed ({last_error}); retrying...",
                    file=sys.stderr,
                    flush=True,
                )
        else:
            raise RuntimeError(f"could not download {wf['filename']}: {last_error}")
    _pf("S", "Installing...")


def install(target_dir: Path, wheels: list, tmpdir: Path) -> int:
    """Install the Qt runtime atomically.

    Downloads go to a staging dir inside *tmpdir*.  Only after pip succeeds
    is the old runtime removed and the new one moved into *target_dir*.
    If anything fails the old runtime is left untouched so the app can
    still launch with the previous version.
    """
    staging = tmpdir / "staging"
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True, exist_ok=True)

    wheel_paths = [str(tmpdir / wf["filename"]) for _, wf in wheels]
    cmd = [
        sys.executable, "-m", "pip", "install",
        "--disable-pip-version-check", "--no-input", "--no-index", "--no-deps",
        "--no-cache-dir", "--target", str(staging),
    ] + wheel_paths
    print("[qt-install] " + " ".join(cmd), flush=True)
    # Pin pip's User-Agent so it never computes one via `distro`/`uname -rs`.
    # On hosts where AppImage-bundled libraries shadow the system ones, that
    # subprocess fails and pip aborts before installing anything (the "could
    # not update its interface engine" loop). An explicit UA skips the probe.
    env = {**os.environ, "PIP_USER_AGENT": UA["User-Agent"]}
    result = subprocess.run(cmd, check=False, env=env)
    if result.returncode != 0:
        shutil.rmtree(staging, ignore_errors=True)
        print(f"[qt-install] pip install failed (rc={result.returncode})", file=sys.stderr)
        return result.returncode

    if not (staging / "PyQt6").is_dir():
        shutil.rmtree(staging, ignore_errors=True)
        print("[qt-install] install finished but PyQt6 package missing", file=sys.stderr)
        return 1

    # Pip succeeded — atomically swap old runtime with new. State dotfiles
    # (.failed, .known_good, .gl_mode, ...) live inside target_dir and MUST
    # survive the swap: losing them mid-escalation makes the launcher forget
    # which versions already failed (infinite retry loop on bad hosts).
    saved_state = {p.name: p.read_bytes()
                   for p in target_dir.iterdir() if p.name.startswith(".")} \
        if target_dir.is_dir() else {}
    shutil.rmtree(target_dir, ignore_errors=True)
    shutil.move(str(staging), str(target_dir))
    for name, data in saved_state.items():
        try:
            (target_dir / name).write_bytes(data)
        except OSError:
            pass
    return 0


# ── CLI ──────────────────────────────────────────────────────────────

def main() -> int:
    parser = argparse.ArgumentParser(description="Install the Aria on-demand Qt runtime.")
    parser.add_argument("action", choices=["install"])
    parser.add_argument("--older-than", default=None, help="install newest version below this")
    parser.add_argument("--target-version", default=None, help="install exactly this version")
    parser.add_argument("--exclude", default=None, help="comma-separated versions to skip")
    args = parser.parse_args()

    excluded = {v.strip() for v in args.exclude.split(",") if v.strip()} if args.exclude else set()

    _pf_open()
    signal.signal(signal.SIGTERM, _on_term)
    signal.signal(signal.SIGINT, _on_term)

    global _CUR_TMP
    try:
        _pf("S", "Resolving package versions...")
        selected = resolve(
            older_than=args.older_than,
            target_version=args.target_version,
            excluded=excluded,
        )
        if selected is None:
            print("[qt-install] no PyQt6-WebEngine version compatible with this system", file=sys.stderr)
            return 1
        wheels = [(name, wf) for name, (_v, wf) in selected.items()]
        top_version = selected[PACKAGE][0]
        print(f"[qt-install] resolved PyQt6-WebEngine=={top_version} "
              f"({len(wheels)} wheels, {sum(w['size'] for _, w in wheels) // (1024 * 1024)} MB)", flush=True)

        tmpdir = Path(tempfile.mkdtemp(prefix="aria-qt-"))
        _CUR_TMP = tmpdir
        try:
            download(wheels, tmpdir)
            rc = install(runtime_dir(), wheels, tmpdir)
            if rc == 0:
                (runtime_dir() / ".version").write_text(top_version)
                _pf("P", 100)
                _pf("S", "Done.")
                print(f"[qt-install] done, version {top_version}", flush=True)
            return rc
        finally:
            _CUR_TMP = None
            shutil.rmtree(tmpdir, ignore_errors=True)
    except Exception as e:
        print(f"[qt-install] failed: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
