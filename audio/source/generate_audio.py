#!/usr/bin/env python3
"""Mafia Night Audio Pack generator (Python standard library only).

Generates original dark-noir SFX and four music loops for the Mafia party game.
Run from this folder:

    python3 generate_audio.py --all

WAV masters go to wav_build/, MP3s and manifest.json go to audio/ one level up.
FFmpeg is used only as the MP3 encoder.
"""

import json
import math
import os
import random
import subprocess
import sys
import time
import wave
from array import array

SR = 44100
TAU = 2.0 * math.pi
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
AUDIO_DIR = ROOT
WAV_DIR = os.path.join(HERE, "wav_build")


def midi_hz(m):
    return 440.0 * (2.0 ** ((m - 69) / 12.0))


def pan_gains(pan):
    a = (max(-1.0, min(1.0, pan)) + 1.0) * math.pi / 4.0
    return math.cos(a), math.sin(a)


# --------------------------------------------------------------------------
# synthesis helpers
# --------------------------------------------------------------------------

def note(dur, freq, amp=0.2, harmonics=((1.0, 1.0),), attack=0.006, decay=None,
         release=0.05, vibrato=None, tremolo=None, pitch_env=None, noise=0.0,
         seed=1):
    """One note as a float list. envelope: linear attack, optional exp decay, linear release."""
    n = max(1, int(round(dur * SR)))
    out = [0.0] * n
    na = max(1, int(min(attack, dur * 0.45) * SR))
    nr = max(1, int(min(release, dur * 0.45) * SR))
    inv_sr = 1.0 / SR
    sin = math.sin
    exp = math.exp
    rng = random.Random(seed)
    harm = tuple((float(h), float(l)) for h, l in harmonics)
    phase_mod = 0.0
    v_rate = v_depth = 0.0
    if vibrato:
        v_rate, v_depth = vibrato
    t_rate = t_depth = 0.0
    if tremolo:
        t_rate, t_depth = tremolo
    for i in range(n):
        t = i * inv_sr
        env = 1.0
        if i < na:
            env = (i + 1) / na
        if decay:
            env *= exp(-t / decay)
        if i > n - nr:
            env *= max(0.0, (n - i) / nr)
        if env <= 0.0:
            continue
        f = freq
        if pitch_env:
            f = freq * (pitch_env[1] ** (exp(-t / pitch_env[0])))
        ph = TAU * f * t
        if v_depth:
            ph += v_depth * sin(TAU * v_rate * t)
        val = 0.0
        for h, lvl in harm:
            val += lvl * sin(h * ph)
        if t_depth:
            val *= 1.0 - t_depth * 0.5 * (1.0 + sin(TAU * t_rate * t))
        if noise:
            val += noise * rng.uniform(-1.0, 1.0)
        out[i] = amp * env * val
    return out


def thump(dur, f_start, f_end, amp=0.3, decay=0.12, harmonics=((1.0, 1.0),), attack=0.003,
          release=0.03, click=0.0, seed=1):
    """Low drum / heartbeat / gavel thump with a falling pitch."""
    n = max(1, int(round(dur * SR)))
    out = [0.0] * n
    na = max(1, int(min(attack, dur * 0.4) * SR))
    nr = max(1, int(min(release, dur * 0.4) * SR))
    sin, exp = math.sin, math.exp
    rng = random.Random(seed)
    inv_sr = 1.0 / SR
    ratio = f_end / f_start
    for i in range(n):
        t = i * inv_sr
        f = f_start * (ratio ** (i / max(1, n - 1)))
        env = exp(-t / decay) if decay else 1.0
        if i < na:
            env *= (i + 1) / na
        if i > n - nr:
            env *= max(0.0, (n - i) / nr)
        val = 0.0
        for h, lvl in harmonics:
            val += lvl * sin(TAU * h * f * t)
        if click:
            val += click * rng.uniform(-1.0, 1.0) * exp(-t / 0.012)
        out[i] = amp * env * val
    return out


def noise_burst(dur, amp=0.1, attack=0.002, decay=0.08, release=0.02, lowpass=None,
                seed=1, highpass=False):
    """White noise with optional one-pole lowpass (0..1) or simple highpass."""
    n = max(1, int(round(dur * SR)))
    out = [0.0] * n
    na = max(1, int(min(attack, dur * 0.45) * SR))
    nr = max(1, int(min(release, dur * 0.45) * SR))
    rng = random.Random(seed)
    y = 0.0
    inv_sr = 1.0 / SR
    exp = math.exp
    for i in range(n):
        t = i * inv_sr
        x = rng.uniform(-1.0, 1.0)
        if lowpass:
            y += lowpass * (x - y)
            x = y
        elif highpass:
            y += 0.12 * (x - y)
            x = x - y
        env = exp(-t / decay) if decay else 1.0
        if i < na:
            env *= (i + 1) / na
        if i > n - nr:
            env *= max(0.0, (n - i) / nr)
        out[i] = amp * env * x
    return out


def add_voice(L, R, start_s, samples, pan=0.0, wrap=False):
    n = len(L)
    start = int(round(start_s * SR))
    gl, gr = pan_gains(pan)
    if wrap:
        for i, v in enumerate(samples):
            idx = start + i
            if idx >= n:
                idx %= n
            L[idx] += v * gl
            if R is not None:
                R[idx] += v * gr
    else:
        end = min(n, start + len(samples))
        if end <= start:
            return
        off = max(0, -start)
        start = max(0, start)
        for i in range(start, end):
            v = samples[i - start + off]
            L[i] += v * gl
            if R is not None:
                R[i] += v * gr


