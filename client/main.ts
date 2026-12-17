import './index.css';
import { MAP_ORDER, MAPS } from '../shared/maps.ts';
import { stepPlayerMovement } from '../shared/simulation.ts';
import { SpatialGrid } from '../shared/spatial.ts';
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  MAX_GRENADES,
  TICK_DT,
  TICK_RATE,
} from '../shared/types.ts';
import type {
  GameMode,
  InputFrame,
  MapId,
  PlayerState,
  RoomConfig,
  RoomSummary,
  WorldSnapshot,
} from '../shared/types.ts';
import { WEAPONS } from '../shared/weapons.ts';
import { RetroAudio } from './audio.ts';
import { InputController } from './input.ts';
import { LocalHostClient } from './localHost.ts';
import { WsNetworkClient } from './network.ts';
import type { GameTransport } from './network.ts';
import { ArenaRenderer } from './renderer.ts';

interface PendingInput {
  seq: number;
  input: InputFrame;
}

interface BufferedSnapshot {
  recvTime: number;
  snapshot: WorldSnapshot;
}

const MODE_LABELS: Record<GameMode, { label: string; desc: string }> = {
  ffa: { label: 'Free-for-All', desc: '15 kills to win' },
  tdm: { label: 'Team Deathmatch', desc: 'Alpha vs Bravo · 25 kills' },
  ctf: { label: 'Capture the Flag', desc: '3 flag captures' },
  survival: { label: 'Survival Waves', desc: 'Bot waves + Boss every 5th wave' },
};

class NeonArenaApp {
  private root: HTMLElement;
  private audio = new RetroAudio();
  private canvas!: HTMLCanvasElement;
  private renderer!: ArenaRenderer;
  private input!: InputController;

  private wsClient: WsNetworkClient;
  private localClient: LocalHostClient;
  private activeTransport: GameTransport | null = null;
  private isOfflineMode = false;

  // Game & Networking State
  private screen: 'menu' | 'room' = 'menu';
  private connectionState: 'connecting' | 'connected' | 'reconnecting' | 'offline' = 'connecting';
  private rooms: RoomSummary[] = [];
  private localPlayerId = '';
  private currentPing = 0;

  // Prediction & Interpolation State
  private latestSnapshot: WorldSnapshot | null = null;
  private snapshotBuffer: BufferedSnapshot[] = [];
  private pendingInputs: PendingInput[] = [];
  private predictedLocal: PlayerState | null = null;
  private mapGridCache: { mapId: MapId; grid: SpatialGrid } | null = null;
  private lastEventTick = -1;

  // Fixed-timestep client loop
  private rafId: number | null = null;
  private lastFrameTime = performance.now();
  private accumulator = 0;
  private clientTick = 0;
  private touchScoreboardToggle = false;

  // Menu form state
  private playerName = 'SPARTAN';
  private selectedMode: GameMode = 'ffa';
  private selectedMap: MapId = 'gridline_relay';
  private maxPlayers = 8;
  private targetBots = 5;
  private joinCodeInput = '';
  private menuError = '';

  // DOM Elements
  private menuEl!: HTMLElement;
  private gameEl!: HTMLElement;
  private roomsListEl!: HTMLElement;
  private menuErrorEl!: HTMLElement;
  private hudTopEl!: HTMLElement;
  private hudVitalsEl!: HTMLElement;
  private hudWeaponsEl!: HTMLElement;
  private killFeedEl!: HTMLElement;
  private bossBarEl!: HTMLElement;
  private lobbyOverlayEl!: HTMLElement;
  private endOverlayEl!: HTMLElement;
  private scoreboardEl!: HTMLElement;
  private touchControlsEl!: HTMLElement;
  private respawnBannerEl!: HTMLElement;
  private lastHudKeys: Record<string, string> = {};
  private lastRenderDt = 1 / 60;

  constructor(root: HTMLElement) {
    this.root = root;
    const callbacks = {
      onRoomsList: (rooms: RoomSummary[]) => {
        this.rooms = rooms;
        this.renderRoomsList();
      },
      onJoinedRoom: (_code: string, playerId: string, _config: RoomConfig) => {
        this.localPlayerId = playerId;
        this.latestSnapshot = null;
        this.snapshotBuffer = [];
        this.pendingInputs = [];
        this.predictedLocal = null;
        this.lastEventTick = -1;
        this.renderer.clearDeathCam();
        this.menuError = '';
        this.setScreen('room');
      },
      onRoomError: (message: string) => {
        this.menuError = message;
        this.renderMenuError();
      },
      onSnapshot: (snapshot: WorldSnapshot) => this.handleSnapshot(snapshot),
      onPingUpdate: (pingMs: number) => {
        this.currentPing = pingMs;
      },
      onConnectionChange: (state: 'connecting' | 'connected' | 'reconnecting' | 'offline') => {
        this.connectionState = state;
        this.updateConnectionBadge();
      },
    };

    this.wsClient = new WsNetworkClient(callbacks);
    this.localClient = new LocalHostClient(callbacks);

    this.buildDOM();
    this.wsClient.connect();
    this.startLoop();
  }

