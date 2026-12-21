import './index.css';
import { MAP_ORDER, MAPS } from '../shared/maps.ts';
import { stepPlayerDash, stepPlayerMovement } from '../shared/simulation.ts';
import { SpatialGrid } from '../shared/spatial.ts';
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  DASH_COOLDOWN,
  SURVIVAL_UPGRADES,
  TICK_DT,
  TICK_RATE,
  UPGRADE_PICK_TIMEOUT,
} from '../shared/types.ts';
import type {
  GameMode,
  InputFrame,
  MapId,
  PlayerState,
  RoomConfig,
  RoomSummary,
  UpgradeId,
  WeaponId,
  WorldSnapshot,
} from '../shared/types.ts';
import { WEAPON_ORDER, WEAPONS } from '../shared/weapons.ts';
import { RetroAudio } from './audio.ts';
import { InputController } from './input.ts';
import { LocalHostClient } from './localHost.ts';
import { WsNetworkClient } from './network.ts';
import type { GameTransport } from './network.ts';
import { ArenaRenderer } from './renderer.ts';
import {
  ACTION_LABELS,
  createDefaultSettings,
  CROSSHAIR_PRESET_COLORS,
  formatKeyCode,
  loadSettings,
  saveSettings,
} from './settings.ts';
import type { ActionKey, CrosshairStyle, GameSettings } from './settings.ts';

interface PendingInput {
  seq: number;
  input: InputFrame;
}

interface BufferedSnapshot {
  recvTime: number;
  snapshot: WorldSnapshot;
}

interface PersonalRecords {
  bestWave: number;
  bestKills: number;
  bestAccuracy: number;
}

const RECORDS_STORAGE_KEY = 'neon_arena_records';

const MODE_LABELS: Record<GameMode, { label: string; desc: string }> = {
  ffa: { label: 'Free-for-All', desc: '15 kills to win' },
  tdm: { label: 'Team Deathmatch', desc: 'Alpha vs Bravo · 25 kills' },
  ctf: { label: 'Capture the Flag', desc: '3 flag captures' },
  survival: { label: 'Survival Waves', desc: 'Bot waves + Boss every 5th wave' },
  practice: { label: 'Practice Range', desc: 'All weapons · Instant reload · Live DPS' },
};

