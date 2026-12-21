export const TICK_RATE = 30;
export const TICK_DT = 1 / TICK_RATE;
export const CANVAS_WIDTH = 480;
export const CANVAS_HEIGHT = 300;
export const PLAYER_RADIUS = 10;
export const BASE_MOVE_SPEED = 148;
export const SPEED_BOOST_MULT = 1.35;
export const DOUBLE_DAMAGE_DURATION = 10.0;
export const DOUBLE_DAMAGE_MULT = 2.0;
export const CRIT_MULTIPLIER = 1.65;
export const MAX_SHIELD = 100;
export const MAX_OVERSHIELD = 175;
export const MAX_HP = 100;
export const SHIELD_RECHARGE_DELAY = 3.0;
export const SHIELD_RECHARGE_RATE = 36;
export const OVERSHIELD_DECAY_RATE = 4.5;
export const DEATH_CAM_TIME = 1.6;
export const RESPAWN_TIME = 3.0;
export const MAX_GRENADES = 2;
export const UPGRADE_PICK_TIMEOUT = 15;
export const DASH_COOLDOWN = 2.4;
export const DASH_DURATION = 0.14;
export const DASH_SPEED = 480;
export const MAX_PLAYERS_PER_ROOM = 12;
export const MIN_PLAYERS_PER_ROOM = 2;

export type GameMode = 'ffa' | 'tdm' | 'ctf' | 'survival' | 'practice';
export type MapId = 'gridline_relay' | 'foundry_sector' | 'cryo_outpost' | 'practice_range';
export type TeamId = 0 | 1 | 2; // 0 = neutral/FFA, 1 = Alpha (Cyan), 2 = Bravo (Crimson)
export type WeaponId = 'assault_rifle' | 'pistol' | 'shotgun' | 'plasma_launcher' | 'sniper';
export type PickupType = 'weapon' | 'ammo' | 'health' | 'speed' | 'overshield' | 'double_damage';
export type EnemyArchetype = 'chaser' | 'shooter' | 'tank' | 'boss' | 'dummy';

export type BossVariant = 'juggernaut' | 'tempest' | 'pyro';

export type BossPhase =
  | 'idle'
  | 'charge_windup'
  | 'charging'
  | 'barrage_windup'
  | 'burst'
  | 'slam_windup'
  | 'volley_windup'
  | 'spiral'
  | 'mortar_windup'
  | 'cone_windup'
  | 'cone_fire';

export interface BossTargetPoint {
  x: number;
  y: number;
  radius: number;
  progress: number;
}
export type UpgradeId =
  | 'fast_reload'
  | 'max_shield'
  | 'big_grenades'
  | 'damage_boost'
  | 'move_speed'
  | 'vitality'
  | 'dash_cooldown'
  | 'shield_regen';

export interface UpgradeOption {
  id: UpgradeId;
  title: string;
  effect: string;
  accent: string;
}

export interface PlayerUpgrades {
  reloadMult: number;
  damageMult: number;
  speedMult: number;
  dashCooldownMult: number;
  grenadeRadiusMult: number;
  grenadeDamageMult: number;
  shieldRegenMult: number;
  maxGrenades: number;
  picks: number;
}

export const SURVIVAL_UPGRADES: UpgradeOption[] = [
  { id: 'fast_reload', title: 'Quick Mag', effect: '-20% Reload Time', accent: '#38bdf8' },
  { id: 'max_shield', title: 'Aegis Core', effect: '+25 Max Shield & Recharge', accent: '#22d3ee' },
  { id: 'big_grenades', title: 'Cluster Frag', effect: '+30% Blast Radius & +1 Frag', accent: '#fbbf24' },
  { id: 'damage_boost', title: 'Overclock', effect: '+12% Weapon Damage', accent: '#fb7185' },
  { id: 'move_speed', title: 'Servo Boots', effect: '+10% Move Speed', accent: '#34d399' },
  { id: 'vitality', title: 'Nano Armor', effect: '+25 Max HP & Full Heal', accent: '#4ade80' },
  { id: 'dash_cooldown', title: 'Ion Thruster', effect: '-20% Dash Cooldown', accent: '#a78bfa' },
  { id: 'shield_regen', title: 'Flux Cell', effect: '+35% Shield Recharge Rate', accent: '#67e8f9' },
];

