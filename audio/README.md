# Mafia Night Audio Pack

Original dark-noir sound effects and four music loops for **Mafia**. Low drones, tolling bells, dry pizzicato bass, muted brass and ticking clocks. Everything is synthesized procedurally with the Python standard library and delivered as MP3 files; there are no runtime dependencies, network requests or third-party assets.

## Contents

| Manifest key | File | Length | What it sounds like / when it plays |
| --- | --- | --- | --- |
| `deal` | `deal.mp3` | 0.75 s | Card whoosh, soft thump and low string: secret roles are dealt. |
| `ready` | `ready.mp3` | 0.72 s | Warm two-note mallet chime: you tap Ready. |
| `accuse` | `accuse.mp3` | 1.15 s | Gavel blow under a tense D–A swell: an accusation opens. |
| `vote` | `vote.mp3` | 0.52 s | Paper swish, ballot-box thock and low chime: you cast a vote. |
| `motion` | `motion.mp3` | 0.42 s | Two wooden taps: a president vote is suggested, or the round switches to majority. |
| `eliminate` | `eliminate.mp3` | 1.90 s | Heavy gavel, low boom and a dark D minor chord: the day vote eliminates someone. |
| `kill` | `kill.mp3` | 2.10 s | Sub boom and three falling bell notes: someone was killed at night. |
| `nightfall` | `nightfall.mp3` | 2.80 s | Tolling low bell, dark wind and low fifth: night falls. |
| `protect` | `protect.mp3` | 1.35 s | Soft rising E–B–E chime: the doctor protects someone. |
| `strike` | `strike.mp3` | 1.10 s | Low thud, noise crack and dissonant string: the mafia picks a target. |
| `investigate` | `investigate.mp3` | 1.35 s | Mysterious three-note celesta with echo: the detective investigates. |
| `dawn` | `dawn.mp3` | 2.30 s | Low bell and slow minor arpeggio: a new day begins. |
| `safe` | `safe.mp3` | 1.40 s | Soft rising fifth chime: nobody died last night. |
| `handshake` | `handshake.mp3` | 2.00 s | Two slow heartbeats and a bowed minor cluster: the final handshake round starts. |
| `town_win` | `town_win.mp3` | 3.60 s | Dark arpeggio that resolves into a warm F major chord: Town wins. |
| `mafia_win` | `mafia_win.mp3` | 4.20 s | Dissonant low brass swell, tolling bell and sub drop: Mafia wins. |
| `tick` | `tick.mp3` | 0.14 s | Rounded wooden clock tick for the last 10 seconds of the shared timer. |
| `urgent` | `urgent.mp3` | 0.22 s | Brighter double tick for the final 3 seconds. |
| `music` | `music_loop.mp3` | 45.71 s | "Midnight Syndicate": 84 BPM noir groove in D minor with walking bass, brushed kit, electric piano and a muted lead. |
| `vote_music` | `vote_music_loop.mp3` | 38.40 s | "Polls Open": 100 BPM suspense with ticking eighths, staccato bass and offbeat plucks. |
| `night_music` | `night_music_loop.mp3` | 48.00 s | "After Dark": 60 BPM ambient drone, heartbeat pairs, distant bell tolls and sparse detuned piano. |
| `final_music` | `final_music_loop.mp3` | 38.40 s | "The Final Handshake": 100 BPM driving low-string ostinato, taiko, brass hits and a reedy melody. |

All SFX are mono at 128 kbps; the four music loops are stereo at 96 kbps and start at full energy so they loop cleanly.

## Narrator voice lines

24 MP3 files with one consistent AI narrator voice are included for the guided night round. They are separate from the procedural generator above.

| Manifest keys | What the narrator says |
| --- | --- |
| `night_close` | "Night falls. Everyone, close your eyes." |
| `doctor_open`, `doctor_close` | "Doctor, open your eyes and choose someone to protect." / "Doctor, close your eyes." |
| `detective_open`, `detective_close` | "Detective, open your eyes and choose someone to investigate." / "Detective, close your eyes." |
| `dawn_open` | "Everyone, open your eyes. Morning has come." |
| `mafia_open_blue` ... `mafia_open_white` | "<Colour> Mafia, open your eyes and choose someone to kill." |
| `mafia_close_blue` ... `mafia_close_white` | "<Colour> Mafia, close your eyes." |

Colours are blue, red, gold, green, purple, orange, pink, teal and white. The app plays these only on the host device, in sequence, with roughly 0.7 s between lines, and ducks the music underneath. At night start and dawn, the public sound cue (`nightfall`, or `kill` / `safe`) leads in before the narrator starts. The current line is also shown as a narrator banner on every phone.

## How the app uses it

- The host device plays the theme music by default. Player phones keep music off until someone taps the music button; every phone playing music gets the same track for the current phase.
- Track selection: lobby is silent; day uses `music`; an open accusation or president election uses `vote_music`; night uses `night_music`; the handshake round uses `final_music`; game over returns to `music`, ducks it and plays `town_win` or `mafia_win`.
- Narrator voice and all public cues (`deal`, `dawn`, `eliminate`, `nightfall`, `kill`, `safe`, `handshake`, `town_win`, `mafia_win`, `accuse`, `motion`), plus the timer's `tick` and `urgent`, play on the host device only. The audio layer blocks them on player phones.
- Private confirmation cues (`ready`, `vote`, `protect`, `strike`, `investigate`) play only on the phone that tapped the action.
- The two floating buttons bottom right toggle music and mute all sound. Preferences are saved per device.

## Regenerating

From this folder:

```sh
cd source
python3 generate_audio.py --all
```

The generator uses only the Python standard library and needs `ffmpeg` on PATH for MP3 encoding. WAV masters go to `source/wav_build/` (ignored by git). A single cue can be rebuilt with `python3 generate_audio.py --only mafia_win`.

## License

CC0 1.0 Universal. See `LICENSE`. The SFX and music loops are original procedural synthesis with no third-party samples, recordings, music or trademarks. The 24 narrator lines are AI-generated speech made with Microsoft Edge TTS (en-US-ChristopherNeural) and are excluded from the CC0 dedication; their use is subject to Microsoft's applicable terms.
