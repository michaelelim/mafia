# Mafia

Live: https://michaelelim.github.io/mafia/

A phone-led Mafia party game. One player hosts a room on a laptop or phone, everyone else joins by scanning the host's QR code or typing the six-character room code, and the app moderates the whole game. Secret roles stay on each player's own phone.

First implementation, built on the same static-site + MQTT-over-WebSocket approach as Acrobattle and Christmas Karaoke.

## How a game runs

1. **Lobby** — players join (4 to 20, including the host). The mafia count follows the group size automatically: 1 mafia for 4–5 players, 2 for 6–8, 3 for 9+. The host can override the count with the −/+ stepper and switch back to the automatic count, and toggles the Doctor and Detective roles. Other roles can be added later.
2. **Secret roles** — the app randomly deals roles: Mafia, Doctor (optional), Detective (optional), and Townspeople. Mafia players see their teammates privately. Each player sees their secret role, then presses **Ready**, which hides the role card again (hold **Hold to view role** to peek at it while holding). When every connected player is ready, Day 1 begins automatically. The host can also start the day early.
3. **Day** — everyone talks out loud.
   - **Accuse someone of being mafia** opens an accusation vote. By default it is **unanimous** and everyone except the accused votes Guilty or Innocent.
   - During an accusation, voters can back **Vote to switch to majority**; once more than half of the voters back it, the rest of the current round uses majority voting (including later accusations that day). Each new day resets to unanimous.
   - **Suggest a vote for president** opens an election. A player with more than half of all living players' votes becomes President. The President then decides accusations alone (the accused President gets a normal vote by everyone else).
   - A **unanimous** Guilty vote carries automatically as soon as every voter has voted Guilty; no host action is needed. Majority and President votes still use the host's **Complete voting & eliminate** button. The eliminated player's phone then offers **Hold to show my role card** to flip around.
   - The host's shared timer (1, 2, 3 or 5 minutes, pause, clear) is visible on every phone.
   - Under the header, every device shows two live stopwatches: **Game time** since roles were dealt, and **This round** since the current day, night or final round began. Both freeze when the game ends.
4. **Night** — actions happen in order on each role's own phone, guided by the narrator from the host device:
   - The narrator says **"Night falls. Everyone, close your eyes."** Then each active role is called in turn: **Doctor**, each living **Mafia** by colour in colour order, then **Detective**. Calls for roles that are not in play or are dead are skipped. When the night is resolved the narrator says **"Everyone, open your eyes. Morning has come."** The current narrator line is also shown in a banner on every phone, so the game still works with sound muted.
   - **Doctor** protects any living player (including themselves), but not the same player two nights in a row.
   - **Mafia colours:** at game start each mafia gets a distinct colour in stable order: Blue, Red, Gold, Green, Purple, Orange, Pink, Teal, White (up to the 9 mafia a 20-player room allows). The narrator calls them by colour, for example **"Blue Mafia, open your eyes and choose someone to kill."** then **"Blue Mafia, close your eyes."** before calling the next colour.
   - **Mafia picks are blind and turn-based:** only the called mafia sees the target buttons on their phone; the other mafia keep their eyes closed and wait. Each pick is locked on confirm and no mafia sees another mafia's pick. The kill succeeds only if every living mafia picks the same townsperson; if the picks differ, nobody dies that night. A lone mafia simply picks a target.
   - **Detective** investigates any other living player and privately learns Mafia / Not mafia. Results are saved in their notes.
   - The host never sees secret choices on their phone. The host can skip an offline role. Once all night actions are in, an **8-second countdown** appears on every phone and the night resolves automatically into morning (the host can still press **Resolve now** to skip the wait), so nobody needs to touch the host phone with their eyes closed. The narrator voice plays from the host device only.
   - A doctor save matching the mafia's target blocks the kill. Otherwise the target dies.
   - **Role portraits:** each role card shows character art: a colour-lit mafia portrait matching the player's colour, a colour-matched mafia portrait, a doctor or detective portrait, or one of six townsfolk portraits.
5. **Next day** — the morning result shows who died (or that nobody died), the dead player can show their role, and the host continues back to daytime.
6. **End of game**
   - All mafia eliminated → **Town wins**.
   - Mafia equal or outnumber the town → **Mafia wins**.
   - Exactly **2 civilians** left with 1 or 2 mafia (2 mafia + 2 civilians, or 1 mafia + 2 civilians) → **Final handshake**. With 1 mafia and 2 civilians the night is skipped and the handshake begins straight away:
     - All living players see the other living players as buttons to shake hands with.
     - Both civilians choose each other and submit → **Town wins immediately**.
     - A civilian chooses a mafia → **Mafia wins immediately**.
     - Mafia choices do not affect the outcome. If a civilian is offline, the host can resolve the round manually (missing hands count against the civilians).
7. **Play again** returns the same group to the lobby with roles reset.

## Settled rules

