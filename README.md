# ARENA FPS 🎯

A multiplayer 3D first-person shooter that runs in your browser.
**three.js** client + **Node.js WebSocket** server — no build step, no assets, everything generated in code.

Free-for-all or Red vs Blue team deathmatch on walled arenas with crates, pillars and cover walls.
Create a room, share its 4-letter code, chat in the lobby, ready up and play. Add bots if you're short on players.

## Run it

```bash
cd arena-fps
npm install
npm start
```

Then open the printed URL:

- **You:** http://localhost:3000
- **Friends on your Wi-Fi/LAN:** the `Network:` URL shown at startup (e.g. `http://192.168.50.171:3000`)
  - If they can't connect, allow Node.js through the Windows Defender firewall prompt (or add an inbound rule for TCP port 3000).

## Settings

**Settings** (start screen or the `Esc` pause menu), saved per browser:

- **Controls:** mouse sensitivity, separate aim and sniper-scope sensitivity, invert Y, toggle or hold for crouch and aim, and key bindings for every action (pressing a key that's already in use swaps the two).
- **Crosshair:** colour, length, thickness, gap, opacity, outline, center dot, and whether it opens up while moving and firing. Live preview.
- **Video:** graphics quality (Low / Medium / High), render resolution, field of view, anti-aliasing, FPS counter and ping.
  The default is **Medium**: simple shadows, no glow, and at most one rendered pixel per screen point, so it runs well on laptops and MacBooks. Low turns shadows off. High adds soft shadows and glow.
- **Audio:** master, gunshot, and hit/kill sound volumes, and a hit-sound switch.

## Desktop app (Windows and Mac)

The same game also runs as a desktop app. It hosts its own server, so opening it is all it takes to create a room.

```bash
npm install
npm run app        # run the desktop app from source
npm run dist:win   # build dist/ArenaFPS-1.0.0-windows.exe (one file, no install needed)
npm run dist:mac   # build the Mac app (.dmg). Run this on a Mac: Apple only allows Mac builds there
```

- The app uses port 3000 if it is free, otherwise any free port (shown in the invite link).
- **Game → Go online** starts the Cloudflare invite link (needs `cloudflared`: `winget install --id Cloudflare.cloudflared` on Windows, `brew install cloudflared` on Mac) and copies it.
- To join a friend, paste their invite link in the menu's **Join with invite link** field. **Game → Home** returns to your own server.
- The builds aren't code-signed. Windows SmartScreen shows **More info → Run anyway**. On a Mac, right-click the app → **Open** the first time.

### Releases (downloads for players)

Players download the apps from the repo's **Releases** page. To publish a new version:

```bash
npm version patch          # 1.0.0 -> 1.0.1 (updates package.json and makes the tag)
git push --follow-tags
```

The tag starts `.github/workflows/release.yml`. GitHub runs the tests, builds the Windows `.exe` on Windows and the Mac `.dmg` on a Mac, and publishes both on a new release.

### Cross-platform play

Browser, Windows app and Mac app players can all join the same room. Whoever hosts runs the server (the desktop app or `npm start`),
and everyone else loads the game from that server, so all players always run the same version.

## Rooms and lobby

- **Create room** gives you a 4-letter code. Friends type it and press **Join room**, or open your invite link (it fills in the code).
- **Open rooms** on the start screen lists public rooms on the server; click **Join**. Private rooms are left out and can only be joined by code.
- In the lobby the host picks the mode (free-for-all / team deathmatch), kills to win, bots and bot skill, max players,
  time limit, start money, respawn time, friendly fire (team mode) and private.
- Maps show as cards with a top-down picture. With **Players vote for the map** on, everyone clicks a card to vote and the most votes wins (a tie keeps the highlighted map); otherwise the host picks.
- Everyone presses **Ready**. The match starts when all players are ready, or when the host presses **Start now**.
- In team deathmatch you pick Red or Blue, bots balance the teams, and there is no friendly fire.
- Chat in the lobby, or press `Enter` during a match.
- When someone wins, everyone returns to the lobby and the next map is selected. Players can join a match already in progress.
- Several rooms can run at the same time on one server.

## Play with friends anywhere (invite link)

1. Install Cloudflare's tunnel tool once: `winget install --id Cloudflare.cloudflared`
2. Start with `npm run online` instead of `npm start`
3. Click **Copy invite link** in the menu and send it. It is a public `https://….trycloudflare.com` address that works while your PC runs the server.

## Controls

| Input | Action |
|---|---|
| `W A S D` | Move (smooth acceleration) |
| `Shift` | Sprint (can't shoot while sprinting) |
| `Space` | Jump (stands up first if crouched/prone) |
| `C` | Crouch (toggle). While sprinting: **slide** |
| `Z` | Prone (toggle) |
| `Q` / `E` (hold) | Lean left / right around corners (your head really moves, for you and for the hit check) |
| Mouse / left click | Aim / shoot |
| Right click (hold) | Aim down sights. The sniper gets a full scope |
| `B` | Buy menu (any time), keys `1`–`9` buy |
| `1` `2` / wheel | Switch between your two guns |
| `R` | Reload (uses spare ammo) |
| `Tab` (hold) | Scoreboard |
| `Enter` | Chat |
| | All keys can be changed in **Settings → Controls** |
| `Esc` | Pause menu: resume, invite friends, exit |
| `[` `]` / `M` | Mouse sensitivity / mute |

## Weapons

| Gun | Price | Chest | Head | RPM | Mag / spare | Notes |
|---|---|---|---|---|---|---|
| Pistol | free | 20 | 50 | 300 | 12 / 48 | |
| Heavy Pistol | $700 | 45 | 120 | 143 | 7 / 35 | big kick, shoots through thin walls |
| SMG | $600 | 15 | 34 | 857 | 32 / 96 | weak at range |
| Shotgun | $900 | 13 ×8 pellets | 26 ×8 | 71 | 7 / 28 | deadly close, useless far |
| Assault Rifle | $1000 | 24 | 60 | 571 | 30 / 90 | shoots through thin walls |
| LMG | $1800 | 26 | 55 | 667 | 100 / 200 | 4.2 s reload |
| Sniper | $1500 | 90 | 200 | 48 | 5 / 20 | exact only when scoped, goes through crates |

- **Hit zones:** head = the gun's head damage, chest ×1, stomach ×1.25, legs ×0.75.
- **Range:** damage falls off between each gun's near and far range (the sniper doesn't fall off).
- **Spray:** auto guns climb in a fixed pattern you can learn and pull against. The first shot is exact when standing still. Aim snaps back when you stop shooting.
- **Wallbang:** rifle, LMG, heavy pistol and sniper go through up to 2 thin walls or crates, losing damage each time.
- **Armor:** Kevlar ($400) or Kevlar + Helmet ($650) soaks chest/stomach (and head) damage and wears down. Spare ammo refill is $100.

Everyone starts with a pistol and $800. Kills pay $300 (+$100 headshot). Guns and armor are lost on death.
Health regenerates +10 every 2 s after 10 s without damage.
Bots buy guns and armor, fire in bursts, crouch at range, and fall back behind cover when hurt.
The host chooses bot skill (**Easy / Normal / Hard**) and kills to win (default 15) in the lobby.
After a match, the lobby moves on to the next map (Arena → Warehouse → Long Yard).

## How it works

```
arena-fps/
├── server.js        HTTP static server + WebSocket game server (port 3000)
├── public/
│   ├── index.html   HUD, menus, import map
│   ├── client.js    three.js rendering, controls, interpolation, effects, audio
│   └── style.css    HUD styling
└── test/e2e.js      Boots a server and simulates 2 players: join → fight → kill → respawn
```

- **Server authority:** hit detection (ray vs head/body spheres, occluded by geometry),
  damage, kills, respawns, match wins and bot AI all run on the server at 20 Hz snapshots.
- **Client prediction:** you move locally (instant feel); the server clamps per-update
  travel distance and caps update rate as soft anti-cheat.
- **Interpolation:** other players are rendered ~120 ms behind the latest snapshot and
  smoothly interpolated, so 20 Hz updates look 60 fps.
- **No assets:** textures, name tags, gun sounds and muzzle flashes are generated
  (canvas + Web Audio) at runtime; three.js is served straight from `node_modules`.

Tweak the game in `server.js`: `WEAPONS` (damage, fire rate, recoil, zoom, price), `MAPS` (layouts, spawns, colours),
`KILLS_TO_WIN`, `BOT_TARGET`, `MOVE_SPEED`, `STANCES`, regen timings, money rewards, etc.

## Tests

```bash
npm test
```

Boots its own server on port 3123 and verifies the HTTP layer, joining, bot spawning,
movement validation, hitscan kills, kill feed, score, respawns, rooms, lobby, chat, ready-up, teams, match end, room list, private rooms, max players, map vote, start money, friendly fire, respawn time and time limit (48 checks).