def add_drone(L, R, freq, amp, lfo_rate=0.05, lfo_depth=0.3, detune=0.0,
              harmonics=((1.0, 1.0), (2.0, 0.15)), pan=0.0, phase=0.0):
    """Full-length sustained bed with slow amplitude LFO and wrap-safe continuous phase."""
    n = len(L)
    gl, gr = pan_gains(pan)
    f = freq * (1.0 + detune)
    sin, exp = math.sin, math.exp
    inv_sr = 1.0 / SR
    # choose an integer number of LFO cycles across the loop so the seam is smooth
    cycles = max(1, round(lfo_rate * n * inv_sr))
    w = TAU * cycles / n
    for i in range(n):
        t = i * inv_sr
        lfo = 1.0 - lfo_depth * 0.5 * (1.0 + sin(w * i + phase))
        v = 0.0
        ph = TAU * f * t
        for h, lvl in harmonics:
            v += lvl * sin(h * ph)
        v *= amp * lfo
        L[i] += v * gl
        if R is not None:
            R[i] += v * gr


def add_pluck(L, R, start_s, dur, midi, amp, pan=0.0, harmonics=((1, 1), (2, .35), (3, .18), (4, .08)),
              decay=0.22, attack=0.004, release=0.03, detune=0.0, wrap=True, seed=1):
    freq = midi_hz(midi) * (1.0 + detune)
    add_voice(L, R, start_s, note(dur, freq, amp, harmonics=harmonics, attack=attack, decay=decay,
                                  release=release, noise=0.008, seed=seed), pan=pan, wrap=wrap)


def add_bell(L, R, start_s, dur, midi, amp, pan=0.0, decay=1.4, wrap=True, detune=0.0):
    freq = midi_hz(midi) * (1.0 + detune)
    harm = ((0.5, 0.18), (1.0, 1.0), (2.0, 0.42), (2.76, 0.24), (4.07, 0.12), (5.4, 0.07))
    add_voice(L, R, start_s, note(dur, freq, amp, harmonics=harm, attack=0.01, decay=decay, release=0.25),
              pan=pan, wrap=wrap)


def normalize(L, R, peak_target=0.9):
    peak = 0.0
    for x in L:
        ax = abs(x)
        if ax > peak:
            peak = ax
    if R is not None:
        for x in R:
            ax = abs(x)
            if ax > peak:
                peak = ax
    if peak <= 0.0:
        return 1.0
    g = peak_target / peak
    for i in range(len(L)):
        L[i] *= g
    if R is not None:
        for i in range(len(R)):
            R[i] *= g
    return g


def write_wav(name, L, R=None, peak_target=0.9):
    os.makedirs(WAV_DIR, exist_ok=True)
    normalize(L, R, peak_target)
    path = os.path.join(WAV_DIR, name + ".wav")
    n = len(L)
    ch = 1 if R is None else 2
    data = array("h")
    if R is None:
        for x in L:
            v = int(max(-1.0, min(1.0, x)) * 32767)
            data.append(v)
    else:
        for i in range(n):
            data.append(int(max(-1.0, min(1.0, L[i])) * 32767))
            data.append(int(max(-1.0, min(1.0, R[i])) * 32767))
    with wave.open(path, "wb") as w:
        w.setnchannels(ch)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(data.tobytes())
    return path


# --------------------------------------------------------------------------
# SFX
# --------------------------------------------------------------------------

def sfx_mix(dur):
    return [0.0] * int(round(dur * SR))


def mono(build, seconds):
    buf = [0.0] * int(round(seconds * SR))
    build(buf)
    return buf


def sfx_tick():
    def b(buf):
        add_voice(buf, None, 0.0, note(0.07, 1250, 0.22, harmonics=((1, 1), (2.4, 0.3)), attack=0.001, decay=0.018, release=0.02))
        add_voice(buf, None, 0.0, note(0.05, 620, 0.1, harmonics=((1, 1),), attack=0.001, decay=0.02, release=0.02))
    return mono(b, 0.14)


def sfx_urgent():
    def b(buf):
        for t, f, a in ((0.0, 1700, 0.28), (0.06, 2200, 0.34)):
            add_voice(buf, None, t, note(0.09, f, a, harmonics=((1, 1), (2.1, 0.3)), attack=0.001, decay=0.025, release=0.03))
            add_voice(buf, None, t, thump(0.05, 340, 240, 0.18, 0.012))
    return mono(b, 0.22)


def sfx_deal():
    def b(buf):
        add_voice(buf, None, 0.0, noise_burst(0.26, 0.22, attack=0.02, decay=0.07, lowpass=0.18, seed=3))
        add_voice(buf, None, 0.2, noise_burst(0.1, 0.16, attack=0.001, decay=0.02, highpass=True, seed=4))
        add_voice(buf, None, 0.2, thump(0.3, 110, 52, 0.42, 0.09, click=0.15, seed=5))
        add_voice(buf, None, 0.3, note(0.3, midi_hz(38), 0.1, harmonics=((1, 1), (2, .2)), decay=0.14, release=0.08))
    return mono(b, 0.75)


def sfx_ready():
    def b(buf):
        for t, m, a in ((0.0, 57, 0.26), (0.11, 64, 0.3)):
            add_voice(buf, None, t, note(0.5, midi_hz(m), a, harmonics=((1, 1), (2, .28), (3, .1)), attack=0.004, decay=0.16, release=0.12))
        add_voice(buf, None, 0.0, noise_burst(0.04, 0.06, attack=0.001, decay=0.012, highpass=True, seed=6))
    return mono(b, 0.72)


