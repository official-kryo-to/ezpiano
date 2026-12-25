"""Score the detector on drawn videos: python tests/score_detector.py <empty folder> [-v]"""
import concurrent.futures as cf
import pathlib
import sys
import time

sys.path[:0] = [str(pathlib.Path(__file__).parent.parent), str(pathlib.Path(__file__).parent)]
import detector as d
import make_video as mv

CASES = {
    "normal 30fps": dict(),
    "normal 60fps": dict(fps=60, speed=330),
    "keys do not light up": dict(lit=False),
    "same shade for black": dict(black_shade=1.0),
    "glow + textured background": dict(glow=True, texture=True),
    "61 keys, margins": dict(first=36, last=96, margin=60),
    "360p": dict(size=(640, 360), speed=140),
    "notes rise": dict(speed=-260, lit=True),
    "letters on the bars": dict(first=36, last=84, letters=True),
}



def run(name, options, out):
    low, high = (36, options["last"] - 1) if options.get("first") else (21, 107)
    song = mv.random_song(40, seed=3, low=low, high=high)
    path = out / (name.replace(" ", "_").replace("+", "and") + ".mp4")
    if not path.exists():
        mv.render(path, song, 40, **options)
    started = time.time()
    reader = d.VideoReader(path)
    kb = reader.prepare()
    if kb is None:
        return f"{name:28} KEYBOARD NOT FOUND", ""
    result = reader.detect()
    p, r, jitter, missed, extra = mv.score(song, result.notes)
    line = (f"{name:28} keys {kb.first}-{kb.last}  speed {result.speed:7.1f}  precision {p:.3f}  recall {r:.3f}"
            f"  timing {jitter:.1f} ms  agree {result.agreement:.2f}  [{result.method}]  {time.time() - started:.0f}s")

    def show(notes):
        return " ".join(f"{n.midi}{'b' if d.is_black(n.midi) else 'w'}@{n.start:.2f}-{n.end:.2f}" for n in notes[:14])
    return line, f"   missed {len(missed)}: {show(missed)}\n   extra {len(extra)}: {show(extra)}"


if __name__ == "__main__":
    out = pathlib.Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    with cf.ProcessPoolExecutor(6) as pool:
        for line, detail in pool.map(run, CASES, CASES.values(), [out] * len(CASES)):
            print(line)
            if "-v" in sys.argv:
                print(detail)
