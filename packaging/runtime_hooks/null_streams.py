# Runtime hook: keep the app alive when launched without a console.
# In windowed/frozen runs sys.stdout/stderr can be None; the app prints a lot
# (debug logs, web bridge output), so give them a no-op writer instead of None.
import sys


class _NullStream:
    def write(self, *args, **kwargs):
        return None

    def flush(self, *args, **kwargs):
        return None

    def isatty(self):
        return False


if sys.stdout is None:
    sys.stdout = _NullStream()
if sys.stderr is None:
    sys.stderr = _NullStream()