def sfx_accuse():
    def b(buf):
        add_voice(buf, None, 0.0, thump(0.55, 95, 42, 0.55, 0.16, click=0.25, seed=7))
        add_voice(buf, None, 0.0, noise_burst(0.2, 0.18, attack=0.001, decay=0.04, lowpass=0.25, seed=8))
        add_voice(buf, None, 0.06, note(0.95, midi_hz(50), 0.13, harmonics=((1, 1), (2, .35), (3, .16)), attack=0.08, decay=0.5, release=0.25))
        add_voice(buf, None, 0.06, note(0.95, midi_hz(57), 0.09, harmonics=((1, 1), (2, .3)), attack=0.1, decay=0.45, release=0.25, vibrato=(4.5, 0.2)))
    return mono(b, 1.15)


def sfx_vote():
    def b(buf):
        add_voice(buf, None, 0.0, noise_burst(0.11, 0.16, attack=0.01, decay=0.035, lowpass=0.35, seed=9))
        add_voice(buf, None, 0.09, thump(0.24, 130, 65, 0.42, 0.07, click=0.1, seed=10))
        add_voice(buf, None, 0.11, note(0.3, midi_hz(62), 0.12, harmonics=((1, 1), (2, .22)), decay=0.1, release=0.1))
    return mono(b, 0.52)


def sfx_motion():
    def b(buf):
        for t, a in ((0.0, 0.42), (0.12, 0.5)):
            add_voice(buf, None, t, thump(0.16, 165, 90, a, 0.035, click=0.16, seed=11))
            add_voice(buf, None, t, note(0.12, 420, a * 0.35, harmonics=((1, 1), (1.8, .2)), attack=0.001, decay=0.03, release=0.04))
    return mono(b, 0.42)


def sfx_eliminate():
    def b(buf):
        add_voice(buf, None, 0.0, thump(0.6, 100, 38, 0.6, 0.18, click=0.22, seed=12))
        add_voice(buf, None, 0.0, noise_burst(0.26, 0.2, attack=0.001, decay=0.05, lowpass=0.2, seed=13))
        for m, a, pan in ((38, 0.16, -0.3), (50, 0.12, 0.25), (53, 0.1, 0.0), (61, 0.07, 0.3)):
            add_voice(buf, None, 0.05, note(1.5, midi_hz(m), a, harmonics=((1, 1), (2, .4), (3, .2), (4, .1)),
                                              attack=0.02, decay=0.65, release=0.35))
        add_voice(buf, None, 0.08, thump(0.45, 70, 40, 0.3, 0.2, seed=14))
    return mono(b, 1.9)


def sfx_kill():
    def b(buf):
        add_voice(buf, None, 0.0, thump(0.7, 85, 32, 0.55, 0.24, click=0.12, seed=15))
        add_voice(buf, None, 0.0, noise_burst(0.45, 0.14, attack=0.02, decay=0.14, lowpass=0.08, seed=16))
        for t, m, a in ((0.28, 62, 0.16), (0.58, 60, 0.14), (0.9, 57, 0.15)):
            add_voice(buf, None, t, note(1.1, midi_hz(m), a, harmonics=((0.5, .2), (1, 1), (2, .4), (3, .15)),
                                         attack=0.012, decay=0.5, release=0.3))
        add_voice(buf, None, 0.28, thump(0.3, 80, 45, 0.18, 0.12, seed=17))
    return mono(b, 2.1)


def sfx_nightfall():
    def b(buf):
        add_voice(buf, None, 0.0, note(2.3, midi_hz(38), 0.43, harmonics=((0.5, .3), (1, 1), (2, .45), (2.76, .22), (4.07, .1)),
                                           attack=0.008, decay=1.25, release=0.4))
        add_voice(buf, None, 0.05, thump(0.8, 65, 38, 0.34, 0.32, seed=18))
        add_voice(buf, None, 0.0, noise_burst(1.7, 0.09, attack=0.4, decay=0.75, release=0.35, lowpass=0.035, seed=19))
        add_voice(buf, None, 0.5, note(1.6, midi_hz(45), 0.08, harmonics=((1, 1), (2, .3)), attack=0.35, decay=0.8, release=0.4, vibrato=(3.2, 0.3)))
    return mono(b, 2.8)


def sfx_protect():
    def b(buf):
        for t, m, a in ((0.0, 64, 0.2), (0.12, 71, 0.22), (0.26, 76, 0.13)):
            add_voice(buf, None, t, note(1.05, midi_hz(m), a, harmonics=((1, 1), (2, .18), (3, .05)), attack=0.015, decay=0.4, release=0.35))
        add_voice(buf, None, 0.0, noise_burst(0.35, 0.035, attack=0.12, decay=0.1, highpass=True, seed=20))
    return mono(b, 1.35)


def sfx_strike():
    def b(buf):
        add_voice(buf, None, 0.0, thump(0.65, 120, 34, 0.6, 0.16, click=0.18, seed=21))
        add_voice(buf, None, 0.0, noise_burst(0.22, 0.22, attack=0.001, decay=0.045, lowpass=0.3, seed=22))
        add_voice(buf, None, 0.04, note(0.85, midi_hz(38), 0.2, harmonics=((1, 1), (2, .5), (3, .3), (4, .15)), attack=0.01, decay=0.32, release=0.2))
        add_voice(buf, None, 0.04, note(0.7, midi_hz(51), 0.09, harmonics=((1, 1), (2, .4), (3, .2)), attack=0.03, decay=0.3, release=0.2, vibrato=(5.5, 0.35)))
    return mono(b, 1.1)


def sfx_investigate():
    def b(buf):
        for t, m, a in ((0.0, 73, 0.2), (0.17, 77, 0.2), (0.34, 80, 0.11)):
            add_voice(buf, None, t, note(0.95, midi_hz(m), a, harmonics=((1, 1), (2, .3), (3, .12), (4.1, .05)), attack=0.008, decay=0.35, release=0.3))
            add_voice(buf, None, t + 0.17, note(0.6, midi_hz(m), a * 0.25, harmonics=((1, 1), (2, .2)), attack=0.01, decay=0.2, release=0.25))
        add_voice(buf, None, 0.0, noise_burst(0.3, 0.03, attack=0.03, decay=0.08, highpass=True, seed=23))
    return mono(b, 1.35)


