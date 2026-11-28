"""Single-reader CDDA stream with a read-ahead ring buffer."""

from __future__ import annotations

import subprocess
import threading
import time
from dataclasses import dataclass

from app._binaries import clean_env, resolve_bin

SAMPLE_RATE = 44100
CHANNELS = 2
BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * 2
DEFAULT_BUFFER_SECONDS = 30
READ_CHUNK = 65536
STREAMING_WAV_SIZE = 0xFFFFFFFF


def wav_header() -> bytes:
    """44-byte PCM WAV header for an open-ended stream."""
    block_align = CHANNELS * 2
    byte_rate = SAMPLE_RATE * block_align
    return (
        b"RIFF" + STREAMING_WAV_SIZE.to_bytes(4, "little") + b"WAVE"
        + b"fmt " + (16).to_bytes(4, "little")
        + (1).to_bytes(2, "little") + CHANNELS.to_bytes(2, "little")
        + SAMPLE_RATE.to_bytes(4, "little") + byte_rate.to_bytes(4, "little")
        + block_align.to_bytes(2, "little") + (16).to_bytes(2, "little")
        + b"data" + STREAMING_WAV_SIZE.to_bytes(4, "little")
    )


class RingBuffer:
    def __init__(self, capacity: int):
        self.capacity = max(READ_CHUNK, int(capacity))
        self._buf = bytearray(self.capacity)
        self._write_pos = 0
        self._playhead = 0
        self._playhead_set = False
        self._readers: dict[int, int] = {}
        self._critical: set[int] = set()
        self._next_id = 1
        self._closed = False
        self._finished = False
        self._cond = threading.Condition()

    @property
    def write_pos(self) -> int:
        return self._write_pos

    def append(self, data: bytes) -> bool:
        view = memoryview(data)
        while view:
            with self._cond:
                while not self._closed:
                    cursors = [self._readers[rid] for rid in self._critical
                               if rid in self._readers]
                    if self._playhead_set:
                        cursors.append(self._playhead)
                    floor = min(cursors) if cursors else 0
                    if self._write_pos - floor < self.capacity:
                        break
                    self._cond.wait(timeout=0.5)
                if self._closed:
                    return False
                offset = self._write_pos % self.capacity
                count = min(len(view), self.capacity - offset)
                self._buf[offset:offset + count] = view[:count]
                self._write_pos += count
                self._cond.notify_all()
            view = view[count:]
        return True

    def open_reader(self, start: int, critical: bool) -> "StreamReader":
        with self._cond:
            floor = max(0, self._write_pos - self.capacity)
            offset = max(0, min(int(start), self._write_pos))
            offset = max(offset, floor)
            rid = self._next_id
            self._next_id += 1
            self._readers[rid] = offset
            if critical:
                self._critical.add(rid)
            self._cond.notify_all()
            return StreamReader(self, rid, offset, critical)

    def read(self, rid: int, max_bytes: int, timeout: float = 1.0) -> bytes | None:
        deadline = time.monotonic() + max(0.0, float(timeout))
        with self._cond:
            while not self._closed:
                offset = self._readers.get(rid, 0)
                floor = max(0, self._write_pos - self.capacity)
                if offset < floor:
                    offset = floor
                    self._readers[rid] = offset
                if self._write_pos > offset:
                    count = min(int(max_bytes), self._write_pos - offset)
                    start = offset % self.capacity
                    end = start + count
                    if end <= self.capacity:
                        data = bytes(self._buf[start:end])
                    else:
                        data = bytes(self._buf[start:]) + bytes(self._buf[:end - self.capacity])
                    self._readers[rid] = offset + count
                    self._cond.notify_all()
                    return data
                if self._finished:
                    return b""
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                self._cond.wait(timeout=min(remaining, 0.25))
            return b""

    def set_playhead(self, offset: int) -> None:
        with self._cond:
            self._playhead = max(0, int(offset))
            self._playhead_set = True
            self._cond.notify_all()

    def close_reader(self, rid: int) -> None:
        with self._cond:
            self._readers.pop(rid, None)
            self._critical.discard(rid)
            self._cond.notify_all()

    def finish(self) -> None:
        with self._cond:
            self._finished = True
            self._cond.notify_all()

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()

    @property
    def closed(self) -> bool:
        return self._closed


