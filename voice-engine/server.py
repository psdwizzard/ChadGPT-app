"""Sunlit's English reader, reduced to an offline, loopback-only WAV service."""
import json
import os
from pathlib import Path
import re
import secrets
import struct
import sys
import threading
import time
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parent
os.chdir(ROOT)
sys.path.insert(0, str(ROOT))  # Python runs in isolated mode.
os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", TOKENIZERS_PARALLELISM="false")

from normalize import normalize


def wav_header(sr):
    # Unknown length: read until the server closes the stream.
    return (b"RIFF" + struct.pack("<I", 0xFFFFFFFF) + b"WAVE" +
            b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, sr, sr * 2, 2, 16) +
            b"data" + struct.pack("<I", 0xFFFFFFFF - 36))


def passages(text):
    # Pocket tokenizes its entire input before emitting a frame. Bound that work
    # even for a whole book, and avoid breaking a sentence where possible.
    start = 0
    while start < len(text):
        end = start + 900
        if end < len(text):
            boundary = max(text.rfind(c, start, end) for c in (". ", "? ", "! ", "\n"))
            if boundary < start + 120:
                boundary = text.rfind(" ", start, end)
            if boundary > start:
                end = boundary + 1
        spoken = normalize(text[start:end])
        if spoken:
            yield spoken
        start = end


class Reader:
    def __init__(self, user_dir):
        from pocket_tts import TTSModel
        self.tts = TTSModel.load_model(config=ROOT / "english.yaml")
        if not self.tts.has_voice_cloning:
            raise RuntimeError("This model cannot use voice clips.")
        self.user_dir = user_dir
        self.builtins = {p.stem: p for p in (ROOT / "voices").glob("*.safetensors")}
        self.generation = threading.Lock()
        self.lock = threading.Lock()
        self.pending = {}
        self.stop = threading.Event()

    @lru_cache(maxsize=4)
    def voice_state(self, path):
        return self.tts.get_state_for_audio_prompt(path, truncate=True)

    def prepare(self, text, voice):
        if not isinstance(text, str) or not text.strip() or not isinstance(voice, str):
            raise ValueError()
        path = self.builtins.get(voice)
        if not path and re.fullmatch(r"[0-9a-f]{32}", voice):
            path = self.user_dir / voice / "sample.wav"
        if not path or not path.is_file():
            raise ValueError()
        # A short-lived, single-use capability for <audio>. No story text,
        # voice names or reusable server credentials in URLs or HTTP logs.
        url = "/speech/" + secrets.token_hex(24) + ".wav"
        with self.lock:
            now = time.monotonic()
            self.pending = {k: v for k, v in self.pending.items() if v[0] > now}
            if len(self.pending) >= 4:
                self.pending.pop(next(iter(self.pending)))
            self.pending[url] = (now + 60, path, text)
        return url

    def claim(self, url):
        with self.lock:
            job = self.pending.pop(url, None)
            if not job or job[0] < time.monotonic():
                return None
            self.stop.set()
            self.stop = threading.Event()
            return job[1], job[2], self.stop

    def synth_chunks(self, path, text, stop):
        import numpy as np
        # The model isn't thread safe; yield to a newer play even mid-sentence.
        with self.generation:
            if stop.is_set():
                return
            state = self.voice_state(path)
            for spoken in passages(text):
                if stop.is_set():
                    break
                for a in self.tts.generate_audio_stream(state, spoken, copy_state=True, stop=stop):
                    if stop.is_set():
                        break
                    yield (np.clip(a.detach().numpy(), -1, 1) * 32767).astype("<i2").tobytes()


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, *args):
        # BaseHTTPRequestHandler logs URLs, including the audio capability.
        pass

    def valid_host(self):
        return self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}"

    def authorized(self):
        return self.valid_host() and secrets.compare_digest(
            self.headers.get("Authorization", "").encode(), self.server.auth)

    def do_POST(self):
        if not self.authorized() or self.path != "/speech":
            return self.send_error(403)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 16 * 1024 * 1024:
                return self.send_error(413)
            request = json.loads(self.rfile.read(length))
            url = self.server.reader.prepare(request["text"], request["voice"])
        except (ValueError, KeyError, TypeError):
            return self.send_error(400)
        self.send_response(201)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(url.encode())

    def do_GET(self):
        if not self.valid_host():
            return self.send_error(403)
        if self.path == "/health":
            if not self.authorized():
                return self.send_error(403)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"ok":true,"canClone":true}')
            return
        job = self.server.reader.claim(self.path)
        if not job:
            return self.send_error(404)
        chunks = self.server.reader.synth_chunks(*job)
        try:
            first = next(chunks, None)
            if not first:
                return self.send_error(409)
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Accept-Ranges", "none")
            self.end_headers()
            self.wfile.write(wav_header(self.server.reader.tts.sample_rate))
            self.wfile.write(first)
            for chunk in chunks:
                self.wfile.write(chunk)
        except (ConnectionError, TimeoutError):
            # Stop or window closed.
            job[2].set()
        finally:
            chunks.close()


def watch_parent():
    # The pipe also closes if Electron crashes or is killed during startup.
    if os.name == "nt":
        # A blocking read here deadlocks Windows: each DLL that torch loads queries stdin's
        # type, and that waits for the pending read. Peeking never leaves one pending.
        import ctypes
        import msvcrt
        peek = ctypes.WinDLL("kernel32").PeekNamedPipe
        peek.argtypes = [ctypes.c_void_p] * 2 + [ctypes.c_ulong] + [ctypes.c_void_p] * 3
        pipe = msvcrt.get_osfhandle(sys.stdin.fileno())
        while peek(pipe, None, 0, None, None, None):
            time.sleep(1)
    else:
        while os.read(sys.stdin.fileno(), 1024):
            continue
    os._exit(0)


def serve():
    auth = ("Bearer " + os.environ.pop("CHAD_VOICE_TOKEN")).encode()
    threading.Thread(target=watch_parent, daemon=True).start()
    reader = Reader(Path(os.environ["CHAD_VOICE_USER_DIR"]))
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.reader = reader
        server.auth = auth
        print(json.dumps({"port": server.server_port}), flush=True)
        server.serve_forever()


if __name__ == "__main__":
    serve()
