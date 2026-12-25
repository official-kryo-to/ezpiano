"""Turn a falling-notes piano video into a list of notes.

Two independent readings are taken from the video and then combined:

* "lights"  - the colour of every key on the drawn keyboard, frame by frame.
* "falling" - the coloured bars in a band above the keyboard. Every frame shows
  the same bar at a slightly different height, so all frames are stacked into
  one long strip (time x key). That gives timing finer than the frame rate.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import av
import numpy as np

WHITE_CLASSES = [0, 2, 4, 5, 7, 9, 11]
# Position of each black key in white-key widths, measured from the C.
BLACK_BASE = {1: 1.0, 3: 2.0, 6: 4.0, 8: 5.0, 10: 6.0}
BLACK_OFFSET = {1: -0.1, 3: 0.1, 6: -0.13, 8: 0.0, 10: 0.13}
BLACK_ORDER = [1, 3, 6, 8, 10]

STRIP_DT = 0.005  # seconds per row of the stacked strip
MIN_REPEAT = 0.07  # nobody strikes one key faster than this, in seconds
SPLIT_DEPTH = 0.87  # between two notes the colour drops below this share of the notes' own


class DetectError(Exception):
    """A problem worth showing to the user as is."""


class Cancelled(Exception):
    pass


@dataclass(eq=False)
class Note:
    midi: int
    start: float
    end: float
    velocity: int = 80
    hand: int = 0  # 0 = right / only, 1 = left
    color: tuple = (90, 200, 120)


def is_black(midi: int) -> bool:
    return midi % 12 in BLACK_BASE


def white_index(midi: int) -> int:
    """Number of white keys between MIDI 0 (a C) and this white key."""
    return midi // 12 * 7 + WHITE_CLASSES.index(midi % 12)


def white_midi(index: int) -> int:
    return index // 7 * 12 + WHITE_CLASSES[index % 7]


@dataclass
class Keyboard:
    left: float  # x of the left edge of the first white key
    right: float  # x of the right edge of the last white key
    top: int  # first row of the keyboard
    split: int  # row where the black keys end
    bottom: int  # last row of the white keys
    first: int  # MIDI number of the first white key
    last: int  # MIDI number of the last white key
    offsets: dict = field(default_factory=lambda: dict(BLACK_OFFSET))

    @property
    def white_width(self) -> float:
        return (self.right - self.left) / (white_index(self.last) - white_index(self.first) + 1)

    @property
    def keys(self) -> list[int]:
        return list(range(self.first, self.last + 1))

    def center(self, midi: int) -> float:
        base = white_index(self.first)
        pc = midi % 12
        if pc in BLACK_BASE:
            pos = midi // 12 * 7 + BLACK_BASE[pc] + self.offsets[pc]
        else:
            pos = white_index(midi) + 0.5
        return self.left + (pos - base) * self.white_width

    def shift_octave(self, n: int) -> None:
        if self.first + 12 * n >= 0 and self.last + 12 * n <= 127:
            self.first += 12 * n
            self.last += 12 * n


# --------------------------------------------------------------------------
# Reading the video
# --------------------------------------------------------------------------

def _open(path):
    container = av.open(str(path))
    if not container.streams.video:
        container.close()
        raise DetectError("That file has no video in it.")
    stream = container.streams.video[0]
    stream.thread_type = "AUTO"
    return container, stream


def _duration(container, stream) -> float:
    if stream.duration:
        return float(stream.duration * stream.time_base)
    if container.duration:
        return container.duration / 1e6
    raise DetectError("Could not read how long the video is.")


def sample_frames(path, spots=48, burst_spots=10, burst=14):
    """Return (still frames, bursts of consecutive frames, duration)."""
    container, stream = _open(path)
    try:
        duration = _duration(container, stream)
        stills = []
        for t in np.linspace(duration * 0.04, duration * 0.94, spots):
            container.seek(int(t * 1e6))
            for frame in container.decode(stream):
                stills.append(frame.to_ndarray(format="rgb24"))
                break
        bursts = []
        for t in np.linspace(duration * 0.12, duration * 0.85, burst_spots):
            container.seek(int(t * 1e6))
            group = []
            for frame in container.decode(stream):
                group.append((frame.time, frame.to_ndarray(format="rgb24")))
                if len(group) >= burst:
                    break
            bursts.append(group)
    finally:
        container.close()
    if not stills:
        raise DetectError("Could not read any pictures from that video.")
    shape = stills[0].shape
    return [s for s in stills if s.shape == shape], bursts, duration


def background(stills) -> np.ndarray:
    """The picture with everything that moves removed."""
    out = np.empty(stills[0].shape, np.uint8)
    for y in range(0, out.shape[0], 90):  # in slices, to keep memory low
        out[y:y + 90] = np.median(np.stack([s[y:y + 90] for s in stills]), axis=0)
    return out


# --------------------------------------------------------------------------
# Finding the keyboard
# --------------------------------------------------------------------------

def _dark_runs(row):
    lo, hi = np.percentile(row, [8, 85])
    if hi - lo < 50:
        return None
    dark = np.concatenate([[0], (row < (lo + hi) / 2).astype(np.int8), [0]])
    edges = np.flatnonzero(np.diff(dark))
    starts, ends = edges[::2], edges[1::2]
    widths = ends - starts
    if len(widths) < 5:
        return None
    typical = np.median(widths[widths >= 0.5 * np.percentile(widths, 80)])
    keep = (widths > 0.55 * typical) & (widths < 1.6 * typical)
    return (starts[keep] + ends[keep]) / 2


def _match_pattern(centers):
    """Match gaps between dark runs to the 2-3-2-3 black key pattern."""
    if centers is None or len(centers) < 7:
        return None
    gaps = np.diff(centers)
    small = np.median(gaps[gaps <= np.median(gaps) * 1.25])
    if gaps.min() < 0.6 * small or gaps.max() > 2.4 * small:
        return None
    wide = gaps > 1.36 * small
    expected = np.array([False, True, False, False, True])  # after C#, D#, F#, G#, A#
    for phase in range(5):
        if np.array_equal(wide, expected[(np.arange(len(gaps)) + phase) % 5]):
            return phase
    return None


def find_keyboard(bg: np.ndarray) -> Keyboard | None:
    gray = bg.astype(np.float32) @ np.array([0.299, 0.587, 0.114], np.float32)
    height, width = gray.shape
    hits = {}
    for y in range(int(height * 0.25), height):
        centers = _dark_runs(gray[y])
        phase = _match_pattern(centers)
        if phase is not None:
            hits[y] = (phase, centers)
    if not hits:
        return None

    # Longest stretch of rows that agree on how many black keys there are.
    best, run = [], []
    for y in sorted(hits):
        same = run and y - run[-1] <= 3 and hits[y][0] == hits[run[-1]][0] \
            and len(hits[y][1]) == len(hits[run[-1]][1])
        run = run + [y] if same else [y]
        if len(run) * len(hits[y][1]) > len(best) * (len(hits[best[-1]][1]) if best else 0):
            best = run
    if len(best) < 6:
        return None
    phase = hits[best[0]][0]
    centers = np.median([hits[y][1] for y in best], axis=0)
    top, split = best[0], best[-1] + 1

    index = np.arange(len(centers)) + phase
    classes = [BLACK_ORDER[i % 5] for i in index]
    base = index // 5 * 7 + np.array([BLACK_BASE[c] for c in classes])
    guess = base + np.array([BLACK_OFFSET[c] for c in classes])
    w, x0 = np.polyfit(guess, centers, 1)  # x0 = x of the C that starts octave 0
    if np.abs(np.polyval([w, x0], guess) - centers).max() > 0.35 * w:
        return None
    offsets = {}
    for c in BLACK_ORDER:
        rest = [(x - x0) / w - b for x, b, k in zip(centers, base, classes) if k == c]
        offsets[c] = float(np.clip(np.median(rest), -0.3, 0.3)) if rest else BLACK_OFFSET[c]

    # Rows below the black keys that still look like white keys.
    first_white, last_white = int(base[0]) - 1, int(base[-1])
    mids = np.clip(x0 + (np.arange(first_white, last_white + 1) + 0.5) * w, 0, width - 1).astype(int)
    probe = min(height - 1, split + max(2, (split - top) // 6))
    level = np.median(gray[probe, mids])
    bottom = split
    while bottom < height and np.median(gray[bottom, mids]) > 0.6 * level:
        bottom += 1
    if bottom - split < 4:
        bottom = min(height, split + max(4, (split - top) // 2))

    def looks_white(i):
        x = x0 + (i + 0.5) * w
        if x - 0.4 * w < 0 or x + 0.4 * w > width:
            return False
        rows = gray[split + (bottom - split) // 5: split + (bottom - split) * 3 // 5 + 1]
        return np.median(rows[:, int(x - 0.2 * w): int(x + 0.2 * w) + 1]) > 0.7 * level

    # E/F and B/C have no black key between them, so there may be one more.
    if classes[0] in (1, 6) and looks_white(first_white - 1):
        first_white -= 1
    if classes[-1] in (3, 10) and looks_white(last_white + 1):
        last_white += 1

    # The octave is not visible in the picture: assume the keyboard is centred
    # like a real one (exact for 88 keys, the user can shift it otherwise).
    octave = min(range(0, 10), key=lambda o: abs(
        (white_midi(first_white + 7 * o + 7) + white_midi(last_white + 7 * o + 7)) / 2 - 12 - 64.5))
    first, last = (white_midi(i + 7 * octave + 7) - 12 for i in (first_white, last_white))
    return Keyboard(float(x0 + first_white * w), float(x0 + (last_white + 1) * w),
                    int(top), int(split), int(bottom), first, last, offsets)


# --------------------------------------------------------------------------
# Speed of the falling notes
# --------------------------------------------------------------------------

def fall_speed(bursts, bg, kb: Keyboard):
    """Pixels per second (negative = notes rise). Returns (speed, quality 0-1)."""
    y0, y1 = int(kb.top * 0.06), int(kb.top * 0.96)
    x0, x1 = max(0, int(kb.left)), int(kb.right)
    n = y1 - y0
    if n < 40:
        return 0.0, 0.0
    ref = bg[y0:y1, x0:x1:7].astype(np.int16)
    curves = []  # (seconds between the two frames, correlation per shift)
    for group in bursts:
        spectra = []
        for t, img in group:
            if img.shape != bg.shape:
                continue
            moving = np.abs(img[y0:y1, x0:x1:7].astype(np.int16) - ref).max(axis=2).astype(np.float32)
            moving[moving < 18] = 0
            edge = np.diff(moving, axis=0)
            spectra.append((t, np.fft.rfft(edge, 2 * n, axis=0), float((edge ** 2).sum())))
        for lag in (1, 2, 4, 7, 11):
            for i in range(0, len(spectra) - lag, 3):
                (ta, fa, ea), (tb, fb, eb) = spectra[i], spectra[i + lag]
                if min(ea, eb) < 1e4 or tb <= ta:
                    continue
                c = np.fft.irfft((np.conj(fa) * fb).sum(axis=1), 2 * n) / np.sqrt(ea * eb)
                curves.append((tb - ta, c))
    if len(curves) < 4:
        return 0.0, 0.0

    def score(v):
        total = 0.0
        for dt, c in curves:
            s = v * dt
            if abs(s) > 0.8 * n:
                continue
            i = int(np.floor(s))
            total += c[i] * (1 - (s - i)) + c[i + 1] * (s - i)
        return total / len(curves)

    h = bg.shape[0]
    speeds = np.arange(0.06 * h, 3.0 * h, max(1.0, 0.003 * h))
    speeds = np.concatenate([speeds, -speeds])
    v = speeds[int(np.argmax([score(s) for s in speeds]))]
    for step in (0.5, 0.1):
        near = v + np.arange(-12, 13) * step
        v = near[int(np.argmax([score(s) for s in near]))]
    return float(v), float(np.clip(score(v), 0, 1))


# --------------------------------------------------------------------------
# Going through the whole video
# --------------------------------------------------------------------------

@dataclass
class Scan:
    times: np.ndarray  # time of each frame
    lights: np.ndarray  # [frame, key] how far the key is from its resting colour
    light_colors: np.ndarray  # [frame, key, 3]
    visible: np.ndarray  # [frame] is the keyboard on screen
    strip: np.ndarray | None  # [row, sample, 3] stacked colour
    strip_bg: np.ndarray | None
    speed: float
    peak: np.ndarray | None = None  # [row, left/middle/right, key] strongest colour across a bar

    @property
    def frame(self) -> float:
        return float(np.median(np.diff(self.times)))


def _columns(center, half, width):
    a = int(round(center - half))
    return np.clip(np.linspace(a, max(a, int(round(center + half))), 3).round().astype(int), 0, width - 1)


def _side_reach(midi, kb):
    """How far left and right of a key's centre to read its bar.

    A black bar covers parts of two white bars, usually more of one than of the
    other. The side with the small part is read further out, past the border.
    """
    if not is_black(midi):
        return 0.0, 0.0
    offset = kb.offsets[midi % 12]
    if abs(offset) < 0.04:
        return 0.17, 0.17
    return (0.12, 0.2) if offset < 0 else (0.2, 0.12)


def scan_video(path, kb: Keyboard, bg, speed, duration, progress, cancelled) -> Scan:
    height, width = bg.shape[:2]
    w = kb.white_width
    keys = kb.keys
    black = np.array([is_black(k) for k in keys])
    centers = [kb.center(k) for k in keys]

    # Where to look on the keys themselves.
    span_b, span_w = kb.split - kb.top, kb.bottom - kb.split
    rows_b = np.unique(np.linspace(kb.top + 0.45 * span_b, kb.top + 0.85 * span_b, 6).astype(int))
    rows_w = np.unique(np.linspace(kb.split + 0.2 * span_w, kb.split + 0.65 * span_w, 6).astype(int))
    key_cols = np.stack([_columns(c, 0.12 * w if b else 0.2 * w, width) for c, b in zip(centers, black)])

    def key_colors(img):
        out = np.empty((len(keys), 3), np.float32)
        out[black] = img[rows_b][:, key_cols[black]].mean(axis=(0, 2))
        out[~black] = img[rows_w][:, key_cols[~black]].mean(axis=(0, 2))
        return out

    rest = key_colors(bg)

    def covered(lights):
        """True when a title or fade hides the piano: most white or most black keys look wrong."""
        parts = [np.median(lights[..., g], axis=-1) for g in (black, ~black) if g.any()]
        return np.max(parts, axis=0) >= 28

    # Where to look for falling bars. White bars are read at their centre; black
    # ones on both sides, because a white bar can reach under one side only.
    strip = count = strip_bg = peak = None
    if speed:
        reach = [_side_reach(k, kb) for k in keys]
        cols = np.stack([_columns(c - a * w, 0.05 * w, width) for c, (a, _) in zip(centers, reach)]
                        + [_columns(c + b * w, 0.05 * w, width) for c, (_, b) in zip(centers, reach)])
        # Across the whole bar. A letter printed on it always leaves some colour in
        # every row, the gap before the next note does not.
        spots = np.array([[-0.18, -0.1, -0.05, 0, 0.05, 0.1, 0.18] if b
                          else [-0.42, -0.36, -0.14, 0, 0.14, 0.36, 0.42] for b in black])
        across = np.clip(np.round(np.array(centers)[:, None] + spots * w - 0.5).astype(int), 0, width - 1)
        gap = max(1, int(np.ceil(abs(speed) * STRIP_DT)))
        band = np.arange(int(kb.top * 0.62), int(kb.top * 0.955), gap)
        lead = (kb.top - band) / speed  # seconds until each row reaches the keys
        pad = float(np.abs(lead).max()) + 0.1
        n = int((duration + 2 * pad + 1) / STRIP_DT)
        strip = np.zeros((n, len(cols), 3), np.float32)
        count = np.zeros(n, np.float32)
        band_bg = bg[band][:, cols].mean(axis=2).astype(np.float32)
        strip_bg = band_bg.mean(axis=0)
        peak = np.zeros((n, 3, len(keys)), np.float32)
        across_bg = bg[band][:, across].astype(np.int16)

    times, light_colors = [], []
    container, stream = _open(path)
    try:
        for i, frame in enumerate(container.decode(stream)):
            if i % 30 == 0:
                if cancelled():
                    raise Cancelled()
                progress(min(1.0, (frame.time or 0) / duration))
            if frame.time is None:
                continue
            img = frame.to_ndarray(format="rgb24")
            if img.shape != bg.shape:
                continue
            colors = key_colors(img)
            times.append(frame.time)
            light_colors.append(colors)
            if strip is not None and not covered(np.abs(colors - rest).max(axis=1)):
                rows = np.floor((frame.time + lead + pad) / STRIP_DT).astype(int)
                ok = (rows >= 0) & (rows < n)
                sample = img[band][:, cols].mean(axis=2, dtype=np.float32)
                strip[rows[ok]] += (sample - band_bg + strip_bg)[ok]
                count[rows[ok]] += 1
                change = np.abs(img[band][:, across] - across_bg).max(axis=3)
                sides = np.stack([change[:, :, :2].max(axis=2), change[:, :, 2:5].max(axis=2),
                                  change[:, :, 5:].max(axis=2)], axis=1)
                peak[rows[ok]] += sides[ok]
    finally:
        container.close()
    if len(times) < 10:
        raise DetectError("The video is too short to read.")

    light_colors = np.array(light_colors)
    lights = np.abs(light_colors - rest).max(axis=2)
    visible = ~covered(lights)
    if strip is not None:
        seen = count > 0
        strip[seen] /= count[seen, None, None]
        peak[seen] /= count[seen, None, None]
        strip[~seen] = strip_bg
        # Fill single missing rows from their neighbour.
        for r in np.flatnonzero(~seen[1:-1] & seen[:-2] & seen[2:]) + 1:
            strip[r] = (strip[r - 1] + strip[r + 1]) / 2
            peak[r] = (peak[r - 1] + peak[r + 1]) / 2
        cut = int(round(pad / STRIP_DT))
        strip, peak = strip[cut:], peak[cut:]
    return Scan(np.array(times), lights, light_colors, visible, strip, strip_bg, speed, peak)


# --------------------------------------------------------------------------
# From signals to notes
# --------------------------------------------------------------------------

def _runs(mask):
    edges = np.flatnonzero(np.diff(np.concatenate([[0], mask.astype(np.int8), [0]])))
    return list(zip(edges[::2], edges[1::2]))


def _typical_level(values, floor):
    active = values[values > floor]
    return float(np.median(active)) if len(active) else 0.0


def _split_dips(a, start, end, reach, depth):
    """Split a run at short dips: the same key struck again right away."""
    cuts, i = [], start + 1
    while i < end - 1:
        if a[i] <= a[i - 1] and a[i] < a[i + 1]:
            left, right = a[max(start, i - reach):i].max(), a[i + 1:min(end, i + 1 + reach)].max()
            if a[i] < depth * min(left, right):
                cuts.append(i)
                i += 2
                continue
        i += 1
    points = [start] + cuts + [end]
    return list(zip(points[:-1], points[1:]))


def notes_from_lights(scan: Scan, kb: Keyboard) -> list[Note]:
    keys = kb.keys
    # Not during titles, and not while the piano fades in or out next to them.
    around = np.interp(scan.times + np.array([[-0.3], [0], [0.3]]), scan.times, scan.visible.astype(float))
    lights = np.where((around.min(axis=0) > 0.99)[:, None], scan.lights, 0)
    black = np.array([is_black(k) for k in keys])
    frame = scan.frame
    ends = np.append(scan.times[1:], scan.times[-1] + frame)
    notes = []
    for group in (black, ~black):
        if not group.any():
            continue
        level = _typical_level(lights[:, group], 32)
        if not level:
            continue
        for k in np.flatnonzero(group):
            a = lights[:, k]
            for s, e in _runs(a > max(28, 0.45 * level)):
                for s2, e2 in _split_dips(a, s, e, max(2, round(0.08 / frame)), 0.72):
                    if e2 - s2 < 2 and frame < 0.03:
                        continue
                    color = np.median(scan.light_colors[s2:e2, k], axis=0)
                    notes.append(Note(keys[k], float(scan.times[s2]), float(ends[e2 - 1]),
                                      color=tuple(int(c) for c in color)))
    return sorted(notes, key=lambda n: (n.start, n.midi))


def notes_from_falling(scan: Scan, kb: Keyboard) -> list[Note]:
    if scan.strip is None:
        return []
    keys = kb.keys
    nk = len(keys)
    active = np.abs(scan.strip - scan.strip_bg).max(axis=2)
    left, right = active[:, :nk], active[:, nk:]
    a = np.minimum(left, right)
    black = np.array([is_black(k) for k in keys])
    level = _typical_level(a[:, ~black], 30) or _typical_level(a, 30)
    if not level:
        return []
    thr = np.full(nk, max(24, 0.38 * level))

    # Two neighbouring white bars together look like a black one. Then only a
    # different shade tells them apart.
    for k in np.flatnonzero(black):
        if 0 < k < nk - 1:
            both = (a[:, k - 1] > thr[k]) & (a[:, k + 1] > thr[k])
            # Bar edges are blurry, so stay a little away from them.
            both = np.convolve(both, np.ones(7), "same") > 6.5
            if kb.offsets[keys[k] % 12] <= 0:
                shade = np.abs(scan.strip[:, k] - scan.strip[:, k - 1]).max(axis=1)
            else:
                shade = np.abs(scan.strip[:, nk + k] - scan.strip[:, k + 1]).max(axis=1)
            a[both & (shade < 22), k] = 0
    # Black bars are often drawn darker, so they get their own threshold.
    if black.any():
        thr[black] = max(24, 0.45 * (_typical_level(a[:, black], 40) or level))

    # The strongest colour across each bar, without the parts of a white bar that
    # a sounding black neighbour may be drawn over.
    bar = scan.peak[:, 1].copy()
    for k in range(nk):
        for side, other in ((0, k - 1), (2, k + 1)):
            if black[k] or not (0 <= other < nk and black[other]):
                bar[:, k] = np.maximum(bar[:, k], scan.peak[:, side, k])
            else:
                free = a[:, other] <= thr[other]
                bar[free, k] = np.maximum(bar[free, k], scan.peak[free, side, k])
        if black[k]:  # a white bar behind it would hide the gap between two notes
            for other in (k - 1, k + 1):
                if 0 <= other < nk:
                    behind = a[:, other] > thr[other]
                    bar[behind, k] = np.minimum(bar[behind, k], a[behind, k])
    # A letter printed on a bar can look like a hole in it: fill those.
    for k in range(nk):
        solid = np.flatnonzero(a[:, k] > thr[k])
        for i in np.flatnonzero((np.diff(solid) > 1) & (np.diff(solid) <= 24)):
            hole = slice(solid[i] + 1, solid[i + 1])
            a[hole, k] = np.maximum(a[hole, k], bar[hole, k])

    kernel = np.ones(3, np.float32) / 3
    notes = []
    for k in range(nk):
        s_a = np.convolve(a[:, k], kernel, "same")
        mine = []
        for s, e in _runs(s_a > thr[k]):
            for s2, e2 in _split_dips(bar[:, k], s, e, 10, SPLIT_DEPTH):
                peak = np.median(s_a[s2:e2])
                strong = np.flatnonzero(s_a[s2:e2] > 0.5 * peak)
                s3, e3 = s2 + strong[0], s2 + strong[-1] + 1
                if (e3 - s3) * STRIP_DT < 0.03:
                    continue
                if mine and s3 * STRIP_DT - mine[-1].start < MIN_REPEAT:
                    mine[-1].end = e3 * STRIP_DT  # a printed letter, not a second note
                    continue
                color = np.median(scan.strip[s3:e3, k], axis=0)
                mine.append(Note(keys[k], s3 * STRIP_DT, e3 * STRIP_DT,
                                 color=tuple(int(np.clip(c, 0, 255)) for c in color)))
        notes += mine
    return sorted(notes, key=lambda n: (n.start, n.midi))


def _agreement(falling, lights):
    """Share of notes both readings found, and the time between the two."""
    if not falling or not lights:
        return 0.0, 0.0
    starts = {}
    for i, n in enumerate(falling):
        starts.setdefault(n.midi, []).append((n.start, i))
    pairs = []  # (time difference, which bar) for every lit key
    for m in lights:
        if m.midi in starts:
            start, i = min(starts[m.midi], key=lambda x: abs(x[0] - m.start))
            if abs(m.start - start) < 0.35:
                pairs.append((m.start - start, i))
    if len(pairs) < 3:
        return 0.0, 0.0
    offset = float(np.median([p[0] for p in pairs]))
    matched = len({i for diff, i in pairs if abs(diff - offset) < 0.06})
    return 2 * matched / (len(falling) + len(lights)), offset


def _join_letters(falling, lights, offset, reach):
    """Undo cuts made by note names printed at the start of the bars.

    The dark outline of a big letter looks like the gap between two notes: one long
    note becomes a very short one and the rest. The key itself tells them apart, it
    stays lit through a letter. reach = how long a letter can be, in seconds.
    """
    by_key, lit = {}, {}
    for n in falling:
        by_key.setdefault(n.midi, []).append(n)
    for m in lights:
        lit.setdefault(m.midi, []).append(m)
    letters, repeats = [], 0
    for midi, bars in by_key.items():
        for one, two in zip(bars, bars[1:]):
            if two.start - one.end > 0.03 or two.start - one.start > reach:
                continue
            t = two.start + offset
            if any(m.start < t - 0.04 and m.end > t + 0.04 for m in lit.get(midi, [])):
                letters.append((one, two))
            else:
                repeats += 1
    # Real quick repeats can keep the key lit too, but not all over the video.
    if len(letters) < max(8, 0.05 * len(falling), 2 * repeats):
        return falling
    joined, into = set(), {}
    for one, two in letters:
        first = into.get(id(one), one)
        if two.start - first.start > reach:
            continue  # the letter is behind us
        first.end = two.end
        into[id(two)] = first
        joined.add(id(two))
    return [n for n in falling if id(n) not in joined]


def _combine(falling, lights, offset, frame=1 / 30):
    """Falling bars give the timing, lit keys confirm them and fill in gaps."""
    slack, quick = max(0.025, 0.9 * frame), frame < 0.021
    by_key = {}
    for n in falling:
        by_key.setdefault(n.midi, []).append(Note(n.midi, n.start + offset, n.end + offset, color=n.color))
    lit = {}
    for m in lights:
        lit.setdefault(m.midi, []).append(m)

    def common(a, b):
        return min(a.end, b.end) - max(a.start, b.start)

    out = []
    for midi in by_key.keys() | lit.keys():
        bars, stretches = by_key.get(midi, []), lit.get(midi, [])
        # Quick repeats: videos often stop lighting the key half way, so one lit
        # note is enough to trust the whole unbroken row of bars.
        rows = []
        for n in bars:
            if rows and n.start - rows[-1][-1].end < 0.05:
                rows[-1].append(n)
            else:
                rows.append([n])
        kept = []
        for row in rows:
            # The first and last note of a row do light the key. Whatever sticks
            # out is a neighbour's letter or glow.
            lit_up = [i for i, n in enumerate(row) if any(
                common(n, m) > 0.5 * min(n.end - n.start, m.end - m.start) for m in stretches)]
            if lit_up:
                kept += row[lit_up[0]:lit_up[-1] + 1]
        for m in stretches:
            inside = [n for n in kept if common(n, m) > 0]
            if not inside:
                if m.end - m.start > 0.045:
                    out.append(m)
                continue
            # The key stayed lit, so a wide hole between two bars is a reading error.
            # At 50+ frames per second even a quick repeat makes the key flicker.
            for one, two in zip(inside, inside[1:]):
                steady = quick and m.start < two.start - 0.05 and m.end > two.start + 0.05
                if two.start - one.end > 0.06 or steady:
                    two.start = one.start
                    kept.remove(one)
            inside = [n for n in inside if n in kept]
            first, last = inside[0], inside[-1]
            before = [n for n in kept if n.start < first.start and n.end > m.start - 0.05]
            earlier = [q for q in stretches if q.start < m.start and common(first, q) > 0.05]
            if earlier and m.end - m.start > 0.06 and m.start - first.start > MIN_REPEAT:
                # One long bar, but the key went dark and lit up again: two notes.
                kept.append(Note(midi, m.start, first.end, color=first.color))
                first.end = min(m.start - 0.01, max(q.end for q in earlier))
            elif not before and not earlier and abs(first.start - m.start) > slack:
                first.start = min(m.start, first.end - 0.03)
            if m.end - last.end > 0.07 and last in kept and not any(n.start > last.start and n.start < m.end for n in kept):
                last.end = m.end
        out += kept
    return out


def _tidy(notes):
    """No overlaps on one key, and everything in order."""
    notes = sorted(notes, key=lambda n: (n.midi, n.start))
    out = []
    for n in notes:
        if out and out[-1].midi == n.midi and out[-1].end > n.start - 0.005:
            if n.start - out[-1].start < 0.03:
                out[-1].end = max(out[-1].end, n.end)
                continue
            out[-1].end = n.start - 0.005
        out.append(n)
    return sorted(out, key=lambda n: (n.start, n.midi))


def _assign_hands(notes):
    """Videos often colour the hands differently: use that for two tracks."""
    if len(notes) < 8:
        return
    c = np.array([n.color for n in notes], np.float32)
    c = c - c.min(axis=1, keepdims=True)
    size = np.linalg.norm(c, axis=1, keepdims=True)
    if np.median(size) < 25:
        return
    c = c / np.maximum(size, 1)
    a = c[0]
    b = c[np.argmax(np.linalg.norm(c - a, axis=1))]
    for _ in range(12):
        near_b = np.linalg.norm(c - b, axis=1) < np.linalg.norm(c - a, axis=1)
        if near_b.all() or not near_b.any():
            return
        a, b = c[~near_b].mean(axis=0), c[near_b].mean(axis=0)
    if np.linalg.norm(a - b) < 0.45 or min(near_b.mean(), 1 - near_b.mean()) < 0.05:
        return
    pitch = np.array([n.midi for n in notes])
    left = near_b if pitch[near_b].mean() < pitch[~near_b].mean() else ~near_b
    for n, is_left in zip(notes, left):
        n.hand = int(is_left)


@dataclass
class Result:
    notes: list
    method: str
    agreement: float  # 0-1, how well both readings agreed; 0 if only one worked
    speed: float


class VideoReader:
    """Holds one video. prepare() finds the keyboard, detect() reads the notes."""

    def __init__(self, path):
        self.path = path
        self.keyboard: Keyboard | None = None

    def prepare(self):
        stills, self.bursts, self.duration = sample_frames(self.path)
        self.background = background(stills)
        self.preview = stills[len(stills) // 2]
        self.keyboard = find_keyboard(self.background)
        return self.keyboard

    def detect(self, progress=lambda p: None, cancelled=lambda: False, method="auto") -> Result:
        kb = self.keyboard
        if kb is None:
            raise DetectError("The piano keyboard has not been found yet.")
        speed, quality = fall_speed(self.bursts, self.background, kb)
        if quality < 0.12 or method == "lights":
            speed = 0.0
        scan = scan_video(self.path, kb, self.background, speed, self.duration, progress, cancelled)
        lights = notes_from_lights(scan, kb)
        falling = notes_from_falling(scan, kb)
        agreement, offset = _agreement(falling, lights)
        if speed and lights:
            falling = _join_letters(falling, lights, offset, min(0.25, kb.white_width / abs(speed)))
            agreement, offset = _agreement(falling, lights)
        if method == "lights" or (method == "auto" and not falling):
            notes, used = lights, "lit keys"
        elif method == "falling" or agreement < 0.55:
            notes, used = falling, "falling notes"
        else:
            notes, used = _combine(falling, lights, offset, scan.frame), "falling notes + lit keys"
        notes = _tidy(notes)
        if not notes:
            raise DetectError("No notes found. Check that the lines sit on the piano, then read it again.")
        _assign_hands(notes)
        return Result(notes, used, agreement, speed)