class StreamReader:
    def __init__(self, ring: RingBuffer, rid: int, offset: int, critical: bool):
        self.ring = ring
        self.rid = rid
        self.offset = offset
        self.critical = critical
        self._closed = False

    def read(self, max_bytes: int = READ_CHUNK, timeout: float = 1.0) -> bytes | None:
        if self._closed:
            return b""
        return self.ring.read(self.rid, max_bytes, timeout)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self.ring.close_reader(self.rid)


@dataclass
class _StreamState:
    ring: RingBuffer
    proc: subprocess.Popen
    thread: threading.Thread
    stop_event: threading.Event


class CDStream:
    def __init__(self):
        self._lock = threading.Lock()
        self._state: _StreamState | None = None
        self._session = 0

    @property
    def active(self) -> bool:
        with self._lock:
            return self._state is not None and self._state.ring.closed is False

    @property
    def session(self) -> int:
        with self._lock:
            return self._session

    def start(self, device: str, start_lba: int, buffer_seconds: int = DEFAULT_BUFFER_SECONDS) -> bool:
        device = str(device or "")
        if not device:
            return False
        self.stop()
        ring = RingBuffer(int(buffer_seconds) * BYTES_PER_SECOND)
        ring.set_playhead(0)
        stop_event = threading.Event()
        start_sec = max(0.0, float(start_lba or 0) / 75.0)
        cmd = [
            resolve_bin("ffmpeg", "FFMPEG_BIN"),
            "-hide_banner", "-loglevel", "error",
            "-f", "libcdio", "-paranoia_mode", "disable",
            "-ss", f"{start_sec:.3f}",
            "-i", device,
            "-f", "s16le", "-acodec", "pcm_s16le",
            "-ar", str(SAMPLE_RATE), "-ac", str(CHANNELS),
            "pipe:1",
        ]
        try:
            proc = subprocess.Popen(
                cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                stdin=subprocess.DEVNULL, env=clean_env(),
                start_new_session=True,
            )
        except Exception as exc:
            print(f"[CDStream] failed to start ffmpeg: {exc}")
            return False

        print(f"[CDStream] start {device} lba={start_lba} buffer={buffer_seconds}s")
        def pump() -> None:
            try:
                while not stop_event.is_set():
                    chunk = proc.stdout.read(READ_CHUNK) if proc.stdout else b""
                    if not chunk:
                        break
                    if not ring.append(chunk):
                        break
                if not stop_event.is_set():
                    print("[CDStream] reader reached end")
            except Exception as exc:
                print(f"[CDStream] reader failed: {exc}")
            finally:
                try:
                    if stop_event.is_set():
                        ring.close()
                    else:
                        ring.finish()
                except Exception:
                    pass
                try:
                    if proc.poll() is None:
                        proc.kill()
                except Exception:
                    pass

        thread = threading.Thread(target=pump, name="aria-cd-stream", daemon=True)
        state = _StreamState(ring=ring, proc=proc, thread=thread, stop_event=stop_event)
        with self._lock:
            self._state = state
            self._session += 1
        thread.start()
        time.sleep(0.05)
        if proc.poll() is not None and not ring.write_pos:
            print("[CDStream] ffmpeg exited before producing audio")
            self.stop()
            return False
        return True

    def open_reader(self, start: int = 0, critical: bool = False) -> StreamReader | None:
        with self._lock:
            state = self._state
        if not state or state.ring.closed:
            return None
        return state.ring.open_reader(start, critical)

    def set_playhead(self, offset: int) -> None:
        with self._lock:
            state = self._state
        if state and not state.ring.closed:
            state.ring.set_playhead(offset)

    def stop(self) -> None:
        with self._lock:
            state = self._state
            self._state = None
        if not state:
            return
        state.stop_event.set()
        try:
            state.ring.close()
        except Exception:
            pass
        try:
            if state.proc.poll() is None:
                state.proc.terminate()
        except Exception:
            pass
        try:
            state.thread.join(timeout=0.35)
        except Exception:
            pass
        try:
            if state.proc.poll() is None:
                state.proc.kill()
        except Exception:
            pass


_stream = CDStream()


def get_stream() -> CDStream:
    return _stream
