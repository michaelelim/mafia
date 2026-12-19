# Mafia

A phone-led Mafia party game. One player hosts a room on a laptop or phone, everyone else joins by scanning the host's QR code or typing the six-character room code, and the app moderates the whole game. Secret roles stay on each player's own phone.

First implementation, built on the same static-site + MQTT-over-WebSocket approach as Acrobattle and Christmas Karaoke.

## How a game runs

1. **Lobby** — players join (4 to 20, including the host). The host picks the number of mafia and toggles the Doctor and Detective roles. Other roles can be added later.
2. **Secret roles** — the app randomly deals roles: Mafia, Doctor (optional), Detective (optional), and Townspeople. Mafia players see their teammates privately. Each player presses **Ready**; when every connected player is ready, Day 1 begins automatically. The host can also start the day early.
3. **Day** — everyone talks out loud.
   - **Accuse someone of being mafia** opens an accusation vote. By default it is **unanimous** and everyone except the accused votes Guilty or Innocent.
   - During an accusation, voters can back **Switch to majority**; once more than half of the voters back it, the accusation becomes a majority vote.
   - **Suggest a vote for president** opens an election. A player with more than half of all living players' votes becomes President. The President then decides accusations alone (the accused President gets a normal vote by everyone else).
   - The host presses **Complete voting & eliminate** only once there are enough votes. The eliminated player's phone then offers **Show my role card** to flip around.
   - The host's shared timer (1, 2, 3 or 5 minutes, pause, clear) is visible on every phone.
4. **Night** — actions happen in order on each role's own phone:
   - **Doctor** protects any living player (including themselves), but not the same player two nights in a row.
   - **Mafia** all vote for a living townsperson. The kill only succeeds if every living mafia votes for the same person. Mafia see each other's votes privately.
   - **Detective** investigates any other living player and privately learns Mafia / Not mafia. Results are saved in their notes.
   - The host never sees secret choices on their phone. The host continues between steps (or skips an offline role) and presses **Resolve the night**.
   - A doctor save matching the mafia's target blocks the kill. Otherwise the target dies.
5. **Next day** — the morning result shows who died (or that nobody died), the dead player can show their role, and the host continues back to daytime.
6. **End of game**
   - All mafia eliminated → **Town wins**.
   - Mafia equal or outnumber the town → **Mafia wins**.
   - Exactly **2 mafia and 2 civilians** left → **Final handshake**:
     - All four living players see the other living players as buttons to shake hands with.
     - Both civilians choose each other and submit → **Town wins immediately**.
     - A civilian chooses either mafia → **Mafia wins immediately**.
     - Mafia choices do not affect the outcome. If a civilian is offline, the host can resolve the round manually (missing hands count against the civilians).
7. **Play again** returns the same group to the lobby with roles reset.

## Assumptions and open questions

These are sensible defaults for this first version; say the word and any can change:

- **The host also plays** and gets a secret role. The host's controls only show public progress, never secret night choices. Should the host instead be a non-playing moderator?
- **The accused does not vote** in their own accusation (otherwise a unanimous vote would require them to condemn themselves).
- **Dead players stop voting and acting**, but stay on their phone as spectators and can show their role card at any time.
- **Win condition for non-2v2 games:** mafia win at parity (mafia ≥ civilians). The special handshake round applies only when the alive count is exactly 2 mafia and 2 civilians. With 1 mafia games, 1 mafia vs 1 civilian is a mafia win. With 3+ mafia, parity decides. What would you prefer for 3 mafia games?
- **Doctor** acts before mafia and the save blocks that night's kill; the doctor's last protected player is tracked across nights even if no kill happened.
- **Detective** sees the result immediately after choosing and keeps a private list of past investigations.
- **President** stays in office until they die; if the President is accused, everyone else votes on that accusation instead.
- **Voting rule changes are per accusation** (each new accusation starts unanimous again unless a President is in office), and a new President election can only start when no accusation is open and there is no living President.
- **New players cannot join mid-game** (they get a "Game in progress" screen); they can join once the game ends. Reconnecting phones keep their role and alive/dead status.
- No role-reveal animation/sound yet, no "other roles" (e.g. Godfather, Jester), no night-time timers, no spectator chat.
- Room codes and state live only on the host tab; closing or reloading the host tab ends the game. Public MQTT brokers are used with WSS; the room code is the only room key.

## Tech

- Static HTML, CSS and vanilla JavaScript with ES modules. No build step, backend, or accounts.
- The host browser owns all game state; phones connect over MQTT over secure WebSocket with fallback brokers (`net.js`, topic prefix `openbot-mafia-v1/`).
- Every snapshot sent to a phone is filtered for that viewer. Public snapshots never include secret roles, night choices or investigation results.
- QR generation, camera QR scanning and the MQTT client are vendored under `vendor/`.
- Player names and per-room identity live in `localStorage` so phones rejoin after screen lock or reload.
- Presence: 15 s without a ping marks a phone offline (game continues), 60 s offline removes a slot in the lobby only. Host heartbeat every 900 ms; phones show "host left" after 30 s of silence.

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

- `index.html` — page shell and metadata
- `styles.css` — responsive noir UI
- `app.js` — host/player flow, private snapshots, screens, timers, QR display/scanner
- `rules.js` — pure role dealing, voting, night resolution and win conditions
- `net.js` — room codes, MQTT transport and join-link parsing
- `vendor/` — `mqtt.min.js`, `qrcode.mjs`, `jsqr.js`
- `tests/rules.test.mjs` — rules tests