def sfx_dawn():
    def b(buf):
        for t, m, a in ((0.0, 50, 0.18), (0.16, 62, 0.2), (0.34, 65, 0.18), (0.52, 69, 0.2), (0.72, 74, 0.12)):
            add_voice(buf, None, t, note(1.6, midi_hz(m), a, harmonics=((1, 1), (2, .3), (2.76, .12), (4, .05)), attack=0.02, decay=0.6, release=0.45))
        add_voice(buf, None, 0.0, thump(0.6, 80, 45, 0.22, 0.22, seed=24))
        add_voice(buf, None, 0.0, noise_burst(1.2, 0.035, attack=0.35, decay=0.4, release=0.35, highpass=True, seed=25))
    return mono(b, 2.3)


def sfx_safe():
    def b(buf):
        for t, m, a in ((0.0, 65, 0.2), (0.16, 72, 0.22), (0.34, 77, 0.12)):
            add_voice(buf, None, t, note(1.0, midi_hz(m), a, harmonics=((1, 1), (2, .2), (3, .06)), attack=0.012, decay=0.4, release=0.35))
        add_voice(buf, None, 0.0, noise_burst(0.6, 0.03, attack=0.15, decay=0.15, release=0.25, highpass=True, seed=26))
    return mono(b, 1.4)


def sfx_handshake():
    def b(buf):
        for t, a in ((0.0, 0.5), (0.26, 0.36), (0.8, 0.46), (1.06, 0.3)):
            add_voice(buf, None, t, thump(0.5, 70, 36, a, 0.2, seed=27))
        for m, a in ((50, 0.1), (57, 0.08), (63, 0.06)):
            add_voice(buf, None, 0.0, note(1.7, midi_hz(m), a, harmonics=((1, 1), (2, .35), (3, .18)), attack=0.18, decay=0.8, release=0.4, vibrato=(4.2, 0.25)))
        add_voice(buf, None, 0.0, noise_burst(1.3, 0.05, attack=0.3, decay=0.5, release=0.3, lowpass=0.06, seed=28))
    return mono(b, 2.0)


def sfx_town_win():
    def b(buf):
        # dark relief: D minor arpeggio opening into a warm F major / D minor add9 resolve
        seq = ((0.0, 50, 0.2, 0.9), (0.14, 57, 0.2, 0.9), (0.28, 62, 0.2, 0.9), (0.42, 65, 0.22, 1.0),
               (0.6, 69, 0.24, 1.2), (0.82, 74, 0.16, 1.4))
        for t, m, a, d in seq:
            add_voice(buf, None, t, note(d, midi_hz(m), a, harmonics=((1, 1), (2, .3), (2.76, .1), (4, .05)), attack=0.01, decay=0.55, release=0.4))
        # final warm chord
        for m, a in ((41, 0.14), (53, 0.12), (57, 0.11), (60, 0.11), (65, 0.12), (69, 0.1)):
            add_voice(buf, None, 1.0, note(2.3, midi_hz(m), a, harmonics=((1, 1), (2, .28), (3, .08)), attack=0.03, decay=1.0, release=0.6))
        add_voice(buf, None, 1.0, thump(0.7, 80, 44, 0.26, 0.25, seed=29))
        add_voice(buf, None, 0.9, noise_burst(1.8, 0.04, attack=0.2, decay=0.6, release=0.7, highpass=True, seed=30))
    return mono(b, 3.6)


def sfx_mafia_win():
    def b(buf):
        # low menacing bell + dissonant brass swell + sub drop
        add_voice(buf, None, 0.0, thump(0.9, 70, 30, 0.6, 0.32, click=0.08, seed=31))
        for m, a in ((26, 0.2), (38, 0.22), (45, 0.14), (51, 0.1), (56, 0.08)):
            add_voice(buf, None, 0.05, note(3.0, midi_hz(m), a, harmonics=((1, 1), (2, .5), (3, .3), (4, .16), (5, .08)),
                                              attack=0.05, decay=1.4, release=0.7, vibrato=(3.8, 0.2)))
        for m, a in ((50, 0.32), (57, 0.14)):
            add_voice(buf, None, 0.0, note(3.2, midi_hz(m), a, harmonics=((0.5, .3), (1, 1), (2, .42), (2.76, .25), (4.07, .12)),
                                              attack=0.006, decay=1.8, release=0.8))
        add_voice(buf, None, 0.12, note(2.6, midi_hz(63), 0.08, harmonics=((1, 1), (2, .3), (3, .15)), attack=0.25, decay=1.1, release=0.6, vibrato=(5.2, 0.35)))
        add_voice(buf, None, 0.0, noise_burst(1.6, 0.07, attack=0.3, decay=0.6, release=0.5, lowpass=0.05, seed=32))
        add_voice(buf, None, 1.9, thump(0.8, 65, 28, 0.34, 0.3, seed=33))
    return mono(b, 4.2)


# --------------------------------------------------------------------------
# music loops
# --------------------------------------------------------------------------

