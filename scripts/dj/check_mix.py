"""
Measures a rendered mix the way a mastering engineer would look at it, so nothing is sent to a
listener on trust. Reads 16-bit stereo PCM plus the timeline the renderer wrote next to it.

  python3 check_mix.py mix.pcm            # needs mix.json beside it
  python3 check_mix.py --profile ref.pcm  # whole-mix numbers only, for a reference DJ mix

Each transition gets these checks:
  gap     quietest half second, against the level around the transition. A hole in the sound.
  dip     quietest 2 s inside the move against the quieter side of it.
  bump    loudest 2 s inside the move against the louder side. Two tracks stacked too hot.
  bass    energy under 150 Hz in the overlap against the bassier side. Two basslines at once.
  beat    how far apart the two tracks' kicks land in the overlap, in ms, measured on the two
          decks' own channels. Under about 15 ms reads as one kick, over 25 ms as a flam.
          "n/a" means one of the two has no clear kick there, so there is nothing to clash.
"""
import json, sys, numpy as np

SR = 44100
LIMITS = {"gap": -18.0, "dip": -7.0, "bump": 3.0, "bass": 3.0, "beat": 15.0}
BEATMATCHED = {"blend", "bass_swap", "filter_fade", "mashup"}

def db(x):
    return 10 * np.log10(np.maximum(x, 1e-12))

def load(path):
    x = np.fromfile(path, dtype="<i2").astype(np.float32) / 32768
    return x.reshape(-1, 2).mean(axis=1)

