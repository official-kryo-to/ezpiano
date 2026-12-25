"""Draw a falling-notes video from known notes, so the detector can be scored."""
import random

import av
import numpy as np
from PIL import Image, ImageDraw, ImageFont

import detector as d


def random_song(seconds=40, seed=1, low=24, high=103):
    rng = random.Random(seed)
    notes, busy, t = [], {}, 3.5
    while t < seconds - 3:
        kind = rng.random()
        if kind < 0.15:  # same key struck quickly several times
            k = rng.randint(55, 84)
            chords = [[k]] * 4
        elif kind < 0.3:  # neighbours together, the hard case for black keys
            k = rng.randint(50, 80)
            chords = [[k, k + 1, k + 2], [k, k + 2]]
        else:
            chords = [rng.sample(range(low, high), rng.randint(1, 4))]
        for chord in chords:
            step = rng.choice([0.125, 0.19, 0.25, 0.4])
            for k in chord:
                start = max(t, busy.get(k, 0) + 0.02)
                end = start + max(0.08, step * rng.choice([0.85, 1.0, 2.0]) - 0.02)
                if start - t < 0.01:
                    notes.append(d.Note(k, start, end))
                    busy[k] = end
            t += step
    return sorted(notes, key=lambda n: (n.start, n.midi))


def render(path, notes, seconds, fps=30, size=(1280, 720), first=21, last=108, lit=True,
           black_shade=0.62, glow=False, speed=260, title=2.0, texture=False, margin=0, letters=False):
    w, h = size
    top = int(h * 0.74)
    kb = d.Keyboard(margin, w - margin, top, top + int((h - top) * 0.62), h - 4, first, last)
    ww = kb.white_width
    right_c, left_c = np.array([110, 220, 70.0]), np.array([70, 140, 235.0])

    base = np.full((h, w, 3), 34.0)
    if texture:
        yy, xx = np.mgrid[0:h, 0:w]
        base += (12 * np.sin(xx / 60) * np.cos(yy / 45))[..., None]
    for k in range(first, last + 1):
        if k % 12 in (0, 5):
            x = int(kb.center(k) - ww / 2)
            base[:top, max(0, x)] = 70

    fonts = {b: ImageFont.load_default(size=int(ww * (0.55 if b else 1.05))) for b in (False, True)}

    def draw_letter(img, n, y1):
        """The note name at the start of the bar, white with a dark outline."""
        name = "C C# D Eb E F F# G Ab A Bb B".split()[n.midi % 12]
        x, y = int(kb.center(n.midi) - 1.5 * ww), int(y1 - 2 * ww)  # only a patch around it, that is quick
        x0, y0, x1, y1 = max(0, x), max(0, y), min(w, int(x + 3 * ww)), min(top, int(y1 + ww))
        if y1 <= y0:
            return
        pic = Image.fromarray(np.clip(img[y0:y1, x0:x1], 0, 255).astype(np.uint8))
        ImageDraw.Draw(pic).text((kb.center(n.midi) - x0, y + 2 * ww - 3 - y0), name, font=fonts[d.is_black(n.midi)],
                                 anchor="md", fill="white", stroke_width=max(1, int(ww * 0.07)), stroke_fill=(50, 55, 65))
        img[y0:y1, x0:x1] = np.asarray(pic)

    def key_rect(k):
        c = kb.center(k)
        half = 0.29 * ww if d.is_black(k) else 0.5 * ww
        return max(0, int(round(c - half))), min(w, int(round(c + half)))

    def draw_keys(img, on):
        img[top - 4:top] = (120, 20, 20)
        img[top:] = 20
        for black in (False, True):
            for k in range(first, last + 1):
                if d.is_black(k) != black:
                    continue
                a, b = key_rect(k)
                color = np.array([25, 25, 25.0]) if black else np.array([245, 245, 245.0])
                if lit and k in on:
                    color = (left_c if k < 60 else right_c) * (0.75 if black else 1.0)
                img[top:kb.split if black else kb.bottom, a + (0 if black else 1):b] = color

    container = av.open(str(path), "w")
    stream = container.add_stream("libx264", rate=fps)
    stream.width, stream.height, stream.pix_fmt = w, h, "yuv420p"
    stream.options = {"crf": "26", "preset": "veryfast"}
    stream.time_base = stream.codec_context.time_base
    for f in range(int(seconds * fps)):
        t = f / fps
        if t < title:
            img = np.full((h, w, 3), 200.0)
            img[200:400, 300:900] = (180, 60, 60)
        else:
            img = base.copy()
            for black in (False, True):
                for n in notes:
                    if d.is_black(n.midi) != black:
                        continue
                    y1, y0 = top - (n.start - t) * speed, top - (n.end - t) * speed
                    y0, y1 = min(y0, y1), max(y0, y1)
                    if y1 < 0 or y0 > top:
                        continue
                    a, b = key_rect(n.midi)
                    y0, y1 = int(max(0, round(y0))), int(min(top, round(y1)))
                    color = (left_c if n.midi < 60 else right_c) * (black_shade if black else 1.0)
                    img[y0:y1, a + 1:b - 1] = color
                    if y1 - y0 > 4:
                        img[y0:y0 + 1, a + 1:b - 1] = img[max(y0, y1 - 1):y1, a + 1:b - 1] = color * 0.5
                    if letters:
                        draw_letter(img, n, top - (n.start - t) * speed)
            on = {n.midi for n in notes if n.start <= t < n.end}
            if glow:
                for k in on:
                    c = kb.center(k)
                    xs = np.arange(w)
                    ys = np.arange(top - 90, top)
                    g = np.exp(-((xs - c) / (1.6 * ww)) ** 2)[None] * np.exp(-((top - ys) / 30.0) ** 2)[:, None]
                    img[top - 90:top] += 170 * g[..., None]
            draw_keys(img, on)
        frame = av.VideoFrame.from_ndarray(np.clip(img, 0, 255).astype(np.uint8), format="rgb24")
        for packet in stream.encode(frame):
            container.mux(packet)
    for packet in stream.encode():
        container.mux(packet)
    container.close()


def score(truth, found, tol=0.05):
    """Return (precision, recall, onset jitter in ms) after removing the constant offset."""
    shifts = []
    for n in found:
        near = [m.start - n.start for m in truth if m.midi == n.midi and abs(m.start - n.start) < 0.3]
        if near:
            shifts.append(min(near, key=abs))
    shift = float(np.median(shifts)) if shifts else 0
    left, errors, extra = list(truth), [], []
    for n in found:
        match = [m for m in left if m.midi == n.midi and abs(m.start - n.start - shift) < tol]
        if match:
            m = min(match, key=lambda m: abs(m.start - n.start - shift))
            left.remove(m)
            errors.append(abs(m.start - n.start - shift))
        else:
            extra.append(n)
    hit = len(errors)
    return hit / max(1, len(found)), hit / len(truth), 1000 * float(np.mean(errors)) if errors else 0, left, extra