def music_main():
    """Midnight Syndicate: slow noir groove in D minor, 84 BPM, 16 bars (45.71 s)."""
    bpm = 84.0
    beat = 60.0 / bpm
    bars = 16
    beats = bars * 4
    n = int(round(beats * beat * SR))
    L = [0.0] * n
    R = [0.0] * n

    # Low drone bed
    add_drone(L, R, midi_hz(38), 0.055, lfo_rate=0.06, lfo_depth=0.35, harmonics=((1, 1), (2, .2), (3, .08)), pan=-0.15)
    add_drone(L, R, midi_hz(45), 0.032, lfo_rate=0.045, lfo_depth=0.4, harmonics=((1, 1), (2, .15)), pan=0.2, phase=1.3)

    sections = [
        # name, bass midi (8 quarter notes), chord tones
        ("Dm", [38, 38, 41, 45, 38, 38, 45, 48], [50, 53, 57, 60]),
        ("Dm", [38, 38, 41, 45, 38, 38, 45, 48], [50, 53, 57, 60]),
        ("Bb", [34, 34, 41, 46, 34, 34, 46, 50], [46, 50, 53, 57]),
        ("Bb", [34, 34, 41, 46, 34, 34, 46, 50], [46, 50, 53, 57]),
        ("Gm", [43, 43, 46, 50, 43, 43, 50, 48], [55, 58, 62, 65]),
        ("Gm", [43, 43, 46, 50, 43, 43, 50, 48], [55, 58, 62, 65]),
        ("A7", [45, 45, 49, 52, 45, 45, 43, 49], [57, 61, 64, 67]),
        ("A7", [45, 45, 49, 52, 45, 45, 43, 49], [57, 61, 64, 67]),
    ]
    for si, (name, bass, chord) in enumerate(sections):
        start = si * 8 * beat
        # Walking pizzicato bass, one note per beat
        for bi, m in enumerate(bass):
            t = start + bi * beat
            add_voice(L, R, t, note(beat * 0.82, midi_hz(m), 0.23, harmonics=((1, 1), (2, .32), (3, .12), (4, .05)),
                                     attack=0.005, decay=0.2, release=0.06, noise=0.004, seed=100 + bi), pan=-0.08, wrap=True)
        # Sparse electric piano chords, twice per 2-bar section
        for half in range(2):
            ct = start + half * 4 * beat
            for ci, m in enumerate(chord):
                t = ct + ci * 0.035
                for det, pan, a in ((0.0, -0.35, 0.052), (0.0018, 0.35, 0.036)):
                    add_voice(L, R, t, note(3.4, midi_hz(m) * (1 + det), a, harmonics=((1, 1), (2, .22), (3, .06), (4, .02)),
                                            attack=0.03, decay=1.25, release=0.7, tremolo=(4.2, 0.12)), pan=pan, wrap=True)
        # Soft kit: kick on 1 and 3, brushed noise on 2 and 4
        for b in range(8):
            t = start + b * beat
            if b % 2 == 0:
                add_voice(L, R, t, thump(0.34, 78, 44, 0.24, 0.12, harmonics=((1, 1), (2, .18)), seed=200 + b), pan=0.0, wrap=True)
            else:
                add_voice(L, R, t, noise_burst(0.16, 0.05, attack=0.012, decay=0.05, release=0.04, highpass=True, seed=220 + b), pan=-0.25, wrap=True)
                add_voice(L, R, t + beat * 0.5, noise_burst(0.1, 0.03, attack=0.01, decay=0.035, release=0.03, highpass=True, seed=230 + b), pan=0.3, wrap=True)

    # Muted trumpet-like lead, 16 bars (start beat, length in beats, midi)
    melody = [
        (0, 1, 62), (1, 1, 65), (2, 1.5, 64), (3.5, .5, 62),
        (4, 1, 57), (5, 1, 60), (6, 2, 62),
        (8, 1, 62), (9, 1, 65), (10, 1, 67), (11, 1, 69),
        (12, 1.5, 65), (13.5, .5, 64), (14, 2, 62),
        (16, 1, 65), (17, 1, 62), (18, 1.5, 58), (19.5, .5, 60),
        (20, 1, 62), (21, 1, 65), (22, 2, 64),
        (24, 1, 67), (25, 1, 70), (26, 1, 69), (27, 1, 67),
        (28, 1.5, 65), (29.5, .5, 62), (30, 2, 58),
        (32, 1, 64), (33, 1, 61), (34, 1, 57), (35, 1, 55),
        (36, 1, 57), (37, 1, 61), (38, 2, 64),
        (40, 1, 65), (41, 1, 64), (42, 1, 62), (43, 1, 61),
        (44, 1, 62), (45, 1, 57), (46, 2, 57),
        (48, 1, 62), (49, 1, 65), (50, 1.5, 64), (51.5, .5, 62),
        (52, 1, 60), (53, 1, 57), (54, 2, 62),
        (56, 1, 65), (57, 1, 62), (58, 1.5, 58), (59.5, .5, 60),
        (60, 1, 61), (61, 1, 64), (62, 1, 57), (63, 1, 57),
    ]
    for bi, (b0, blen, m) in enumerate(melody):
        t = b0 * beat
        dur = blen * beat * 0.92
        harm = ((1, 1), (2, .42), (3, .22), (4, .1), (5, .05))
        add_voice(L, R, t, note(dur, midi_hz(m), 0.095, harmonics=harm, attack=0.055, decay=0.9, release=0.12,
                                vibrato=(4.8, 0.22), tremolo=(5.0, 0.05)), pan=0.12, wrap=True)

    return L, R