  private buildDOM(): void {
    this.root.innerHTML = `
      <div class="relative w-full h-full bg-[#090d14] text-slate-100 overflow-hidden flex flex-col">
        <!-- MENU SCREEN -->
        <div id="menu-screen" class="flex-1 overflow-y-auto px-4 py-6 md:px-10 md:py-8">
          <div class="max-w-5xl mx-auto">
            <header class="flex flex-wrap items-center justify-between gap-4 pb-6 border-b border-slate-800">
              <div>
                <h1 class="font-display text-3xl md:text-4xl font-bold tracking-tight text-white">NEON ARENA</h1>
                <p class="text-sm text-slate-400 mt-1">Retro 2D Tactical Arena Shooter · Regenerating Shields · Two-Weapon Loadout</p>
              </div>
              <div class="flex items-center gap-4 text-xs text-slate-400">
                <span id="conn-badge" class="font-mono-tabular">Connecting</span>
                <span aria-hidden="true">·</span>
                <button id="btn-mute-menu" class="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 transition-colors cursor-pointer">Audio On</button>
              </div>
            </header>

            <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 mt-6">
              <!-- LEFT: MATCH CONFIG & LAUNCH -->
              <section class="lg:col-span-7 bg-[#101724] border border-slate-800 rounded-lg p-5 space-y-5">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label class="block text-xs font-medium text-slate-400 mb-1.5">Callsign</label>
                    <input id="input-name" type="text" maxlength="16" value="SPARTAN"
                      class="w-full px-3 py-2 rounded bg-[#090d14] border border-slate-700 text-sm text-white focus:outline-none focus:border-cyan-400" />
                  </div>
                  <div>
                    <label class="block text-xs font-medium text-slate-400 mb-1.5">Arena Map</label>
                    <select id="select-map"
                      class="w-full px-3 py-2 rounded bg-[#090d14] border border-slate-700 text-sm text-white focus:outline-none focus:border-cyan-400">
                      ${MAP_ORDER.map((id) => `<option value="${id}">${MAPS[id].name}</option>`).join('')}
                    </select>
                  </div>
                </div>

                <div>
                  <label class="block text-xs font-medium text-slate-400 mb-2">Game Mode</label>
                  <div id="mode-grid" class="grid grid-cols-2 gap-2.5">
                    ${(Object.keys(MODE_LABELS) as GameMode[])
                      .map(
                        (m) => `
                      <button data-mode="${m}" class="mode-btn text-left p-3 rounded border transition-colors cursor-pointer ${
                          m === 'ffa'
                            ? 'bg-cyan-500/15 border-cyan-400 text-white'
                            : 'bg-[#090d14] border-slate-800 text-slate-300 hover:border-slate-700'
                        }">
                        <div class="font-display font-bold text-sm">${MODE_LABELS[m].label}</div>
                        <div class="text-xs text-slate-400 mt-0.5">${MODE_LABELS[m].desc}</div>
                      </button>
                    `
                      )
                      .join('')}
                  </div>
                </div>

                <div class="grid grid-cols-2 gap-4">
                  <div>
                    <label class="block text-xs font-medium text-slate-400 mb-1.5">Max Players (2–12)</label>
                    <input id="input-max-players" type="number" min="2" max="12" value="8"
                      class="w-full px-3 py-2 rounded bg-[#090d14] border border-slate-700 text-sm text-white font-mono-tabular focus:outline-none focus:border-cyan-400" />
                  </div>
                  <div>
                    <label class="block text-xs font-medium text-slate-400 mb-1.5">Bot Backfill Target</label>
                    <input id="input-bots" type="number" min="0" max="11" value="5"
                      class="w-full px-3 py-2 rounded bg-[#090d14] border border-slate-700 text-sm text-white font-mono-tabular focus:outline-none focus:border-cyan-400" />
                  </div>
                </div>

                <div class="flex flex-wrap gap-3 pt-1">
                  <button id="btn-solo" class="flex-1 min-w-[180px] px-5 py-2.5 rounded bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-display font-bold text-sm tracking-wide transition-colors cursor-pointer whitespace-nowrap">
                    Play Offline Bots
                  </button>
                  <button id="btn-create-online" class="flex-1 min-w-[180px] px-5 py-2.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-600 text-white font-display font-bold text-sm tracking-wide transition-colors cursor-pointer whitespace-nowrap">
                    Create Online Room
                  </button>
                </div>

                <p id="menu-error" class="text-xs text-rose-400 hidden"></p>
              </section>

              <!-- RIGHT: JOIN BY CODE & PUBLIC ROOMS & CONTROLS -->
              <section class="lg:col-span-5 space-y-5">
                <div class="bg-[#101724] border border-slate-800 rounded-lg p-5 space-y-3">
                  <h2 class="font-display text-base font-bold text-white">Join Room by Code</h2>
                  <div class="flex gap-2">
                    <input id="input-code" type="text" maxlength="6" placeholder="e.g. AX7K2"
                      class="flex-1 px-3 py-2 rounded bg-[#090d14] border border-slate-700 text-sm uppercase font-mono-tabular text-white focus:outline-none focus:border-cyan-400" />
                    <button id="btn-join-code" class="px-4 py-2 rounded bg-slate-800 hover:bg-slate-700 text-sm font-medium text-white cursor-pointer whitespace-nowrap">Join</button>
                  </div>

                  <div class="flex items-center justify-between pt-2">
                    <span class="text-xs font-medium text-slate-400">Active Public Rooms</span>
                    <button id="btn-refresh-rooms" class="text-xs text-cyan-400 hover:text-cyan-300 cursor-pointer">Refresh</button>
                  </div>
                  <div id="rooms-list" class="space-y-2 max-h-40 overflow-y-auto text-xs text-slate-400">
                    No active public rooms yet.
                  </div>
                </div>

                <div class="bg-[#101724] border border-slate-800 rounded-lg p-5">
                  <h2 class="font-display text-base font-bold text-white mb-2">Controls & Combat</h2>
                  <div class="grid grid-cols-2 gap-y-1.5 gap-x-3 text-xs text-slate-300">
                    <div><span class="font-mono-tabular text-cyan-400">WASD</span> Move</div>
                    <div><span class="font-mono-tabular text-cyan-400">Mouse / LMB</span> Aim & Fire</div>
                    <div><span class="font-mono-tabular text-cyan-400">Q / Wheel</span> Swap Weapon</div>
                    <div><span class="font-mono-tabular text-cyan-400">E</span> Swap Pickup</div>
                    <div><span class="font-mono-tabular text-cyan-400">R</span> Reload</div>
                    <div><span class="font-mono-tabular text-cyan-400">G</span> Throw Frag</div>
                    <div><span class="font-mono-tabular text-cyan-400">F / RMB</span> Melee Strike</div>
                    <div><span class="font-mono-tabular text-cyan-400">Tab</span> Scoreboard</div>
                  </div>
                </div>
              </section>
            </div>
          </div>
        </div>

        <!-- GAME ARENA SCREEN -->
        <div id="game-screen" class="hidden relative flex-1 w-full h-full bg-[#06090f] items-center justify-center overflow-hidden">
          <canvas id="game-canvas" class="pixel-canvas w-full h-full object-contain"></canvas>

          <!-- TOP HUD BAR & UTILITY CONTROLS (NON-OVERLAPPING FLEX ROW) -->
          <div class="pointer-events-none absolute top-2 inset-x-2 flex flex-wrap items-start justify-between gap-2">
            <div id="hud-top" class="flex items-center gap-2 sm:gap-3 px-2.5 sm:px-3.5 py-1 rounded bg-[#090d14]/85 border border-slate-800 text-[11px] sm:text-xs font-mono-tabular"></div>
            <div class="flex flex-col items-end gap-1.5">
              <div class="flex items-center gap-1.5 pointer-events-auto">
                <button id="btn-scores-touch" class="px-2.5 py-1 rounded bg-[#090d14]/85 border border-slate-700 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer">Scores</button>
                <button id="btn-mute-game" class="px-2.5 py-1 rounded bg-[#090d14]/85 border border-slate-700 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer">Mute</button>
                <button id="btn-leave-room" class="px-2.5 py-1 rounded bg-rose-950/80 border border-rose-800 text-xs text-rose-200 hover:bg-rose-900 cursor-pointer">Leave</button>
              </div>
              <div id="kill-feed" class="pointer-events-none flex flex-col items-end gap-1 text-[10px] sm:text-[11px] font-mono-tabular"></div>
            </div>
          </div>

          <!-- BOSS BAR (SURVIVAL) -->
          <div id="boss-bar" class="hidden pointer-events-none absolute top-11 left-1/2 -translate-x-1/2 w-56 sm:w-64 px-3 py-1.5 rounded bg-[#090d14]/90 border border-rose-500/50">
          </div>

          <!-- BOTTOM LEFT: SHIELD / HEALTH / GRENADES -->
          <div id="hud-vitals" class="pointer-events-none absolute bottom-2 left-2 w-44 sm:w-60 px-2.5 sm:px-3 py-1.5 sm:py-2 rounded bg-[#090d14]/85 border border-slate-800 space-y-1">
          </div>

          <!-- BOTTOM RIGHT: TWO-WEAPON LOADOUT -->
          <div id="hud-weapons" class="pointer-events-none absolute bottom-2 right-2 px-2.5 sm:px-3 py-1.5 sm:py-2 rounded bg-[#090d14]/85 border border-slate-800 text-right">
          </div>

          <!-- RESPAWN NOTICE -->
          <div id="respawn-banner" class="hidden pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 px-5 py-2.5 rounded bg-[#090d14]/90 border border-rose-500/60 font-display text-lg font-bold text-rose-300">
          </div>

          <!-- PRE-MATCH LOBBY OVERLAY -->
          <div id="lobby-overlay" class="hidden absolute inset-0 bg-[#090d14]/85 flex items-center justify-center p-4">
            <div id="lobby-card" class="w-full max-w-lg bg-[#101724] border border-slate-700 rounded-lg p-6 space-y-4">
            </div>
          </div>

          <!-- MATCH END OVERLAY -->
          <div id="end-overlay" class="hidden absolute inset-0 bg-[#090d14]/85 flex items-center justify-center p-4">
            <div id="end-card" class="w-full max-w-lg bg-[#101724] border border-slate-700 rounded-lg p-6 space-y-4">
            </div>
          </div>

          <!-- SCOREBOARD OVERLAY (TAB) -->
          <div id="scoreboard-overlay" class="hidden pointer-events-none absolute inset-0 bg-[#090d14]/70 flex items-center justify-center p-4">
            <div id="scoreboard-card" class="w-full max-w-2xl bg-[#101724] border border-slate-700 rounded-lg p-5">
            </div>
          </div>

          <!-- MOBILE TWIN-STICK TOUCH CONTROLS -->
          <div id="touch-controls" class="hidden pointer-events-none absolute inset-0">
            <div id="touch-move-zone" class="pointer-events-auto absolute bottom-16 left-3 w-28 h-28 rounded-full border border-cyan-400/35 bg-slate-900/30 flex items-center justify-center">
              <div class="w-10 h-10 rounded-full bg-cyan-400/35 border border-cyan-300/70 transition-transform duration-75"></div>
            </div>
            <div id="touch-aim-zone" class="pointer-events-auto absolute bottom-16 right-3 w-28 h-28 rounded-full border border-rose-400/35 bg-slate-900/30 flex items-center justify-center">
              <div class="w-10 h-10 rounded-full bg-rose-400/35 border border-rose-300/70 transition-transform duration-75"></div>
            </div>
            <div class="pointer-events-auto absolute bottom-44 right-3 flex gap-1.5">
              <button id="tbtn-melee" class="w-11 h-11 rounded-full bg-slate-900/85 border border-slate-600 text-[10px] font-bold text-white">MEL</button>
              <button id="tbtn-grenade" class="w-11 h-11 rounded-full bg-slate-900/85 border border-amber-500/60 text-[10px] font-bold text-amber-300">FRAG</button>
              <button id="tbtn-reload" class="w-11 h-11 rounded-full bg-slate-900/85 border border-slate-600 text-[10px] font-bold text-white">REL</button>
            </div>
            <div class="pointer-events-auto absolute bottom-44 left-3 flex gap-1.5">
              <button id="tbtn-swap" class="w-11 h-11 rounded-full bg-slate-900/85 border border-cyan-500/60 text-[10px] font-bold text-cyan-300">SWAP</button>
              <button id="tbtn-interact" class="w-11 h-11 rounded-full bg-slate-900/85 border border-emerald-500/60 text-[10px] font-bold text-emerald-300">PICK</button>
            </div>
          </div>
        </div>
      </div>
    `;