- **The host also plays** and gets a secret role. The host's controls only show public progress, never secret night choices.
- **The accused does not vote** in their own accusation. Everyone else living votes.
- **Mafia count by group size:** 1 mafia for 4–5 players, 2 for 6–8, 3 for 9+. The host can override the count in the lobby; the automatic preset follows the number of connected players in the lobby.
- **Win condition:** mafia win at standard parity (mafia ≥ civilians), except when exactly 2 civilians are alive with 1 or 2 mafia: that triggers the final handshake round immediately, skipping the night. All mafia eliminated means Town wins.
- **Voting rule changes last for the current round only.** A majority motion applies to the current accusation and every later accusation in the same day; each new day resets to unanimous. A President still decides accusations alone while in office, and if the President is on trial the round's rule applies.
- **Role card privacy:** after Ready, the role card is hidden. In game, press and hold **Hold for role** (or **Hold to check role**) to show the fullscreen role card; release to hide it again. Dead players can also hold their role button to show it to the group from across the table.
- **Rejoining in game:** the room code and QR button stay in the top bar during play on every phone. Tap it to open the fullscreen QR and code for a late or reconnecting player to scan.
- **Doctor** acts before mafia and the save blocks that night's kill; the doctor's last protected player is tracked across nights even if no kill happened.
- **Mafia colours and blind picks:** mafia identities are coloured Blue, Red, Gold, Green, Purple, Orange, Pink, Teal, White in order of name at game start. The narrator calls each living mafia by colour, one at a time. Picks are blind: no mafia sees another mafia's choice before the night resolves, and a split or missing pick means nobody dies.
- **Detective** sees the result immediately after choosing and keeps a private list of past investigations.
- **President** stays in office until they die; if the President is accused, everyone else votes on that accusation instead. A new President election can only start when no accusation is open and there is no living President.
- **New players cannot join mid-game** (they get a "Game in progress" screen); they can join once the game ends. Reconnecting phones keep their role and alive/dead status.
- In the handshake round, mafia picks do not affect the result. If a civilian is offline, the host can resolve the round manually; missing hands count against the civilians.
- No role-reveal animation yet, no extra roles (e.g. Godfather, Jester), no night-time timers, no spectator chat.
- Room codes and state live only on the host tab; closing or reloading the host tab ends the game. Public MQTT brokers are used with WSS; the room code is the only room key.

## Tech

- Static HTML, CSS and vanilla JavaScript with ES modules. No build step, backend, or accounts.
- The host browser owns all game state; phones connect over MQTT over secure WebSocket with fallback brokers (`net.js`, topic prefix `openbot-mafia-v1/`).
- Every snapshot sent to a phone is filtered for that viewer. Public snapshots never include secret roles, night choices or investigation results.
- QR generation, camera QR scanning and the MQTT client are vendored under `vendor/`.
- Player names and per-room identity live in `localStorage` so phones rejoin after screen lock or reload.
- Presence: 15 s without a ping marks a phone offline (game continues), 60 s offline removes a slot in the lobby only. Host heartbeat every 900 ms; phones show "host left" after 30 s of silence.
- Audio uses the Web Audio API with a generated dark-noir pack: four music beds and 18 cues. Host device plays music by default; phones can opt into music. Narrator voice, public sound cues and timer ticks play on the host device only; private action confirmations play on the acting phone.

## Audio

The game has a dark-noir soundtrack and sound effects, generated from scratch with Python and the standard library. Every phase has its own bed: the main theme on an ordinary day, a ticking suspense loop while a vote is open, a slow drone with a tolling bell at night, and a driving ostinato in the final handshake. Two floating buttons bottom right toggle music and mute all sound.

The host device plays music by default. Player phones stay silent for music until someone taps the music button; the preference is saved on each device. Narrator voice, public sound cues and timer ticks play on the host device only, enforced in the audio layer. Public cues are deal, dawn, eliminate, nightfall, kill or safe, handshake, win, accuse and motion; the shared timer ticks during the final 10 seconds and switches to a sharper double tick for the last 3. Private confirmations (ready, vote recorded, protect, strike and investigate) play only on the phone that acted. Public sound cues lead in before the narrator at night start and dawn.

Night narration is a consistent AI narrator voice (generated by the Audio team) playing from the host device only, enforced in the audio layer so player phones never queue or play a narrator line or a public cue: "Night falls. Everyone, close your eyes.", role calls and "close your eyes" prompts for the Doctor, each mafia colour and the Detective, and "Everyone, open your eyes. Morning has come." when the night resolves. Music ducks automatically under the narrator.

Role-card portraits are in `art/` as compressed WebP: a portrait for each of the nine mafia colours (Blue, Red, Gold, Green, Purple, Orange, Pink, Teal and White), the Doctor, the Detective, and six townsfolk characters.

See [audio/README.md](audio/README.md) for the full cue list and how to regenerate the synthesized pack. The synthesized SFX and music are CC0. The narrator lines are AI-generated speech made with Microsoft Edge TTS, so they are not covered by CC0 and are subject to Microsoft's terms.

## Run locally

```sh
cd mafia
python3 -m http.server 4188 --bind 0.0.0.0
```

Open `http://<computer-ip>:4188` on each phone. Use HTTPS or localhost for camera QR scanning.

## Tests

Pure rules live in `rules.js` and are covered by `tests/rules.test.mjs` (requires Node 18+):

```sh
cd mafia
node --test tests/rules.test.mjs
```

## Files

- `index.html` — page shell, metadata and audio controls
- `styles.css` — responsive noir UI
- `app.js` — host/player flow, private snapshots, screens, timers, QR display/scanner, audio cues
- `audio.js` — Web Audio playback for cues, music beds, narrator sequences, ducking and mute
- `audio/` — generated dark-noir MP3 pack, AI narrator voice lines, manifest, README, license and generator
- `art/` — role-card portraits: mafia colours, doctor, detective and townsfolk
- `rules.js` — pure role dealing, voting, night resolution and win conditions
- `net.js` — room codes, MQTT transport and join-link parsing
- `vendor/` — `mqtt.min.js`, `qrcode.mjs`, `jsqr.js`
- `tests/rules.test.mjs` — rules tests
