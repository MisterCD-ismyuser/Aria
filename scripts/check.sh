#!/bin/bash
# Project checks: syntax, lint, frontend build, Python compile, and unit tests.
set -u

V8_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$V8_DIR"

PYTHON_BIN="${PYTHON_BIN:-python3}"
PY_CACHE="${TMPDIR:-/tmp}/aria-check-pycache"
# Reduce this by at least 10 each release as unused-variable warnings are fixed.
ESLINT_MAX_WARNINGS="${ESLINT_MAX_WARNINGS:-63}"
ERRORS=0

fail() {
    echo "  FAIL: $*"
    ERRORS=$((ERRORS + 1))
}

echo "=== Syntax Check (root JS) ==="
for f in *.js; do
    [ "$f" = "eslint.config.js" ] && continue
    [ "$f" = "package.json" ] && continue
    if node --input-type=module --check < "$f" >/dev/null 2>&1; then
        echo "  OK: $f"
    else
        fail "$f (syntax error)"
    fi
done

echo ""
echo "=== Syntax Check (src JS) ==="
while IFS= read -r f; do
    if node --input-type=module --check < "$f" >/dev/null 2>&1; then
        echo "  OK: $f"
    else
        fail "$f (syntax error)"
    fi
done < <(find src -name "*.js" 2>/dev/null | sort)

echo ""
echo "=== Frontend Build (temp) ==="
TMP_BUILD="${TMPDIR:-/tmp}/aria-frontend-check"
VITE_LOG="${TMPDIR:-/tmp}/aria-vite-check.log"
rm -rf "$TMP_BUILD"
if node node_modules/vite/bin/vite.js build \
    --outDir "$TMP_BUILD" --emptyOutDir --logLevel warn >"$VITE_LOG" 2>&1; then
    echo "  OK: Vite frontend build"
else
    tail -40 "$VITE_LOG"
    fail "frontend build"
fi

echo ""
echo "=== Python Compile ==="
if PYTHONPYCACHEPREFIX="$PY_CACHE" "$PYTHON_BIN" -m compileall -q app main.py; then
    echo "  OK: app/ and main.py"
else
    fail "Python compile errors"
fi

echo ""
echo "=== Python Unit Tests ==="
if [ -d tests ]; then
    if PYTHONPATH=. PYTHONPYCACHEPREFIX="$PY_CACHE" "$PYTHON_BIN" -m unittest discover -s tests -t .; then
        echo "  OK: tests/"
    else
        fail "unit tests"
    fi
else
    echo "  SKIP: no tests/ directory"
fi

echo ""
echo "=== ESLint (root + src JS; warning budget: $ESLINT_MAX_WARNINGS) ==="
if npx --no-install eslint "*.js" "src/**/*.js" \
    --ignore-pattern eslint.config.js --ignore-pattern package.json \
    --ignore-pattern node_modules --ignore-pattern dist \
    --max-warnings "$ESLINT_MAX_WARNINGS"; then
    echo "  OK: ESLint"
else
    fail "ESLint errors or warning budget exceeded"
fi

echo ""
if [ "$ERRORS" -gt 0 ]; then
    echo "RESULT: $ERRORS check(s) failed"
    exit 1
fi
echo "RESULT: all checks passed"