    this.menuEl = document.getElementById('menu-screen')!;
    this.gameEl = document.getElementById('game-screen')!;
    this.canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
    this.roomsListEl = document.getElementById('rooms-list')!;
    this.menuErrorEl = document.getElementById('menu-error')!;
    this.hudTopEl = document.getElementById('hud-top')!;
    this.hudVitalsEl = document.getElementById('hud-vitals')!;
    this.hudWeaponsEl = document.getElementById('hud-weapons')!;
    this.killFeedEl = document.getElementById('kill-feed')!;
    this.bossBarEl = document.getElementById('boss-bar')!;
    this.lobbyOverlayEl = document.getElementById('lobby-overlay')!;
    this.endOverlayEl = document.getElementById('end-overlay')!;
    this.scoreboardEl = document.getElementById('scoreboard-overlay')!;
    this.touchControlsEl = document.getElementById('touch-controls')!;
    this.respawnBannerEl = document.getElementById('respawn-banner')!;

    this.renderer = new ArenaRenderer(this.canvas);
    this.input = new InputController(
      this.canvas,
      () => this.audio.unlock(),
      () => this.updateTouchVisibility()
    );

    this.input.bindTouchZones(
      document.getElementById('touch-move-zone')!,
      document.getElementById('touch-aim-zone')!,
      {
        swap: document.getElementById('tbtn-swap')!,
        reload: document.getElementById('tbtn-reload')!,
        grenade: document.getElementById('tbtn-grenade')!,
        melee: document.getElementById('tbtn-melee')!,
        interact: document.getElementById('tbtn-interact')!,
      }
    );