const MENU_MODES: GameMode[] = ['ffa', 'tdm', 'ctf', 'survival'];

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
  private isPaused = false;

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
  private aboutOverlayEl!: HTMLElement;
  private mapPreviewEl!: HTMLElement;
  private roomsListEl!: HTMLElement;
  private menuErrorEl!: HTMLElement;
  private hudTopEl!: HTMLElement;
  private hudVitalsEl!: HTMLElement;
  private hudWeaponsEl!: HTMLElement;
  private killFeedEl!: HTMLElement;
  private bossBarEl!: HTMLElement;
  private pauseOverlayEl!: HTMLElement;
  private lobbyOverlayEl!: HTMLElement;
  private endOverlayEl!: HTMLElement;
  private upgradeOverlayEl!: HTMLElement;
  private scoreboardEl!: HTMLElement;
  private touchControlsEl!: HTMLElement;
  private respawnBannerEl!: HTMLElement;
  private recordsGridEl!: HTMLElement;
  private lastHudKeys: Record<string, string> = {};
  private lastRenderDt = 1 / 60;
  private records: PersonalRecords = { bestWave: 0, bestKills: 0, bestAccuracy: 0 };
  private recordedMatchEnd = false;
  private matchRecordBroken = { wave: false, kills: false, accuracy: false };
  private bossGhostHp = 100;
  private lastBossId: string | null = null;
  private settingsOverlayEl!: HTMLElement;
  private settings: GameSettings = createDefaultSettings();
  private listeningAction: ActionKey | null = null;
  private settingsOpen = false;
  private rebindMessage = '';
  private practiceHudEl!: HTMLElement;
  private practiceRackEl!: HTMLElement;
  private practiceHits: Array<{ time: number; damage: number; crit: boolean }> = [];
  private practicePeakDps = 0;
  private practiceTotalDamage = 0;
  private practiceCrits = 0;
  private practiceLastHit: { damage: number; crit: boolean } | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.records = this.loadRecords();
    this.settings = loadSettings();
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
        this.isPaused = false;
        this.touchScoreboardToggle = false;
        this.recordedMatchEnd = false;
        this.matchRecordBroken = { wave: false, kills: false, accuracy: false };
        this.resetPracticeTelemetry();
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
      <div class="relative w-full h-full bg-[#060a12] text-slate-100 overflow-hidden flex flex-col">
        <!-- MENU SCREEN -->
        <div id="menu-screen" class="arcade-bg arcade-scroll flex-1 overflow-y-auto px-4 py-5 sm:px-6 md:px-10 md:py-8">
          <div class="max-w-6xl mx-auto">
            <header class="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-cyan-500/20">
              <div>
                <div class="flex items-center gap-3">
                  <h1 class="font-display text-3xl sm:text-4xl font-bold tracking-tight text-white">
                    NEON <span class="text-cyan-300">ARENA</span>
                  </h1>
                </div>
                <p class="text-xs sm:text-sm text-slate-400 mt-1">
                  Retro 2D Tactical Shooter · Regenerating Shields · Twin-Weapon Loadout
                </p>
              </div>
              <div class="flex items-center gap-2.5 text-xs text-slate-400">
                <span id="conn-badge" class="font-mono-tabular">Connecting</span>
                <span aria-hidden="true" class="text-slate-700">·</span>
                <button id="btn-mute-menu" class="arcade-btn-secondary min-h-[40px] px-3.5 py-2 rounded-md text-xs font-display font-bold tracking-wide cursor-pointer whitespace-nowrap">Audio On</button>
                <button id="btn-settings-menu" class="arcade-btn-secondary min-h-[40px] px-3.5 py-2 rounded-md text-xs font-display font-bold tracking-wide text-cyan-200 border-cyan-400/40 cursor-pointer whitespace-nowrap">Settings</button>
              </div>
            </header>

            <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 lg:gap-6 mt-6 items-start">
              <!-- LEFT: MATCH CONFIG & LAUNCH -->
              <section class="lg:col-span-7 arcade-panel rounded-lg p-4 sm:p-6 space-y-5">
                <div class="flex items-center justify-between border-b border-slate-800/90 pb-3">
                  <h2 class="font-display text-base sm:text-lg font-bold tracking-wide text-white">Match Setup</h2>
                  <span class="text-xs font-mono-tabular text-cyan-300/80">2–12 Combatants</span>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label for="input-name" class="block text-xs font-medium text-slate-400 mb-1.5">Callsign</label>
                    <input id="input-name" type="text" maxlength="16" value="SPARTAN"
                      class="arcade-input w-full min-h-[42px] px-3 py-2 rounded-md text-sm font-medium" />
                  </div>
                  <div>
                    <label for="select-map" class="block text-xs font-medium text-slate-400 mb-1.5">Arena Map</label>
                    <select id="select-map"
                      class="arcade-input w-full min-h-[42px] px-3 py-2 rounded-md text-sm font-medium cursor-pointer">
                      ${MAP_ORDER.map((id) => `<option value="${id}">${MAPS[id].name}</option>`).join('')}
                    </select>
                  </div>
                </div>

                <!-- LIVE TACTICAL MAP PREVIEW -->
                <div id="map-preview" class="arcade-subpanel rounded-md p-3"></div>

                <div>
                  <div class="flex items-center justify-between mb-2">
                    <label class="text-xs font-medium text-slate-400">Game Mode</label>
                    <span class="text-[11px] font-mono-tabular text-slate-500">Select ruleset</span>
                  </div>
                  <div id="mode-grid" class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    ${MENU_MODES.map(
                      (m) => `
                      <button data-mode="${m}" class="mode-btn text-left p-3 rounded-md border transition-colors cursor-pointer min-h-[58px] ${
                        m === 'ffa'
                          ? 'bg-cyan-500/15 border-cyan-400 text-white'
                          : 'bg-[#070b13] border-slate-800 text-slate-300 hover:border-slate-600'
                      }">
                        <div class="font-display font-bold text-sm tracking-wide">${MODE_LABELS[m].label}</div>
                        <div class="text-xs text-slate-400 mt-0.5">${MODE_LABELS[m].desc}</div>
                      </button>
                    `
                    ).join('')}
                  </div>
                </div>

                <div class="grid grid-cols-2 gap-4">
                  <div>
                    <label for="input-max-players" class="block text-xs font-medium text-slate-400 mb-1.5">Max Players (2–12)</label>
                    <input id="input-max-players" type="number" min="2" max="12" value="8"
                      class="arcade-input w-full min-h-[42px] px-3 py-2 rounded-md text-sm font-mono-tabular" />
                  </div>
                  <div>
                    <label for="input-bots" class="block text-xs font-medium text-slate-400 mb-1.5">Bot Backfill Target</label>
                    <input id="input-bots" type="number" min="0" max="11" value="5"
                      class="arcade-input w-full min-h-[42px] px-3 py-2 rounded-md text-sm font-mono-tabular" />
                  </div>
                </div>

                <div class="flex flex-col sm:flex-row flex-wrap gap-3 pt-1">
                  <button id="btn-solo" class="arcade-btn-primary flex-1 min-h-[46px] px-5 py-2.5 rounded-md font-display font-bold text-sm tracking-wide cursor-pointer whitespace-nowrap">
                    Play Offline Bots
                  </button>
                  <button id="btn-create-online" class="arcade-btn-secondary flex-1 min-h-[46px] px-5 py-2.5 rounded-md font-display font-bold text-sm tracking-wide cursor-pointer whitespace-nowrap">
                    Create Online Room
                  </button>
                  <button id="btn-practice-range" class="arcade-btn-secondary min-h-[46px] px-4 py-2.5 rounded-md border-teal-400/55 text-teal-200 hover:bg-teal-500/15 font-display font-bold text-sm tracking-wide cursor-pointer whitespace-nowrap">
                    Practice Range
                  </button>
                  <button id="btn-about" class="arcade-btn-secondary min-h-[46px] px-4 py-2.5 rounded-md font-display font-bold text-sm tracking-wide cursor-pointer whitespace-nowrap">
                    ABOUT
                  </button>
                </div>

                <p id="menu-error" class="text-xs text-rose-400 hidden"></p>
              </section>

              <!-- RIGHT: PERSONAL RECORDS & JOIN BY CODE & PUBLIC ROOMS & CONTROLS -->
              <section class="lg:col-span-5 space-y-4">
                <div class="arcade-panel rounded-lg p-4 space-y-2.5">
                  <div class="flex items-center justify-between border-b border-slate-800/90 pb-2">
                    <h2 class="font-display text-base font-bold tracking-wide text-white">Personal Records</h2>
                    <button id="btn-reset-records" class="text-[11px] font-medium text-slate-400 hover:text-rose-300 cursor-pointer py-0.5 px-1.5 transition-colors">Reset</button>
                  </div>
                  <div id="records-grid" class="grid grid-cols-3 gap-2"></div>
                </div>

                <div class="arcade-panel rounded-lg p-4 space-y-3">
                  <div class="flex items-center justify-between border-b border-slate-800/90 pb-2">
                    <h2 class="font-display text-base font-bold tracking-wide text-white">Online Arena</h2>
                    <span class="text-xs font-mono-tabular text-slate-400">Room Browser</span>
                  </div>

                  <div class="flex gap-2">
                    <input id="input-code" type="text" maxlength="6" placeholder="ROOM CODE (e.g. AX7K2)"
                      class="arcade-input flex-1 min-h-[42px] px-3 py-2 rounded-md text-sm uppercase font-mono-tabular" />
                    <button id="btn-join-code" class="arcade-btn-secondary min-h-[42px] px-4 py-2 rounded-md text-sm font-display font-bold cursor-pointer whitespace-nowrap">Join</button>
                  </div>

                  <div class="flex items-center justify-between pt-0.5">
                    <span class="text-xs font-medium text-slate-400">Active Public Rooms</span>
                    <button id="btn-refresh-rooms" class="text-xs font-medium text-cyan-400 hover:text-cyan-300 cursor-pointer py-1 px-2">Refresh</button>
                  </div>
                  <div id="rooms-list" class="arcade-scroll space-y-2 max-h-36 overflow-y-auto text-xs text-slate-400 pr-0.5">
                    No active public rooms yet.
                  </div>
                </div>

                <div class="arcade-panel rounded-lg p-4 space-y-2.5">
                  <div class="flex items-center justify-between border-b border-slate-800/90 pb-2">
                    <h2 class="font-display text-base font-bold tracking-wide text-white">Controls & Combat</h2>
                    <span class="text-[11px] font-mono-tabular text-slate-400">Desktop & Touch</span>
                  </div>
                  <div class="grid grid-cols-2 gap-y-2 gap-x-3 text-xs text-slate-300">
                    <div><span class="font-mono-tabular text-cyan-300 font-semibold">WASD</span> Move</div>
                    <div><span class="font-mono-tabular text-cyan-300 font-semibold">Shift</span> Tactical Dash</div>
                    <div><span class="font-mono-tabular text-cyan-300 font-semibold">Mouse / LMB</span> Aim & Fire</div>
                    <div><span class="font-mono-tabular text-cyan-300 font-semibold">Q / Wheel</span> Swap Weapon</div>
                    <div><span class="font-mono-tabular text-cyan-300 font-semibold">E</span> Swap Pickup</div>
                    <div><span class="font-mono-tabular text-cyan-300 font-semibold">R</span> Reload</div>
                    <div><span class="font-mono-tabular text-cyan-300 font-semibold">G</span> Throw Frag</div>
                    <div><span class="font-mono-tabular text-cyan-300 font-semibold">F / RMB</span> Melee Strike</div>
                    <div><span class="font-mono-tabular text-cyan-300 font-semibold">Tab / Esc</span> Scores / Pause</div>
                  </div>
                  <div class="arcade-subpanel rounded px-3 py-2 text-[11px] text-slate-400">
                    Mobile: Left thumb moves, right thumb aims & fires, top bar opens Pause & Scores.
                  </div>
                </div>

                <div class="arcade-panel rounded-lg p-4 space-y-2.5">
                  <div class="flex items-center justify-between border-b border-slate-800/90 pb-2 gap-2">
                    <h2 class="font-display text-base font-bold tracking-wide text-white">Audio Settings</h2>
                    <button id="btn-settings-panel" type="button" class="text-[11px] font-mono-tabular text-cyan-300 hover:text-cyan-200 underline underline-offset-2 cursor-pointer whitespace-nowrap">More Settings</button>
                  </div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div class="arcade-subpanel rounded-md px-3 py-2 flex items-center justify-between gap-2.5">
                      <div class="min-w-0">
                        <div class="text-xs font-medium text-white">Sound Effects</div>
                        <div class="text-[11px] text-slate-400 truncate">Arcade SFX</div>
                      </div>
                      <button id="btn-toggle-sfx" type="button" role="switch" aria-checked="true"
                        class="min-h-[38px] min-w-[60px] px-2.5 py-1.5 rounded-md font-display font-bold text-xs tracking-wide cursor-pointer whitespace-nowrap shrink-0 transition-colors">
                        ON
                      </button>
                    </div>
                    <div class="arcade-subpanel rounded-md px-3 py-2 flex items-center justify-between gap-2.5">
                      <div class="min-w-0">
                        <div class="text-xs font-medium text-white">Synth Track</div>
                        <div class="text-[11px] text-slate-400 truncate">BG Music</div>
                      </div>
                      <button id="btn-toggle-music" type="button" role="switch" aria-checked="true"
                        class="min-h-[38px] min-w-[60px] px-2.5 py-1.5 rounded-md font-display font-bold text-xs tracking-wide cursor-pointer whitespace-nowrap shrink-0 transition-colors">
                        ON
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            </div>
          </div>
        </div>

        <!-- SETTINGS MODAL OVERLAY (MENU & PAUSE) -->
        <div id="settings-overlay" class="hidden z-50 fixed inset-0 bg-[#060a12]/88 backdrop-blur-xs flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="settings-title">
          <div id="settings-card" class="w-full max-w-2xl max-h-[92vh] overflow-y-auto arcade-scroll arcade-panel rounded-lg p-5 sm:p-6 space-y-5">
          </div>
        </div>

        <!-- ABOUT DEVELOPER OVERLAY -->
        <div id="about-overlay" class="hidden z-40 fixed inset-0 bg-[#060a12]/85 backdrop-blur-xs flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="about-title">
          <div id="about-card" class="w-full max-w-xl max-h-[90vh] overflow-y-auto arcade-scroll arcade-panel rounded-lg p-5 sm:p-6 space-y-5">
            <div class="flex items-start justify-between gap-3 border-b border-slate-800/90 pb-3">
              <div>
                <h2 id="about-title" class="font-display text-xl sm:text-2xl font-bold tracking-wide text-cyan-300">
                  ABOUT THE DEVELOPER
                </h2>
              </div>
              <button id="btn-about-back" class="arcade-btn-secondary min-h-[40px] px-4 py-1.5 rounded-md font-display font-bold text-xs tracking-wide cursor-pointer whitespace-nowrap shrink-0">
                BACK
              </button>
            </div>

            <div class="arcade-subpanel rounded-md p-4 sm:p-5 flex flex-col sm:flex-row items-center sm:items-start gap-4 sm:gap-5">
              <img
                src="/assets/aistudio/image_20261129_040042_eb7c5b29.jpg"
                alt="Ismayil Tahmazov"
                referrerPolicy="no-referrer"
                class="w-28 h-28 sm:w-32 sm:h-32 rounded-md object-cover border border-cyan-400/45 shadow-lg shrink-0"
              />
              <div class="space-y-2.5 text-sm text-slate-200 leading-relaxed text-center sm:text-left">
                <p class="font-medium text-white">Hi, I'm Ismayil Tahmazov.</p>
                <p>I'm a QA Engineer working in manual and automation testing, and I build games and web projects in my free time.</p>
                <p>This 2D shooter was built by me as a learning project to practice game development, JavaScript, and clean code structure.</p>
                <p class="text-cyan-300 font-medium">Thanks for playing!</p>
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <a href="https://github.com/IsmayilOfficial" target="_blank" rel="noopener noreferrer"
                class="arcade-btn-secondary min-h-[44px] px-4 py-2.5 rounded-md font-display font-bold text-sm tracking-wide flex items-center justify-center whitespace-nowrap">
                GitHub
              </a>
              <a href="https://www.linkedin.com/in/ismayil-tahmazov-3bab17141" target="_blank" rel="noopener noreferrer"
                class="arcade-btn-primary min-h-[44px] px-4 py-2.5 rounded-md font-display font-bold text-sm tracking-wide flex items-center justify-center whitespace-nowrap">
                LinkedIn
              </a>
            </div>
          </div>
        </div>

        <!-- GAME ARENA SCREEN -->
        <div id="game-screen" class="hidden relative flex-1 w-full h-full bg-[#06090f] items-center justify-center overflow-hidden">
          <canvas id="game-canvas" class="pixel-canvas w-full h-full object-contain"></canvas>

          <!-- TOP HUD BAR: LEAVES TOP-LEFT OPEN FOR MINIMAP, CENTERS SCORE/TIMER -->
          <div class="pointer-events-none z-10 absolute top-2 inset-x-2 flex items-start justify-between gap-2">
            <div class="hidden sm:block sm:w-36 shrink-0"></div>
            <div id="hud-top" class="hud-panel flex items-center gap-2.5 sm:gap-4 px-3 sm:px-4 py-1.5 rounded-md border border-slate-700/80 font-mono-tabular"></div>
            <div class="flex flex-col items-end gap-1.5 shrink-0">
              <div class="flex items-center gap-1.5 pointer-events-auto">
                <span id="hud-meta" class="hidden md:inline-flex items-center gap-1.5 px-2 py-1 rounded hud-panel border border-slate-800 text-[11px] font-mono-tabular text-slate-400"></span>
                <button id="btn-scores-touch" class="px-2.5 py-1.5 sm:py-1 rounded hud-panel border border-slate-700 text-[11px] sm:text-xs font-medium text-slate-200 hover:border-cyan-400/60 hover:text-cyan-200 transition-colors cursor-pointer whitespace-nowrap">Scores</button>
                <button id="btn-mute-game" class="hidden sm:inline-flex px-2.5 py-1 rounded hud-panel border border-slate-700 text-xs font-medium text-slate-200 hover:border-cyan-400/60 hover:text-cyan-200 transition-colors cursor-pointer whitespace-nowrap">Mute</button>
                <button id="btn-pause-game" class="px-2.5 py-1.5 sm:py-1 rounded hud-panel border border-cyan-500/45 text-[11px] sm:text-xs font-display font-bold tracking-wide text-cyan-200 hover:border-cyan-300 hover:bg-cyan-500/15 transition-colors cursor-pointer whitespace-nowrap">Pause</button>
                <button id="btn-leave-room" class="hidden sm:inline-flex px-2.5 py-1 rounded bg-rose-950/85 border border-rose-700/80 text-xs font-medium text-rose-200 hover:bg-rose-900 transition-colors cursor-pointer whitespace-nowrap">Leave</button>
              </div>
              <div id="kill-feed" class="pointer-events-none flex flex-col items-end gap-1 text-[10px] sm:text-[11px] font-mono-tabular"></div>
            </div>
          </div>

          <!-- BOSS BAR (SURVIVAL) -->
          <div id="boss-bar" class="hidden pointer-events-none z-10 absolute top-14 sm:top-16 left-1/2 -translate-x-1/2 w-[268px] sm:w-[340px] px-3 py-2 rounded-md hud-panel border border-rose-500/60 transition-colors">
          </div>

          <!-- PRACTICE RANGE LIVE DPS TELEMETRY -->
          <div id="practice-hud" class="hidden pointer-events-auto z-10 absolute top-13 sm:top-14 left-1/2 -translate-x-1/2 px-3 py-1.5 rounded-md hud-panel border border-teal-400/55 font-mono-tabular">
          </div>

          <!-- PRACTICE RANGE INSTANT WEAPON RACK -->
          <div id="practice-rack" class="hidden pointer-events-auto z-10 absolute bottom-2 left-1/2 -translate-x-1/2 flex items-center gap-1 px-1.5 py-1 rounded-md hud-panel border border-teal-400/45 font-mono-tabular">
          </div>

          <!-- BOTTOM LEFT: SHIELD / HEALTH / GRENADES -->
          <div id="hud-vitals" class="pointer-events-none z-10 absolute bottom-2 left-2 w-48 sm:w-64 px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-md hud-panel border border-slate-700/80 border-l-2 border-l-cyan-400 space-y-1.5">
          </div>

          <!-- BOTTOM RIGHT: TWO-WEAPON LOADOUT & AMMO -->
          <div id="hud-weapons" class="pointer-events-none z-10 absolute bottom-2 right-2 min-w-[168px] sm:min-w-[216px] px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-md hud-panel border border-slate-700/80 border-r-2 text-right">
          </div>

          <!-- RESPAWN NOTICE -->
          <div id="respawn-banner" class="hidden pointer-events-none z-10 absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 px-5 py-2.5 rounded-md hud-panel border border-rose-500/70 font-display text-base sm:text-lg font-bold tracking-wide text-rose-300">
          </div>

          <!-- PAUSE OVERLAY (ESC OR PAUSE BUTTON) -->
          <div id="pause-overlay" class="hidden z-30 absolute inset-0 bg-[#060a12]/80 backdrop-blur-xs flex items-center justify-center p-4">
            <div id="pause-card" class="w-full max-w-md arcade-panel rounded-lg p-5 sm:p-6 space-y-4">
            </div>
          </div>

          <!-- PRE-MATCH LOBBY OVERLAY -->
          <div id="lobby-overlay" class="hidden z-30 absolute inset-0 bg-[#060a12]/85 backdrop-blur-xs flex items-center justify-center p-4">
            <div id="lobby-card" class="w-full max-w-lg arcade-panel rounded-lg p-5 sm:p-6 space-y-4">
            </div>
          </div>

          <!-- SURVIVAL UPGRADE OVERLAY -->
          <div id="upgrade-overlay" class="hidden z-30 absolute inset-0 bg-[#060a12]/82 backdrop-blur-xs flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="upgrade-title">
            <div id="upgrade-card" class="w-full max-w-2xl arcade-panel rounded-lg p-5 sm:p-6 space-y-4">
            </div>
          </div>

          <!-- MATCH END OVERLAY -->
          <div id="end-overlay" class="hidden z-30 absolute inset-0 bg-[#060a12]/85 backdrop-blur-xs flex items-center justify-center p-4">
            <div id="end-card" class="w-full max-w-xl arcade-panel rounded-lg p-5 sm:p-6 space-y-4">
            </div>
          </div>

          <!-- SCOREBOARD OVERLAY (TAB) -->
          <div id="scoreboard-overlay" class="hidden z-20 pointer-events-none absolute inset-0 bg-[#060a12]/72 flex items-center justify-center p-4">
            <div id="scoreboard-card" class="w-full max-w-2xl arcade-panel rounded-lg p-4 sm:p-5 overflow-x-auto">
            </div>
          </div>

          <!-- MOBILE TWIN-STICK TOUCH CONTROLS -->
          <div id="touch-controls" class="hidden z-10 pointer-events-none absolute inset-0">
            <div id="touch-move-zone" class="pointer-events-auto absolute bottom-16 left-3 w-28 h-28 rounded-full border border-cyan-400/35 bg-slate-900/30 flex items-center justify-center">
              <div class="w-10 h-10 rounded-full bg-cyan-400/35 border border-cyan-300/70 transition-transform duration-75"></div>
            </div>
            <div id="touch-aim-zone" class="pointer-events-auto absolute bottom-16 right-3 w-28 h-28 rounded-full border border-rose-400/35 bg-slate-900/30 flex items-center justify-center">
              <div class="w-10 h-10 rounded-full bg-rose-400/35 border border-rose-300/70 transition-transform duration-75"></div>
            </div>
            <div class="pointer-events-auto absolute bottom-44 right-3 flex gap-1.5">
              <button id="tbtn-dash" class="w-11 h-11 rounded-full bg-slate-900/90 border border-cyan-400/80 text-[10px] font-bold text-cyan-200 transition-colors">DASH</button>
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
    this.aboutOverlayEl = document.getElementById('about-overlay')!;
    this.mapPreviewEl = document.getElementById('map-preview')!;
    this.canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
    this.roomsListEl = document.getElementById('rooms-list')!;
    this.menuErrorEl = document.getElementById('menu-error')!;
    this.hudTopEl = document.getElementById('hud-top')!;
    this.hudVitalsEl = document.getElementById('hud-vitals')!;
    this.hudWeaponsEl = document.getElementById('hud-weapons')!;
    this.killFeedEl = document.getElementById('kill-feed')!;
    this.bossBarEl = document.getElementById('boss-bar')!;
    this.pauseOverlayEl = document.getElementById('pause-overlay')!;
    this.lobbyOverlayEl = document.getElementById('lobby-overlay')!;
    this.endOverlayEl = document.getElementById('end-overlay')!;
    this.upgradeOverlayEl = document.getElementById('upgrade-overlay')!;
    this.scoreboardEl = document.getElementById('scoreboard-overlay')!;
    this.touchControlsEl = document.getElementById('touch-controls')!;
    this.respawnBannerEl = document.getElementById('respawn-banner')!;
    this.recordsGridEl = document.getElementById('records-grid')!;
    this.settingsOverlayEl = document.getElementById('settings-overlay')!;
    this.practiceHudEl = document.getElementById('practice-hud')!;
    this.practiceRackEl = document.getElementById('practice-rack')!;

    window.addEventListener('keydown', (e) => {
      if (this.settingsOpen) {
        if (this.listeningAction) {
          e.preventDefault();
          e.stopPropagation();
          if (e.code === 'Escape') {
            this.listeningAction = null;
            this.rebindMessage = '';
            this.input.setCaptureSuspended(false);
            this.renderSettingsModal();
            return;
          }
          if (e.code === 'Tab') return;
          const targetAction = this.listeningAction;
          const prevKey = this.settings.keyBindings[targetAction];
          // If another action already uses this key, swap them cleanly
          for (const item of ACTION_LABELS) {
            if (item.key !== targetAction && this.settings.keyBindings[item.key] === e.code) {
              this.settings.keyBindings[item.key] = prevKey;
            }
          }
          this.settings.keyBindings[targetAction] = e.code;
          this.listeningAction = null;
          this.rebindMessage = `${ACTION_LABELS.find((a) => a.key === targetAction)?.label ?? targetAction} bound to ${formatKeyCode(e.code)}`;
          this.applyAndSaveSettings();
          this.input.setCaptureSuspended(false);
          this.renderSettingsModal();
          return;
        }
        if (e.code === 'Escape') {
          e.preventDefault();
          this.setSettingsOpen(false);
          return;
        }
        return;
      }

      if (
        this.screen !== 'room' ||
        this.isPaused ||
        !this.latestSnapshot?.upgradeChoiceActive
      ) {
        return;
      }
      const offers = this.latestSnapshot.upgradeOffers[this.localPlayerId];
      if (!offers || offers.length === 0) return;
      const idx = e.code === 'Digit1' ? 0 : e.code === 'Digit2' ? 1 : e.code === 'Digit3' ? 2 : -1;
      if (idx >= 0 && offers[idx]) {
        e.preventDefault();
        this.audio.unlock();
        this.activeTransport?.pickUpgrade(offers[idx]);
      }
    });

    this.renderer = new ArenaRenderer(this.canvas);
    this.input = new InputController(
      this.canvas,
      () => this.audio.unlock(),
      () => this.updateTouchVisibility(),
      () => {
        if (this.settingsOpen) {
          this.setSettingsOpen(false);
          return;
        }
        if (this.screen === 'menu' && !this.aboutOverlayEl.classList.contains('hidden')) {
          this.setAboutOpen(false);
          return;
        }
        if (this.screen === 'room' && this.latestSnapshot?.phase === 'playing') {
          this.setPaused(!this.isPaused);
        }
      }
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
        dash: document.getElementById('tbtn-dash')!,
      }
    );

    this.applySettings();
    this.renderMapPreview();
    this.renderPersonalRecords();
    this.bindMenuEvents();
    this.syncAudioControls();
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
      this.renderMapPreview();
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
          other.className = `mode-btn text-left p-3 rounded-md border transition-colors cursor-pointer min-h-[58px] ${
            active
              ? 'bg-cyan-500/15 border-cyan-400 text-white'
              : 'bg-[#070b13] border-slate-800 text-slate-300 hover:border-slate-600'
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

    document.getElementById('btn-practice-range')!.addEventListener('click', () => {
      this.audio.unlock();
      this.isOfflineMode = true;
      this.activeTransport = this.localClient;
      this.localClient.createRoom(this.playerName, {
        name: 'Practice Range',
        mode: 'practice',
        mapId: 'practice_range',
        maxPlayers: 2,
        targetBots: 0,
        isPublic: false,
      });
    });

    document.getElementById('btn-about')!.addEventListener('click', () => {
      this.audio.unlock();
      this.setAboutOpen(true);
    });

    document.getElementById('btn-about-back')!.addEventListener('click', () => {
      this.setAboutOpen(false);
    });

    this.aboutOverlayEl.addEventListener('click', (e) => {
      if (e.target === this.aboutOverlayEl) {
        this.setAboutOpen(false);
      }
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

    document.getElementById('btn-reset-records')!.addEventListener('click', () => {
      this.records = { bestWave: 0, bestKills: 0, bestAccuracy: 0 };
      this.saveRecords();
      this.renderPersonalRecords();
    });

    document.getElementById('btn-mute-menu')!.addEventListener('click', () => this.toggleAudioMute());
    document.getElementById('btn-settings-menu')!.addEventListener('click', () => this.setSettingsOpen(true));
    document.getElementById('btn-settings-panel')!.addEventListener('click', () => this.setSettingsOpen(true));
    document.getElementById('btn-mute-game')!.addEventListener('click', () => this.toggleAudioMute());
    document.getElementById('btn-toggle-sfx')!.addEventListener('click', () => {
      this.audio.unlock();
      const on = this.audio.toggleSfx();
      if (on) this.audio.playUiConfirm();
      this.syncAudioControls();
    });
    document.getElementById('btn-toggle-music')!.addEventListener('click', () => {
      this.audio.unlock();
      this.audio.toggleMusic();
      this.audio.playUiConfirm();
      this.syncAudioControls();
    });

    document.getElementById('btn-scores-touch')!.addEventListener('click', () => {
      if (this.isPaused) this.setPaused(false);
      this.touchScoreboardToggle = !this.touchScoreboardToggle;
    });

    document.getElementById('btn-pause-game')!.addEventListener('click', () => {
      if (this.latestSnapshot?.phase === 'playing') {
        this.setPaused(!this.isPaused);
      }
    });

    document.getElementById('btn-leave-room')!.addEventListener('click', () => {
      this.leaveRoomToMenu();
    });
  }

  private syncAudioControls(): void {
    const sfxOn = this.audio.sfxEnabled;
    const musicOn = this.audio.musicEnabled;
    const muted = this.audio.muted;

    const menuBtn = document.getElementById('btn-mute-menu');
    const gameBtn = document.getElementById('btn-mute-game');
    if (menuBtn) {
      menuBtn.textContent = muted ? 'Audio Off' : sfxOn && musicOn ? 'Audio On' : sfxOn ? 'SFX Only' : 'Synth Only';
    }
    if (gameBtn) {
      gameBtn.textContent = muted ? 'Unmute' : 'Mute';
    }

    const sfxBtn = document.getElementById('btn-toggle-sfx');
    if (sfxBtn) {
      sfxBtn.textContent = sfxOn ? 'ON' : 'OFF';
      sfxBtn.setAttribute('aria-checked', String(sfxOn));
      sfxBtn.className = `min-h-[38px] min-w-[60px] px-2.5 py-1.5 rounded-md font-display font-bold text-xs tracking-wide cursor-pointer whitespace-nowrap shrink-0 transition-colors ${
        sfxOn
          ? 'arcade-btn-primary'
          : 'arcade-btn-secondary text-slate-400'
      }`;
    }

    const musicBtn = document.getElementById('btn-toggle-music');
    if (musicBtn) {
      musicBtn.textContent = musicOn ? 'ON' : 'OFF';
      musicBtn.setAttribute('aria-checked', String(musicOn));
      musicBtn.className = `min-h-[38px] min-w-[60px] px-2.5 py-1.5 rounded-md font-display font-bold text-xs tracking-wide cursor-pointer whitespace-nowrap shrink-0 transition-colors ${
        musicOn
          ? 'arcade-btn-primary'
          : 'arcade-btn-secondary text-slate-400'
      }`;
    }

    this.lastHudKeys['pause'] = '';
  }

  private toggleAudioMute(): void {
    this.audio.unlock();
    this.audio.toggleMute();
    this.syncAudioControls();
  }

  private setPaused(paused: boolean): void {
    this.isPaused = paused;
    if (paused) {
      this.touchScoreboardToggle = false;
      this.input.resetAll();
      this.lastHudKeys['pause'] = '';
    }
    this.updateTouchVisibility();
  }

  private leaveRoomToMenu(): void {
    if (this.latestSnapshot) {
      const local = this.latestSnapshot.players.find((p) => p.id === this.localPlayerId);
      this.updateRecordsProgress(
        this.latestSnapshot,
        local,
        this.latestSnapshot.phase === 'ended',
        true
      );
    }
    this.setPaused(false);
    this.activeTransport?.leaveRoom();
    this.activeTransport = null;
    this.latestSnapshot = null;
    this.renderer.clearDeathCam();
    this.touchScoreboardToggle = false;
    this.input.resetAll();
    this.setScreen('menu');
    this.renderPersonalRecords();
    this.wsClient.listRooms();
  }

  private applySettings(): void {
    this.audio.setSfxVolume(this.settings.sfxVolume);
    this.audio.setMusicVolume(this.settings.musicVolume);
    this.renderer.setScreenShakeScale(this.settings.screenShake);
    this.renderer.setCrosshair(this.settings.crosshairStyle, this.settings.crosshairColor);
    this.input.setKeyBindings(this.settings.keyBindings);
    this.lastHudKeys['pause'] = '';
  }

  private applyAndSaveSettings(): void {
    this.applySettings();
    saveSettings(this.settings);
  }

  private setSettingsOpen(open: boolean): void {
    this.settingsOpen = open;
    this.listeningAction = null;
    this.rebindMessage = '';
    this.input.setCaptureSuspended(open);
    this.settingsOverlayEl.classList.toggle('hidden', !open);
    if (open) {
      this.renderSettingsModal();
    } else {
      this.lastHudKeys['pause'] = '';
    }
  }

  private drawCrosshairPreview(): void {
    const canvas = document.getElementById('settings-crosshair-preview') as HTMLCanvasElement | null;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Subtle dark grid backdrop
    ctx.fillStyle = '#070b14';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.1)';
    ctx.lineWidth = 1;
    for (let gx = 16; gx < w; gx += 16) {
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
    }
    for (let gy = 16; gy < h; gy += 16) {
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(w, gy);
      ctx.stroke();
    }

    const cx = w / 2;
    const cy = h / 2;
    const gap = 8;
    const color = this.settings.crosshairColor;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2.2;

    if (this.settings.crosshairStyle === 'dot') {
      ctx.beginPath();
      ctx.arc(cx, cy, 4.2, 0, Math.PI * 2);
      ctx.fill();
    } else if (this.settings.crosshairStyle === 'ring') {
      ctx.beginPath();
      ctx.arc(cx, cy, 13, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, 2.2, 0, Math.PI * 2);
      ctx.fill();
    } else if (this.settings.crosshairStyle === 'tshape') {
      ctx.beginPath();
      ctx.moveTo(cx - gap - 9, cy);
      ctx.lineTo(cx - gap, cy);
      ctx.moveTo(cx + gap, cy);
      ctx.lineTo(cx + gap + 9, cy);
      ctx.moveTo(cx, cy + gap);
      ctx.lineTo(cx, cy + gap + 9);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(cx - gap - 8, cy);
      ctx.lineTo(cx - gap, cy);
      ctx.moveTo(cx + gap, cy);
      ctx.lineTo(cx + gap + 8, cy);
      ctx.moveTo(cx, cy - gap - 8);
      ctx.lineTo(cx, cy - gap);
      ctx.moveTo(cx, cy + gap);
      ctx.lineTo(cx, cy + gap + 8);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private renderSettingsModal(): void {
    const card = document.getElementById('settings-card')!;
    const styleOptions: Array<{ id: CrosshairStyle; label: string }> = [
      { id: 'crosshair', label: 'Crosshair' },
      { id: 'dot', label: 'Dot' },
      { id: 'ring', label: 'Ring' },
      { id: 'tshape', label: 'T-Shape' },
    ];

    card.innerHTML = `
      <div class="flex items-start justify-between gap-3 border-b border-slate-800/90 pb-3">
        <div>
          <div class="text-[11px] font-mono-tabular text-cyan-300/80 uppercase tracking-wider">Preferences · Saved Locally</div>
          <h2 id="settings-title" class="font-display text-xl sm:text-2xl font-bold tracking-wide text-white mt-0.5">SETTINGS</h2>
        </div>
        <button id="btn-settings-close" type="button" class="arcade-btn-secondary min-h-[40px] px-4 py-1.5 rounded-md font-display font-bold text-xs tracking-wide cursor-pointer whitespace-nowrap shrink-0">
          DONE
        </button>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <!-- AUDIO & FEEL -->
        <div class="space-y-4">
          <div class="arcade-subpanel rounded-md p-3.5 space-y-3">
            <div class="text-xs font-display font-bold text-slate-200 uppercase tracking-wider">Audio Volume</div>

            <div class="space-y-1">
              <div class="flex items-center justify-between text-xs">
                <label for="slider-sfx-vol" class="text-slate-300">Sound Effects (SFX)</label>
                <div class="flex items-center gap-2">
                  <span id="val-sfx-vol" class="font-mono-tabular text-cyan-300 w-9 text-right">${this.settings.sfxVolume}%</span>
                  <button id="btn-modal-sfx-toggle" type="button" class="px-2 py-0.5 rounded text-[10px] font-bold border cursor-pointer ${this.audio.sfxEnabled ? 'border-cyan-400/60 text-cyan-200 bg-cyan-500/15' : 'border-slate-700 text-slate-400 bg-slate-900'}">${this.audio.sfxEnabled ? 'ON' : 'OFF'}</button>
                </div>
              </div>
              <input id="slider-sfx-vol" type="range" min="0" max="100" step="1" value="${this.settings.sfxVolume}" class="w-full accent-cyan-400 cursor-pointer" />
            </div>

            <div class="space-y-1">
              <div class="flex items-center justify-between text-xs">
                <label for="slider-music-vol" class="text-slate-300">Synth Track (Music)</label>
                <div class="flex items-center gap-2">
                  <span id="val-music-vol" class="font-mono-tabular text-cyan-300 w-9 text-right">${this.settings.musicVolume}%</span>
                  <button id="btn-modal-music-toggle" type="button" class="px-2 py-0.5 rounded text-[10px] font-bold border cursor-pointer ${this.audio.musicEnabled ? 'border-cyan-400/60 text-cyan-200 bg-cyan-500/15' : 'border-slate-700 text-slate-400 bg-slate-900'}">${this.audio.musicEnabled ? 'ON' : 'OFF'}</button>
                </div>
              </div>
              <input id="slider-music-vol" type="range" min="0" max="100" step="1" value="${this.settings.musicVolume}" class="w-full accent-cyan-400 cursor-pointer" />
            </div>
          </div>

          <div class="arcade-subpanel rounded-md p-3.5 space-y-2.5">
            <div class="flex items-center justify-between">
              <label for="slider-shake" class="text-xs font-display font-bold text-slate-200 uppercase tracking-wider">Screen Shake</label>
              <div class="flex items-center gap-2">
                <span id="val-shake" class="text-xs font-mono-tabular text-amber-300 w-10 text-right">${this.settings.screenShake === 0 ? 'OFF' : `${this.settings.screenShake}%`}</span>
                <button id="btn-shake-off" type="button" class="px-2 py-0.5 rounded text-[10px] font-bold border cursor-pointer ${this.settings.screenShake === 0 ? 'border-amber-400/70 text-amber-200 bg-amber-500/20' : 'border-slate-700 text-slate-400 hover:text-white bg-slate-900'}">OFF</button>
              </div>
            </div>
            <input id="slider-shake" type="range" min="0" max="150" step="5" value="${this.settings.screenShake}" class="w-full accent-amber-400 cursor-pointer" />
            <div class="flex justify-between text-[10px] font-mono-tabular text-slate-500">
              <span>0%</span><span>100%</span><span>150%</span>
            </div>
          </div>

          <div class="arcade-subpanel rounded-md p-3.5 space-y-3">
            <div class="flex items-center justify-between">
              <span class="text-xs font-display font-bold text-slate-200 uppercase tracking-wider">Crosshair</span>
              <canvas id="settings-crosshair-preview" width="84" height="56" class="rounded border border-slate-700/90"></canvas>
            </div>
            <div class="grid grid-cols-4 gap-1.5">
              ${styleOptions
                .map(
                  (opt) => `<button type="button" data-ch-style="${opt.id}" class="min-h-[34px] px-1.5 py-1 rounded text-[11px] font-display font-bold border cursor-pointer transition-colors ${
                    this.settings.crosshairStyle === opt.id
                      ? 'border-cyan-400 bg-cyan-500/20 text-cyan-200'
                      : 'border-slate-700 bg-slate-900/70 text-slate-400 hover:text-white'
                  }">${opt.label}</button>`
                )
                .join('')}
            </div>
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-1.5">
                ${CROSSHAIR_PRESET_COLORS.map(
                  (hex) => `<button type="button" data-ch-color="${hex}" aria-label="Crosshair color ${hex}" class="w-6 h-6 rounded-full border-2 cursor-pointer transition-transform hover:scale-110 ${
                    this.settings.crosshairColor.toLowerCase() === hex.toLowerCase() ? 'border-white scale-110' : 'border-slate-700'
                  }" style="background:${hex}"></button>`
                ).join('')}
              </div>
              <label class="flex items-center gap-1.5 text-[11px] text-slate-400 cursor-pointer">
                <span>Custom</span>
                <input id="input-ch-color" type="color" value="${this.settings.crosshairColor}" class="w-7 h-7 p-0 border-0 bg-transparent cursor-pointer" />
              </label>
            </div>
          </div>
        </div>

        <!-- KEY BINDINGS -->
        <div class="arcade-subpanel rounded-md p-3.5 space-y-2.5 flex flex-col justify-between">
          <div class="space-y-2">
            <div class="flex items-center justify-between">
              <span class="text-xs font-display font-bold text-slate-200 uppercase tracking-wider">Action Key Bindings</span>
              <span class="text-[10px] font-mono-tabular text-slate-500">Click to remap</span>
            </div>
            <div class="space-y-1.5">
              ${ACTION_LABELS.map((item) => {
                const isListening = this.listeningAction === item.key;
                const keyLabel = formatKeyCode(this.settings.keyBindings[item.key]);
                return `<div class="flex items-center justify-between gap-2 px-2.5 py-2 rounded bg-slate-900/70 border border-slate-800/90">
                  <div>
                    <div class="text-xs font-medium text-white">${item.label}</div>
                    <div class="text-[10px] text-slate-500">${item.hint}</div>
                  </div>
                  <button type="button" data-rebind="${item.key}" class="min-h-[34px] min-w-[92px] px-2.5 py-1 rounded font-mono-tabular text-[11px] font-bold border cursor-pointer transition-colors ${
                    isListening
                      ? 'border-amber-400 bg-amber-500/20 text-amber-200 animate-pulse'
                      : 'border-cyan-500/45 bg-slate-950/90 text-cyan-200 hover:border-cyan-300'
                  }">${isListening ? 'Press key...' : keyLabel}</button>
                </div>`;
              }).join('')}
            </div>
            <div class="text-[11px] font-mono-tabular min-h-[16px] ${this.listeningAction ? 'text-amber-300' : 'text-emerald-300'}">
              ${this.listeningAction ? 'Press any key to bind (Esc to cancel).' : this.escapeHtml(this.rebindMessage)}
            </div>
          </div>

          <div class="pt-2 border-t border-slate-800/90 flex items-center justify-between gap-2 text-[11px] text-slate-500">
            <span>Move: WASD / Arrows · Aim: Mouse</span>
          </div>
        </div>
      </div>

      <div class="pt-2 border-t border-slate-800/90 flex flex-wrap items-center justify-between gap-3">
        <button id="btn-settings-reset" type="button" class="arcade-btn-secondary min-h-[40px] px-4 py-2 rounded-md text-xs font-display font-bold text-slate-300 hover:text-white cursor-pointer">
          Reset Defaults
        </button>
        <button id="btn-settings-done-bottom" type="button" class="arcade-btn-primary min-h-[40px] px-5 py-2 rounded-md text-xs font-display font-bold tracking-wide cursor-pointer">
          Save & Close
        </button>
      </div>
    `;

    this.drawCrosshairPreview();

    document.getElementById('btn-settings-close')!.addEventListener('click', () => this.setSettingsOpen(false));
    document.getElementById('btn-settings-done-bottom')!.addEventListener('click', () => this.setSettingsOpen(false));

    const sfxSlider = document.getElementById('slider-sfx-vol') as HTMLInputElement;
    const sfxVal = document.getElementById('val-sfx-vol')!;
    sfxSlider.addEventListener('input', () => {
      const v = Number(sfxSlider.value);
      this.settings.sfxVolume = v;
      sfxVal.textContent = `${v}%`;
      this.applyAndSaveSettings();
    });
    sfxSlider.addEventListener('change', () => {
      this.audio.unlock();
      if (this.audio.sfxEnabled && this.settings.sfxVolume > 0) this.audio.playUiConfirm();
    });

    const musicSlider = document.getElementById('slider-music-vol') as HTMLInputElement;
    const musicVal = document.getElementById('val-music-vol')!;
    musicSlider.addEventListener('input', () => {
      const v = Number(musicSlider.value);
      this.settings.musicVolume = v;
      musicVal.textContent = `${v}%`;
      this.applyAndSaveSettings();
    });

    document.getElementById('btn-modal-sfx-toggle')!.addEventListener('click', () => {
      this.audio.unlock();
      const on = this.audio.toggleSfx();
      if (on) this.audio.playUiConfirm();
      this.syncAudioControls();
      this.renderSettingsModal();
    });

    document.getElementById('btn-modal-music-toggle')!.addEventListener('click', () => {
      this.audio.unlock();
      this.audio.toggleMusic();
      this.syncAudioControls();
      this.renderSettingsModal();
    });

    const shakeSlider = document.getElementById('slider-shake') as HTMLInputElement;
    const shakeVal = document.getElementById('val-shake')!;
    shakeSlider.addEventListener('input', () => {
      const v = Number(shakeSlider.value);
      this.settings.screenShake = v;
      shakeVal.textContent = v === 0 ? 'OFF' : `${v}%`;
      this.applyAndSaveSettings();
    });

    document.getElementById('btn-shake-off')!.addEventListener('click', () => {
      this.settings.screenShake = 0;
      this.applyAndSaveSettings();
      this.renderSettingsModal();
    });

    card.querySelectorAll<HTMLButtonElement>('[data-ch-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = btn.getAttribute('data-ch-style') as CrosshairStyle;
        this.settings.crosshairStyle = s;
        this.applyAndSaveSettings();
        this.renderSettingsModal();
      });
    });

    card.querySelectorAll<HTMLButtonElement>('[data-ch-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hex = btn.getAttribute('data-ch-color')!;
        this.settings.crosshairColor = hex;
        this.applyAndSaveSettings();
        this.renderSettingsModal();
      });
    });

    const colorInput = document.getElementById('input-ch-color') as HTMLInputElement;
    colorInput.addEventListener('input', () => {
      this.settings.crosshairColor = colorInput.value;
      this.applyAndSaveSettings();
      this.drawCrosshairPreview();
    });

    card.querySelectorAll<HTMLButtonElement>('[data-rebind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = btn.getAttribute('data-rebind') as ActionKey;
        this.listeningAction = this.listeningAction === action ? null : action;
        this.rebindMessage = '';
        this.input.setCaptureSuspended(true);
        this.renderSettingsModal();
      });
    });

    document.getElementById('btn-settings-reset')!.addEventListener('click', () => {
      this.settings = createDefaultSettings();
      this.listeningAction = null;
      this.rebindMessage = 'Defaults restored.';
      this.applyAndSaveSettings();
      this.renderSettingsModal();
    });
  }

  private setAboutOpen(open: boolean): void {
    this.aboutOverlayEl.classList.toggle('hidden', !open);
  }

  private setScreen(screen: 'menu' | 'room'): void {
    this.screen = screen;
    if (screen === 'menu') {
      this.audio.setMusicTrack('menu');
      this.menuEl.classList.remove('hidden');
      this.gameEl.classList.add('hidden');
      this.gameEl.classList.remove('flex');
    } else {
      this.setAboutOpen(false);
      this.menuEl.classList.add('hidden');
      this.gameEl.classList.remove('hidden');
      this.gameEl.classList.add('flex');
      this.updateTouchVisibility();
    }
  }

  private updateTouchVisibility(): void {
    if (this.input.isTouchDevice && this.screen === 'room' && !this.isPaused) {
      this.touchControlsEl.classList.remove('hidden');
    } else {
      this.touchControlsEl.classList.add('hidden');
    }
  }

  private loadRecords(): PersonalRecords {
    try {
      const raw = localStorage.getItem(RECORDS_STORAGE_KEY);
      if (!raw) return { bestWave: 0, bestKills: 0, bestAccuracy: 0 };
      const parsed = JSON.parse(raw) as Partial<PersonalRecords>;
      return {
        bestWave: Math.max(0, Math.floor(Number(parsed.bestWave) || 0)),
        bestKills: Math.max(0, Math.floor(Number(parsed.bestKills) || 0)),
        bestAccuracy: Math.max(0, Math.min(100, Math.floor(Number(parsed.bestAccuracy) || 0))),
      };
    } catch {
      return { bestWave: 0, bestKills: 0, bestAccuracy: 0 };
    }
  }

  private saveRecords(): void {
    try {
      localStorage.setItem(RECORDS_STORAGE_KEY, JSON.stringify(this.records));
    } catch {
      // Ignore storage quota or private-mode restrictions
    }
  }

  private renderPersonalRecords(): void {
    if (!this.recordsGridEl) return;
    const waveText = this.records.bestWave > 0 ? `W${this.records.bestWave}` : '—';
    const killsText = this.records.bestKills > 0 ? String(this.records.bestKills) : '—';
    const accText = this.records.bestAccuracy > 0 ? `${this.records.bestAccuracy}%` : '—';

    this.recordsGridEl.innerHTML = `
      <div class="arcade-subpanel rounded-md px-2.5 py-2 text-center">
        <div class="text-[10px] uppercase tracking-wider text-slate-400">Best Wave</div>
        <div id="rec-best-wave" class="font-display text-base sm:text-lg font-bold text-cyan-300 font-mono-tabular mt-0.5">${waveText}</div>
      </div>
      <div class="arcade-subpanel rounded-md px-2.5 py-2 text-center">
        <div class="text-[10px] uppercase tracking-wider text-slate-400">Most Kills</div>
        <div id="rec-best-kills" class="font-display text-base sm:text-lg font-bold text-amber-300 font-mono-tabular mt-0.5">${killsText}</div>
      </div>
      <div class="arcade-subpanel rounded-md px-2.5 py-2 text-center">
        <div class="text-[10px] uppercase tracking-wider text-slate-400">Accuracy</div>
        <div id="rec-best-accuracy" class="font-display text-base sm:text-lg font-bold text-emerald-300 font-mono-tabular mt-0.5">${accText}</div>
      </div>
    `;
  }

  private resetPracticeTelemetry(): void {
    this.practiceHits = [];
    this.practicePeakDps = 0;
    this.practiceTotalDamage = 0;
    this.practiceCrits = 0;
    this.practiceLastHit = null;
    this.lastHudKeys['practice_hud'] = '';
    this.lastHudKeys['practice_rack'] = '';
  }

  private updateRecordsProgress(
    snap: WorldSnapshot,
    local: PlayerState | undefined,
    matchEnded: boolean,
    isLeaving = false
  ): void {
    if (snap.mode === 'practice') return;
    if (snap.phase === 'lobby' || (snap.phase === 'playing' && this.recordedMatchEnd)) {
      this.recordedMatchEnd = false;
      this.matchRecordBroken = { wave: false, kills: false, accuracy: false };
    }
    if (snap.phase === 'lobby') return;

    let dirty = false;
    if (snap.mode === 'survival' && snap.wave > this.records.bestWave) {
      this.records.bestWave = snap.wave;
      this.matchRecordBroken.wave = true;
      dirty = true;
    }
    if (local && local.kills > this.records.bestKills) {
      this.records.bestKills = local.kills;
      this.matchRecordBroken.kills = true;
      dirty = true;
    }

    if (local && (matchEnded || isLeaving)) {
      const eligible = matchEnded ? local.shotsFired > 0 : local.shotsFired >= 5;
      if (eligible) {
        const acc = Math.min(100, Math.round((local.shotsHit / local.shotsFired) * 100));
        if (acc > this.records.bestAccuracy) {
          this.records.bestAccuracy = acc;
          this.matchRecordBroken.accuracy = true;
          dirty = true;
        }
      }
      if (matchEnded) {
        this.recordedMatchEnd = true;
      }
    }

    if (dirty) {
      this.saveRecords();
      this.renderPersonalRecords();
    }
  }

  private renderMapPreview(): void {
    const map = MAPS[this.selectedMap];
    const wallsSvg = map.walls
      .map((w) => {
        const fill = w.kind === 'crate' ? '#1e293b' : w.kind === 'pillar' ? '#17253b' : '#0f172a';
        const stroke = w.kind === 'crate' ? '#f59e0b' : map.themeColor;
        const opacity = w.kind === 'crate' ? '0.65' : '0.75';
        return `<rect x="${w.x}" y="${w.y}" width="${w.w}" height="${w.h}" fill="${fill}" stroke="${stroke}" stroke-opacity="${opacity}" stroke-width="6" />`;
      })
      .join('');
    const hazardsSvg = map.hazards
      .map(
        (h) =>
          `<line x1="${h.x1 + h.w / 2}" y1="${h.y1 + h.h / 2}" x2="${h.x2 + h.w / 2}" y2="${h.y2 + h.h / 2}" stroke="#fb7185" stroke-width="8" stroke-dasharray="14 10" stroke-opacity="0.7" />`
      )
      .join('');

    this.mapPreviewEl.innerHTML = `
      <div class="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
        <svg viewBox="0 0 ${map.width} ${map.height}" class="w-full sm:w-44 h-28 rounded border border-slate-800 bg-[#05080f] shrink-0" aria-label="${this.escapeHtml(map.name)} tactical layout">
          <rect x="0" y="0" width="${map.width}" height="${map.height}" fill="#05080f" />
          <g stroke="${map.themeColor}" stroke-opacity="0.12" stroke-width="3">
            <line x1="320" y1="0" x2="320" y2="800" />
            <line x1="640" y1="0" x2="640" y2="800" />
            <line x1="960" y1="0" x2="960" y2="800" />
            <line x1="0" y1="200" x2="1280" y2="200" />
            <line x1="0" y1="400" x2="1280" y2="400" />
            <line x1="0" y1="600" x2="1280" y2="600" />
          </g>
          ${hazardsSvg}
          ${wallsSvg}
          <circle cx="${map.flags.alpha.x}" cy="${map.flags.alpha.y}" r="18" fill="#22d3ee" fill-opacity="0.85" />
          <circle cx="${map.flags.bravo.x}" cy="${map.flags.bravo.y}" r="18" fill="#fb7185" fill-opacity="0.85" />
        </svg>
        <div class="min-w-0 flex-1 space-y-1.5">
          <div class="flex items-center gap-2">
            <span class="w-2.5 h-2.5 rounded-xs shrink-0" style="background:${map.themeColor}"></span>
            <span class="font-display font-bold text-sm text-white truncate">${this.escapeHtml(map.name)}</span>
          </div>
          <p class="text-xs text-slate-400 leading-relaxed">${this.escapeHtml(map.subtitle)}</p>
          <div class="text-[11px] font-mono-tabular text-slate-400 pt-0.5">
            ${map.pickups.length} Pickups · ${map.barrels.length} Barrels · ${map.hazards.length} Hazards
          </div>
        </div>
      </div>
    `;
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
      this.roomsListEl.innerHTML = `<div class="arcade-subpanel rounded-md p-3 text-slate-400">No active public rooms. Create one or play Offline Bots.</div>`;
      return;
    }

    this.roomsListEl.innerHTML = this.rooms
      .map(
        (r) => `
      <div class="arcade-subpanel flex items-center justify-between gap-2 p-2.5 rounded-md">
        <div class="min-w-0">
          <div class="text-white font-medium truncate">${this.escapeHtml(r.name)}</div>
          <div class="text-[11px] text-slate-400 font-mono-tabular">${r.code} · ${r.mode.toUpperCase()} · ${r.playerCount}/${r.maxPlayers} (+${r.botCount} bots)</div>
        </div>
        <button data-join-code="${r.code}" class="join-room-btn arcade-btn-secondary min-h-[38px] px-3.5 py-1.5 rounded-md text-xs font-display font-bold text-cyan-300 cursor-pointer shrink-0">Join</button>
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
      this.renderer.ingestEvents(snapshot.events, this.localPlayerId, snapshot.players);
      this.playEventSounds(snapshot);
      if (snapshot.mode === 'practice') {
        const nowSec = performance.now() / 1000;
        for (const ev of snapshot.events) {
          if (ev.type === 'hit' && ev.attackerId === this.localPlayerId && ev.targetId !== this.localPlayerId) {
            this.practiceHits.push({ time: nowSec, damage: ev.damage, crit: Boolean(ev.crit) });
            this.practiceTotalDamage += ev.damage;
            if (ev.crit) this.practiceCrits += 1;
            this.practiceLastHit = { damage: ev.damage, crit: Boolean(ev.crit) };
          }
        }
      }
    }

    // Server Reconciliation for local player
    const authLocal = snapshot.players.find((p) => p.id === this.localPlayerId);
    this.updateRecordsProgress(
      snapshot,
      authLocal,
      snapshot.phase === 'ended' && !this.recordedMatchEnd
    );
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
      stepPlayerDash(reconciled, item.input, TICK_DT);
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
          this.audio.playHit(
            ev.shieldHit,
            Boolean(ev.shieldBreak),
            Boolean(ev.killed),
            Boolean(ev.crit)
          );
        }
      } else if (ev.type === 'death') {
        const victim = snapshot.players.find((p) => p.id === ev.victimId);
        const isBoss = victim?.botRole === 'boss';
        if (!local) {
          this.audio.playDeath(isBoss, 0.14);
        } else {
          const d = Math.hypot(ev.x - local.x, ev.y - local.y);
          if (d < 360 || ev.killerId === this.localPlayerId || ev.victimId === this.localPlayerId) {
            const vol =
              ev.victimId === this.localPlayerId || ev.killerId === this.localPlayerId
                ? 0.22
                : Math.max(0.05, 0.18 * (1 - d / 360));
            this.audio.playDeath(isBoss, vol);
          }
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
      } else if (ev.type === 'boss_enrage') {
        this.audio.playBossEnrage();
      } else if (ev.type === 'boss_slam') {
        this.audio.playBossSlam();
      } else if (ev.type === 'killstreak' && ev.playerId === this.localPlayerId) {
        this.audio.playKillstreak(ev.tier);
      } else if (ev.type === 'dash') {
        if (!local || ev.playerId === this.localPlayerId) {
          this.audio.playDash(0.18);
        } else {
          const d = Math.hypot(ev.x - local.x, ev.y - local.y);
          if (d < 340) {
            this.audio.playDash(Math.max(0.04, 0.14 * (1 - d / 340)));
          }
        }
      } else if (ev.type === 'upgrade_picked' && ev.playerId === this.localPlayerId) {
        this.audio.playUpgradePick();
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
    if (local && !this.isPaused) {
      const screenX = local.x - this.renderer.camX;
      const screenY = local.y - this.renderer.camY;
      this.input.updateAimFromCamera(screenX, screenY);
    }

    const upgradeBlocking = Boolean(this.latestSnapshot.upgradeChoiceActive);
    const frame = this.isPaused || upgradeBlocking
      ? this.input.sampleIdleFrame(this.clientTick)
      : this.input.sampleFrame(this.clientTick);
    this.activeTransport?.sendInput(frame);

    // Client-side prediction for local player
    if (
      !this.isOfflineMode &&
      !this.isPaused &&
      !upgradeBlocking &&
      this.predictedLocal &&
      this.predictedLocal.alive
    ) {
      const map = MAPS[this.latestSnapshot.mapId];
      const grid = this.getMapGrid(this.latestSnapshot.mapId);
      this.predictedLocal.aimAngle = frame.aimAngle;
      stepPlayerDash(this.predictedLocal, frame, TICK_DT);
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
      snap.phase === 'playing' &&
      !this.isPaused &&
      !snap.upgradeChoiceActive &&
      !this.input.scoreboardHeld &&
      !this.touchScoreboardToggle &&
      !this.input.isTouchDevice;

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
      const dashBtn = document.getElementById('tbtn-dash');
      const localP = players.find((p) => p.id === this.localPlayerId);
      if (dashBtn && localP) {
        const maxDashCd = DASH_COOLDOWN * (localP.upgrades?.dashCooldownMult ?? 1);
        const cd = localP.dashCooldown;
        const pct = cd <= 0 ? 100 : Math.max(0, Math.min(100, Math.round((1 - cd / maxDashCd) * 100)));
        dashBtn.textContent = cd <= 0 ? 'DASH' : `${cd.toFixed(1)}s`;
        dashBtn.classList.toggle('border-cyan-400', cd <= 0);
        dashBtn.classList.toggle('text-cyan-200', cd <= 0);
        dashBtn.classList.toggle('border-slate-700', cd > 0);
        dashBtn.classList.toggle('text-slate-400', cd > 0);
        dashBtn.style.background =
          cd <= 0
            ? 'rgba(15, 23, 42, 0.92)'
            : `linear-gradient(to top, rgba(34, 211, 238, 0.28) ${pct}%, rgba(15, 23, 42, 0.9) ${pct}%)`;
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

    // Top Scoreboard & Match Clock
    const mins = Math.floor(snap.timeLeft / 60);
    const secs = String(snap.timeLeft % 60).padStart(2, '0');
    let topHtml = '';

    if (snap.mode === 'practice') {
      const dummyCount = players.filter((p) => p.botRole === 'dummy' && p.alive).length;
      topHtml = `
        <div class="flex items-center gap-2 sm:gap-3">
          <span class="px-1.5 py-0.5 rounded bg-teal-500/20 border border-teal-400/50 font-display text-xs sm:text-sm font-bold text-teal-200 tracking-wide">PRACTICE</span>
          <span class="text-slate-600">|</span>
          <span class="text-[10px] sm:text-xs font-bold text-emerald-300 tracking-wide">INSTANT RELOAD</span>
          <span class="text-slate-600">|</span>
          <div class="text-left leading-tight">
            <div class="text-[9px] uppercase tracking-wider text-slate-400">Targets</div>
            <div class="font-display text-xs sm:text-sm font-bold text-amber-300">${dummyCount} / 4</div>
          </div>
        </div>`;
    } else if (snap.mode === 'survival') {
      topHtml = `
        <div class="flex items-center gap-2">
          <span class="px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-400/40 font-display text-xs sm:text-sm font-bold text-cyan-300 tracking-wide">WAVE ${snap.wave}</span>
          <span class="text-slate-600">|</span>
          <div class="text-left leading-tight">
            <div class="text-[9px] uppercase tracking-wider text-slate-400">Hostiles</div>
            <div class="font-display text-xs sm:text-sm font-bold text-rose-400">${snap.waveEnemiesRemaining}</div>
          </div>
          <span class="text-slate-600">|</span>
          <div class="text-left leading-tight">
            <div class="text-[9px] uppercase tracking-wider text-slate-400">Score</div>
            <div class="font-display text-xs sm:text-sm font-bold text-amber-300">${local?.score ?? 0}</div>
          </div>
        </div>`;
    } else if (snap.mode === 'ffa') {
      const ffaSorted = [...players]
        .filter((p) => !p.botRole)
        .sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
      const rankIdx = local ? ffaSorted.findIndex((p) => p.id === local.id) : -1;
      const rank = rankIdx >= 0 ? `#${rankIdx + 1}` : '—';
      const leaderKills = ffaSorted[0]?.kills ?? 0;
      topHtml = `
        <div class="flex items-center gap-2.5 sm:gap-3.5">
          <span class="px-1.5 py-0.5 rounded ${rankIdx === 0 ? 'bg-amber-400/20 border-amber-400/50 text-amber-300' : 'bg-cyan-500/15 border-cyan-400/40 text-cyan-300'} border font-display text-xs font-bold">${rank}</span>
          <div class="leading-tight">
            <span class="font-display text-base sm:text-lg font-bold text-cyan-300">${local?.kills ?? 0}</span>
            <span class="text-[11px] text-slate-400"> / ${snap.scoreLimit}</span>
          </div>
          <span class="text-slate-600">|</span>
          <span class="font-display text-xs sm:text-sm font-bold ${snap.timeLeft <= 30 ? 'text-rose-400' : 'text-white'}">${mins}:${secs}</span>
          <span class="hidden sm:inline text-[10px] text-slate-400">LEAD ${leaderKills}</span>
        </div>`;
    } else {
      const goalLabel = snap.mode === 'ctf' ? `CAP ${snap.scoreLimit}` : `TO ${snap.scoreLimit}`;
      topHtml = `
        <div class="flex items-center gap-2.5 sm:gap-4">
          <div class="flex items-center gap-1.5">
            <span class="hidden sm:inline text-[10px] font-bold tracking-wider text-cyan-400/80">ALPHA</span>
            <span class="font-display text-base sm:text-xl font-bold text-cyan-300 leading-none">${snap.teamScores.alpha}</span>
          </div>
          <div class="flex flex-col items-center leading-tight px-1">
            <span class="font-display text-xs sm:text-sm font-bold ${snap.timeLeft <= 30 ? 'text-rose-400' : 'text-white'}">${mins}:${secs}</span>
            <span class="text-[9px] text-slate-400 tracking-wider">${goalLabel}</span>
          </div>
          <div class="flex items-center gap-1.5">
            <span class="font-display text-base sm:text-xl font-bold text-rose-400 leading-none">${snap.teamScores.bravo}</span>
            <span class="hidden sm:inline text-[10px] font-bold tracking-wider text-rose-400/80">BRAVO</span>
          </div>
        </div>`;
    }

    this.setCachedHtml('top', this.hudTopEl, topHtml);

    const metaEl = document.getElementById('hud-meta');
    if (metaEl) {
      const pingText = this.isOfflineMode ? 'OFFLINE' : `${this.currentPing}ms`;
      const pingColor = this.isOfflineMode
        ? 'text-slate-300'
        : this.currentPing < 80
        ? 'text-emerald-400'
        : this.currentPing < 150
        ? 'text-amber-300'
        : 'text-rose-400';
      this.setCachedHtml(
        'meta',
        metaEl,
        `<span class="text-slate-300">${map.name}</span><span class="text-slate-600">·</span><span>${snap.roomCode}</span><span class="text-slate-600">·</span><span class="${pingColor}">${pingText}</span>`
      );
    }

    // Boss bar (epic mini-boss bar with variant styling, phase badge, 50% threshold notch & ghost damage trail)
    const boss = players.find((p) => p.botRole === 'boss' && p.alive);
    if (boss) {
      this.bossBarEl.classList.remove('hidden');
      const hpPct = Math.max(0, Math.min(100, Math.round((boss.hp / Math.max(1, boss.maxHp)) * 100)));
      const shPct = boss.maxShield > 0 ? Math.max(0, Math.min(100, Math.round((boss.shield / boss.maxShield) * 100))) : 0;

      if (this.lastBossId !== boss.id) {
        this.lastBossId = boss.id;
        this.bossGhostHp = hpPct;
      } else if (hpPct < this.bossGhostHp) {
        this.bossGhostHp = Math.max(hpPct, this.bossGhostHp - this.lastRenderDt * 32);
      } else {
        this.bossGhostHp = hpPct;
      }
      const ghostPct = Math.round(this.bossGhostHp);
      const variant = boss.bossVariant ?? 'juggernaut';
      const enraged = Boolean(boss.bossEnraged);

      const borderClass = enraged
        ? 'border-amber-400/90 shadow-[0_0_18px_rgba(245,158,11,0.35)]'
        : variant === 'tempest'
        ? 'border-violet-400/75 shadow-[0_0_14px_rgba(167,139,250,0.25)]'
        : variant === 'pyro'
        ? 'border-orange-400/75 shadow-[0_0_14px_rgba(249,115,22,0.25)]'
        : 'border-rose-500/75 shadow-[0_0_14px_rgba(244,63,94,0.25)]';
      this.bossBarEl.className = `pointer-events-none z-10 absolute top-14 sm:top-16 left-1/2 -translate-x-1/2 w-[268px] sm:w-[340px] px-3 py-2 rounded-md hud-panel border ${borderClass}`;

      const hpBarColor = enraged
        ? 'bg-gradient-to-r from-red-600 via-orange-500 to-amber-400'
        : variant === 'tempest'
        ? 'bg-gradient-to-r from-violet-600 to-fuchsia-400'
        : variant === 'pyro'
        ? 'bg-gradient-to-r from-orange-600 to-amber-400'
        : 'bg-gradient-to-r from-rose-700 to-rose-400';

      const titleColor =
        variant === 'tempest'
          ? 'text-violet-300'
          : variant === 'pyro'
          ? 'text-orange-300'
          : 'text-amber-300';

      const phaseLabel =
        boss.bossPhase === 'charge_windup' || boss.bossPhase === 'charging'
          ? 'CHARGE'
          : boss.bossPhase === 'slam_windup'
          ? 'SHOCKWAVE'
          : boss.bossPhase === 'volley_windup'
          ? 'RAIL VOLLEY'
          : boss.bossPhase === 'spiral'
          ? 'SPIRAL'
          : boss.bossPhase === 'mortar_windup'
          ? 'MORTAR'
          : boss.bossPhase === 'cone_windup' || boss.bossPhase === 'cone_fire'
          ? 'FLAME CONE'
          : boss.bossPhase === 'barrage_windup'
          ? 'NOVA'
          : enraged
          ? 'PHASE 2'
          : 'PHASE 1';

      this.setCachedHtml(
        'boss',
        this.bossBarEl,
        `<div class="flex justify-between items-center gap-2 text-[10px] font-mono-tabular mb-1">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="font-display font-bold tracking-wide ${titleColor} truncate">★ ${this.escapeHtml(boss.name)}</span>
            <span class="px-1 py-0.2 rounded text-[8px] font-bold tracking-wider ${enraged ? 'bg-amber-500/25 text-amber-200 border border-amber-400/60' : 'bg-slate-800 text-slate-300 border border-slate-600/60'}">${enraged ? 'ENRAGED · ' : ''}${phaseLabel}</span>
          </div>
          <span class="text-slate-300 shrink-0"><span class="text-cyan-300">${Math.ceil(boss.shield)}</span> / <span class="text-rose-300">${Math.ceil(boss.hp)}</span></span>
        </div>
        <div class="w-full h-1.5 bg-slate-900/90 rounded-sm overflow-hidden mb-1">
          <div class="h-full bg-cyan-400 transition-[width] duration-75" style="width:${shPct}%"></div>
        </div>
        <div class="relative w-full h-2.5 bg-slate-900/90 rounded-sm overflow-hidden hud-bar-ticks">
          <div class="absolute inset-y-0 left-0 bg-amber-200/70 transition-[width] duration-150" style="width:${ghostPct}%"></div>
          <div class="absolute inset-y-0 left-0 ${hpBarColor} transition-[width] duration-75" style="width:${hpPct}%"></div>
          <div class="absolute inset-y-0 left-1/2 w-[1.5px] bg-slate-100/80" title="Phase 2 threshold"></div>
        </div>`
      );
    } else {
      this.lastBossId = null;
      this.bossBarEl.classList.add('hidden');
    }

    // Practice Range Live DPS Telemetry & Quick Weapon Rack
    if (snap.mode === 'practice' && snap.phase === 'playing' && !this.isPaused) {
      const nowSec = performance.now() / 1000;
      const windowSec = 3.0;
      this.practiceHits = this.practiceHits.filter((h) => nowSec - h.time <= windowSec);
      const recentDamage = this.practiceHits.reduce((sum, h) => sum + h.damage, 0);
      const liveDps = recentDamage > 0 ? Math.round(recentDamage / windowSec) : 0;
      if (liveDps > this.practicePeakDps) {
        this.practicePeakDps = liveDps;
      }
      const acc =
        local && local.shotsFired > 0
          ? Math.min(100, Math.round((local.shotsHit / local.shotsFired) * 100))
          : 0;
      const lastHitHtml = this.practiceLastHit
        ? this.practiceLastHit.crit
          ? `<span class="text-yellow-300 font-bold">CRIT ${this.practiceLastHit.damage}!</span>`
          : `<span class="text-white">${this.practiceLastHit.damage}</span>`
        : '<span class="text-slate-500">—</span>';

      this.practiceHudEl.classList.remove('hidden');
      const pHudHtml = `
        <div class="flex items-center gap-3 sm:gap-4 whitespace-nowrap text-[10px] sm:text-[11px]">
          <div class="flex items-baseline gap-1.5">
            <span class="text-[9px] uppercase tracking-wider text-teal-300 font-bold">DPS</span>
            <span class="font-display text-lg sm:text-xl font-bold leading-none ${liveDps > 0 ? 'text-cyan-300' : 'text-slate-500'}">${liveDps}</span>
          </div>
          <span class="text-slate-700">|</span>
          <div><span class="text-slate-400">PEAK</span> <span class="text-amber-300 font-bold">${this.practicePeakDps}</span></div>
          <div><span class="text-slate-400">LAST</span> ${lastHitHtml}</div>
          <div class="hidden sm:block"><span class="text-slate-400">DMG</span> <span class="text-white">${this.practiceTotalDamage}</span></div>
          <div class="hidden sm:block"><span class="text-slate-400">CRIT</span> <span class="text-yellow-300">${this.practiceCrits}</span></div>
          <div><span class="text-slate-400">ACC</span> <span class="text-emerald-300 font-bold">${acc}%</span></div>
          <button id="btn-practice-reset" type="button" class="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 hover:border-teal-300 text-[9px] uppercase tracking-wider text-slate-300 hover:text-teal-200 cursor-pointer">Reset</button>
        </div>`;
      if (this.setCachedHtml('practice_hud', this.practiceHudEl, pHudHtml)) {
        document.getElementById('btn-practice-reset')?.addEventListener('click', () => {
          this.resetPracticeTelemetry();
          this.localClient.resetPracticeStats();
          this.audio.playUiConfirm();
        });
      }

      const activeId = local?.weapons[local.activeSlot]?.id;
      this.practiceRackEl.classList.remove('hidden');
      const rackHtml = WEAPON_ORDER.map((wid) => {
        const cfg = WEAPONS[wid];
        const selected = wid === activeId;
        return `<button data-pw="${wid}" type="button" class="pw-btn px-2 py-1 rounded text-[10px] font-bold cursor-pointer transition-colors whitespace-nowrap ${
          selected
            ? 'bg-slate-800 text-white border border-teal-300'
            : 'bg-slate-950/70 text-slate-300 border border-slate-800 hover:border-slate-600'
        }" style="${selected ? `border-color:${cfg.color};color:${cfg.color}` : ''}">${cfg.shortName}</button>`;
      }).join('');
      if (this.setCachedHtml('practice_rack', this.practiceRackEl, rackHtml)) {
        this.practiceRackEl.querySelectorAll('.pw-btn').forEach((btn) => {
          btn.addEventListener('click', () => {
            const wid = (btn as HTMLElement).dataset.pw as WeaponId;
            if (!wid) return;
            this.audio.unlock();
            this.localClient.selectPracticeWeapon(wid);
            this.audio.playPickup();
          });
        });
      }
    } else {
      this.practiceHudEl.classList.add('hidden');
      this.practiceRackEl.classList.add('hidden');
    }

    // Bottom-Left Vitals (Shield, Health, Frags, Score)
    if (local) {
      const shVal = Math.ceil(local.shield);
      const hpVal = Math.ceil(local.hp);
      const shPct = Math.min(100, Math.round((local.shield / Math.max(1, local.maxShield)) * 100));
      const isOver = local.shield > local.maxShield;
      const overPct = isOver ? Math.min(100, Math.round(((local.shield - local.maxShield) / 75) * 100)) : 0;
      const hpPct = Math.max(0, Math.min(100, Math.round((local.hp / local.maxHp) * 100)));
      const lowHp = local.alive && local.hp <= 35;
      const recharging = local.alive && local.lastDamagedTimer >= 3.0 && local.shield < local.maxShield;

      this.hudVitalsEl.classList.toggle('border-rose-500/80', lowHp);
      this.hudVitalsEl.classList.toggle('border-slate-700/80', !lowHp);

      const shieldBadge = isOver
        ? '<span class="text-[9px] px-1 rounded bg-amber-400/20 text-amber-300 font-bold">OVER</span>'
        : recharging
        ? '<span class="text-[9px] px-1 rounded bg-cyan-400/20 text-cyan-300 font-bold">RECHARGING</span>'
        : shVal === 0
        ? '<span class="text-[9px] px-1 rounded bg-rose-500/20 text-rose-300 font-bold">DEPLETED</span>'
        : '';

      const maxFrags = local.upgrades?.maxGrenades ?? 2;
      const fragPips = Array.from({ length: maxFrags }, (_, i) =>
        i < local.grenades
          ? '<span class="inline-block w-2 h-2.5 rounded-[2px] bg-amber-400 border border-amber-200/80"></span>'
          : '<span class="inline-block w-2 h-2.5 rounded-[2px] bg-slate-800 border border-slate-700"></span>'
      ).join('');
      const maxDashCd = DASH_COOLDOWN * (local.upgrades?.dashCooldownMult ?? 1);
      const upgCount = local.upgrades?.picks ?? 0;

      this.setCachedHtml(
        'vitals',
        this.hudVitalsEl,
        `<div>
          <div class="flex items-baseline justify-between gap-2 mb-0.5">
            <div class="flex items-baseline gap-1.5">
              <span class="text-[10px] font-mono-tabular uppercase tracking-wider text-cyan-400/80">SHD</span>
              <span class="font-display text-base sm:text-lg font-bold leading-none ${isOver ? 'text-amber-300' : shVal === 0 ? 'text-slate-500' : 'text-cyan-300'}">${shVal}</span>
              ${shieldBadge}
            </div>
            <div class="flex items-center gap-1" title="Frag Grenades">
              <span class="text-[9px] font-mono-tabular text-amber-300/80 mr-0.5">FRAG</span>
              ${fragPips}
            </div>
          </div>
          <div class="w-full h-2.5 bg-slate-900 rounded-sm overflow-hidden relative border border-slate-800 hud-bar-ticks">
            <div class="h-full bg-cyan-400 transition-[width] duration-75" style="width:${shPct}%"></div>
            ${overPct > 0 ? `<div class="absolute inset-y-0 left-0 bg-amber-300/90" style="width:${overPct}%"></div>` : ''}
          </div>
        </div>
        <div>
          <div class="flex items-baseline justify-between gap-2 mb-0.5">
            <div class="flex items-baseline gap-1.5">
              <span class="text-[10px] font-mono-tabular uppercase tracking-wider text-rose-400/80">HP</span>
              <span class="font-display text-base sm:text-lg font-bold leading-none ${lowHp ? 'text-rose-400 animate-pulse' : 'text-white'}">${hpVal}</span>
              ${upgCount > 0 ? `<span class="text-[9px] px-1 rounded bg-emerald-400/20 text-emerald-300 font-bold">UPG ${upgCount}</span>` : ''}
            </div>
            ${
              local.doubleDamageTimer > 0 || local.speedBoostTimer > 0
                ? `<div class="flex items-center gap-1.5 text-[10px] font-mono-tabular font-bold">
                    ${local.doubleDamageTimer > 0 ? `<span class="text-pink-400">2X ${local.doubleDamageTimer.toFixed(1)}s</span>` : ''}
                    ${local.speedBoostTimer > 0 ? `<span class="text-amber-300">SPD ${local.speedBoostTimer.toFixed(1)}s</span>` : ''}
                  </div>`
                : `<span class="text-[10px] font-mono-tabular text-slate-400">K <span class="text-white">${local.kills}</span> · D <span class="text-slate-300">${local.deaths}</span> · <span class="text-amber-300">${local.score}</span></span>`
            }
          </div>
          <div class="w-full h-2.5 bg-slate-900 rounded-sm overflow-hidden border border-slate-800 hud-bar-ticks">
            <div class="h-full ${lowHp ? 'bg-rose-400' : 'bg-rose-500'} transition-[width] duration-75" style="width:${hpPct}%"></div>
          </div>
        </div>
        <div>
          <div class="flex items-center justify-between text-[10px] font-mono-tabular mb-0.5">
            <span class="${local.dashCooldown <= 0 ? 'text-cyan-300 font-bold' : 'text-slate-400'}">${
              local.dashCooldown <= 0 ? 'DASH READY' : `DASH ${local.dashCooldown.toFixed(1)}s`
            }</span>
            <span class="text-slate-500">${formatKeyCode(this.settings.keyBindings.dash)}</span>
          </div>
          <div class="w-full h-1.5 bg-slate-900 rounded-sm overflow-hidden border border-slate-800">
            <div class="h-full ${local.dashCooldown <= 0 ? 'bg-cyan-400' : 'bg-amber-400/80'} transition-[width] duration-75" style="width:${
              local.dashCooldown <= 0 ? 100 : Math.max(0, Math.min(100, Math.round((1 - local.dashCooldown / maxDashCd) * 100)))
            }%"></div>
          </div>
        </div>`
      );

      // Bottom-Right Active Weapon & Ammo Readout
      const active = local.weapons[local.activeSlot];
      const alt = local.weapons[local.activeSlot === 0 ? 1 : 0];
      const activeCfg = WEAPONS[active.id];
      const altCfg = WEAPONS[alt.id];
      this.hudWeaponsEl.style.borderRightColor = activeCfg.color;

      const isReloading = local.reloadTimer > 0;
      const totalReloadTime = activeCfg.reloadTime * (local.upgrades?.reloadMult ?? 1);
      const reloadPct = isReloading
        ? Math.max(0, Math.min(100, Math.round((1 - local.reloadTimer / totalReloadTime) * 100)))
        : 0;
      const magPct = Math.round((active.mag / Math.max(1, activeCfg.magSize)) * 100);
      const lowMag = active.mag > 0 && active.mag <= Math.ceil(activeCfg.magSize * 0.25);

      const ammoBarHtml = isReloading
        ? `<div class="w-full h-1.5 bg-slate-900 rounded-sm overflow-hidden border border-slate-800 my-1">
             <div class="h-full bg-amber-400 transition-[width] duration-75" style="width:${reloadPct}%"></div>
           </div>`
        : activeCfg.magSize <= 12
        ? `<div class="flex justify-end gap-0.5 my-1">
             ${Array.from({ length: activeCfg.magSize }, (_, i) => {
               const filled = i < active.mag;
               return `<span class="h-1.5 flex-1 max-w-[10px] rounded-[1px]" style="background:${filled ? activeCfg.color : '#1e293b'}"></span>`;
             }).join('')}
           </div>`
        : `<div class="w-full h-1.5 bg-slate-900 rounded-sm overflow-hidden border border-slate-800 my-1">
             <div class="h-full transition-[width] duration-75" style="width:${magPct}%;background:${active.mag === 0 ? '#f43f5e' : lowMag ? '#fbbf24' : activeCfg.color}"></div>
           </div>`;

      this.setCachedHtml(
        'weapons',
        this.hudWeaponsEl,
        `<div class="flex items-center justify-end gap-1.5">
          <span class="font-display font-bold text-xs sm:text-sm tracking-wide text-white">${activeCfg.name}</span>
          <span class="w-2 h-2 rounded-xs shrink-0" style="background:${activeCfg.color}"></span>
        </div>
        <div class="flex items-baseline justify-end gap-1.5 mt-0.5">
          ${
            isReloading
              ? `<span class="font-display text-sm sm:text-base font-bold tracking-wider text-amber-300">RELOADING</span>
                 <span class="text-xs font-mono-tabular text-slate-400">${local.reloadTimer.toFixed(1)}s</span>`
              : `<span class="font-display text-xl sm:text-2xl font-bold leading-none font-mono-tabular ${active.mag === 0 ? 'text-rose-400' : lowMag ? 'text-amber-300' : 'text-white'}">${active.mag}</span>
                 <span class="text-xs font-mono-tabular text-slate-400">/ ${snap.mode === 'practice' ? '∞' : active.reserve}</span>`
          }
        </div>
        ${ammoBarHtml}
        <div class="flex items-center justify-end gap-1.5 text-[10px] sm:text-[11px] text-slate-400 font-mono-tabular">
          <span class="px-1 rounded bg-slate-800/90 text-slate-300">Q</span>
          <span>${altCfg.shortName}</span>
          <span class="text-slate-300">${alt.mag}/${alt.reserve}</span>
          <span class="w-1.5 h-1.5 rounded-full" style="background:${altCfg.color}"></span>
        </div>`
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

    // Kill feed (highlight kills/deaths involving local player)
    const localName = local?.name;
    this.setCachedHtml(
      'killfeed',
      this.killFeedEl,
      snap.killFeed
        .slice(0, 4)
        .map((k) => {
          const involvesLocal =
            localName && (k.killerName === localName || k.victimName === localName);
          return `
        <div class="px-2 py-0.5 rounded hud-panel border ${involvesLocal ? 'border-cyan-400/50' : 'border-slate-800'} text-slate-300">
          <span class="${k.killerTeam === 2 ? 'text-rose-400' : 'text-cyan-300'} font-medium">${this.escapeHtml(k.killerName)}</span>
          <span class="text-slate-500 mx-1">[${k.weapon}]</span>
          <span class="${k.victimTeam === 2 ? 'text-rose-400' : 'text-cyan-300'} font-medium">${this.escapeHtml(k.victimName)}</span>
        </div>`;
        })
        .join('')
    );

    this.audio.setMusicTrack(snap.phase === 'playing' ? 'combat' : 'menu');

    // Pause overlay (only active during playing phase)
    if (snap.phase !== 'playing' && this.isPaused) {
      this.setPaused(false);
    }

    if (this.isPaused && snap.phase === 'playing') {
      this.pauseOverlayEl.classList.remove('hidden');
      const card = document.getElementById('pause-card')!;
      const pingText = this.isOfflineMode ? 'Offline Bots' : `${this.currentPing}ms`;
      const pauseHtml = `
        <div class="flex items-start justify-between gap-3 border-b border-slate-800/90 pb-3">
          <div>
            <div class="text-[11px] font-mono-tabular text-cyan-300/80 uppercase tracking-wider">Tactical Pause</div>
            <h2 class="font-display text-2xl font-bold text-white tracking-wide mt-0.5">MATCH PAUSED</h2>
            <div class="text-xs text-slate-400 mt-1">${MODE_LABELS[snap.mode].label} · ${map.name} · ${snap.roomCode}</div>
          </div>
          <span class="text-xs font-mono-tabular text-slate-400 pt-1">${pingText}</span>
        </div>

        <div class="space-y-2.5">
          <button id="btn-resume-match" class="arcade-btn-primary w-full min-h-[46px] px-4 py-2.5 rounded-md font-display font-bold text-sm tracking-wide cursor-pointer flex items-center justify-center gap-2">
            <span>Resume Match</span>
            <span class="hidden sm:inline text-xs font-mono-tabular opacity-75">(Esc)</span>
          </button>

          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <button id="btn-pause-sfx" class="arcade-btn-secondary min-h-[44px] px-2 py-2 rounded-md text-xs font-display font-bold cursor-pointer whitespace-nowrap ${this.audio.sfxEnabled ? 'border-cyan-400/50 text-cyan-200' : 'text-slate-400'}">
              ${this.audio.sfxEnabled ? 'SFX: On' : 'SFX: Off'}
            </button>
            <button id="btn-pause-music" class="arcade-btn-secondary min-h-[44px] px-2 py-2 rounded-md text-xs font-display font-bold cursor-pointer whitespace-nowrap ${this.audio.musicEnabled ? 'border-cyan-400/50 text-cyan-200' : 'text-slate-400'}">
              ${this.audio.musicEnabled ? 'Synth: On' : 'Synth: Off'}
            </button>
            <button id="btn-pause-settings" class="arcade-btn-secondary min-h-[44px] px-2 py-2 rounded-md text-xs font-display font-bold text-cyan-200 border-cyan-400/40 cursor-pointer whitespace-nowrap">
              Settings
            </button>
            <button id="btn-pause-scores" class="arcade-btn-secondary min-h-[44px] px-2 py-2 rounded-md text-xs font-display font-bold cursor-pointer whitespace-nowrap">
              Scores
            </button>
          </div>
        </div>

        <div class="arcade-subpanel rounded-md p-3 space-y-2">
          <div class="text-xs font-display font-bold text-slate-200">Quick Controls</div>
          <div class="grid grid-cols-2 gap-y-1.5 gap-x-3 text-[11px] text-slate-300">
            <div><span class="font-mono-tabular text-cyan-300">WASD</span> Move</div>
            <div><span class="font-mono-tabular text-cyan-300">${formatKeyCode(this.settings.keyBindings.dash)}</span> Dash</div>
            <div><span class="font-mono-tabular text-cyan-300">LMB</span> Aim & Fire</div>
            <div><span class="font-mono-tabular text-cyan-300">${formatKeyCode(this.settings.keyBindings.swap)} / Wheel</span> Swap</div>
            <div><span class="font-mono-tabular text-cyan-300">${formatKeyCode(this.settings.keyBindings.reload)}</span> Reload</div>
            <div><span class="font-mono-tabular text-cyan-300">${formatKeyCode(this.settings.keyBindings.grenade)}</span> Frag Grenade</div>
            <div><span class="font-mono-tabular text-cyan-300">${formatKeyCode(this.settings.keyBindings.melee)} / RMB</span> Melee</div>
            <div><span class="font-mono-tabular text-cyan-300">${formatKeyCode(this.settings.keyBindings.interact)}</span> Interact</div>
          </div>
        </div>

        <div class="pt-1 border-t border-slate-800/90 flex items-center justify-between gap-3">
          <span class="text-[11px] text-slate-500">${this.isOfflineMode ? 'Local match stays live behind menu' : 'Online match stays live in background'}</span>
          <button id="btn-pause-leave" class="arcade-btn-danger min-h-[42px] px-4 py-2 rounded-md text-xs sm:text-sm font-display font-bold cursor-pointer whitespace-nowrap shrink-0">
            Leave Match
          </button>
        </div>`;

      if (this.setCachedHtml('pause', card, pauseHtml)) {
        document.getElementById('btn-resume-match')!.addEventListener('click', () => {
          this.setPaused(false);
        });
        document.getElementById('btn-pause-sfx')!.addEventListener('click', () => {
          this.audio.unlock();
          this.audio.toggleSfx();
          this.syncAudioControls();
        });
        document.getElementById('btn-pause-music')!.addEventListener('click', () => {
          this.audio.unlock();
          this.audio.toggleMusic();
          this.syncAudioControls();
        });
        document.getElementById('btn-pause-settings')!.addEventListener('click', () => {
          this.setSettingsOpen(true);
        });
        document.getElementById('btn-pause-scores')!.addEventListener('click', () => {
          this.setPaused(false);
          this.touchScoreboardToggle = true;
        });
        document.getElementById('btn-pause-leave')!.addEventListener('click', () => {
          this.leaveRoomToMenu();
        });
      }
    } else {
      this.pauseOverlayEl.classList.add('hidden');
      this.lastHudKeys['pause'] = '';
    }

    // Survival upgrade selection overlay (between waves)
    if (snap.phase === 'playing' && snap.mode === 'survival' && snap.upgradeChoiceActive && !this.isPaused) {
      this.upgradeOverlayEl.classList.remove('hidden');
      const card = document.getElementById('upgrade-card')!;
      const offers = snap.upgradeOffers?.[this.localPlayerId] ?? [];
      const timerPct = Math.max(0, Math.min(100, Math.round((snap.upgradeTimer / UPGRADE_PICK_TIMEOUT) * 100)));
      const waitingCount = Object.keys(snap.upgradeOffers ?? {}).length;

      const upgradeHtml =
        offers.length > 0
          ? `
        <div class="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/90 pb-3">
          <div>
            <div class="text-[11px] font-mono-tabular text-emerald-300 uppercase tracking-wider">Wave ${snap.wave} Cleared</div>
            <h2 id="upgrade-title" class="font-display text-xl sm:text-2xl font-bold text-white tracking-wide mt-0.5">CHOOSE AN UPGRADE</h2>
            <div class="text-xs text-slate-400 mt-0.5">Pick 1 of 3 tactical boosts · Keys 1 / 2 / 3 or tap</div>
          </div>
          <div class="text-right shrink-0">
            <div class="text-[10px] font-mono-tabular text-slate-400 uppercase">Time Limit</div>
            <div class="font-display text-2xl font-bold font-mono-tabular ${snap.upgradeTimer <= 5 ? 'text-rose-400' : 'text-cyan-300'}">${snap.upgradeTimer}s</div>
          </div>
        </div>
        <div class="w-full h-1.5 bg-slate-900 rounded-sm overflow-hidden border border-slate-800">
          <div class="h-full ${snap.upgradeTimer <= 5 ? 'bg-rose-400' : 'bg-cyan-400'} transition-[width] duration-200" style="width:${timerPct}%"></div>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          ${offers
            .map((uid, idx) => {
              const def = SURVIVAL_UPGRADES.find((u) => u.id === uid);
              if (!def) return '';
              return `
            <button data-upgrade-id="${def.id}" type="button"
              class="upgrade-option-btn arcade-subpanel text-left rounded-md p-4 border-2 border-slate-700 hover:border-cyan-300 hover:bg-cyan-500/10 transition-colors cursor-pointer flex flex-col justify-between gap-3 min-h-[118px]"
              style="border-top-color:${def.accent}">
              <div class="flex items-center justify-between gap-2">
                <span class="font-display font-bold text-base text-white tracking-wide">${this.escapeHtml(def.title)}</span>
                <span class="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono-tabular text-slate-300 border border-slate-700">${idx + 1}</span>
              </div>
              <div class="text-xs font-mono-tabular font-semibold" style="color:${def.accent}">${this.escapeHtml(def.effect)}</div>
            </button>`;
            })
            .join('')}
        </div>`
          : `
        <div class="text-center space-y-2 py-3">
          <div class="text-[11px] font-mono-tabular text-emerald-300 uppercase tracking-wider">Upgrade Equipped</div>
          <h2 id="upgrade-title" class="font-display text-xl font-bold text-white tracking-wide">WAITING FOR SQUADMATES (${waitingCount})</h2>
          <div class="text-xs text-slate-400 font-mono-tabular">Next wave starts automatically in ${snap.upgradeTimer}s</div>
        </div>`;

      if (this.setCachedHtml('upgrade', card, upgradeHtml)) {
        card.querySelectorAll('.upgrade-option-btn').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = (btn as HTMLElement).dataset.upgradeId as UpgradeId;
            if (!id) return;
            this.audio.unlock();
            this.activeTransport?.pickUpgrade(id);
          });
        });
      }
    } else {
      this.upgradeOverlayEl.classList.add('hidden');
      this.lastHudKeys['upgrade'] = '';
    }

    // Lobby overlay (only re-bind when content changes!)
    if (snap.phase === 'lobby') {
      this.lobbyOverlayEl.classList.remove('hidden');
      const humans = players.filter((p) => !p.isBot);
      const bots = players.filter((p) => p.isBot);
      const teamBtns =
        snap.mode === 'tdm' || snap.mode === 'ctf'
          ? `<div class="grid grid-cols-2 gap-2.5">
          <button id="btn-team-1" class="min-h-[42px] py-2 px-3 rounded-md border border-cyan-400/50 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 font-display text-xs sm:text-sm font-bold cursor-pointer whitespace-nowrap transition-colors">Join Alpha</button>
          <button id="btn-team-2" class="min-h-[42px] py-2 px-3 rounded-md border border-rose-400/50 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 font-display text-xs sm:text-sm font-bold cursor-pointer whitespace-nowrap transition-colors">Join Bravo</button>
        </div>`
          : '';

      const card = document.getElementById('lobby-card')!;
      const lobbyHtml = `
        <div class="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/90 pb-3">
          <div>
            <div class="text-[11px] font-mono-tabular text-cyan-300/80 uppercase tracking-wider">Pre-Match Staging</div>
            <h2 class="font-display text-2xl font-bold text-white tracking-wide mt-0.5">ROOM ${snap.roomCode}</h2>
            <div class="text-xs text-slate-400 mt-0.5">${MODE_LABELS[snap.mode].label} · ${map.name}</div>
          </div>
          <div class="text-xs font-mono-tabular text-cyan-300 pt-1">${humans.length} Human · ${bots.length} Bots</div>
        </div>
        <div class="arcade-scroll space-y-1.5 max-h-48 overflow-y-auto text-xs pr-0.5">
          ${players
            .map(
              (p) => `
            <div class="arcade-subpanel flex items-center justify-between px-3 py-2 rounded-md ${p.id === this.localPlayerId ? 'border-cyan-400/50' : ''}">
              <span class="${p.team === 2 ? 'text-rose-300' : 'text-cyan-300'} font-medium truncate">
                ${this.escapeHtml(p.name)} ${p.isBot ? '<span class="text-slate-500 font-mono-tabular">(BOT)</span>' : p.id === this.localPlayerId ? '<span class="text-cyan-400 font-mono-tabular">(YOU)</span>' : ''}
              </span>
              <span class="text-slate-400 font-mono-tabular shrink-0">${p.team === 1 ? 'ALPHA' : p.team === 2 ? 'BRAVO' : 'FFA'}</span>
            </div>`
            )
            .join('')}
        </div>
        ${teamBtns}
        <div class="flex flex-col sm:flex-row gap-2.5 pt-1">
          <button id="btn-start-match" class="arcade-btn-primary flex-1 min-h-[46px] px-4 py-2.5 rounded-md font-display font-bold text-sm tracking-wide cursor-pointer whitespace-nowrap">
            Start Match
          </button>
          <button id="btn-lobby-leave" class="arcade-btn-secondary min-h-[46px] px-4 py-2.5 rounded-md font-display font-bold text-sm cursor-pointer whitespace-nowrap">
            Leave
          </button>
        </div>`;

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
        document.getElementById('btn-lobby-leave')!.addEventListener('click', () => {
          this.leaveRoomToMenu();
        });
      }
    } else {
      this.lobbyOverlayEl.classList.add('hidden');
      this.lastHudKeys['lobby'] = '';
    }

    // Match End overlay (only re-bind when content changes!)
    if (snap.phase === 'ended') {
      this.endOverlayEl.classList.remove('hidden');
      const sorted = [...players].filter((p) => !p.botRole).sort((a, b) => b.score - a.score || b.kills - a.kills);
      const localRankIdx = local ? sorted.findIndex((p) => p.id === local.id) : -1;
      const localRank = localRankIdx >= 0 ? `#${localRankIdx + 1}` : '—';
      const winnerUpper = (snap.winnerText || 'GAME OVER').toUpperCase();
      const isAlphaWin = winnerUpper.includes('ALPHA');
      const isBravoWin = winnerUpper.includes('BRAVO');
      const isLocalVictory =
        snap.mode === 'tdm' || snap.mode === 'ctf'
          ? (local?.team === 1 && isAlphaWin) || (local?.team === 2 && isBravoWin)
          : snap.mode === 'survival'
          ? !winnerUpper.includes('OVERRUN') && !winnerUpper.includes('DEFEAT')
          : localRankIdx === 0;
      const headlineClass = isLocalVictory
        ? 'text-cyan-300'
        : isBravoWin || winnerUpper.includes('OVERRUN')
        ? 'text-rose-400'
        : 'text-amber-300';

      const localAcc =
        local && local.shotsFired > 0
          ? Math.min(100, Math.round((local.shotsHit / local.shotsFired) * 100))
          : 0;
      const newRecords: string[] = [];
      if (this.matchRecordBroken.wave) newRecords.push(`BEST WAVE: W${this.records.bestWave}`);
      if (this.matchRecordBroken.kills) newRecords.push(`MOST KILLS: ${this.records.bestKills}`);
      if (this.matchRecordBroken.accuracy) newRecords.push(`BEST ACCURACY: ${this.records.bestAccuracy}%`);

      const card = document.getElementById('end-card')!;
      const endHtml = `
        <div class="text-center space-y-1 border-b border-slate-800/90 pb-3.5">
          <div class="text-[11px] text-slate-400 font-mono-tabular uppercase tracking-wider">
            Match Complete · ${MODE_LABELS[snap.mode].label} · ${map.name}
          </div>
          <h2 class="font-display text-2xl sm:text-3xl font-bold tracking-wide ${headlineClass}">
            ${this.escapeHtml(snap.winnerText || 'GAME OVER')}
          </h2>
          ${
            newRecords.length > 0
              ? `<div class="pt-1 text-[11px] font-mono-tabular font-bold text-emerald-300 tracking-wide">★ NEW PERSONAL RECORD — ${newRecords.join(' · ')}</div>`
              : ''
          }
        </div>

        ${
          local
            ? `<div class="arcade-subpanel rounded-md px-3 py-2.5 grid grid-cols-2 sm:grid-cols-5 gap-2 text-center font-mono-tabular">
                <div>
                  <div class="text-[10px] text-slate-400 uppercase">Place</div>
                  <div class="font-display text-base font-bold text-cyan-300">${localRank}</div>
                </div>
                <div>
                  <div class="text-[10px] text-slate-400 uppercase">Kills</div>
                  <div class="font-display text-base font-bold text-white">${local.kills}</div>
                </div>
                <div>
                  <div class="text-[10px] text-slate-400 uppercase">Deaths</div>
                  <div class="font-display text-base font-bold text-slate-300">${local.deaths}</div>
                </div>
                <div>
                  <div class="text-[10px] text-slate-400 uppercase">Accuracy</div>
                  <div class="font-display text-base font-bold text-emerald-300">${local.shotsFired > 0 ? `${localAcc}%` : '—'}</div>
                </div>
                <div>
                  <div class="text-[10px] text-slate-400 uppercase">Score</div>
                  <div class="font-display text-base font-bold text-amber-300">${local.score}</div>
                </div>
              </div>`
            : ''
        }

        <div class="arcade-scroll space-y-1.5 max-h-52 overflow-y-auto text-xs font-mono-tabular pr-0.5">
          ${sorted
            .slice(0, 8)
            .map(
              (p, idx) => `
            <div class="arcade-subpanel flex items-center justify-between gap-2 px-3 py-2 rounded-md ${p.id === this.localPlayerId ? 'border-cyan-400/60 bg-cyan-500/10' : ''}">
              <div class="flex items-center gap-2 min-w-0">
                <span class="w-5 text-slate-500">#${idx + 1}</span>
                <span class="${p.team === 2 ? 'text-rose-300' : 'text-cyan-300'} font-medium truncate">${this.escapeHtml(p.name)}</span>
                ${p.isBot ? '<span class="text-slate-500 text-[10px]">BOT</span>' : ''}
              </div>
              <span class="text-slate-300 shrink-0">${p.kills}K / ${p.deaths}D · <span class="text-amber-300">${p.score}</span></span>
            </div>`
            )
            .join('')}
        </div>

        <div class="flex flex-col sm:flex-row gap-3 pt-1">
          <button id="btn-play-again" class="arcade-btn-primary flex-1 min-h-[46px] px-4 py-2.5 rounded-md font-display font-bold text-sm tracking-wide cursor-pointer whitespace-nowrap">Play Again</button>
          <button id="btn-exit-end" class="arcade-btn-secondary flex-1 min-h-[46px] px-4 py-2.5 rounded-md font-display font-bold text-sm tracking-wide cursor-pointer whitespace-nowrap">Main Menu</button>
        </div>`;

      if (this.setCachedHtml('end', card, endHtml)) {
        document.getElementById('btn-play-again')!.addEventListener('click', () => {
          this.audio.unlock();
          this.activeTransport?.restartMatch();
        });
        document.getElementById('btn-exit-end')!.addEventListener('click', () => {
          this.leaveRoomToMenu();
        });
      }
    } else {
      this.endOverlayEl.classList.add('hidden');
      this.lastHudKeys['end'] = '';
    }

    // Tab Scoreboard
    const showScores =
      (this.input.scoreboardHeld || this.touchScoreboardToggle) &&
      snap.phase === 'playing' &&
      !this.isPaused;
    if (showScores) {
      this.scoreboardEl.classList.remove('hidden');
      const rows = [...players]
        .filter((p) => !p.botRole)
        .sort((a, b) => b.score - a.score || b.kills - a.kills);
      this.setCachedHtml(
        'scoreboard',
        document.getElementById('scoreboard-card')!,
        `<div class="flex flex-wrap justify-between items-center gap-2 pb-3 border-b border-slate-800/90">
          <div class="font-display text-base sm:text-lg font-bold text-white">${MODE_LABELS[snap.mode].label} · ${map.name}</div>
          <div class="text-xs font-mono-tabular text-slate-400">ROOM ${snap.roomCode}</div>
        </div>
        <table class="w-full text-left text-xs font-mono-tabular mt-3">
          <thead>
            <tr class="text-slate-400 border-b border-slate-800">
              <th class="py-1.5 pr-2">Player</th>
              <th class="py-1.5 pr-2">Team</th>
              <th class="py-1.5 text-right px-1.5">K</th>
              <th class="py-1.5 text-right px-1.5">D</th>
              <th class="py-1.5 text-right px-1.5">CAP</th>
              <th class="py-1.5 text-right px-1.5">SCORE</th>
              <th class="py-1.5 text-right pl-1.5">PING</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (p) => `
              <tr class="border-b border-slate-800/60 ${p.id === this.localPlayerId ? 'bg-cyan-500/12' : ''}">
                <td class="py-1.5 pr-2 text-white">${this.escapeHtml(p.name)} ${p.isBot ? '<span class="text-slate-500">(BOT)</span>' : ''}</td>
                <td class="py-1.5 pr-2 ${p.team === 2 ? 'text-rose-400' : 'text-cyan-400'}">${p.team === 1 ? 'ALPHA' : p.team === 2 ? 'BRAVO' : 'FFA'}</td>
                <td class="py-1.5 text-right px-1.5">${p.kills}</td>
                <td class="py-1.5 text-right px-1.5">${p.deaths}</td>
                <td class="py-1.5 text-right px-1.5">${p.captures}</td>
                <td class="py-1.5 text-right px-1.5 text-amber-300">${p.score}</td>
                <td class="py-1.5 text-right pl-1.5 text-slate-400">${p.isBot ? '—' : `${p.ping}ms`}</td>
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