export function createDefaultUpgrades(): PlayerUpgrades {
  return {
    reloadMult: 1,
    damageMult: 1,
    speedMult: 1,
    dashCooldownMult: 1,
    grenadeRadiusMult: 1,
    grenadeDamageMult: 1,
    shieldRegenMult: 1,
    maxGrenades: MAX_GRENADES,
    picks: 0,
  };
}

export interface Vec2 {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
  kind?: 'wall' | 'pillar' | 'crate';
}

export interface WeaponConfig {
  id: WeaponId;
  name: string;
  shortName: string;
  role: string;
  damage: number;
  shieldMultiplier: number;
  fireInterval: number; // seconds between shots
  spread: number; // base radians half-angle
  moveSpread: number; // extra radians when moving
  pellets: number;
  projectileSpeed: number; // px/s
  range: number; // px
  magSize: number;
  reserveMax: number;
  reloadTime: number; // seconds
  moveSpeedMult: number;
  splashRadius: number; // 0 if single-target
  auto: boolean;
  color: string;
  projectileRadius: number;
  knockback: number;
}

export interface WeaponSlotState {
  id: WeaponId;
  mag: number;
  reserve: number;
}

export interface PlayerState {
  id: string;
  name: string;
  team: TeamId;
  isBot: boolean;
  botRole?: EnemyArchetype;
  x: number;
  y: number;
  vx: number;
  vy: number;
  aimAngle: number;
  hp: number;
  maxHp: number;
  shield: number;
  maxShield: number;
  alive: boolean;
  deathCamTimer: number;
  lastKillerId: string | null;
  respawnTimer: number;
  spawnShieldTimer: number;
  lastDamagedTimer: number; // seconds since last hit
  weapons: [WeaponSlotState, WeaponSlotState];
  activeSlot: 0 | 1;
  reloadTimer: number;
  fireCooldown: number;
  meleeCooldown: number;
  grenades: number;
  grenadeCooldown: number;
  dashCooldown: number;
  dashTimer: number;
  speedBoostTimer: number;
  doubleDamageTimer: number;
  hitFlashTimer: number;
  kills: number;
  deaths: number;
  captures: number;
  score: number;
  shotsFired: number;
  shotsHit: number;
  ping: number;
  connected: boolean;
  lastProcessedSeq: number;
  upgrades: PlayerUpgrades;
  // Boss telemetry
  bossVariant?: BossVariant;
  bossEnraged?: boolean;
  bossPhase?: BossPhase;
  bossPhaseTimer?: number;
  bossChargeAngle?: number;
  bossSubTimer?: number;
  bossSpiralAngle?: number;
  bossTargetPoints?: BossTargetPoint[];
}

export interface ProjectileState {
  id: number;
  ownerId: string;
  team: TeamId;
  weaponId: WeaponId;
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  damage: number;
  shieldMultiplier: number;
  splashRadius: number;
  knockback: number;
  distanceLeft: number;
  radius: number;
  color: string;
  isCrit?: boolean;
}

export interface GrenadeState {
  id: number;
  ownerId: string;
  team: TeamId;
  x: number;
  y: number;
  vx: number;
  vy: number;
  fuse: number;
}

export interface PickupState {
  id: string;
  type: PickupType;
  weaponId?: WeaponId;
  x: number;
  y: number;
  active: boolean;
  respawnTimer: number;
}

export interface FlagState {
  team: 1 | 2;
  x: number;
  y: number;
  homeX: number;
  homeY: number;
  carrierId: string | null;
  droppedTimer: number;
  isHome: boolean;
}

export interface KillFeedEntry {
  id: number;
  killerName: string;
  killerTeam: TeamId;
  victimName: string;
  victimTeam: TeamId;
  weapon: string;
  time: number;
}