def music_vote():
    """Polls Open: tense ticking suspense in D minor, 100 BPM, 16 bars (38.4 s)."""
    bpm = 100.0
    beat = 60.0 / bpm
    n = int(round(64 * beat * SR))
    L = [0.0] * n
    R = [0.0] * n

    add_drone(L, R, midi_hz(50), 0.026, lfo_rate=0.08, lfo_depth=0.4, harmonics=((1, 1), (2, .15)), pan=-0.2)
    add_drone(L, R, midi_hz(57), 0.018, lfo_rate=0.1, lfo_depth=0.55, harmonics=((1, 1), (2, .1)), pan=0.25, phase=0.8)

    sections = [
        # bass eighth-note patterns (16 notes per 2 bars), chord for stabs, low root
        ([38, 38, 38, 41, 38, 38, 43, 45, 38, 38, 38, 41, 38, 38, 45, 48], [50, 53, 57], 38),
        ([38, 38, 38, 41, 38, 38, 43, 45, 38, 38, 38, 41, 38, 38, 45, 48], [50, 53, 57], 38),
        ([45, 45, 45, 49, 45, 45, 52, 49, 45, 45, 45, 49, 45, 45, 43, 49], [57, 61, 64], 45),
        ([45, 45, 45, 49, 45, 45, 52, 49, 45, 45, 45, 49, 45, 45, 43, 49], [57, 61, 64], 45),
        ([38, 38, 38, 41, 38, 38, 43, 45, 38, 38, 38, 41, 38, 38, 45, 48], [50, 53, 57], 38),
        ([38, 38, 38, 41, 38, 38, 43, 45, 38, 38, 38, 41, 38, 38, 45, 48], [50, 53, 57], 38),
        ([46, 46, 46, 50, 46, 46, 53, 57, 46, 46, 46, 50, 46, 46, 58, 55], [46, 50, 53], 46),
        ([45, 45, 45, 49, 45, 45, 52, 49, 45, 45, 45, 49, 45, 45, 43, 49], [57, 61, 64], 45),
    ]
    for si, (bass, chord, root) in enumerate(sections):
        start = si * 8 * beat
        # Timpani-like low hit at the section top
        add_voice(L, R, start, thump(0.55, 86, 45, 0.3, 0.22, harmonics=((1, 1), (2, .3)), seed=300 + si), pan=0.0, wrap=True)
        # Staccato walking bass in eighths
        for i, m in enumerate(bass):
            t = start + i * beat * 0.5
            add_voice(L, R, t, note(0.24, midi_hz(m), 0.17, harmonics=((1, 1), (2, .38), (3, .16), (4, .06)),
                                    attack=0.004, decay=0.085, release=0.04, noise=0.003, seed=310 + i), pan=-0.08, wrap=True)
        # Soft kick on every beat
        for b in range(8):
            add_voice(L, R, start + b * beat, thump(0.24, 68, 42, 0.14, 0.07, seed=330 + b), pan=0.0, wrap=True)
        # Offbeat staccato chord stabs
        for b in range(8):
            if b % 4 == 3:
                continue
            for ci, m in enumerate(chord):
                t = start + (b + 0.5) * beat
                add_voice(L, R, t, note(0.24, midi_hz(m), 0.036, harmonics=((1, 1), (2, .3), (3, .1)), attack=0.004, decay=0.08, release=0.05),
                          pan=(-0.35 + ci * 0.35), wrap=True)

    # Ticking clock: eighth notes throughout, alternate ticks
    for i in range(128):
        t = i * beat * 0.5
        f = 1180 if i % 2 == 0 else 1540
        a = 0.05 if i % 4 == 0 else 0.032
        add_voice(L, R, t, note(0.055, f, a, harmonics=((1, 1), (2.2, .28)), attack=0.001, decay=0.018, release=0.02),
                  pan=-0.3 if i % 2 == 0 else 0.3, wrap=True)

    # Sparse uneasy question motif every 4 bars
    for bar in (0, 4, 8, 12):
        base = bar * 4 * beat
        for off, m, a in ((2.5, 69, 0.085), (3.0, 68, 0.075)):
            add_voice(L, R, base + off * beat, note(0.7, midi_hz(m), a, harmonics=((1, 1), (2, .38), (3, .16)), attack=0.008, decay=0.3, release=0.2,
                                                        vibrato=(5.4, 0.25)), pan=0.18, wrap=True)
        add_voice(L, R, base + 3.5 * beat, noise_burst(0.4, 0.03, attack=0.15, decay=0.16, release=0.15, highpass=True, seed=360 + bar), pan=-0.2, wrap=True)

    return L, R


