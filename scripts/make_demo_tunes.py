#!/usr/bin/env python3
"""Synthesizes the demo library: short original tunes, so the game can be played
before you add real songs. Needs numpy and ffmpeg. Run from the project folder."""
import pathlib
import subprocess

import numpy as np

SR = 32000
OUT = pathlib.Path(__file__).resolve().parent.parent / "songs" / "demo"

# Scales in semitones from the tonic. Half steps (.5) are the quarter tones of
# the maqamat.
MAQAM = {
    "hijaz": [0, 1, 4, 5, 7, 8, 10],
    "nahawand": [0, 2, 3, 5, 7, 8, 11],
    "rast": [0, 2, 3.5, 5, 7, 9, 10.5],
    "bayati": [0, 1.5, 3, 5, 7, 8, 10],
    "kurd": [0, 1, 3, 5, 7, 8, 10],
    "ajam": [0, 2, 4, 5, 7, 9, 11],
}
# One bar in eighth notes: D = dum, T = tek
RHYTHM = {
    "maqsum": "DT.TD.T.",
    "baladi": "DD.TD.T.",
    "saidi": "DT.DD.T.",
    "wahda": "D..T..T.",
    "ayoub": "D..TD.T.",
    "waltz": "D.T.T.",
}


def hz(tonic, maqam, degree):
    scale = MAQAM[maqam]
    octave, step = divmod(degree, len(scale))
    return tonic * 2 ** ((octave * 12 + scale[step]) / 12)


def t_axis(seconds):
    return np.arange(int(seconds * SR)) / SR


def pluck(freq, seconds, rng, damp=0.996):
    """Karplus-Strong string, the oud / qanun sound."""
    n = max(2, int(round(SR / freq)))
    ring = rng.uniform(-1, 1, n)
    ring -= ring.mean()
    out = np.zeros(int(seconds * SR))
    for i in range(len(out)):
        j = i % n
        out[i] = ring[j]
        ring[j] = damp * 0.5 * (ring[j] + ring[(j + 1) % n])
    return out


def flute(freq, seconds, rng):
    t = t_axis(seconds)
    vibrato = 0.006 * np.sin(2 * np.pi * 5.2 * t) * np.minimum(1, t / 0.25)
    phase = 2 * np.pi * np.cumsum(freq * (1 + vibrato)) / SR
    tone = np.sin(phase) + 0.25 * np.sin(2 * phase) + 0.08 * np.sin(3 * phase)
    breath = rng.normal(0, 0.035, len(t))
    env = np.minimum(1, t / 0.07) * np.minimum(1, (seconds - t) / 0.09)
    return 0.55 * (tone + breath) * env


def strings(freq, seconds, rng):
    t = t_axis(seconds)
    tone = sum(
        sum(np.sin(2 * np.pi * freq * d * k * t) / k for k in range(1, 7)) for d in (0.996, 1.0, 1.005)
    )
    env = np.minimum(1, t / 0.12) * np.minimum(1, (seconds - t) / 0.12)
    return 0.17 * tone * env


def bell(freq, seconds, rng):
    t = t_axis(seconds)
    mod = np.sin(2 * np.pi * freq * 3.01 * t) * 2.2 * np.exp(-6 * t)
    return 0.6 * np.sin(2 * np.pi * freq * t + mod) * np.exp(-3.2 * t)


def chip(freq, seconds, rng):
    t = t_axis(seconds)
    tone = sum(np.sin(2 * np.pi * freq * k * t) / k for k in (1, 3, 5, 7))
    return 0.4 * tone * np.minimum(1, t / 0.008) * np.exp(-2.0 * t)


def dum(rng):
    t = t_axis(0.25)
    return 0.9 * np.sin(2 * np.pi * (70 + 60 * np.exp(-30 * t)) * t) * np.exp(-14 * t)


def tek(rng):
    t = t_axis(0.09)
    noise = rng.normal(0, 1, len(t))
    noise -= np.convolve(noise, np.ones(5) / 5, mode="same")
    return 0.45 * noise * np.exp(-55 * t)


VOICES = {"oud": pluck, "qanun": pluck, "ney": flute, "strings": strings, "bells": bell, "synth": chip}


def phrase(rng, length_eighths, leaps):
    """A singable phrase: mostly steps, a few leaps, as (degree, eighths)."""
    notes, degree, used = [], int(rng.integers(0, 5)), 0
    while used < length_eighths:
        dur = int(rng.choice([1, 2, 3, 4], p=[0.42, 0.38, 0.1, 0.1]))
        dur = min(dur, length_eighths - used)
        notes.append((degree, dur))
        used += dur
        step = int(rng.choice([-2, -1, 0, 1, 2])) if rng.random() > leaps else int(rng.choice([-4, -3, 3, 4]))
        degree = int(np.clip(degree + step, -2, 9))
    return notes


