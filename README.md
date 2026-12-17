# NEON ARENA

A 2D retro pixel-art online arena shooter inspired by Halo's shield-and-loadout combat and Soldat / Mini Militia / Surviv.io. Built with an HTML5 Canvas (`480x300` pixelated) client, procedural Web Audio API sound effects, shared deterministic physics, and a 30 TPS server-authoritative Node.js + WebSocket backend (plus a full Offline Bot Arena mode).

## Project Structure

```
/
├── index.html                 # App shell, fonts, and client entry
├── package.json               # Scripts and dependencies
├── server.ts                  # Express + Vite/static + WebSocket HTTP server (port 3000)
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
    ├── main.ts                # UI state machine, HUD, scoreboard, prediction & interpolation
    ├── renderer.ts            # 480x300 pixelated Canvas renderer, minimap, particles, crosshair
    ├── input.ts               # Keyboard/mouse + twin-stick mobile touch controls
    ├── audio.ts               # Procedural Web Audio API retro SFX synthesizer
    ├── network.ts             # Isolated WebSocket transport with auto-reconnect & ping
    ├── localHost.ts           # Offline bot arena host reusing shared GameRoom
    └── index.css              # Tailwind CSS v4 styles
```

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

## Deployment (Render / Railway / Fly.io)

NEON ARENA serves both the built client static assets and the `/ws` WebSocket server on a single HTTP port (`process.env.PORT || 3000`).

### Render
1. Create a new **Web Service** connected to your repository.
2. **Build Command**: `npm install && npm run build`
3. **Start Command**: `NODE_ENV=production npm start`
4. Render automatically terminates TLS and forwards WebSocket upgrades on `/ws`.

### Railway
1. Deploy from GitHub repository.
2. Set **Build Command**: `npm run build` and **Start Command**: `NODE_ENV=production npm start`.
3. Ensure `PORT` is exposed via Railway's default service domain.

### Fly.io
1. Run `fly launch --no-deploy`.
2. Ensure `internal_port = 3000` in `fly.toml` under `[http_service]`.
3. Add `[env] NODE_ENV = "production"` and run `fly deploy`.