def music_night():
    """After Dark: slow dark ambient with tolling bell and heartbeat, 60 BPM, 12 bars (48 s)."""
    bpm = 60.0
    beat = 60.0 / bpm
    n = int(round(48 * beat * SR))
    L = [0.0] * n
    R = [0.0] * n

    # Deep breathing drone with a slow beating pair
    add_drone(L, R, midi_hz(38), 0.085, lfo_rate=0.0625, lfo_depth=0.42, harmonics=((1, 1), (2, .22), (3, .1), (4, .04)), pan=-0.2)
    add_drone(L, R, midi_hz(38), 0.05, lfo_rate=0.08, lfo_depth=0.5, detune=0.008, harmonics=((1, 1), (2, .12)), pan=0.2, phase=1.7)
    add_drone(L, R, midi_hz(45), 0.022, lfo_rate=0.05, lfo_depth=0.55, harmonics=((1, 1), (2, .1)), pan=0.0, phase=0.4)
    # Very high eerie cluster
    add_drone(L, R, midi_hz(81), 0.008, lfo_rate=0.104, lfo_depth=0.7, harmonics=((1, 1),), pan=-0.4, phase=0.2)
    add_drone(L, R, midi_hz(82), 0.006, lfo_rate=0.125, lfo_depth=0.7, harmonics=((1, 1),), pan=0.4, phase=1.1)

    # Distant tolling bell every 8 beats
    for i in range(6):
        t = i * 8 * beat
        add_voice(L, R, t, note(5.5, midi_hz(50), 0.17, harmonics=((0.5, .26), (1, 1), (2, .42), (2.76, .24), (4.07, .11), (5.4, .06)),
                                      attack=0.006, decay=2.6, release=1.4), pan=-0.18, wrap=True)
        add_voice(L, R, t, thump(0.8, 62, 34, 0.22, 0.32, seed=400 + i), pan=0.0, wrap=True)

    # Heartbeat pairs every 2 beats
    for i in range(24):
        t = i * 2 * beat
        add_voice(L, R, t, thump(0.42, 66, 36, 0.17, 0.15, seed=420 + i), pan=0.0, wrap=True)
        add_voice(L, R, t + 0.26, thump(0.38, 60, 34, 0.115, 0.14, seed=440 + i), pan=0.0, wrap=True)

    # Sparse detuned piano in D phrygian (beat, midi, amp)
    piano = [
        (1.0, 62, 0.11), (6.0, 63, 0.095), (9.5, 57, 0.1), (14.0, 53, 0.11),
        (17.0, 57, 0.09), (20.0, 60, 0.105), (25.0, 62, 0.11), (30.0, 63, 0.09),
        (33.5, 53, 0.105), (38.0, 57, 0.095), (41.0, 60, 0.1), (46.0, 62, 0.085),
    ]
    for bi, (b0, m, a) in enumerate(piano):
        t = b0 * beat
        for det, pan, aa in ((0.0, -0.25, a), (-0.0025, 0.3, a * 0.55)):
            add_voice(L, R, t, note(3.8, midi_hz(m) * (1 + det), aa, harmonics=((1, 1), (2, .24), (3, .1), (4, .04)),
                                    attack=0.012, decay=1.5, release=0.9), pan=pan, wrap=True)
        add_voice(L, R, t, noise_burst(0.35, 0.018, attack=0.01, decay=0.09, highpass=True, seed=460 + bi), pan=0.1, wrap=True)

    # Slow low wind swell fills
    for i, start in enumerate((6.0, 22.0, 38.0)):
        add_voice(L, R, start, noise_burst(8.0, 0.045, attack=2.2, decay=4.0, release=2.0, lowpass=0.03, seed=480 + i), pan=-0.3 + i * 0.3, wrap=True)

    return L, R


def music_final():
    """The Final Handshake: driving dark ostinato, 100 BPM, 16 bars (38.4 s)."""
    bpm = 100.0
    beat = 60.0 / bpm
    n = int(round(64 * beat * SR))
    L = [0.0] * n
    R = [0.0] * n

    # Tremolo strings pedal
    add_drone(L, R, midi_hz(69), 0.02, lfo_rate=0.26, lfo_depth=0.6, harmonics=((1, 1), (2, .2), (3, .12)), pan=-0.25, phase=0.0)
    add_drone(L, R, midi_hz(70), 0.012, lfo_rate=0.26, lfo_depth=0.7, harmonics=((1, 1), (2, .15)), pan=0.3, phase=1.2)
    add_drone(L, R, midi_hz(38), 0.04, lfo_rate=0.1, lfo_depth=0.3, harmonics=((1, 1), (2, .25)), pan=0.0)

    sections = [
        # bass eighth-note ostinato (16), brass chord, long-note melody
        ("Dm", [50, 50, 53, 50, 50, 50, 57, 53, 50, 50, 53, 50, 50, 53, 52, 50], [38, 50, 53, 57], [(0, 2, 62), (2, 1, 65), (3, 1, 64)]),
        ("Dm", [50, 50, 53, 50, 50, 50, 57, 53, 50, 50, 53, 50, 50, 53, 52, 50], [38, 50, 53, 57], [(4, 1.5, 62), (5.5, .5, 65), (6, 2, 64)]),
        ("Eb", [51, 51, 54, 51, 51, 51, 58, 54, 51, 51, 54, 51, 51, 54, 53, 51], [39, 51, 55, 58], [(0, 2, 63), (2, 1, 67), (3, 1, 65)]),
        ("Eb", [51, 51, 54, 51, 51, 51, 58, 54, 51, 51, 54, 51, 51, 54, 53, 51], [39, 51, 55, 58], [(4, 1.5, 63), (5.5, .5, 67), (6, 2, 65)]),
        ("Dm", [50, 50, 53, 50, 50, 50, 57, 53, 50, 50, 53, 50, 50, 53, 52, 50], [38, 50, 53, 57], [(0, 2, 62), (2, 1, 65), (3, 1, 64)]),
        ("Dm", [50, 50, 53, 50, 50, 50, 57, 53, 50, 50, 53, 50, 50, 53, 52, 50], [38, 50, 53, 57], [(4, 1, 63), (5, 1, 62), (6, 2, 62)]),
        ("A7", [45, 45, 49, 45, 45, 45, 52, 49, 45, 45, 49, 45, 45, 49, 48, 45], [45, 57, 61, 64], [(0, 2, 64), (2, 1, 61), (3, 1, 64)]),
        ("A7", [45, 45, 49, 45, 45, 45, 52, 49, 45, 45, 49, 45, 45, 49, 48, 45], [45, 57, 61, 64], [(4, 1, 65), (5, 1, 64), (6, 2, 61)]),
    ]
    for si, (name, ost, brass, mel) in enumerate(sections):
        start = si * 8 * beat
        # Low string ostinato in eighths
        for i, m in enumerate(ost):
            t = start + i * beat * 0.5
            accent = 1.0 if i % 4 == 0 else 0.72
            add_voice(L, R, t, note(0.2, midi_hz(m), 0.095 * accent, harmonics=((1, 1), (2, .55), (3, .34), (4, .2), (5, .1)),
                                    attack=0.006, decay=0.06, release=0.035, noise=0.004, seed=500 + i), pan=-0.1, wrap=True)
        # Taiko pattern per bar
        for b in range(8):
            t = start + b * beat
            add_voice(L, R, t, thump(0.4, 92, 44, 0.27 if b % 2 == 0 else 0.18, 0.14, harmonics=((1, 1), (2, .3)), click=0.08, seed=520 + b), pan=0.0, wrap=True)
            add_voice(L, R, t + beat * 0.75, thump(0.22, 80, 45, 0.09, 0.06, seed=540 + b), pan=0.25, wrap=True)
            if b % 4 == 3:
                # Snare-ish fill into the next section
                for j in range(4):
                    add_voice(L, R, t + beat * (0.5 + j * 0.125), noise_burst(0.09, 0.04 + j * 0.012, attack=0.002, decay=0.022, release=0.02, highpass=True, seed=560 + si * 4 + j),
                              pan=0.2, wrap=True)
        # Brass chord hits at section top
        for ci, m in enumerate(brass):
            add_voice(L, R, start, note(2.0, midi_hz(m), 0.085, harmonics=((1, 1), (2, .5), (3, .3), (4, .16), (5, .08)),
                                         attack=0.025, decay=0.85, release=0.35, vibrato=(4.6, 0.18)), pan=-0.3 + ci * 0.2, wrap=True)
        # Urgent reedy melody
        for b0, blen, m in mel:
            t = start + b0 * beat
            add_voice(L, R, t, note(blen * beat * 0.9, midi_hz(m), 0.08, harmonics=((1, 1), (2, .45), (3, .25), (4, .12), (5, .06)),
                                    attack=0.04, decay=0.5, release=0.12, vibrato=(5.0, 0.26)), pan=0.15, wrap=True)

    # Fast clock ticks on quarters for relentless pulse
    for i in range(64):
        t = i * beat
        add_voice(L, R, t, note(0.05, 1300 if i % 2 == 0 else 1600, 0.04, harmonics=((1, 1), (2.2, .3)), attack=0.001, decay=0.016, release=0.02),
                  pan=-0.28 if i % 2 == 0 else 0.28, wrap=True)

    return L, R


