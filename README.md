# NEON ARENA

A 2D retro pixel-art online arena shooter inspired by Halo's shield-and-loadout combat and Soldat / Mini Militia / Surviv.io. Built with an HTML5 Canvas (`480x300` pixelated) client, procedural Web Audio API sound effects, shared deterministic physics, and a 30 TPS server-authoritative Node.js + WebSocket backend (plus a full Offline Bot Arena mode).

---

## Gameplay Video & Preview

![NEON ARENA Gameplay Preview](docs/media/gameplay-preview.gif)

- **Full Recorded Gameplay Video**: [Watch / Download `docs/media/gameplay.mp4`](docs/media/gameplay.mp4)

---

## Screenshots

| Start Menu & Tactical Map Preview | Survival Mode — Foundry Sector 9 |
| --- | --- |
| ![Start Menu](docs/media/01_start_menu.png) | ![Survival Gameplay](docs/media/05_survival_foundry.png) |

| Free-for-All Combat & Killcam | In-Match Pause Menu |
| --- | --- |
| ![Free-for-All Combat](docs/media/03_gameplay_combat.png) | ![Pause Menu](docs/media/04_pause_menu.png) |

| About the Developer Screen |
| --- |
| ![About the Developer](docs/media/02_about_developer.png) |

---

## Features

- **Halo-Style Combat**: Regenerating shields (recharges after 3s out of combat) + non-regenerating health, melee strikes, frag grenades, and a two-weapon loadout choice.
- **5 Distinct Weapons**: Pulse Rifle, Tactical Sidearm, Scattergun, Plasma Launcher (splash damage), and Rail Sniper — each with custom recoil, muzzle flashes, trails, and procedural Web Audio SFX.
- **4 Game Modes**: Free-for-All, Team Deathmatch, Capture the Flag, and Survival Waves (chaser, shooter, tank enemies, and a multi-phase Boss every 5th wave).
- **3 Handcrafted Maps**: *Gridline Relay*, *Foundry Sector 9*, and *Cryo Outpost* with explosive barrels, moving hazard platforms, and weapon/powerup pads.
- **Authoritative Multiplayer + Offline Bots**: 30 TPS WebSocket server with client-side prediction, reconciliation, interpolation, room codes, and bot backfill — plus instant Offline Bot play.

---

## Controls

| Action | Desktop | Mobile / Touch |
| --- | --- | --- |
| Move | `WASD` or Arrow Keys | Left Virtual Stick |
| Aim & Fire | Mouse + Left Click | Right Virtual Stick (drag past 38% to fire) |
| Swap Weapon | `Q` / `1` / `2` / Mouse Wheel | `SWAP` button |
| Swap Ground Weapon | `E` (when standing on weapon pad) | `PICK` button |
| Reload | `R` | `REL` button |
| Throw Frag Grenade | `G` | `FRAG` button |
| Melee Strike | `F` / `V` / Right Click | `MEL` button |
| Scoreboard | Hold `Tab` | Tap `Scores` button |
| Pause Menu | `Esc` | Tap `Pause` button |

---

## Project Structure

```
/
├── index.html                 # App shell, fonts, and client entry
├── package.json               # Scripts and dependencies
├── server.ts                  # Express + Vite/static + WebSocket HTTP server (port 3000)
├── docs/
│   └── media/                 # Gameplay video, animated preview, and screenshots
├── shared/
│   ├── types.ts               # Shared state models, constants, and WS message protocol
│   ├── weapons.ts             # Data-driven config for 5 weapons, melee, and grenades
│   ├── maps.ts                # 3 handcrafted arenas (Gridline Relay, Foundry Sector 9, Cryo Outpost)
│   ├── spatial.ts             # Spatial hash grid for wall collisions and line-of-sight
│   └── simulation.ts          # Shared movement, shield/health vitals, damage, and grenade bounce
├── server/
│   ├── index.ts               # WebSocket upgrade server attachment (/ws)
│   ├── roomManager.ts         # Room codes, 2-12 player lobbies, bot backfill, reconnects, rate limits
│   ├── gameRoom.ts            # 30 TPS authoritative match & Survival wave simulation
│   └── botAI.ts               # Tactical bot AI and 3-phase Survival Boss behavior
└── client/
    ├── main.ts                # UI state machine, menus, HUD, scoreboard, prediction & interpolation
    ├── renderer.ts            # 480x300 pixelated Canvas renderer, sprites, minimap, particles, crosshair
    ├── input.ts               # Keyboard/mouse + twin-stick mobile touch controls
    ├── audio.ts               # Procedural Web Audio API retro SFX synthesizer
    ├── network.ts             # Isolated WebSocket transport with auto-reconnect & ping
    ├── localHost.ts           # Offline bot arena host reusing shared GameRoom
    └── index.css              # Tailwind CSS v4 & neon arcade styles
```

---

## Run Locally

```bash
npm install
npm run dev
```

Open `http://localhost:3000`. Click **Play Offline Bots** for instant solo play, or **Create Online Room** to host a multiplayer room with a shareable 5-character room code.

### Production Build & Start

```bash
npm run build
NODE_ENV=production npm start
```

---

## Deployment (Render / Railway / Fly.io)

NEON ARENA serves both the built client static assets and the `/ws` WebSocket server on a single HTTP port (`process.env.PORT || 3000`).

### Render
1. Create a new **Web Service** connected to your repository.
2. **Build Command**: `npm install && npm run build`
3. **Start Command**: `NODE_ENV=production npm start`
4. Render automatically terminates TLS and forwards WebSocket upgrades on `/ws`.

### Railway
1. Deploy from GitHub repository.
2. Set **Build Command**: `npm install && npm run build` and **Start Command**: `NODE_ENV=production npm start`.
3. Ensure `PORT` is exposed via Railway's default service domain.

### Fly.io
1. Run `fly launch --no-deploy`.
2. Ensure `internal_port = 3000` in `fly.toml` under `[http_service]`.
3. Add `[env] NODE_ENV = "production"` and run `fly deploy`.

---

## ABOUT THE DEVELOPER

<img src="public/assets/aistudio/image_20261129_040042_eb7c5b29.jpg" alt="Ismayil Tahmazov" width="180" />

Hi, I'm Ismayil Tahmazov.

I'm a QA Engineer working in manual and automation testing, and I build games and web projects in my free time.

This 2D shooter was built by me as a learning project to practice game development, JavaScript, and clean code structure.

Thanks for playing!

- **GitHub**: https://github.com/IsmayilOfficial
- **LinkedIn**: https://www.linkedin.com/in/ismayil-tahmazov-3bab17141