def bands(x, hop=2048, n=4096):
    """Power per frame: full, low (<150 Hz), mid, high (>2.5 kHz)."""
    frames = 1 + max(0, (len(x) - n) // hop)
    w = np.hanning(n).astype(np.float32)
    f = np.fft.rfftfreq(n, 1 / SR)
    lo, hi = f < 150, f > 2500
    out = np.zeros((frames, 4))
    for i in range(frames):
        p = np.abs(np.fft.rfft(x[i * hop:i * hop + n] * w)) ** 2
        out[i] = (p.sum(), p[lo].sum(), p[~lo & ~hi].sum(), p[hi].sum())
    return out / (n * n / 4), hop / SR

def window(series, dt, a, b):
    i, j = max(0, int(a / dt)), max(1, int(b / dt))
    return series[i:max(i + 1, j)]

def rolling_extreme(series, dt, a, b, span, fn):
    k = max(1, int(span / dt))
    seg = window(series, dt, a, b)
    if len(seg) <= k:
        return seg.mean()
    c = np.cumsum(np.insert(seg, 0, 0))
    return fn((c[k:] - c[:-k]) / k)

def kick_phase(x, rate, a, b, bpm):
    """
    Where in the beat one deck's kicks sit over [a, b], in ms from a grid anchored at time 0,
    and how clearly. A kick is a sharp attack and a jump in low end at the same moment, which
    tells it apart from hats (attack only) and off-beat bass notes (low end only).
    """
    h = max(1, rate // 1000)
    per = h / rate
    seg = x[int(a * rate):int(b * rate)]
    n = len(seg) // h
    if n < 2000:
        return None
    seg = seg[:n * h]
    env = np.sqrt((seg.reshape(n, h) ** 2).mean(axis=1))
    k = max(1, rate // 300)
    low = np.convolve(seg, np.ones(k) / k, mode="same")
    lenv = np.sqrt((low.reshape(n, h) ** 2).mean(axis=1))
    c = np.concatenate([[0], np.cumsum(lenv)])
    i = np.arange(40, n - 50)
    attack = np.maximum(0, env[i] - env[i - 2])
    gain = np.maximum(0, (c[i + 45] - c[i + 5]) / 40 - (c[i - 5] - c[i - 35]) / 30)
    score = np.sqrt(attack * gain)
    beat = 60 / bpm
    bins = int(round(beat * 1000))
    t = a + i * per
    hist = np.bincount(((t % beat) / beat * bins).astype(int) % bins, weights=score, minlength=bins)
    hist = np.convolve(np.concatenate([hist[-2:], hist, hist[:2]]), [1, 2, 3, 2, 1], mode="valid")
    if hist.mean() == 0:
        return None
    at = int(np.argmax(hist))
    return at / bins * beat * 1000, float(hist[at] / hist.mean())

def kick_offset(sa, sb, rate, a, b, bpm):
    """ms between the two decks' kicks, or None when either has no clear kick in the window."""
    pa, pb = kick_phase(sa, rate, a, b, bpm), kick_phase(sb, rate, a, b, bpm)
    if not pa or not pb or pa[1] < 4 or pb[1] < 4:
        return None
    beat = 60000 / bpm
    d = (pb[0] - pa[0] + beat / 2) % beat - beat / 2
    return d, min(pa[1], pb[1])

def silences(full, dt, floor=-50, least=0.4):
    out, start = [], None
    quiet = db(full) < floor
    for i, q in enumerate(list(quiet) + [False]):
        if q and start is None:
            start = i
        elif not q and start is not None:
            if (i - start) * dt >= least:
                out.append((start * dt, i * dt))
            start = None
    return out

def profile(x):
    p, dt = bands(x)
    full = db(p[:, 0])
    k = max(1, int(3 / dt))
    c = np.cumsum(np.insert(p[:, 0], 0, 0))
    st = db((c[k:] - c[:-k]) / k)
    med = np.median(st)
    lowshare = db(p[:, 1].sum() / p[:, 0].sum())
    c1 = np.cumsum(np.insert(p[:, 1], 0, 0))
    lowst = db((c1[k:] - c1[:-k]) / k)
    return {
        "minutes": round(len(x) / SR / 60, 1),
        "loudness_median_db": round(float(med), 1),
        "loudness_p10_minus_median": round(float(np.percentile(st, 10) - med), 1),
        "loudness_p90_minus_median": round(float(np.percentile(st, 90) - med), 1),
        "share_of_time_6db_under_median": round(float((st < med - 6).mean()), 3),
        "share_of_time_3db_over_median": round(float((st > med + 3).mean()), 3),
        "bass_share_db": round(float(lowshare), 1),
        "bass_p10_minus_median": round(float(np.percentile(lowst, 10) - np.median(lowst)), 1),
        "bass_p90_minus_median": round(float(np.percentile(lowst, 90) - np.median(lowst)), 1),
        "silent_seconds": round(float((full < -50).sum() * dt), 1),
        "peak": round(float(np.abs(x).max()), 3),
    }

def check(path):
    x = load(path)
    meta = json.load(open(path.rsplit(".", 1)[0] + ".json"))
    p, dt = bands(x)
    full, low = p[:, 0], p[:, 1]
    prof = profile(x)
    stems = np.fromfile(path.rsplit(".", 1)[0] + ".stems", dtype="<i2").astype(np.float32).reshape(-1, meta["decks"]) / 32768
    rate = meta["stemRate"]
    # A fade at the very start or end is not a hole; anything else is.
    holes = [(a, b) for a, b in silences(full, dt) if a > 1 and b < len(x) / SR - 1]
    print(f"\n{path.split('/')[-1]}  {prof['minutes']} min  peak {prof['peak']}")
    ok = not holes and prof["peak"] < 0.999
    for a, b in holes:
        print(f"  SILENCE {a:.1f}-{b:.1f} s")
    rows = []
    for t in meta["transitions"]:
        a, b = t["begins"], t["ends"]
        pre, post = (max(0, a - 10), a - 1), (b + 1, min(len(x) / SR, b + 10))
        lv = [db(window(full, dt, *w).mean()) for w in (pre, post)]
        lo = [db(window(low, dt, *w).mean()) for w in (pre, post)]
        span = min(2.0, max(0.5, b - a))
        m = {
            "gap": db(rolling_extreme(full, dt, a - 0.5, b + 0.5, 0.5, np.min)) - min(lv),
            "dip": db(rolling_extreme(full, dt, a, max(b, a + span), span, np.min)) - min(lv),
            "bump": db(rolling_extreme(full, dt, a, max(b, a + span), span, np.max)) - max(lv),
            "bass": db(rolling_extreme(low, dt, a, max(b, a + span), span, np.max)) - max(lo),
        }
        lag = kick_offset(stems[:, t["deck"]], stems[:, t["deck"] + 1], rate, t["inStart"] + 0.2, b - 0.2, t["bpm"]) if t["type"] in BEATMATCHED else None
        bad = [k for k, v in m.items() if (k in ("gap", "dip") and v < LIMITS[k]) or (k in ("bump", "bass") and v > LIMITS[k])]
        if lag and abs(lag[0]) > LIMITS["beat"]:
            bad.append("beat")
        ok = ok and not bad
        stamp = lambda s: f"{int(s // 60)}:{int(s % 60):02d}"
        rows.append(f"  {stamp(a)}-{stamp(b)} {t['type']:<12} {t['from'][:18]:<18} > {t['to'][:18]:<18} "
                    + " ".join(f"{k} {v:+.1f}" for k, v in m.items())
                    + (f" beat {lag[0]:+.0f}ms" if lag else (" beat n/a" if t["type"] in BEATMATCHED else " beat -"))
                    + ("   FAIL " + ",".join(bad) if bad else "   ok"))
    print("\n".join(rows))
    print("  PASS" if ok else "  FAIL")
    return ok

if __name__ == "__main__":
    args = sys.argv[1:]
    if args and args[0] == "--profile":
        for f in args[1:]:
            print(f.split("/")[-1], json.dumps(profile(load(f)), indent=1))
    else:
        sys.exit(0 if all([check(f) for f in args]) else 1)