# --------------------------------------------------------------------------
# manifest, encoding, main
# --------------------------------------------------------------------------

SFX = [
    ("tick", sfx_tick, 0.85),
    ("urgent", sfx_urgent, 0.9),
    ("deal", sfx_deal, 0.9),
    ("ready", sfx_ready, 0.85),
    ("accuse", sfx_accuse, 0.9),
    ("vote", sfx_vote, 0.88),
    ("motion", sfx_motion, 0.9),
    ("eliminate", sfx_eliminate, 0.92),
    ("kill", sfx_kill, 0.92),
    ("nightfall", sfx_nightfall, 0.9),
    ("protect", sfx_protect, 0.85),
    ("strike", sfx_strike, 0.92),
    ("investigate", sfx_investigate, 0.85),
    ("dawn", sfx_dawn, 0.85),
    ("safe", sfx_safe, 0.85),
    ("handshake", sfx_handshake, 0.9),
    ("town_win", sfx_town_win, 0.9),
    ("mafia_win", sfx_mafia_win, 0.92),
]

MUSIC = [
    ("music", music_main, 0.86),
    ("vote_music", music_vote, 0.86),
    ("night_music", music_night, 0.86),
    ("final_music", music_final, 0.86),
]

MANIFEST = {
    "tick": "tick.mp3",
    "urgent": "urgent.mp3",
    "deal": "deal.mp3",
    "ready": "ready.mp3",
    "accuse": "accuse.mp3",
    "vote": "vote.mp3",
    "motion": "motion.mp3",
    "eliminate": "eliminate.mp3",
    "kill": "kill.mp3",
    "nightfall": "nightfall.mp3",
    "protect": "protect.mp3",
    "strike": "strike.mp3",
    "investigate": "investigate.mp3",
    "dawn": "dawn.mp3",
    "safe": "safe.mp3",
    "handshake": "handshake.mp3",
    "town_win": "town_win.mp3",
    "mafia_win": "mafia_win.mp3",
    "music": "music_loop.mp3",
    "vote_music": "vote_music_loop.mp3",
    "night_music": "night_music_loop.mp3",
    "final_music": "final_music_loop.mp3",
}


def encode(name, wav_path, stereo=False):
    out = os.path.join(AUDIO_DIR, name + ".mp3")
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", wav_path,
           "-codec:a", "libmp3lame", "-b:a", "96k" if stereo else "128k",
           "-ar", "44100", "-ac", "2" if stereo else "1", out]
    subprocess.run(cmd, check=True)
    return out


def main():
    os.makedirs(AUDIO_DIR, exist_ok=True)
    os.makedirs(WAV_DIR, exist_ok=True)
    only = None
    if "--only" in sys.argv:
        only = sys.argv[sys.argv.index("--only") + 1]

    started = time.time()
    for key, fn, peak in SFX:
        if only and only != key:
            continue
        t0 = time.time()
        buf = fn()
        wav = write_wav(key, buf, None, peak)
        encode(key, wav, stereo=False)
        print(f"sfx {key}: {len(buf)/SR:.2f}s  (built in {time.time()-t0:.1f}s)")

    for key, fn, peak in MUSIC:
        if only and only != key:
            continue
        t0 = time.time()
        L, R = fn()
        wav = write_wav(key + "_loop", L, R, peak)
        encode(key + "_loop", wav, stereo=True)
        print(f"music {key}: {len(L)/SR:.2f}s  (built in {time.time()-t0:.1f}s)")

    if not only:
        with open(os.path.join(AUDIO_DIR, "manifest.json"), "w") as f:
            json.dump(MANIFEST, f, indent=2)
            f.write("\n")
        print(f"done in {time.time()-started:.1f}s")


if __name__ == "__main__":
    main()