def compose(seed, voice, maqam, tonic, bpm, rhythm, leaps=0.12, seconds=24):
    rng = np.random.default_rng(seed)
    eighth = 60 / bpm / 2
    bar = len(RHYTHM[rhythm])
    a = phrase(rng, bar * 2, leaps)
    b = phrase(rng, bar * 2, leaps)
    close = a[:-2] + [(1, a[-2][1]), (0, a[-1][1])]  # come home to the tonic
    mix = np.zeros(int((seconds + 1) * SR))

    def add(sound, at):
        i = int(at * SR)
        if i < len(mix):
            mix[i : i + len(sound)] += sound[: len(mix) - i]

    at, form, index = 0.0, [a, a, b, close], 0
    while at < seconds:
        for degree, dur in form[index % len(form)]:
            f = hz(tonic, maqam, degree)
            length = dur * eighth
            if voice == "oud":
                add(pluck(f, length + 0.35, rng), at)
            elif voice == "qanun":
                # tremolo on long notes, one octave up
                for k in range(max(1, dur)):
                    add(0.7 * pluck(f * 2, 0.5, rng, 0.994), at + k * eighth)
            else:
                add(VOICES[voice](f, length + (0.02 if voice in ("ney", "strings") else 0.3), rng), at)
            at += length
        index += 1

    t = 0.0
    step = 0
    while t < seconds:
        hit = RHYTHM[rhythm][step % bar]
        if hit == "D":
            add(dum(rng), t)
        elif hit == "T":
            add(tek(rng), t)
        if step % bar == 0:
            add(0.3 * pluck(tonic / 2, eighth * bar * 0.9, rng, 0.997), t)
        t += eighth
        step += 1

    mix = mix[: int(seconds * SR)]
    fade = int(0.4 * SR)
    mix[-fade:] *= np.linspace(1, 0, fade)
    return mix / np.abs(mix).max() * 0.85


TUNES = [
    ("ليالي الياسمين (Jasmine nights)", dict(seed=11, voice="oud", maqam="hijaz", tonic=293.7, bpm=92, rhythm="maqsum")),
    ("نسيم البحر (Sea breeze)", dict(seed=23, voice="ney", maqam="nahawand", tonic=392.0, bpm=76, rhythm="wahda")),
    ("رقصة الزيتون (Olive dance)", dict(seed=37, voice="qanun", maqam="rast", tonic=261.6, bpm=116, rhythm="saidi")),
    ("قمر المدينة (Medina moon)", dict(seed=41, voice="strings", maqam="bayati", tonic=293.7, bpm=84, rhythm="baladi")),
    ("صباح السوق (Souk morning)", dict(seed=53, voice="bells", maqam="ajam", tonic=523.3, bpm=108, rhythm="maqsum")),
    ("طائرة ورق (Paper kite)", dict(seed=67, voice="synth", maqam="ajam", tonic=392.0, bpm=132, rhythm="ayoub", leaps=0.3)),
    ("قافلة الرمل (Sand caravan)", dict(seed=71, voice="oud", maqam="kurd", tonic=220.0, bpm=104, rhythm="ayoub")),
    ("فنجان قهوة (Cup of coffee)", dict(seed=83, voice="ney", maqam="bayati", tonic=440.0, bpm=96, rhythm="waltz")),
    ("نجوم السطح (Rooftop stars)", dict(seed=97, voice="bells", maqam="hijaz", tonic=440.0, bpm=80, rhythm="waltz", leaps=0.25)),
    ("مطر الخريف (Autumn rain)", dict(seed=101, voice="strings", maqam="nahawand", tonic=261.6, bpm=68, rhythm="wahda")),
    ("عيد الحارة (Street party)", dict(seed=113, voice="synth", maqam="hijaz", tonic=329.6, bpm=124, rhythm="baladi")),
    ("باب الحديقة (Garden gate)", dict(seed=127, voice="qanun", maqam="nahawand", tonic=293.7, bpm=100, rhythm="maqsum", leaps=0.2)),
]


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for title, settings in TUNES:
        pcm = (compose(**settings) * 32767).astype("<i2").tobytes()
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", "pipe:0",
             "-codec:a", "libmp3lame", "-b:a", "64k", "-map_metadata", "-1", str(OUT / f"Demo - {title}.mp3")],
            input=pcm, check=True,
        )
        print("made", title)


if __name__ == "__main__":
    main()
