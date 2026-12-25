"""The video helper that ships inside the ezpiano desktop app: reads the notes from the picture of a
falling-notes piano video (detector.py).

    pianovideo serve                 JSON lines on stdin / stdout, used by the ezpiano window

Protocol of `serve`: every request is one line {"id": n, "cmd": ..., ...}. Every answer is one line
{"id": n, "ok": true, "result": ...} or {"id": n, "ok": false, "error": "..."}; long jobs also send
{"id": n, "progress": 0..1}. {"cmd": "cancel"} stops the job that is running. Jobs run one at a time.
"""
from __future__ import annotations

import base64
import contextlib
import io
import json
import os
import sys
import threading
import traceback
from pathlib import Path

if getattr(sys, "frozen", False):  # PyInstaller: make the bundled modules importable like from source
    sys.path.insert(0, str(Path(sys.executable).parent))


_out_lock = threading.Lock()
_proto = sys.stdout  # the protocol stream; serve() points sys.stdout at stderr so stray prints can't break it


def _send(obj) -> None:
    with _out_lock:
        _proto.write(json.dumps(obj) + "\n")
        _proto.flush()


def _keyboard_dict(kb):
    return {"left": float(kb.left), "right": float(kb.right), "top": int(kb.top), "split": int(kb.split),
            "bottom": int(kb.bottom), "first": int(kb.first), "last": int(kb.last),
            "offsets": {str(k): float(v) for k, v in kb.offsets.items()}}


class Server:
    def __init__(self):
        import detector as d

        self.d = d
        self.reader = None
        self.cancel = False
        self.lock = threading.Lock()

    def handle(self, msg):
        cmd = msg.get("cmd")
        if cmd == "cancel":
            self.cancel = True
            return
        if cmd == "quit":
            os._exit(0)
        threading.Thread(target=self._run, args=(msg.get("id"), cmd, msg), daemon=True).start()

    def _run(self, id_, cmd, msg):
        d = self.d
        # open and detect share the loaded video, so they take turns; copying the sound can run alongside
        with self.lock if cmd in ("open", "detect") else contextlib.nullcontext():
            if cmd in ("open", "detect"):
                self.cancel = False

            def progress(x):
                if self.cancel:
                    raise d.Cancelled()
                _send({"id": id_, "progress": round(float(x), 4)})

            try:
                job = getattr(self, f"do_{cmd}", None)
                if job is None:
                    raise d.DetectError(f"Unknown command: {cmd}")
                _send({"id": id_, "ok": True, "result": job(msg, progress)})
            except d.Cancelled:
                _send({"id": id_, "ok": False, "error": "Cancelled.", "cancelled": True})
            except d.DetectError as error:
                _send({"id": id_, "ok": False, "error": str(error)})
            except Exception as error:  # details go to stderr, which the app logs
                traceback.print_exc()
                _send({"id": id_, "ok": False, "error": f"Something went wrong: {error}"})

    def do_ping(self, msg, progress):
        return "pong"

    def do_open(self, msg, progress):
        """Find the piano in a video. Returns the keyboard lines and a preview picture."""
        from PIL import Image

        d = self.d
        reader = d.VideoReader(Path(msg["path"]))
        kb = reader.prepare()
        h, w = reader.background.shape[:2]
        found = kb is not None
        if kb is None:  # a starting guess the user can drag into place
            reader.keyboard = kb = d.Keyboard(0, w, int(h * 0.75), int(h * 0.9), h, 21, 108)
        self.reader = reader
        img = Image.fromarray(reader.preview)
        img.thumbnail((1280, 720))
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=85)
        return {"found": found, "keyboard": _keyboard_dict(kb), "width": w, "height": h,
                "duration": float(reader.duration),
                "preview": "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()}

    def do_detect(self, msg, progress):
        """Read the notes from the picture. Notes are [midi, start, end, velocity, hand]; hand 0 = right."""
        d = self.d
        if self.reader is None:
            raise d.DetectError("Open a video first.")
        kb = self.reader.keyboard
        for k, v in (msg.get("keyboard") or {}).items():
            if k in ("left", "right"):
                setattr(kb, k, float(v))
            elif k in ("top", "split", "bottom", "first", "last"):
                setattr(kb, k, int(v))
        result = self.reader.detect(progress, lambda: self.cancel, msg.get("method", "auto"))
        notes = [[int(n.midi), round(float(n.start), 4), round(float(n.end), 4), int(n.velocity), int(n.hand)]
                 for n in result.notes]
        return {"notes": notes, "method": result.method, "agreement": float(result.agreement)}

    def do_audio(self, msg, progress):
        """Copy the sound of a video into its own file, for listening and for the audio model."""
        return extract_audio(Path(msg["path"]), Path(msg["out"]))


def extract_audio(src: Path, out_base: Path):
    """Write the first audio track of src next to out_base (extension chosen by codec). None if silent."""
    import av

    with av.open(str(src)) as inp:
        if not inp.streams.audio:
            return None
        a = inp.streams.audio[0]
        ext = {"aac": ".m4a", "mp3": ".mp3", "opus": ".webm", "vorbis": ".webm"}.get(a.codec_context.name)
        if ext:
            dst = out_base.with_suffix(ext)
            try:
                with av.open(str(dst), "w") as out:
                    o = out.add_stream_from_template(a)
                    for packet in inp.demux(a):
                        if packet.dts is None:
                            continue
                        packet.stream = o
                        out.mux(packet)
                return str(dst)
            except Exception:
                traceback.print_exc()
                inp.seek(0)
        dst = out_base.with_suffix(".m4a")  # anything else: turn it into AAC
        with av.open(str(dst), "w") as out:
            o = out.add_stream("aac", rate=a.rate or 44100)
            o.bit_rate = 160_000
            for frame in inp.decode(a):
                frame.pts = None
                for packet in o.encode(frame):
                    out.mux(packet)
            for packet in o.encode(None):
                out.mux(packet)
        return str(dst)


def serve():
    global _proto
    _proto, sys.stdout = sys.stdout, sys.stderr
    server = Server()
    _send({"id": 0, "ok": True, "result": "ready"})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            server.handle(json.loads(line))
        except ValueError:
            print("bad request:", line, file=sys.stderr)
    os._exit(0)  # the app closed the pipe


def main():
    if sys.argv[1:2] != ["serve"]:
        print(__doc__)
        return
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass
    serve()


if __name__ == "__main__":
    main()
