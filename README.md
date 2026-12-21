# NEON ARENA

**Drop in. Lock on. Outplay everyone.**

**[PLAY LIVE NOW → neon-arena-2.ai.studio](https://neon-arena-2.ai.studio/)**

No downloads. No sign-ups. Jump straight into fast-paced retro pixel-art arena combat right in your browser — battle smart bots solo, draft upgrades against escalating Survival bosses, or share a 5-character room code for live 2–12 player online matches on desktop or mobile.

Inspired by Halo's regenerating shield-and-loadout combat and classic arcade shooters like Soldat and Mini Militia, NEON ARENA pairs crisp HTML5 Canvas visuals (`480x300` pixelated) and procedural Web Audio synth tracks with a responsive 30 TPS server-authoritative Node.js + WebSocket engine.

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

- **Play Instantly Anywhere**: Zero installs — launch **[neon-arena-2.ai.studio](https://neon-arena-2.ai.studio/)** on desktop (keyboard + mouse) or mobile (twin-stick touch controls) and be in a firefight in seconds.
- **Tactical Halo-Style Combat**: Regenerating energy shields, non-regenerating health, high-impact melee strikes, bouncing frag grenades, wall-safe **Dash** bursts, and two-weapon loadout swaps.
- **5 Distinct Weapons & Crisp Critical Hits**: Pulse Rifle, Tactical Sidearm, Scattergun, Plasma Launcher (splash damage), and Rail Sniper — complete with authoritative critical hits, golden hit-marker audio cues, pop-scaled floating damage numbers, and edge screen flashes on crits, shield breaks, and eliminations.
- **Contested Power-Ups & Killstreaks**: Fight over **Double Damage (`2X`)**, **Overshield**, and **Speed Boost** pads across every arena, and chain multi-kills for **Double Kill**, **Triple Kill**, and **Rampage** announcements while tracking your personal records locally.
- **4 Game Modes + Rotating Mini-Bosses**: Free-for-All, Team Deathmatch, Capture the Flag, and **Survival Waves** featuring post-wave **3-option upgrade drafting** and 3 rotating mini-bosses every 5 waves — *Overlord Juggernaut*, *Tempest Valkyrie*, and *Vulcan Pyro* — each with unique telegraphed attacks and a Phase 2 enrage below 50% HP.
- **3 Handcrafted Arenas**: *Gridline Relay*, *Foundry Sector 9*, and *Cryo Outpost* packed with explosive barrels, moving hazard platforms, weapon pads, and contested mid/top power-up spawns.
- **Deep Customization Settings**: Tune **SFX and Synth Music volumes** independently (0–100%), adjust **screen shake** (0–150% or instant Off), customize **4 crosshair styles** (Crosshair, Dot, Ring, T-Shape) with any color and a live preview, and remap action keys — all saved automatically.
- **Authoritative Multiplayer + Offline Bots**: 30 TPS WebSocket server with client-side prediction, reconciliation, interpolation, shareable room codes, and bot backfill — plus instant Offline Bot play.

---

## Controls

| Action | Desktop | Mobile / Touch |
| --- | --- | --- |
| Move | `WASD` or Arrow Keys | Left Virtual Stick |
| Aim & Fire | Mouse + Left Click | Right Virtual Stick (drag past 38% to fire) |
| Dash | `Shift` | `DASH` button |
| Swap Weapon | `Q` / `1` / `2` / Mouse Wheel | `SWAP` button |
| Swap Ground Weapon | `E` (when standing on weapon pad) | `PICK` button |
| Reload | `R` | `REL` button |
| Throw Frag Grenade | `G` | `FRAG` button |
| Melee Strike | `F` / `V` / Right Click | `MEL` button |
| Scoreboard | Hold `Tab` | Tap `Scores` button |
| Pause & Settings | `Esc` | Tap `Pause` button |

*Tip: Dash, Reload, Grenade, Melee, Swap Weapon, and Interact can all be remapped inside the **Settings** menu (accessible from the main menu or Pause screen).*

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
│   ├── gameRoom.ts            # 30 TPS authoritative match, upgrades, crits & Survival wave simulation
│   └── botAI.ts               # Tactical bot AI and 3 rotating Phase 2 Survival mini-bosses
└── client/
    ├── main.ts                # UI state machine, menus, HUD, scoreboard, records, prediction & interpolation
    ├── renderer.ts            # 480x300 pixelated Canvas renderer, sprites, minimap, damage numbers, flash & crosshairs
    ├── input.ts               # Remappable keyboard/mouse + twin-stick mobile touch controls
    ├── settings.ts            # Persistent audio, screen shake, crosshair style/color & keybinding settings
    ├── audio.ts               # Procedural Web Audio API SFX, hit-marker cues & synth music soundtrack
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