export type GameEvent =
  | { type: 'shot'; x: number; y: number; angle: number; weaponId: WeaponId; ownerId: string }
  | { type: 'hit'; x: number; y: number; damage: number; shieldHit: boolean; targetId: string; attackerId: string; shieldBreak?: boolean; killed?: boolean; crit?: boolean }
  | { type: 'explosion'; x: number; y: number; radius: number; color: string }
  | { type: 'melee'; x: number; y: number; angle: number; ownerId: string; hit: boolean }
  | { type: 'dash'; x: number; y: number; angle: number; playerId: string }
  | { type: 'death'; x: number; y: number; victimId: string; killerId: string; killerName?: string; weapon: string }
  | { type: 'killstreak'; playerId: string; playerName: string; label: string; tier: number }
  | { type: 'pickup'; x: number; y: number; playerId: string; label: string }
  | { type: 'flag'; team: 1 | 2; action: 'taken' | 'dropped' | 'returned' | 'captured'; actorName: string }
  | { type: 'wave'; wave: number; boss: boolean; bossName?: string; bossVariant?: BossVariant }
  | { type: 'boss_enrage'; bossId: string; name: string; variant: BossVariant; x: number; y: number }
  | { type: 'boss_slam'; x: number; y: number; radius: number; color: string }
  | { type: 'upgrade_picked'; playerId: string; upgradeId: UpgradeId; title: string };

export interface InputFrame {
  seq: number;
  tick: number;
  moveX: number;
  moveY: number;
  aimAngle: number;
  fire: boolean;
  reload: boolean;
  swap: boolean;
  grenade: boolean;
  melee: boolean;
  interact: boolean;
  dash: boolean;
}

export interface SpawnPoint {
  x: number;
  y: number;
  team: TeamId;
}

export interface PickupSpawn {
  id: string;
  type: PickupType;
  weaponId?: WeaponId;
  x: number;
  y: number;
}

export interface BarrelSpawn {
  id: string;
  x: number;
  y: number;
}

export interface BarrelState {
  id: string;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  radius: number;
  active: boolean;
  respawnTimer: number;
  hitFlashTimer: number;
}

export interface HazardSpawn {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  w: number;
  h: number;
  speed: number;
  damage: number;
  kind: 'piston' | 'sweeper';
}

export interface HazardState {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  vx: number;
  vy: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  kind: 'piston' | 'sweeper';
}

export interface MapDefinition {
  id: MapId;
  name: string;
  subtitle: string;
  width: number;
  height: number;
  themeColor: string;
  walls: Rect[];
  spawns: SpawnPoint[];
  pickups: PickupSpawn[];
  barrels: BarrelSpawn[];
  hazards: HazardSpawn[];
  flags: {
    alpha: Vec2;
    bravo: Vec2;
  };
  decals: Array<{ x: number; y: number; w: number; h: number; style: 'pad' | 'hazard' | 'lane' }>;
}

export interface RoomConfig {
  name: string;
  mode: GameMode;
  mapId: MapId;
  maxPlayers: number;
  targetBots: number;
  isPublic: boolean;
}

export interface RoomSummary {
  code: string;
  name: string;
  mode: GameMode;
  mapId: MapId;
  playerCount: number;
  botCount: number;
  maxPlayers: number;
  phase: 'lobby' | 'playing' | 'ended';
}

export interface WorldSnapshot {
  tick: number;
  serverTime: number;
  phase: 'lobby' | 'playing' | 'ended';
  mode: GameMode;
  mapId: MapId;
  roomCode: string;
  timeLeft: number;
  teamScores: { alpha: number; bravo: number };
  scoreLimit: number;
  wave: number;
  waveEnemiesRemaining: number;
  upgradeChoiceActive: boolean;
  upgradeTimer: number;
  upgradeOffers: Record<string, UpgradeId[]>;
  winnerText: string | null;
  players: PlayerState[];
  projectiles: ProjectileState[];
  grenades: GrenadeState[];
  pickups: PickupState[];
  barrels: BarrelState[];
  hazards: HazardState[];
  flags: FlagState[];
  events: GameEvent[];
  killFeed: KillFeedEntry[];
}

export type ClientMessage =
  | { type: 'list_rooms' }
  | { type: 'create_room'; playerName: string; config: RoomConfig }
  | { type: 'join_room'; code: string; playerName: string; token?: string }
  | { type: 'leave_room' }
  | { type: 'start_match' }
  | { type: 'restart_match' }
  | { type: 'switch_team'; team: TeamId }
  | { type: 'pick_upgrade'; upgradeId: UpgradeId }
  | { type: 'input'; input: InputFrame }
  | { type: 'ping'; clientTime: number };

export type ServerMessage =
  | { type: 'rooms_list'; rooms: RoomSummary[] }
  | { type: 'joined_room'; code: string; playerId: string; token: string; config: RoomConfig }
  | { type: 'room_error'; message: string }
  | { type: 'snapshot'; snapshot: WorldSnapshot }
  | { type: 'pong'; clientTime: number; serverTime: number };