    this.bindMenuEvents();
  }

  private bindMenuEvents(): void {
    const nameInput = document.getElementById('input-name') as HTMLInputElement;
    const mapSelect = document.getElementById('select-map') as HTMLSelectElement;
    const maxPlayersInput = document.getElementById('input-max-players') as HTMLInputElement;
    const botsInput = document.getElementById('input-bots') as HTMLInputElement;
    const codeInput = document.getElementById('input-code') as HTMLInputElement;

    nameInput.addEventListener('input', () => {
      this.playerName = nameInput.value.trim() || 'SPARTAN';
    });
    mapSelect.addEventListener('change', () => {
      this.selectedMap = mapSelect.value as MapId;
    });
    maxPlayersInput.addEventListener('change', () => {
      this.maxPlayers = Math.max(2, Math.min(12, Number(maxPlayersInput.value) || 8));
      maxPlayersInput.value = String(this.maxPlayers);
    });
    botsInput.addEventListener('change', () => {
      this.targetBots = Math.max(0, Math.min(11, Number(botsInput.value) || 0));
      botsInput.value = String(this.targetBots);
    });
    codeInput.addEventListener('input', () => {
      this.joinCodeInput = codeInput.value.trim().toUpperCase();
    });

    document.querySelectorAll('.mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = (btn as HTMLElement).dataset.mode as GameMode;
        this.selectedMode = mode;
        document.querySelectorAll('.mode-btn').forEach((other) => {
          const active = (other as HTMLElement).dataset.mode === mode;
          other.className = `mode-btn text-left p-3 rounded border transition-colors cursor-pointer ${
            active
              ? 'bg-cyan-500/15 border-cyan-400 text-white'
              : 'bg-[#090d14] border-slate-800 text-slate-300 hover:border-slate-700'
          }`;
        });
      });
    });

    const buildConfig = (): RoomConfig => ({
      name: `${this.playerName}'s Arena`,
      mode: this.selectedMode,
      mapId: this.selectedMap,
      maxPlayers: this.maxPlayers,
      targetBots: this.selectedMode === 'survival' ? 0 : this.targetBots,
      isPublic: true,
    });

    document.getElementById('btn-solo')!.addEventListener('click', () => {
      this.audio.unlock();
      this.isOfflineMode = true;
      this.activeTransport = this.localClient;
      this.localClient.createRoom(this.playerName, buildConfig());
    });

    document.getElementById('btn-create-online')!.addEventListener('click', () => {
      this.audio.unlock();
      this.isOfflineMode = false;
      this.activeTransport = this.wsClient;
      this.wsClient.createRoom(this.playerName, buildConfig());
    });

    document.getElementById('btn-join-code')!.addEventListener('click', () => {
      this.audio.unlock();
      if (!this.joinCodeInput) {
        this.menuError = 'Enter a 5-character room code.';
        this.renderMenuError();
        return;
      }
      this.isOfflineMode = false;
      this.activeTransport = this.wsClient;
      this.wsClient.joinRoom(this.joinCodeInput, this.playerName);
    });

    document.getElementById('btn-refresh-rooms')!.addEventListener('click', () => {
      this.wsClient.listRooms();
    });

    const toggleAudio = () => {
      const muted = this.audio.toggleMute();
      document.getElementById('btn-mute-menu')!.textContent = muted ? 'Audio Off' : 'Audio On';
      document.getElementById('btn-mute-game')!.textContent = muted ? 'Unmute' : 'Mute';
    };
    document.getElementById('btn-mute-menu')!.addEventListener('click', toggleAudio);
    document.getElementById('btn-mute-game')!.addEventListener('click', toggleAudio);

    document.getElementById('btn-scores-touch')!.addEventListener('click', () => {
      this.touchScoreboardToggle = !this.touchScoreboardToggle;
    });

    document.getElementById('btn-leave-room')!.addEventListener('click', () => {
      this.activeTransport?.leaveRoom();
      this.activeTransport = null;
      this.latestSnapshot = null;
      this.renderer.clearDeathCam();
      this.touchScoreboardToggle = false;
      this.setScreen('menu');
      this.wsClient.listRooms();
    });
  }

  private setScreen(screen: 'menu' | 'room'): void {
    this.screen = screen;
    if (screen === 'menu') {
      this.menuEl.classList.remove('hidden');
      this.gameEl.classList.add('hidden');
      this.gameEl.classList.remove('flex');
    } else {
      this.menuEl.classList.add('hidden');
      this.gameEl.classList.remove('hidden');
      this.gameEl.classList.add('flex');
      this.updateTouchVisibility();
    }
  }

  private updateTouchVisibility(): void {
    if (this.input.isTouchDevice && this.screen === 'room') {
      this.touchControlsEl.classList.remove('hidden');
    } else {
      this.touchControlsEl.classList.add('hidden');
    }
  }

  private updateConnectionBadge(): void {
    const el = document.getElementById('conn-badge');
    if (!el) return;
    if (this.connectionState === 'connected') {
      el.textContent = 'Server Connected';
      el.className = 'font-mono-tabular text-emerald-400';
    } else if (this.connectionState === 'reconnecting') {
      el.textContent = 'Reconnecting...';
      el.className = 'font-mono-tabular text-amber-400';
    } else if (this.connectionState === 'offline') {
      el.textContent = 'Offline Mode';
      el.className = 'font-mono-tabular text-slate-400';
    } else {
      el.textContent = 'Connecting...';
      el.className = 'font-mono-tabular text-slate-400';
    }
  }

  private renderMenuError(): void {
    if (!this.menuError) {
      this.menuErrorEl.classList.add('hidden');
      return;
    }
    this.menuErrorEl.textContent = this.menuError;
    this.menuErrorEl.classList.remove('hidden');
  }

  private renderRoomsList(): void {
    if (this.rooms.length === 0) {
      this.roomsListEl.innerHTML = `<div class="text-slate-500">No active public rooms. Create one or launch Offline Bots.</div>`;
      return;
    }

    this.roomsListEl.innerHTML = this.rooms
      .map(
        (r) => `
      <div class="flex items-center justify-between gap-2 p-2.5 rounded bg-[#090d14] border border-slate-800">
        <div class="min-w-0">
          <div class="text-white font-medium truncate">${this.escapeHtml(r.name)}</div>
          <div class="text-[11px] text-slate-400 font-mono-tabular">${r.code} · ${r.mode.toUpperCase()} · ${r.playerCount}/${r.maxPlayers} (+${r.botCount} bots)</div>
        </div>
        <button data-join-code="${r.code}" class="join-room-btn px-3 py-1.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 font-medium cursor-pointer shrink-0">Join</button>
      </div>
    `
      )
      .join('');

    this.roomsListEl.querySelectorAll('.join-room-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.audio.unlock();
        const code = (btn as HTMLElement).dataset.joinCode || '';
        this.isOfflineMode = false;
        this.activeTransport = this.wsClient;
        this.wsClient.joinRoom(code, this.playerName);
      });
    });
  }

  private getMapGrid(mapId: MapId): SpatialGrid {
    if (this.mapGridCache && this.mapGridCache.mapId === mapId) {
      return this.mapGridCache.grid;
    }
    const map = MAPS[mapId];
    const grid = new SpatialGrid(map.width, map.height, map.walls, 64);
    this.mapGridCache = { mapId, grid };
    return grid;
  }

  private handleSnapshot(snapshot: WorldSnapshot): void {
    this.latestSnapshot = snapshot;
    this.snapshotBuffer.push({ recvTime: performance.now(), snapshot });
    if (this.snapshotBuffer.length > 16) this.snapshotBuffer.shift();

    // Process authoritative events once per tick
    if (snapshot.tick > this.lastEventTick) {
      this.lastEventTick = snapshot.tick;
      this.renderer.ingestEvents(snapshot.events, this.localPlayerId);
      this.playEventSounds(snapshot);
    }

    // Server Reconciliation for local player
    const authLocal = snapshot.players.find((p) => p.id === this.localPlayerId);
    if (!authLocal) return;

    if (this.isOfflineMode) {
      this.predictedLocal = { ...authLocal };
      this.pendingInputs = [];
      return;
    }

    const ackSeq = authLocal.lastProcessedSeq;
    this.pendingInputs = this.pendingInputs.filter((item) => item.seq > ackSeq);

    const reconciled: PlayerState = { ...authLocal };
    const map = MAPS[snapshot.mapId];
    const grid = this.getMapGrid(snapshot.mapId);

    for (const item of this.pendingInputs) {
      stepPlayerMovement(
        reconciled,
        item.input,
        TICK_DT,
        grid,
        map.width,
        map.height,
        snapshot.barrels,
        snapshot.hazards
      );
    }

    if (this.predictedLocal && this.predictedLocal.alive && reconciled.alive) {
      const err = Math.hypot(reconciled.x - this.predictedLocal.x, reconciled.y - this.predictedLocal.y);
      if (err > 18) {
        // Large correction: snap
        this.predictedLocal = reconciled;
      } else {
        // Smooth blend
        reconciled.x = this.predictedLocal.x + (reconciled.x - this.predictedLocal.x) * 0.35;
        reconciled.y = this.predictedLocal.y + (reconciled.y - this.predictedLocal.y) * 0.35;
        this.predictedLocal = reconciled;
      }
    } else {
      this.predictedLocal = reconciled;
    }
  }

  private playEventSounds(snapshot: WorldSnapshot): void {
    const local = snapshot.players.find((p) => p.id === this.localPlayerId);
    for (const ev of snapshot.events) {
      if (ev.type === 'shot') {
        if (!local) {
          this.audio.playShot(ev.weaponId, 0.14);
        } else {
          const d = Math.hypot(ev.x - local.x, ev.y - local.y);
          if (d < 460) {
            const vol = ev.ownerId === this.localPlayerId ? 0.22 : Math.max(0.03, 0.18 * (1 - d / 460));
            this.audio.playShot(ev.weaponId, vol);
          }
        }
      } else if (ev.type === 'hit') {
        if (ev.attackerId === this.localPlayerId || ev.targetId === this.localPlayerId) {
          this.audio.playHit(ev.shieldHit, Boolean(ev.shieldBreak));
        }
      } else if (ev.type === 'explosion') {
        this.audio.playExplosion();
      } else if (ev.type === 'melee') {
        this.audio.playMelee(ev.hit);
      } else if (ev.type === 'pickup' && ev.playerId === this.localPlayerId) {
        this.audio.playPickup();
      } else if (ev.type === 'flag') {
        this.audio.playFlagEvent(ev.action === 'captured');
      } else if (ev.type === 'wave') {
        this.audio.playWaveAlert(ev.boss);
      }
    }
  }

  private startLoop(): void {
    const loop = (now: number) => {
      const dt = Math.min(0.1, (now - this.lastFrameTime) / 1000);
      this.lastFrameTime = now;
      this.lastRenderDt = dt;

      if (this.screen === 'room' && this.latestSnapshot) {
        this.accumulator += dt;
        while (this.accumulator >= TICK_DT) {
          this.accumulator -= TICK_DT;
          this.stepClientTick();
        }
        this.renderer.stepEffects(dt);
        this.renderFrame(now);
      }

      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private stepClientTick(): void {
    if (!this.latestSnapshot || this.latestSnapshot.phase !== 'playing') return;
    this.clientTick += 1;

    // Update aim angle from current camera & predicted local player
    const local = this.predictedLocal ?? this.latestSnapshot.players.find((p) => p.id === this.localPlayerId);
    if (local) {
      const screenX = local.x - this.renderer.camX;
      const screenY = local.y - this.renderer.camY;
      this.input.updateAimFromCamera(screenX, screenY);
    }

    const frame = this.input.sampleFrame(this.clientTick);
    this.activeTransport?.sendInput(frame);

    // Client-side prediction for local player
    if (!this.isOfflineMode && this.predictedLocal && this.predictedLocal.alive) {
      const map = MAPS[this.latestSnapshot.mapId];
      const grid = this.getMapGrid(this.latestSnapshot.mapId);
      this.predictedLocal.aimAngle = frame.aimAngle;
      stepPlayerMovement(
        this.predictedLocal,
        frame,
        TICK_DT,
        grid,
        map.width,
        map.height,
        this.latestSnapshot.barrels,
        this.latestSnapshot.hazards
      );
      this.pendingInputs.push({ seq: frame.seq, input: frame });
      if (this.pendingInputs.length > 60) this.pendingInputs.shift();
    }
  }

  private buildInterpolatedPlayers(nowMs: number): PlayerState[] {
    if (!this.latestSnapshot) return [];
    if (this.isOfflineMode || this.snapshotBuffer.length < 2) {
      return this.latestSnapshot.players.map((p) =>
        p.id === this.localPlayerId && this.predictedLocal ? this.predictedLocal : p
      );
    }

    // Interpolate remote players ~95ms in the past
    const renderTime = nowMs - 95;
    let older = this.snapshotBuffer[0];
    let newer = this.snapshotBuffer[this.snapshotBuffer.length - 1];

    for (let i = 0; i < this.snapshotBuffer.length - 1; i++) {
      if (
        this.snapshotBuffer[i].recvTime <= renderTime &&
        this.snapshotBuffer[i + 1].recvTime >= renderTime
      ) {
        older = this.snapshotBuffer[i];
        newer = this.snapshotBuffer[i + 1];
        break;
      }
    }

    const span = Math.max(1, newer.recvTime - older.recvTime);
    const alpha = Math.max(0, Math.min(1, (renderTime - older.recvTime) / span));

    return newer.snapshot.players.map((np) => {
      if (np.id === this.localPlayerId && this.predictedLocal) {
        return this.predictedLocal;
      }
      const op = older.snapshot.players.find((p) => p.id === np.id);
      if (!op || !op.alive || !np.alive) return np;
      // Avoid interpolating across respawn teleports
      if (Math.hypot(np.x - op.x, np.y - op.y) > 90) return np;

      return {
        ...np,
        x: op.x + (np.x - op.x) * alpha,
        y: op.y + (np.y - op.y) * alpha,
      };
    });
  }

  private renderFrame(nowMs: number): void {
    const snap = this.latestSnapshot;
    if (!snap) return;

    const players = this.buildInterpolatedPlayers(nowMs);
    const showCrosshair =
      snap.phase === 'playing' && !this.input.scoreboardHeld && !this.input.isTouchDevice;

    const renderRes = this.renderer.render(
      snap,
      players,
      this.localPlayerId,
      this.input.mouseCanvasX,
      this.input.mouseCanvasY,
      showCrosshair,
      nowMs / 1000,
      this.lastRenderDt
    );

    if (this.input.isTouchDevice) {
      const pickBtn = document.getElementById('tbtn-interact');
      if (pickBtn) {
        pickBtn.classList.toggle('ring-2', Boolean(renderRes.nearWeaponPrompt));
        pickBtn.classList.toggle('ring-amber-400', Boolean(renderRes.nearWeaponPrompt));
      }
    }

    this.updateHUD(snap, players);
  }

  private setCachedHtml(key: string, el: HTMLElement, html: string): boolean {
    if (this.lastHudKeys[key] === html) return false;
    this.lastHudKeys[key] = html;
    el.innerHTML = html;
    return true;
  }

  private updateHUD(snap: WorldSnapshot, players: PlayerState[]): void {
    const local = players.find((p) => p.id === this.localPlayerId);
    const map = MAPS[snap.mapId];

    // Top bar
    const mins = Math.floor(snap.timeLeft / 60);
    const secs = String(snap.timeLeft % 60).padStart(2, '0');
    const scorePart =
      snap.mode === 'survival'
        ? `<span class="text-cyan-400">WAVE ${snap.wave}</span><span>·</span><span>HOSTILES ${snap.waveEnemiesRemaining}</span>`
        : snap.mode === 'ffa'
        ? `<span class="text-cyan-400">${local?.kills ?? 0}</span><span class="text-slate-500">/ ${snap.scoreLimit}</span><span>·</span><span>${mins}:${secs}</span>`
        : `<span class="text-cyan-400">A ${snap.teamScores.alpha}</span><span class="text-slate-500">:</span><span class="text-rose-400">B ${snap.teamScores.bravo}</span><span>·</span><span>${mins}:${secs}</span>`;

    const pingText = this.isOfflineMode ? 'LOCAL' : `${this.currentPing}ms`;
    this.setCachedHtml(
      'top',
      this.hudTopEl,
      `${scorePart}
      <span class="hidden sm:inline text-slate-600">·</span>
      <span class="hidden sm:inline text-slate-400">${map.name}</span>
      <span class="hidden sm:inline text-slate-600">·</span>
      <span class="text-slate-400">${snap.roomCode}</span>
      <span class="text-slate-600">·</span>
      <span class="text-emerald-400">${pingText}</span>`
    );

    // Boss bar
    const boss = players.find((p) => p.botRole === 'boss' && p.alive);
    if (boss) {
      this.bossBarEl.classList.remove('hidden');
      const hpPct = Math.round((boss.hp / boss.maxHp) * 100);
      const shPct = boss.maxShield > 0 ? Math.round((boss.shield / boss.maxShield) * 100) : 0;
      this.setCachedHtml(
        'boss',
        this.bossBarEl,
        `<div class="flex justify-between text-[10px] font-mono-tabular text-rose-300 mb-1">
          <span class="font-bold">${this.escapeHtml(boss.name)}</span>
          <span>SHD ${Math.ceil(boss.shield)} · HP ${Math.ceil(boss.hp)}</span>
        </div>
        <div class="w-full h-1.5 bg-slate-800 rounded overflow-hidden mb-0.5">
          <div class="h-full bg-cyan-400" style="width:${shPct}%"></div>
        </div>
        <div class="w-full h-2 bg-slate-800 rounded overflow-hidden">
          <div class="h-full bg-rose-500" style="width:${hpPct}%"></div>
        </div>`
      );
    } else {
      this.bossBarEl.classList.add('hidden');
    }

    // Vitals & weapons
    if (local) {
      const shPct = Math.min(100, Math.round((local.shield / Math.max(1, local.maxShield)) * 100));
      const overPct =
        local.shield > local.maxShield
          ? Math.round(((local.shield - local.maxShield) / 75) * 100)
          : 0;
      const hpPct = Math.round((local.hp / local.maxHp) * 100);
      const grenades = '● '.repeat(local.grenades) + '○ '.repeat(Math.max(0, MAX_GRENADES - local.grenades));

      this.setCachedHtml(
        'vitals',
        this.hudVitalsEl,
        `<div class="flex justify-between text-[11px] font-mono-tabular">
          <span class="text-cyan-300">SHD ${Math.ceil(local.shield)}</span>
          <span class="text-amber-300">FRAG ${grenades.trim()}</span>
        </div>
        <div class="w-full h-2 bg-slate-800 rounded overflow-hidden relative">
          <div class="h-full bg-cyan-400" style="width:${shPct}%"></div>
          ${overPct > 0 ? `<div class="absolute inset-y-0 left-0 bg-amber-300/80" style="width:${overPct}%"></div>` : ''}
        </div>
        <div class="flex justify-between text-[11px] font-mono-tabular">
          <span class="text-rose-300">HP ${Math.ceil(local.hp)}</span>
          ${local.speedBoostTimer > 0 ? `<span class="text-amber-300">BOOST ${local.speedBoostTimer.toFixed(1)}s</span>` : `<span class="text-slate-500">K ${local.kills} / D ${local.deaths}</span>`}
        </div>
        <div class="w-full h-2 bg-slate-800 rounded overflow-hidden">
          <div class="h-full bg-rose-500" style="width:${hpPct}%"></div>
        </div>`
      );

      const active = local.weapons[local.activeSlot];
      const alt = local.weapons[local.activeSlot === 0 ? 1 : 0];
      const activeCfg = WEAPONS[active.id];
      const altCfg = WEAPONS[alt.id];
      this.setCachedHtml(
        'weapons',
        this.hudWeaponsEl,
        `<div class="font-display font-bold text-xs sm:text-sm text-white">${activeCfg.name}</div>
        <div class="font-mono-tabular text-base sm:text-lg font-bold ${active.mag === 0 ? 'text-rose-400' : 'text-cyan-300'}">
          ${local.reloadTimer > 0 ? 'RELOADING...' : `${active.mag} <span class="text-xs text-slate-400">/ ${active.reserve}</span>`}
        </div>
        <div class="text-[10px] sm:text-[11px] text-slate-400 font-mono-tabular">[Q] ${altCfg.shortName} (${alt.mag}/${alt.reserve})</div>`
      );

      if (!local.alive && snap.phase === 'playing' && local.deathCamTimer <= 0) {
        this.respawnBannerEl.classList.remove('hidden');
        this.respawnBannerEl.textContent =
          snap.mode === 'survival'
            ? 'DOWNED — RESPAWNING NEXT WAVE'
            : `RESPAWNING IN ${Math.max(0.1, local.respawnTimer).toFixed(1)}s`;
      } else {
        this.respawnBannerEl.classList.add('hidden');
      }
    }

    // Kill feed
    this.setCachedHtml(
      'killfeed',
      this.killFeedEl,
      snap.killFeed
        .slice(0, 4)
        .map(
          (k) => `
        <div class="px-2 py-0.5 rounded bg-[#090d14]/80 border border-slate-800 text-slate-300">
          <span class="${k.killerTeam === 2 ? 'text-rose-400' : 'text-cyan-300'}">${this.escapeHtml(k.killerName)}</span>
          <span class="text-slate-500 mx-1">[${k.weapon}]</span>
          <span class="${k.victimTeam === 2 ? 'text-rose-400' : 'text-cyan-300'}">${this.escapeHtml(k.victimName)}</span>
        </div>`
        )
        .join('')
    );

    // Lobby overlay (only re-bind when content changes!)
    if (snap.phase === 'lobby') {
      this.lobbyOverlayEl.classList.remove('hidden');
      const humans = players.filter((p) => !p.isBot);
      const bots = players.filter((p) => p.isBot);
      const teamBtns =
        snap.mode === 'tdm' || snap.mode === 'ctf'
          ? `<div class="flex gap-2">
          <button id="btn-team-1" class="flex-1 py-2 rounded border border-cyan-500/50 bg-cyan-500/10 text-cyan-300 text-xs font-bold cursor-pointer">Join Alpha (Cyan)</button>
          <button id="btn-team-2" class="flex-1 py-2 rounded border border-rose-500/50 bg-rose-500/10 text-rose-300 text-xs font-bold cursor-pointer">Join Bravo (Crimson)</button>
        </div>`
          : '';

      const card = document.getElementById('lobby-card')!;
      const lobbyHtml = `
        <div class="flex items-center justify-between border-b border-slate-800 pb-3">
          <div>
            <div class="font-display text-xl font-bold text-white">Room ${snap.roomCode}</div>
            <div class="text-xs text-slate-400">${MODE_LABELS[snap.mode].label} · ${map.name}</div>
          </div>
          <div class="text-xs font-mono-tabular text-cyan-300">${humans.length} Human · ${bots.length} Bots</div>
        </div>
        <div class="space-y-1.5 max-h-48 overflow-y-auto text-xs">
          ${players
            .map(
              (p) => `
            <div class="flex justify-between px-3 py-1.5 rounded bg-[#090d14] border border-slate-800">
              <span class="${p.team === 2 ? 'text-rose-300' : 'text-cyan-300'} font-medium">${this.escapeHtml(p.name)} ${p.isBot ? '(BOT)' : ''}</span>
              <span class="text-slate-400 font-mono-tabular">${p.team === 1 ? 'ALPHA' : p.team === 2 ? 'BRAVO' : 'FFA'}</span>
            </div>`
            )
            .join('')}
        </div>
        ${teamBtns}
        <button id="btn-start-match" class="w-full py-2.5 rounded bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-display font-bold text-sm tracking-wide cursor-pointer">
          Start Match
        </button>`;

      if (this.setCachedHtml('lobby', card, lobbyHtml)) {
        document.getElementById('btn-start-match')!.addEventListener('click', () => {
          this.audio.unlock();
          this.activeTransport?.startMatch();
        });
        document.getElementById('btn-team-1')?.addEventListener('click', () => {
          this.activeTransport?.switchTeam(1);
        });
        document.getElementById('btn-team-2')?.addEventListener('click', () => {
          this.activeTransport?.switchTeam(2);
        });
      }
    } else {
      this.lobbyOverlayEl.classList.add('hidden');
      this.lastHudKeys['lobby'] = '';
    }

    // Match End overlay (only re-bind when content changes!)
    if (snap.phase === 'ended') {
      this.endOverlayEl.classList.remove('hidden');
      const sorted = [...players].filter((p) => !p.botRole).sort((a, b) => b.score - a.score);
      const card = document.getElementById('end-card')!;
      const endHtml = `
        <div class="text-center space-y-1 border-b border-slate-800 pb-3">
          <div class="text-xs text-slate-400 font-mono-tabular">MATCH COMPLETE</div>
          <div class="font-display text-2xl font-bold text-cyan-300">${this.escapeHtml(snap.winnerText || 'GAME OVER')}</div>
        </div>
        <div class="space-y-1 max-h-52 overflow-y-auto text-xs font-mono-tabular">
          ${sorted
            .slice(0, 8)
            .map(
              (p) => `
            <div class="flex justify-between px-3 py-1.5 rounded bg-[#090d14]">
              <span class="${p.team === 2 ? 'text-rose-300' : 'text-cyan-300'}">${this.escapeHtml(p.name)}</span>
              <span class="text-slate-300">${p.kills}K / ${p.deaths}D · ${p.score} PTS</span>
            </div>`
            )
            .join('')}
        </div>
        <div class="flex gap-3">
          <button id="btn-play-again" class="flex-1 py-2.5 rounded bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-display font-bold text-sm cursor-pointer">Play Again</button>
          <button id="btn-exit-end" class="flex-1 py-2.5 rounded bg-slate-800 hover:bg-slate-700 text-white font-display font-bold text-sm cursor-pointer">Main Menu</button>
        </div>`;

      if (this.setCachedHtml('end', card, endHtml)) {
        document.getElementById('btn-play-again')!.addEventListener('click', () => {
          this.activeTransport?.restartMatch();
        });
        document.getElementById('btn-exit-end')!.addEventListener('click', () => {
          this.activeTransport?.leaveRoom();
          this.activeTransport = null;
          this.latestSnapshot = null;
          this.setScreen('menu');
        });
      }
    } else {
      this.endOverlayEl.classList.add('hidden');
      this.lastHudKeys['end'] = '';
    }

    // Tab Scoreboard
    const showScores = (this.input.scoreboardHeld || this.touchScoreboardToggle) && snap.phase === 'playing';
    if (showScores) {
      this.scoreboardEl.classList.remove('hidden');
      const rows = [...players]
        .filter((p) => !p.botRole)
        .sort((a, b) => b.score - a.score || b.kills - a.kills);
      this.setCachedHtml(
        'scoreboard',
        document.getElementById('scoreboard-card')!,
        `<div class="flex justify-between items-center pb-3 border-b border-slate-800">
          <div class="font-display text-lg font-bold text-white">${MODE_LABELS[snap.mode].label} · ${map.name}</div>
          <div class="text-xs font-mono-tabular text-slate-400">ROOM ${snap.roomCode}</div>
        </div>
        <table class="w-full text-left text-xs font-mono-tabular mt-3">
          <thead>
            <tr class="text-slate-400 border-b border-slate-800">
              <th class="py-1.5">Player</th>
              <th class="py-1.5">Team</th>
              <th class="py-1.5 text-right">K</th>
              <th class="py-1.5 text-right">D</th>
              <th class="py-1.5 text-right">CAP</th>
              <th class="py-1.5 text-right">SCORE</th>
              <th class="py-1.5 text-right">PING</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (p) => `
              <tr class="border-b border-slate-800/60 ${p.id === this.localPlayerId ? 'bg-cyan-500/10' : ''}">
                <td class="py-1.5 text-white">${this.escapeHtml(p.name)} ${p.isBot ? '<span class="text-slate-500">(BOT)</span>' : ''}</td>
                <td class="py-1.5 ${p.team === 2 ? 'text-rose-400' : 'text-cyan-400'}">${p.team === 1 ? 'ALPHA' : p.team === 2 ? 'BRAVO' : 'FFA'}</td>
                <td class="py-1.5 text-right">${p.kills}</td>
                <td class="py-1.5 text-right">${p.deaths}</td>
                <td class="py-1.5 text-right">${p.captures}</td>
                <td class="py-1.5 text-right text-amber-300">${p.score}</td>
                <td class="py-1.5 text-right text-slate-400">${p.isBot ? '—' : `${p.ping}ms`}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>`
      );
    } else {
      this.scoreboardEl.classList.add('hidden');
    }
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}

const root = document.getElementById('root');
if (root) {
  new NeonArenaApp(root);
}
