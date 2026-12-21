import { MAPS } from '../shared/maps.ts';
import {
  applyDamageToPlayer,
  getDefaultMaxShield,
  resolveCircleAABB,
  sanitizeInput,
  segmentHitsCircle,
  stepGrenade,
  stepPlayerDash,
  stepPlayerMovement,
  stepPlayerVitals,
} from '../shared/simulation.ts';
import { segmentIntersectsAABB, SpatialGrid } from '../shared/spatial.ts';
import {
  createDefaultUpgrades,
  CRIT_MULTIPLIER,
  DEATH_CAM_TIME,
  DOUBLE_DAMAGE_DURATION,
  DOUBLE_DAMAGE_MULT,
  MAX_GRENADES,
  MAX_HP,
  MAX_OVERSHIELD,
  PLAYER_RADIUS,
  RESPAWN_TIME,
  SURVIVAL_UPGRADES,
  TICK_DT,
  UPGRADE_PICK_TIMEOUT,
} from '../shared/types.ts';
import type {
  BarrelState,
  BossVariant,
  EnemyArchetype,
  FlagState,
  GameEvent,
  GrenadeState,
  HazardState,
  InputFrame,
  KillFeedEntry,
  MapDefinition,
  PickupState,
  PlayerState,
  ProjectileState,
  Rect,
  RoomConfig,
  TeamId,
  UpgradeId,
  WeaponId,
  WorldSnapshot,
} from '../shared/types.ts';
import { createWeaponSlot, GRENADE_CONFIG, MELEE_CONFIG, WEAPONS } from '../shared/weapons.ts';
import { computeBotInput, createBotMemory } from './botAI.ts';
import type { BossAction, BotMemory } from './botAI.ts';

const BOT_NAMES = [
  'VORTEX',
  'KESTREL',
  'CIPHER',
  'VALKYRIE',
  'DRIFT',
  'SPECTRE',
  'NOMAD',
  'COBALT',
  'FALCON',
  'SOLARIS',
  'VECTOR',
  'PULSE',
];

const PICKUP_RESPAWN: Record<string, number> = {
  weapon: 14,
  ammo: 10,
  health: 12,
  speed: 18,
  overshield: 24,
  double_damage: 28,
};

const BARREL_RADIUS = 10;
const BARREL_MAX_HP = 45;
const BARREL_RESPAWN_TIME = 20;
const HAZARD_HIT_COOLDOWN = 0.55;

interface PracticeDummySpec {
  id: string;
  name: string;
  x: number;
  y: number;
  hp: number;
  shield: number;
  ampY: number;
  speed: number;
  phase: number;
  weapon: WeaponId;
}

const PRACTICE_DUMMIES: PracticeDummySpec[] = [
  { id: 'dummy_close', name: 'CLOSE BOT', x: 336, y: 230, hp: 100, shield: 0, ampY: 0, speed: 0, phase: 0, weapon: 'pistol' },
  { id: 'dummy_mid', name: 'MID STRAFER', x: 500, y: 310, hp: 100, shield: 100, ampY: 135, speed: 1.55, phase: 0.4, weapon: 'assault_rifle' },
  { id: 'dummy_heavy', name: 'HEAVY ARMOR', x: 690, y: 310, hp: 200, shield: 150, ampY: 120, speed: 0.95, phase: 2.1, weapon: 'plasma_launcher' },
  { id: 'dummy_long', name: 'LONG RAIL', x: 920, y: 310, hp: 120, shield: 100, ampY: 155, speed: 2.15, phase: 1.2, weapon: 'sniper' },
];

export class GameRoom {
  readonly code: string;
  config: RoomConfig;
  map: MapDefinition;
  grid: SpatialGrid;

  phase: 'lobby' | 'playing' | 'ended' = 'lobby';
  tick = 0;
  timeLeft = 300;
  scoreLimit = 15;
  teamScores = { alpha: 0, bravo: 0 };
  winnerText: string | null = null;

  players = new Map<string, PlayerState>();
  inputQueues = new Map<string, InputFrame[]>();
  latestInputs = new Map<string, InputFrame>();
  prevFireHeld = new Map<string, boolean>();
  prevInteractHeld = new Map<string, boolean>();
  prevSwapHeld = new Map<string, boolean>();
  prevGrenadeHeld = new Map<string, boolean>();
  prevMeleeHeld = new Map<string, boolean>();
  botMemories = new Map<string, BotMemory>();

  projectiles: ProjectileState[] = [];
  grenades: GrenadeState[] = [];
  pickups: PickupState[] = [];
  barrels: BarrelState[] = [];
  hazards: HazardState[] = [];
  hazardDir = new Map<string, 1 | -1>();
  hazardHitCooldowns = new Map<string, number>();
  flags: FlagState[] = [];
  killFeed: KillFeedEntry[] = [];
  pendingEvents: GameEvent[] = [];
  killStreaks = new Map<string, { streak: number; multi: number; timer: number }>();

  nextProjId = 1;
  nextGrenadeId = 1;
  nextKillId = 1;
  nextBotIdx = 1;

  // Survival mode wave state
  wave = 0;
  waveSpawnQueue: EnemyArchetype[] = [];
  waveCooldown = 0;
  pendingMortars: Array<{
    bossId: string;
    team: TeamId;
    x: number;
    y: number;
    radius: number;
    fuse: number;
    maxFuse: number;
  }> = [];
  upgradeChoiceActive = false;
  upgradeTimer = 0;
  upgradeOffers = new Map<string, UpgradeId[]>();

  constructor(code: string, config: RoomConfig) {
    this.code = code;
    this.config = { ...config };
    this.map = MAPS[config.mapId];
    this.grid = new SpatialGrid(this.map.width, this.map.height, this.map.walls, 64);
    this.resetWorldObjects();
  }

  private resetWorldObjects(): void {
    this.projectiles = [];
    this.grenades = [];
    this.pendingEvents = [];
    this.killFeed = [];
    this.killStreaks.clear();
    this.teamScores = { alpha: 0, bravo: 0 };
    this.winnerText = null;
    this.wave = 0;
    this.waveSpawnQueue = [];
    this.waveCooldown = 0;
    this.pendingMortars = [];
    this.upgradeChoiceActive = false;
    this.upgradeTimer = 0;
    this.upgradeOffers.clear();

    this.scoreLimit =
      this.config.mode === 'ffa'
        ? 15
        : this.config.mode === 'tdm'
        ? 25
        : this.config.mode === 'ctf'
        ? 3
        : 999;

    this.timeLeft = this.config.mode === 'survival' || this.config.mode === 'practice' ? 0 : 300;

    this.pickups = this.map.pickups.map((p) => ({
      id: p.id,
      type: p.type,
      weaponId: p.weaponId,
      x: p.x,
      y: p.y,
      active: true,
      respawnTimer: 0,
    }));

    this.barrels = this.map.barrels.map((b) => ({
      id: b.id,
      x: b.x,
      y: b.y,
      hp: BARREL_MAX_HP,
      maxHp: BARREL_MAX_HP,
      radius: BARREL_RADIUS,
      active: true,
      respawnTimer: 0,
      hitFlashTimer: 0,
    }));

    this.hazardDir.clear();
    this.hazardHitCooldowns.clear();
    this.hazards = this.map.hazards.map((h) => {
      const dx = h.x2 - h.x1;
      const dy = h.y2 - h.y1;
      const len = Math.max(1, Math.hypot(dx, dy));
      this.hazardDir.set(h.id, 1);
      return {
        id: h.id,
        x: h.x1,
        y: h.y1,
        w: h.w,
        h: h.h,
        vx: (dx / len) * h.speed,
        vy: (dy / len) * h.speed,
        x1: h.x1,
        y1: h.y1,
        x2: h.x2,
        y2: h.y2,
        kind: h.kind,
      };
    });

    this.flags =
      this.config.mode === 'ctf'
        ? [
            {
              team: 1,
              x: this.map.flags.alpha.x,
              y: this.map.flags.alpha.y,
              homeX: this.map.flags.alpha.x,
              homeY: this.map.flags.alpha.y,
              carrierId: null,
              droppedTimer: 0,
              isHome: true,
            },
            {
              team: 2,
              x: this.map.flags.bravo.x,
              y: this.map.flags.bravo.y,
              homeX: this.map.flags.bravo.x,
              homeY: this.map.flags.bravo.y,
              carrierId: null,
              droppedTimer: 0,
              isHome: true,
            },
          ]
        : [];
  }

  addHumanPlayer(id: string, name: string): PlayerState {
    const team = this.assignTeam(false);
    const spawn = this.pickSpawn(team);
    const player: PlayerState = {
      id,
      name: name.slice(0, 16) || 'MERC',
      team,
      isBot: false,
      x: spawn.x,
      y: spawn.y,
      vx: 0,
      vy: 0,
      aimAngle: 0,
      hp: MAX_HP,
      maxHp: MAX_HP,
      shield: getDefaultMaxShield(false),
      maxShield: getDefaultMaxShield(false),
      alive: true,
      deathCamTimer: 0,
      lastKillerId: null,
      respawnTimer: 0,
      spawnShieldTimer: 1.0,
      lastDamagedTimer: 10,
      weapons: [createWeaponSlot('assault_rifle'), createWeaponSlot('pistol')],
      activeSlot: 0,
      reloadTimer: 0,
      fireCooldown: 0,
      meleeCooldown: 0,
      grenades: MAX_GRENADES,
      grenadeCooldown: 0,
      dashCooldown: 0,
      dashTimer: 0,
      speedBoostTimer: 0,
      doubleDamageTimer: 0,
      hitFlashTimer: 0,
      kills: 0,
      deaths: 0,
      captures: 0,
      score: 0,
      shotsFired: 0,
      shotsHit: 0,
      ping: 0,
      connected: true,
      lastProcessedSeq: 0,
      upgrades: createDefaultUpgrades(),
    };
    this.players.set(id, player);
    this.inputQueues.set(id, []);
    this.syncBotsToTarget();
    return player;
  }

  removePlayer(id: string): void {
    this.dropCarriedFlag(id);
    this.players.delete(id);
    this.inputQueues.delete(id);
    this.latestInputs.delete(id);
    this.prevFireHeld.delete(id);
    this.killStreaks.delete(id);
    this.upgradeOffers.delete(id);
    this.prevInteractHeld.delete(id);
    this.prevSwapHeld.delete(id);
    this.prevGrenadeHeld.delete(id);
    this.prevMeleeHeld.delete(id);
    this.botMemories.delete(id);
    this.clearHazardCooldownsForPlayer(id);
    this.syncBotsToTarget();
    if (this.upgradeChoiceActive && this.upgradeOffers.size === 0 && this.phase === 'playing') {
      this.upgradeChoiceActive = false;
      this.upgradeTimer = 0;
      this.startNextWave();
    }
  }

  private clearHazardCooldownsForPlayer(playerId: string): void {
    const suffix = `:${playerId}`;
    for (const key of this.hazardHitCooldowns.keys()) {
      if (key.endsWith(suffix)) {
        this.hazardHitCooldowns.delete(key);
      }
    }
  }

  switchTeam(id: string, team: TeamId): void {
    const p = this.players.get(id);
    if (!p || p.isBot) return;
    if (this.config.mode === 'ffa') {
      p.team = 0;
      return;
    }
    if (this.config.mode === 'survival' || this.config.mode === 'practice') {
      p.team = 1;
      return;
    }
    if (team === 1 || team === 2) {
      this.dropCarriedFlag(id);
      p.team = team;
      const sp = this.pickSpawn(team);
      p.x = sp.x;
      p.y = sp.y;
    }
  }

  private assignTeam(isEnemyWaveBot: boolean): TeamId {
    if (this.config.mode === 'survival' || this.config.mode === 'practice') {
      return isEnemyWaveBot ? 2 : 1;
    }
    if (this.config.mode === 'ffa') return 0;
    let alpha = 0;
    let bravo = 0;
    for (const p of this.players.values()) {
      if (p.team === 1) alpha++;
      else if (p.team === 2) bravo++;
    }
    return alpha <= bravo ? 1 : 2;
  }

  syncBotsToTarget(): void {
    if (this.config.mode === 'survival' || this.config.mode === 'practice') {
      // Remove non-wave arena bots; survival/practice bots are managed explicitly
      for (const [id, p] of this.players.entries()) {
        if (p.isBot && !p.botRole) {
          this.players.delete(id);
          this.botMemories.delete(id);
        }
      }
      return;
    }

    const humans = Array.from(this.players.values()).filter((p) => !p.isBot);
    if (humans.length === 0) {
      // Clear bots when room is empty of humans
      for (const [id, p] of this.players.entries()) {
        if (p.isBot) {
          this.players.delete(id);
          this.botMemories.delete(id);
        }
      }
      return;
    }

    const desiredTotal = Math.min(this.config.maxPlayers, Math.max(humans.length, this.config.targetBots));
    let currentBots = Array.from(this.players.values()).filter((p) => p.isBot);

    while (this.players.size < desiredTotal) {
      const botId = `bot_${this.nextBotIdx++}`;
      const team = this.assignTeam(false);
      const spawn = this.pickSpawn(team);
      const secondary: WeaponId =
        Math.random() < 0.35 ? 'shotgun' : Math.random() < 0.65 ? 'pistol' : 'plasma_launcher';
      const bot: PlayerState = {
        id: botId,
        name: BOT_NAMES[(this.nextBotIdx + Math.floor(Math.random() * 4)) % BOT_NAMES.length],
        team,
        isBot: true,
        x: spawn.x,
        y: spawn.y,
        vx: 0,
        vy: 0,
        aimAngle: 0,
        hp: MAX_HP,
        maxHp: MAX_HP,
        shield: getDefaultMaxShield(true),
        maxShield: getDefaultMaxShield(true),
        alive: true,
        deathCamTimer: 0,
        lastKillerId: null,
        respawnTimer: 0,
        spawnShieldTimer: 0.8,
        lastDamagedTimer: 10,
        weapons: [createWeaponSlot('assault_rifle'), createWeaponSlot(secondary)],
        activeSlot: 0,
        reloadTimer: 0,
        fireCooldown: 0,
        meleeCooldown: 0,
        grenades: MAX_GRENADES,
        grenadeCooldown: 0,
        dashCooldown: 0,
        dashTimer: 0,
        speedBoostTimer: 0,
        doubleDamageTimer: 0,
        hitFlashTimer: 0,
        kills: 0,
        deaths: 0,
        captures: 0,
        score: 0,
        shotsFired: 0,
        shotsHit: 0,
        ping: 0,
        connected: true,
        lastProcessedSeq: 0,
        upgrades: createDefaultUpgrades(),
      };
      this.players.set(botId, bot);
      this.botMemories.set(botId, createBotMemory());
      currentBots.push(bot);
    }

    while (this.players.size > desiredTotal && currentBots.length > 0) {
      const victim = currentBots.pop()!;
      this.dropCarriedFlag(victim.id);
      this.players.delete(victim.id);
      this.botMemories.delete(victim.id);
    }
  }

  startMatch(): void {
    this.resetWorldObjects();
    this.phase = 'playing';

    // Remove stale wave enemies
    for (const [id, p] of this.players.entries()) {
      if (p.isBot && p.botRole) {
        this.players.delete(id);
        this.botMemories.delete(id);
      }
    }

    this.syncBotsToTarget();

    for (const p of this.players.values()) {
      p.upgrades = createDefaultUpgrades();
      p.maxHp = MAX_HP;
      p.maxShield = getDefaultMaxShield(p.isBot, p.botRole);
      this.respawnPlayer(p, true);
      p.kills = 0;
      p.deaths = 0;
      p.captures = 0;
      p.score = 0;
      p.shotsFired = 0;
      p.shotsHit = 0;
    }

    if (this.config.mode === 'survival') {
      this.startNextWave();
    } else if (this.config.mode === 'practice') {
      this.spawnPracticeDummies();
    }
  }

  private spawnPracticeDummies(): void {
    for (const spec of PRACTICE_DUMMIES) {
      const dummy: PlayerState = {
        id: spec.id,
        name: spec.name,
        team: 2,
        isBot: true,
        botRole: 'dummy',
        x: spec.x,
        y: spec.y,
        vx: 0,
        vy: 0,
        aimAngle: Math.PI,
        hp: spec.hp,
        maxHp: spec.hp,
        shield: spec.shield,
        maxShield: spec.shield,
        alive: true,
        deathCamTimer: 0,
        lastKillerId: null,
        respawnTimer: 0,
        spawnShieldTimer: 0,
        lastDamagedTimer: 10,
        weapons: [createWeaponSlot(spec.weapon), createWeaponSlot('pistol')],
        activeSlot: 0,
        reloadTimer: 0,
        fireCooldown: 0,
        meleeCooldown: 0,
        grenades: 0,
        grenadeCooldown: 0,
        dashCooldown: 0,
        dashTimer: 0,
        speedBoostTimer: 0,
        doubleDamageTimer: 0,
        hitFlashTimer: 0,
        kills: 0,
        deaths: 0,
        captures: 0,
        score: 0,
        shotsFired: 0,
        shotsHit: 0,
        ping: 0,
        connected: true,
        lastProcessedSeq: 0,
        upgrades: createDefaultUpgrades(),
      };
      this.players.set(spec.id, dummy);
    }
  }

  selectPracticeWeapon(playerId: string, weaponId: WeaponId): boolean {
    if (this.config.mode !== 'practice') return false;
    const p = this.players.get(playerId);
    if (!p || !p.alive) return false;
    const existingIdx = p.weapons.findIndex((w) => w.id === weaponId);
    if (existingIdx !== -1) {
      p.activeSlot = existingIdx as 0 | 1;
      const slot = p.weapons[p.activeSlot];
      slot.mag = WEAPONS[slot.id].magSize;
      slot.reserve = WEAPONS[slot.id].reserveMax;
    } else {
      const slot = createWeaponSlot(weaponId);
      slot.reserve = WEAPONS[weaponId].reserveMax;
      p.weapons[p.activeSlot] = slot;
    }
    p.reloadTimer = 0;
    p.fireCooldown = 0;
    this.pendingEvents.push({
      type: 'pickup',
      x: p.x,
      y: p.y,
      playerId: p.id,
      label: `EQUIPPED ${WEAPONS[weaponId].shortName}`,
    });
    return true;
  }

  resetPracticeStats(playerId: string): void {
    if (this.config.mode !== 'practice') return;
    const p = this.players.get(playerId);
    if (!p) return;
    p.kills = 0;
    p.deaths = 0;
    p.score = 0;
    p.shotsFired = 0;
    p.shotsHit = 0;
  }

  private getBossSpec(wave: number): {
    variant: BossVariant;
    tier: number;
    name: string;
    hp: number;
    shield: number;
    primaryWeapon: WeaponId;
  } {
    const tier = Math.max(1, Math.floor(wave / 5));
    const idx = (tier - 1) % 3;
    const variant: BossVariant = idx === 0 ? 'juggernaut' : idx === 1 ? 'tempest' : 'pyro';
    if (variant === 'tempest') {
      return {
        variant,
        tier,
        name: `TEMPEST VALKYRIE MK-${tier}`,
        hp: 420 + (tier - 1) * 130,
        shield: 320 + (tier - 1) * 90,
        primaryWeapon: 'sniper',
      };
    }
    if (variant === 'pyro') {
      return {
        variant,
        tier,
        name: `VULCAN PYRO MK-${tier}`,
        hp: 520 + (tier - 1) * 150,
        shield: 240 + (tier - 1) * 75,
        primaryWeapon: 'plasma_launcher',
      };
    }
    return {
      variant: 'juggernaut',
      tier,
      name: `OVERLORD JUGGERNAUT MK-${tier}`,
      hp: 480 + (tier - 1) * 140,
      shield: 260 + (tier - 1) * 80,
      primaryWeapon: 'assault_rifle',
    };
  }

  private startNextWave(): void {
    this.wave += 1;
    const isBossWave = this.wave % 5 === 0;
    const queue: EnemyArchetype[] = [];

    const chaserCount = 2 + Math.floor(this.wave * 1.1);
    const shooterCount = 1 + Math.floor(this.wave * 0.75);
    const tankCount = this.wave >= 2 ? Math.floor(this.wave / 2) : 0;

    for (let i = 0; i < chaserCount; i++) queue.push('chaser');
    for (let i = 0; i < shooterCount; i++) queue.push('shooter');
    for (let i = 0; i < tankCount; i++) queue.push('tank');
    if (isBossWave) queue.push('boss');

    this.waveSpawnQueue = queue;
    this.waveCooldown = 1.5;
    if (isBossWave) {
      const spec = this.getBossSpec(this.wave);
      this.pendingEvents.push({
        type: 'wave',
        wave: this.wave,
        boss: true,
        bossName: spec.name,
        bossVariant: spec.variant,
      });
    } else {
      this.pendingEvents.push({ type: 'wave', wave: this.wave, boss: false });
    }
  }

  private spawnSurvivalEnemy(role: EnemyArchetype): void {
    const botId = `wave_${this.wave}_${this.nextBotIdx++}`;
    const spawn = this.pickSpawn(2);
    const bossSpec = role === 'boss' ? this.getBossSpec(this.wave) : null;
    const hp = bossSpec
      ? bossSpec.hp
      : role === 'chaser'
      ? 55
      : role === 'shooter'
      ? 85
      : 180;
    const shield = bossSpec ? bossSpec.shield : getDefaultMaxShield(true, role);
    const weaponPrimary: WeaponId = bossSpec
      ? bossSpec.primaryWeapon
      : role === 'chaser'
      ? 'pistol'
      : role === 'shooter'
      ? 'assault_rifle'
      : 'plasma_launcher';

    const name = bossSpec
      ? bossSpec.name
      : role === 'tank'
      ? 'IRONCLAD'
      : role === 'shooter'
      ? 'RAIDER'
      : 'STALKER';

    const bot: PlayerState = {
      id: botId,
      name,
      team: 2,
      isBot: true,
      botRole: role,
      x: spawn.x,
      y: spawn.y,
      vx: 0,
      vy: 0,
      aimAngle: 0,
      hp,
      maxHp: hp,
      shield,
      maxShield: shield,
      alive: true,
      deathCamTimer: 0,
      lastKillerId: null,
      respawnTimer: 0,
      spawnShieldTimer: 0.4,
      lastDamagedTimer: 10,
      weapons: [createWeaponSlot(weaponPrimary), createWeaponSlot('shotgun')],
      activeSlot: 0,
      reloadTimer: 0,
      fireCooldown: 0,
      meleeCooldown: 0,
      grenades: 0,
      grenadeCooldown: 0,
      dashCooldown: 0,
      dashTimer: 0,
      speedBoostTimer: 0,
      doubleDamageTimer: 0,
      hitFlashTimer: 0,
      kills: 0,
      deaths: 0,
      captures: 0,
      score: 0,
      shotsFired: 0,
      shotsHit: 0,
      ping: 0,
      connected: true,
      lastProcessedSeq: 0,
      upgrades: createDefaultUpgrades(),
      bossVariant: bossSpec?.variant,
      bossEnraged: bossSpec ? false : undefined,
      bossPhase: role === 'boss' ? 'idle' : undefined,
      bossPhaseTimer: role === 'boss' ? 1.5 : undefined,
    };

    this.players.set(botId, bot);
    this.botMemories.set(botId, createBotMemory());
  }

  queueInput(playerId: string, raw: InputFrame): void {
    const q = this.inputQueues.get(playerId);
    const player = this.players.get(playerId);
    if (!q || !player) return;
    const clean = sanitizeInput(raw);
    if (clean.seq <= player.lastProcessedSeq) return;
    if (q.length > 0 && clean.seq <= q[q.length - 1].seq) return;
    if (q.length < 10) {
      q.push(clean);
    }
  }

  stepTick(): WorldSnapshot {
    this.tick += 1;
    const dt = TICK_DT;

    const hasConnectedHuman = Array.from(this.players.values()).some(
      (p) => !p.isBot && p.connected
    );

    if (this.phase === 'playing' && hasConnectedHuman) {
      // Match timer (PvP modes)
      if (this.config.mode === 'survival') {
        this.stepSurvivalDirector(dt);
        if (this.upgradeChoiceActive) {
          return this.buildSnapshot(true);
        }
      } else if (this.config.mode !== 'practice') {
        this.timeLeft = Math.max(0, this.timeLeft - dt);
        if (this.timeLeft <= 0) {
          this.endMatchByTimer();
        }
      }

      this.stepHazards(dt);
      this.stepBarrels(dt);

      for (const ks of this.killStreaks.values()) {
        if (ks.timer > 0) {
          ks.timer = Math.max(0, ks.timer - dt);
          if (ks.timer === 0) ks.multi = 0;
        }
      }

      const playerList = Array.from(this.players.values());

      // Process player inputs & movement
      for (const p of playerList) {
        if (!p.alive) {
          if (p.deathCamTimer > 0) {
            p.deathCamTimer = Math.max(0, p.deathCamTimer - dt);
            continue;
          }
          p.respawnTimer -= dt;
          if (p.respawnTimer <= 0) {
            if (p.botRole === 'dummy') {
              const spec = PRACTICE_DUMMIES.find((d) => d.id === p.id);
              p.alive = true;
              p.hp = p.maxHp;
              p.shield = p.maxShield;
              p.vx = 0;
              p.vy = 0;
              p.respawnTimer = 0;
              p.spawnShieldTimer = 0;
              p.lastDamagedTimer = 10;
              p.hitFlashTimer = 0;
              if (spec) {
                const t = this.tick * TICK_DT;
                p.x = spec.x;
                p.y = spec.y + Math.sin(t * spec.speed + spec.phase) * spec.ampY;
              }
              continue;
            }
            // Wave enemies don't respawn; they get pruned
            if (p.isBot && p.botRole) {
              this.players.delete(p.id);
              this.botMemories.delete(p.id);
              continue;
            }
            this.respawnPlayer(p, false);
          }
          continue;
        }

        if (p.botRole === 'dummy') {
          const spec = PRACTICE_DUMMIES.find((d) => d.id === p.id);
          if (spec) {
            const t = this.tick * TICK_DT;
            const targetY = spec.y + Math.sin(t * spec.speed + spec.phase) * spec.ampY;
            p.vx = 0;
            p.vy = spec.ampY > 0 ? (targetY - p.y) / dt : 0;
            p.x = spec.x;
            p.y = targetY;
            const human = playerList.find((h) => !h.isBot && h.alive);
            if (human) {
              p.aimAngle = Math.atan2(human.y - p.y, human.x - p.x);
            }
          }
          stepPlayerVitals(p, dt);
          continue;
        }

        let input: InputFrame;
        let bossActions: BossAction[] | undefined;

        if (p.isBot) {
          const mem = this.botMemories.get(p.id) ?? createBotMemory();
          this.botMemories.set(p.id, mem);
          const ai = computeBotInput(
            p,
            mem,
            playerList,
            this.pickups,
            this.flags,
            this.config.mode,
            this.map,
            this.grid,
            dt
          );
          input = ai.input;
          bossActions = ai.bossActions;
        } else {
          const q = this.inputQueues.get(p.id);
          if (q && q.length > 0) {
            input = q.shift()!;
            this.latestInputs.set(p.id, input);
          } else {
            input = this.latestInputs.get(p.id) ?? {
              seq: p.lastProcessedSeq,
              tick: this.tick,
              moveX: 0,
              moveY: 0,
              aimAngle: p.aimAngle,
              fire: false,
              reload: false,
              swap: false,
              grenade: false,
              melee: false,
              interact: false,
              dash: false,
            };
            // Don't auto-repeat one-shot edge actions if packet dropped
            input = { ...input, swap: false, grenade: false, melee: false, interact: false, dash: false };
          }
          p.lastProcessedSeq = Math.max(p.lastProcessedSeq, input.seq);
        }

        p.aimAngle = input.aimAngle;
        this.stepPlayerCooldowns(p, dt);
        const dashAngle = stepPlayerDash(p, input, dt);
        if (dashAngle !== null) {
          this.pendingEvents.push({
            type: 'dash',
            x: p.x,
            y: p.y,
            angle: dashAngle,
            playerId: p.id,
          });
        }
        stepPlayerVitals(p, dt);
        stepPlayerMovement(
          p,
          input,
          dt,
          this.grid,
          this.map.width,
          this.map.height,
          this.barrels,
          this.hazards
        );

        if (bossActions && bossActions.length > 0) {
          for (const action of bossActions) {
            this.executeBossAction(p, action);
          }
        }

        this.processPlayerActions(p, input);
      }

      this.stepProjectiles(dt);
      this.stepGrenades(dt);
      this.stepBossMortars(dt);
      this.stepBossEnrageChecks();
      this.stepPickups(dt);
      this.stepFlags(dt);
      this.checkWinConditions();
    }

    return this.buildSnapshot(true);
  }

  private stepSurvivalDirector(dt: number): void {
    if (this.upgradeChoiceActive) {
      // Remove disconnected/departed humans so they can't stall selection
      for (const pid of Array.from(this.upgradeOffers.keys())) {
        const p = this.players.get(pid);
        if (!p || !p.connected) {
          this.upgradeOffers.delete(pid);
        }
      }

      this.upgradeTimer = Math.max(0, this.upgradeTimer - dt);
      if (this.upgradeTimer <= 0) {
        // Time limit hit: auto-select a random option from each unpicked offer
        for (const [pid, opts] of Array.from(this.upgradeOffers.entries())) {
          if (opts.length > 0) {
            const pick = opts[Math.floor(Math.random() * opts.length)];
            this.applyPlayerUpgrade(pid, pick);
          } else {
            this.upgradeOffers.delete(pid);
          }
        }
      }

      if (this.upgradeOffers.size === 0) {
        this.upgradeChoiceActive = false;
        this.upgradeTimer = 0;
        this.startNextWave();
      }
      return;
    }

    const humansAlive = Array.from(this.players.values()).some((p) => !p.isBot && p.alive);
    const humansPresent = Array.from(this.players.values()).some((p) => !p.isBot);
    if (humansPresent && !humansAlive) {
      this.phase = 'ended';
      this.winnerText = `SQUAD WIPED ON WAVE ${this.wave}`;
      return;
    }

    const activeEnemies = Array.from(this.players.values()).filter(
      (p) => p.isBot && p.botRole && p.alive
    ).length;

    if (this.waveSpawnQueue.length > 0) {
      this.waveCooldown -= dt;
      if (this.waveCooldown <= 0 && activeEnemies < 8) {
        const nextRole = this.waveSpawnQueue.shift()!;
        this.spawnSurvivalEnemy(nextRole);
        this.waveCooldown = 0.75;
      }
    } else if (activeEnemies === 0) {
      // Respawn fallen human squadmates between waves
      for (const p of this.players.values()) {
        if (!p.isBot && !p.alive) {
          this.respawnPlayer(p, false);
        }
      }
      if (this.wave > 0 && humansPresent) {
        this.beginUpgradePhase();
      } else {
        this.startNextWave();
      }
    }
  }

  private beginUpgradePhase(): void {
    this.projectiles = [];
    this.grenades = [];
    this.pendingMortars = [];
    this.upgradeOffers.clear();

    const pool = SURVIVAL_UPGRADES.map((u) => u.id);
    for (const p of this.players.values()) {
      if (p.isBot || !p.connected) continue;
      // Fisher-Yates shuffle a copy to pick 3 distinct random upgrades
      const shuffled = [...pool];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      this.upgradeOffers.set(p.id, shuffled.slice(0, 3));
    }

    if (this.upgradeOffers.size === 0) {
      this.startNextWave();
      return;
    }

    this.upgradeChoiceActive = true;
    this.upgradeTimer = UPGRADE_PICK_TIMEOUT;
  }

  pickUpgrade(playerId: string, upgradeId: UpgradeId): boolean {
    if (
      this.phase !== 'playing' ||
      this.config.mode !== 'survival' ||
      !this.upgradeChoiceActive
    ) {
      return false;
    }
    const offered = this.upgradeOffers.get(playerId);
    if (!offered || !offered.includes(upgradeId)) return false;

    const applied = this.applyPlayerUpgrade(playerId, upgradeId);
    if (this.upgradeOffers.size === 0) {
      this.upgradeChoiceActive = false;
      this.upgradeTimer = 0;
      this.startNextWave();
    }
    return applied;
  }

  private applyPlayerUpgrade(playerId: string, upgradeId: UpgradeId): boolean {
    const p = this.players.get(playerId);
    this.upgradeOffers.delete(playerId);
    if (!p) return false;

    const u = p.upgrades;
    const def = SURVIVAL_UPGRADES.find((item) => item.id === upgradeId);
    if (!def) return false;

    switch (upgradeId) {
      case 'fast_reload':
        u.reloadMult = Math.max(0.35, Number((u.reloadMult * 0.8).toFixed(3)));
        break;
      case 'max_shield':
        p.maxShield += 25;
        p.shield = Math.max(p.shield, p.maxShield);
        break;
      case 'big_grenades':
        u.grenadeRadiusMult = Math.min(2.2, Number((u.grenadeRadiusMult * 1.3).toFixed(3)));
        u.grenadeDamageMult = Math.min(2.0, Number((u.grenadeDamageMult * 1.15).toFixed(3)));
        u.maxGrenades = Math.min(6, u.maxGrenades + 1);
        p.grenades = Math.min(u.maxGrenades, p.grenades + 1);
        break;
      case 'damage_boost':
        u.damageMult = Math.min(2.5, Number((u.damageMult * 1.12).toFixed(3)));
        break;
      case 'move_speed':
        u.speedMult = Math.min(1.55, Number((u.speedMult * 1.1).toFixed(3)));
        break;
      case 'vitality':
        p.maxHp += 25;
        p.hp = p.maxHp;
        break;
      case 'dash_cooldown':
        u.dashCooldownMult = Math.max(0.4, Number((u.dashCooldownMult * 0.8).toFixed(3)));
        break;
      case 'shield_regen':
        u.shieldRegenMult = Math.min(3.0, Number((u.shieldRegenMult * 1.35).toFixed(3)));
        break;
    }
    u.picks += 1;

    this.pendingEvents.push({
      type: 'upgrade_picked',
      playerId: p.id,
      upgradeId,
      title: def.title,
    });
    return true;
  }

  private stepPlayerCooldowns(p: PlayerState, dt: number): void {
    if (p.fireCooldown > 0) p.fireCooldown = Math.max(0, p.fireCooldown - dt);
    if (p.meleeCooldown > 0) p.meleeCooldown = Math.max(0, p.meleeCooldown - dt);
    if (p.grenadeCooldown > 0) p.grenadeCooldown = Math.max(0, p.grenadeCooldown - dt);

    if (p.reloadTimer > 0) {
      p.reloadTimer -= dt;
      if (p.reloadTimer <= 0) {
        p.reloadTimer = 0;
        const slot = p.weapons[p.activeSlot];
        const cfg = WEAPONS[slot.id];
        const need = cfg.magSize - slot.mag;
        const take = Math.min(need, slot.reserve);
        slot.mag += take;
        slot.reserve -= take;
      }
    }
  }

  private processPlayerActions(p: PlayerState, input: InputFrame): void {
    const wasFire = this.prevFireHeld.get(p.id) ?? false;
    const wasSwap = this.prevSwapHeld.get(p.id) ?? false;
    const wasGrenade = this.prevGrenadeHeld.get(p.id) ?? false;
    const wasMelee = this.prevMeleeHeld.get(p.id) ?? false;
    const wasInteract = this.prevInteractHeld.get(p.id) ?? false;

    this.prevFireHeld.set(p.id, input.fire);
    this.prevSwapHeld.set(p.id, input.swap);
    this.prevGrenadeHeld.set(p.id, input.grenade);
    this.prevMeleeHeld.set(p.id, input.melee);
    this.prevInteractHeld.set(p.id, input.interact);

    // Weapon swap (cancels active reload)
    if (input.swap && !wasSwap) {
      p.activeSlot = p.activeSlot === 0 ? 1 : 0;
      p.reloadTimer = 0;
      p.fireCooldown = Math.min(p.fireCooldown, 0.14);
    }

    // Forced-choice weapon pickup via interact key (E)
    if (input.interact && !wasInteract) {
      this.tryInteractWeaponPickup(p);
    }

    // Reload (instant reload + endless reserve/grenades in Practice Range)
    const slot = p.weapons[p.activeSlot];
    const cfg = WEAPONS[slot.id];
    const isPracticeHuman = this.config.mode === 'practice' && !p.isBot;
    if (isPracticeHuman) {
      slot.reserve = cfg.reserveMax;
      p.grenades = p.upgrades.maxGrenades;
    }
    const reloadDur = isPracticeHuman ? 0 : cfg.reloadTime * p.upgrades.reloadMult;
    if (input.reload && p.reloadTimer <= 0 && slot.mag < cfg.magSize && slot.reserve > 0) {
      if (isPracticeHuman) {
        slot.mag = cfg.magSize;
        p.reloadTimer = 0;
      } else {
        p.reloadTimer = reloadDur;
      }
    }

    // Melee attack
    if (input.melee && !wasMelee && p.meleeCooldown <= 0) {
      this.performMelee(p);
    }

    // Grenade throw
    if (input.grenade && !wasGrenade && p.grenadeCooldown <= 0 && p.grenades > 0) {
      this.throwGrenade(p);
    }

    // Firing
    const canTrigger = cfg.auto ? input.fire : input.fire && !wasFire;
    if (canTrigger && p.fireCooldown <= 0 && p.reloadTimer <= 0) {
      if (slot.mag > 0) {
        this.fireWeapon(p);
      } else if (slot.reserve > 0) {
        if (isPracticeHuman) {
          slot.mag = cfg.magSize;
          this.fireWeapon(p);
        } else {
          p.reloadTimer = reloadDur;
        }
      }
    }
  }

  private fireWeapon(p: PlayerState): void {
    const slot = p.weapons[p.activeSlot];
    const cfg = WEAPONS[slot.id];
    const isPracticeHuman = this.config.mode === 'practice' && !p.isBot;
    slot.mag -= 1;
    p.shotsFired += cfg.pellets;
    p.fireCooldown = cfg.fireInterval;

    // Auto-reload when magazine hits zero (instant in Practice Range)
    if (slot.mag === 0 && slot.reserve > 0) {
      if (isPracticeHuman) {
        slot.mag = cfg.magSize;
        p.reloadTimer = 0;
      } else {
        p.reloadTimer = cfg.reloadTime * p.upgrades.reloadMult;
      }
    }

    const isMoving = Math.hypot(p.vx, p.vy) > 25;
    const totalSpread = cfg.spread + (isMoving ? cfg.moveSpread : 0);
    const muzzleDist = PLAYER_RADIUS + 5;
    const spawnX = p.x + Math.cos(p.aimAngle) * muzzleDist;
    const spawnY = p.y + Math.sin(p.aimAngle) * muzzleDist;

    // Ensure muzzle isn't poking through a wall
    const wallCheck = this.grid.segmentHitsWall(p.x, p.y, spawnX, spawnY, 2);
    const safeX = wallCheck.hit ? p.x + Math.cos(p.aimAngle) * 4 : spawnX;
    const safeY = wallCheck.hit ? p.y + Math.sin(p.aimAngle) * 4 : spawnY;
    const ddMult = p.doubleDamageTimer > 0 ? DOUBLE_DAMAGE_MULT : 1.0;
    const baseScaledDamage = Math.round(cfg.damage * p.upgrades.damageMult * ddMult);
    const baseCritChance = p.botRole
      ? 0
      : cfg.id === 'sniper'
      ? 0.24
      : cfg.id === 'shotgun'
      ? 0.1
      : 0.14;
    const critChance = baseCritChance + (baseCritChance > 0 && p.doubleDamageTimer > 0 ? 0.06 : 0);

    for (let i = 0; i < cfg.pellets; i++) {
      const isCrit = critChance > 0 && Math.random() < critChance;
      const projDamage = isCrit ? Math.round(baseScaledDamage * CRIT_MULTIPLIER) : baseScaledDamage;
      const projColor = isCrit ? '#fde047' : p.doubleDamageTimer > 0 ? '#f472b6' : cfg.color;
      const offset = (Math.random() - 0.5) * 2 * totalSpread;
      const angle = p.aimAngle + offset;
      this.projectiles.push({
        id: this.nextProjId++,
        ownerId: p.id,
        team: p.team,
        weaponId: cfg.id,
        x: safeX,
        y: safeY,
        prevX: p.x,
        prevY: p.y,
        vx: Math.cos(angle) * cfg.projectileSpeed,
        vy: Math.sin(angle) * cfg.projectileSpeed,
        damage: projDamage,
        shieldMultiplier: cfg.shieldMultiplier,
        splashRadius: cfg.splashRadius,
        knockback: cfg.knockback,
        distanceLeft: cfg.range,
        radius: isCrit ? cfg.projectileRadius + 0.6 : cfg.projectileRadius,
        color: projColor,
        isCrit,
      });
    }

    this.pendingEvents.push({
      type: 'shot',
      x: safeX,
      y: safeY,
      angle: p.aimAngle,
      weaponId: cfg.id,
      ownerId: p.id,
    });
  }

  private executeBossAction(boss: PlayerState, action: BossAction): void {
    if (action === 'radial') {
      this.fireBossRadialBarrage(boss);
    } else if (action === 'slam') {
      const enraged = Boolean(boss.bossEnraged);
      const radius = enraged ? 128 : 108;
      const dmg = enraged ? 52 : 40;
      const color = boss.bossVariant === 'pyro' ? '#f97316' : boss.bossVariant === 'tempest' ? '#a78bfa' : '#f43f5e';
      this.pendingEvents.push({ type: 'boss_slam', x: boss.x, y: boss.y, radius, color });
      this.detonateSplash(boss.x, boss.y, radius, dmg, 1.25, 290, boss.id, boss.team, 'SHOCKWAVE', color);
    } else if (action === 'volley') {
      this.fireBossRailVolley(boss);
    } else if (action === 'spiral') {
      this.fireBossSpiralTick(boss);
    } else if (action === 'mortar_lock') {
      this.queueBossMortars(boss);
    } else if (action === 'cone') {
      this.fireBossFlameCone(boss);
    }
  }

  private fireBossRadialBarrage(boss: PlayerState): void {
    const enraged = Boolean(boss.bossEnraged);
    const orbs = enraged ? 12 : 8;
    const speed = enraged ? 215 : 190;
    const color =
      boss.bossVariant === 'pyro'
        ? '#f97316'
        : boss.bossVariant === 'tempest'
        ? '#a78bfa'
        : '#f43f5e';
    for (let i = 0; i < orbs; i++) {
      const angle = boss.aimAngle + (Math.PI * 2 * i) / orbs;
      this.projectiles.push({
        id: this.nextProjId++,
        ownerId: boss.id,
        team: boss.team,
        weaponId: 'plasma_launcher',
        x: boss.x + Math.cos(angle) * 14,
        y: boss.y + Math.sin(angle) * 14,
        prevX: boss.x,
        prevY: boss.y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        damage: enraged ? 38 : 34,
        shieldMultiplier: 1.3,
        splashRadius: 38,
        knockback: 140,
        distanceLeft: 400,
        radius: 5,
        color,
      });
    }
    this.pendingEvents.push({
      type: 'shot',
      x: boss.x,
      y: boss.y,
      angle: boss.aimAngle,
      weaponId: 'plasma_launcher',
      ownerId: boss.id,
    });
  }

  private fireBossRailVolley(boss: PlayerState): void {
    const enraged = Boolean(boss.bossEnraged);
    const count = enraged ? 5 : 3;
    const spread = 0.135;
    const baseAngle = boss.bossChargeAngle ?? boss.aimAngle;
    const speed = enraged ? 620 : 540;
    for (let i = 0; i < count; i++) {
      const offset = (i - (count - 1) / 2) * spread;
      const angle = baseAngle + offset;
      this.projectiles.push({
        id: this.nextProjId++,
        ownerId: boss.id,
        team: boss.team,
        weaponId: 'sniper',
        x: boss.x + Math.cos(angle) * 16,
        y: boss.y + Math.sin(angle) * 16,
        prevX: boss.x,
        prevY: boss.y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        damage: enraged ? 34 : 28,
        shieldMultiplier: 1.45,
        splashRadius: 0,
        knockback: 110,
        distanceLeft: 560,
        radius: 3.5,
        color: '#22d3ee',
      });
    }
    this.pendingEvents.push({
      type: 'shot',
      x: boss.x,
      y: boss.y,
      angle: baseAngle,
      weaponId: 'sniper',
      ownerId: boss.id,
    });
  }

  private fireBossSpiralTick(boss: PlayerState): void {
    const enraged = Boolean(boss.bossEnraged);
    const arms = enraged ? 3 : 2;
    const baseAngle = boss.bossSpiralAngle ?? boss.aimAngle;
    const speed = enraged ? 235 : 205;
    for (let i = 0; i < arms; i++) {
      const angle = baseAngle + (Math.PI * 2 * i) / arms;
      this.projectiles.push({
        id: this.nextProjId++,
        ownerId: boss.id,
        team: boss.team,
        weaponId: 'plasma_launcher',
        x: boss.x + Math.cos(angle) * 14,
        y: boss.y + Math.sin(angle) * 14,
        prevX: boss.x,
        prevY: boss.y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        damage: 20,
        shieldMultiplier: 1.15,
        splashRadius: 0,
        knockback: 45,
        distanceLeft: 390,
        radius: 4,
        color: '#c084fc',
      });
    }
  }

  private fireBossFlameCone(boss: PlayerState): void {
    const enraged = Boolean(boss.bossEnraged);
    const pellets = enraged ? 4 : 3;
    const spread = 0.24;
    const speed = 260;
    for (let i = 0; i < pellets; i++) {
      const offset = ((i - (pellets - 1) / 2) / Math.max(1, pellets - 1)) * spread;
      const angle = boss.aimAngle + offset;
      this.projectiles.push({
        id: this.nextProjId++,
        ownerId: boss.id,
        team: boss.team,
        weaponId: 'shotgun',
        x: boss.x + Math.cos(angle) * 15,
        y: boss.y + Math.sin(angle) * 15,
        prevX: boss.x,
        prevY: boss.y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        damage: enraged ? 16 : 13,
        shieldMultiplier: 1.0,
        splashRadius: 0,
        knockback: 35,
        distanceLeft: 235,
        radius: 4.5,
        color: '#fb923c',
      });
    }
  }

  private queueBossMortars(boss: PlayerState): void {
    const enraged = Boolean(boss.bossEnraged);
    const count = enraged ? 5 : 3;
    const maxFuse = enraged ? 1.1 : 1.25;
    const radius = enraged ? 60 : 52;
    const targets = Array.from(this.players.values()).filter((p) => !p.isBot && p.alive);
    const margin = 48;

    for (let i = 0; i < count; i++) {
      const anchor = targets.length > 0 ? targets[i % targets.length] : boss;
      const scatterAngle = Math.random() * Math.PI * 2;
      const scatterDist = i === 0 ? 12 : 34 + Math.random() * 58;
      const tx = Math.max(margin, Math.min(this.map.width - margin, anchor.x + Math.cos(scatterAngle) * scatterDist));
      const ty = Math.max(margin, Math.min(this.map.height - margin, anchor.y + Math.sin(scatterAngle) * scatterDist));
      this.pendingMortars.push({
        bossId: boss.id,
        team: boss.team,
        x: tx,
        y: ty,
        radius,
        fuse: maxFuse + i * 0.08,
        maxFuse: maxFuse + i * 0.08,
      });
    }
  }

  private stepBossMortars(dt: number): void {
    const active: typeof this.pendingMortars = [];
    const byBoss = new Map<string, Array<{ x: number; y: number; radius: number; progress: number }>>();

    for (const m of this.pendingMortars) {
      const boss = this.players.get(m.bossId);
      if (!boss || !boss.alive) continue;
      m.fuse -= dt;
      if (m.fuse <= 0) {
        this.detonateSplash(
          m.x,
          m.y,
          m.radius,
          boss.bossEnraged ? 46 : 38,
          1.2,
          210,
          m.bossId,
          m.team,
          'MORTAR',
          '#fb923c'
        );
      } else {
        active.push(m);
        const list = byBoss.get(m.bossId) ?? [];
        list.push({
          x: Math.round(m.x),
          y: Math.round(m.y),
          radius: m.radius,
          progress: Math.max(0, Math.min(1, 1 - m.fuse / m.maxFuse)),
        });
        byBoss.set(m.bossId, list);
      }
    }
    this.pendingMortars = active;

    for (const p of this.players.values()) {
      if (p.botRole !== 'boss') continue;
      const list = byBoss.get(p.id);
      p.bossTargetPoints = list && list.length > 0 ? list : undefined;
    }
  }

  private stepBossEnrageChecks(): void {
    for (const p of this.players.values()) {
      if (p.botRole !== 'boss' || !p.alive || p.bossEnraged) continue;
      if (p.hp <= p.maxHp * 0.5) {
        p.bossEnraged = true;
        p.shield = Math.min(p.maxShield, p.shield + Math.round(p.maxShield * 0.22));
        const variant = p.bossVariant ?? 'juggernaut';
        const color = variant === 'pyro' ? '#f97316' : variant === 'tempest' ? '#c084fc' : '#f43f5e';
        this.pendingEvents.push({
          type: 'boss_enrage',
          bossId: p.id,
          name: p.name,
          variant,
          x: p.x,
          y: p.y,
        });
        this.pendingEvents.push({
          type: 'boss_slam',
          x: p.x,
          y: p.y,
          radius: 96,
          color,
        });
      }
    }
  }

  private performMelee(p: PlayerState): void {
    p.meleeCooldown = MELEE_CONFIG.cooldown;
    p.vx += Math.cos(p.aimAngle) * MELEE_CONFIG.lungeSpeed;
    p.vy += Math.sin(p.aimAngle) * MELEE_CONFIG.lungeSpeed;

    const fx = Math.cos(p.aimAngle);
    const fy = Math.sin(p.aimAngle);
    let landed = false;

    for (const target of this.players.values()) {
      if (target.id === p.id || !target.alive) continue;
      if (this.config.mode !== 'ffa' && target.team === p.team) continue;

      const dx = target.x - p.x;
      const dy = target.y - p.y;
      const dist = Math.hypot(dx, dy);
      if (dist > MELEE_CONFIG.range + PLAYER_RADIUS) continue;

      const dot = dist > 0.01 ? (dx / dist) * fx + (dy / dist) * fy : 1;
      if (dot < MELEE_CONFIG.arcCos) continue;
      if (!this.grid.hasLineOfSight(p.x, p.y, target.x, target.y)) continue;

      landed = true;
      const baseDmg = p.botRole === 'chaser' ? 32 : p.botRole === 'boss' ? 58 : MELEE_CONFIG.damage;
      const dmg = Math.round(baseDmg * (p.doubleDamageTimer > 0 ? DOUBLE_DAMAGE_MULT : 1.0));
      const res = applyDamageToPlayer(target, dmg, MELEE_CONFIG.shieldMultiplier);
      if (dist > 0.01) {
        target.vx += (dx / dist) * MELEE_CONFIG.knockback;
        target.vy += (dy / dist) * MELEE_CONFIG.knockback;
      }
      if (res.totalApplied > 0) {
        this.pendingEvents.push({
          type: 'hit',
          x: target.x,
          y: target.y,
          damage: res.totalApplied,
          shieldHit: res.shieldHit,
          shieldBreak: res.shieldBreak,
          killed: res.killed,
          targetId: target.id,
          attackerId: p.id,
        });
      }
      if (res.killed) {
        this.handleKill(p, target, 'MELEE');
      }
    }

    for (const barrel of this.barrels) {
      if (!barrel.active) continue;
      const dx = barrel.x - p.x;
      const dy = barrel.y - p.y;
      const dist = Math.hypot(dx, dy);
      if (dist > MELEE_CONFIG.range + barrel.radius) continue;
      const dot = dist > 0.01 ? (dx / dist) * fx + (dy / dist) * fy : 1;
      if (dot < MELEE_CONFIG.arcCos) continue;
      if (!this.grid.hasLineOfSight(p.x, p.y, barrel.x, barrel.y)) continue;

      landed = true;
      this.damageBarrel(barrel, MELEE_CONFIG.damage, p.id, p.team);
    }

    this.pendingEvents.push({
      type: 'melee',
      x: p.x + fx * 14,
      y: p.y + fy * 14,
      angle: p.aimAngle,
      ownerId: p.id,
      hit: landed,
    });
  }

  private throwGrenade(p: PlayerState): void {
    p.grenades -= 1;
    p.grenadeCooldown = GRENADE_CONFIG.cooldown;

    const spawnX = p.x + Math.cos(p.aimAngle) * (PLAYER_RADIUS + 4);
    const spawnY = p.y + Math.sin(p.aimAngle) * (PLAYER_RADIUS + 4);
    const wallHit = this.grid.segmentHitsWall(p.x, p.y, spawnX, spawnY, GRENADE_CONFIG.radius);

    this.grenades.push({
      id: this.nextGrenadeId++,
      ownerId: p.id,
      team: p.team,
      x: wallHit.hit ? p.x : spawnX,
      y: wallHit.hit ? p.y : spawnY,
      vx: Math.cos(p.aimAngle) * GRENADE_CONFIG.throwSpeed + p.vx * 0.25,
      vy: Math.sin(p.aimAngle) * GRENADE_CONFIG.throwSpeed + p.vy * 0.25,
      fuse: GRENADE_CONFIG.fuseTime,
    });
  }

  private stepProjectiles(dt: number): void {
    const surviving: ProjectileState[] = [];
    const playersArr = Array.from(this.players.values());

    for (const proj of this.projectiles) {
      proj.prevX = proj.x;
      proj.prevY = proj.y;
      const stepX = proj.vx * dt;
      const stepY = proj.vy * dt;
      const stepDist = Math.hypot(stepX, stepY);
      const nextX = proj.x + stepX;
      const nextY = proj.y + stepY;

      // Check wall hit first
      const wallHit = this.grid.segmentHitsWall(proj.x, proj.y, nextX, nextY, 0);
      let hitT = wallHit.hit ? wallHit.t : 1.001;
      let hitKind: 'none' | 'wall' | 'player' | 'barrel' | 'hazard' = wallHit.hit ? 'wall' : 'none';
      let hitPlayer: PlayerState | null = null;
      let hitBarrel: BarrelState | null = null;
      let hitNormal = { nx: wallHit.nx, ny: wallHit.ny };

      for (const h of this.hazards) {
        const res = segmentIntersectsAABB(proj.x, proj.y, nextX, nextY, h.x, h.y, h.w, h.h);
        if (res && res.t < hitT) {
          hitT = res.t;
          hitKind = 'hazard';
          hitNormal = { nx: res.nx, ny: res.ny };
        }
      }

      for (const b of this.barrels) {
        if (!b.active) continue;
        const res = segmentHitsCircle(
          proj.x,
          proj.y,
          nextX,
          nextY,
          b.x,
          b.y,
          b.radius + proj.radius
        );
        if (res.hit && res.t < hitT) {
          hitT = res.t;
          hitKind = 'barrel';
          hitBarrel = b;
        }
      }

      for (const target of playersArr) {
        if (!target.alive || target.id === proj.ownerId) continue;
        if (this.config.mode !== 'ffa' && target.team === proj.team) continue;

        const res = segmentHitsCircle(
          proj.x,
          proj.y,
          nextX,
          nextY,
          target.x,
          target.y,
          PLAYER_RADIUS + proj.radius
        );
        if (res.hit && res.t < hitT) {
          hitT = res.t;
          hitKind = 'player';
          hitPlayer = target;
          hitBarrel = null;
        }
      }

      if (hitKind === 'player' && hitPlayer) {
        const ix = proj.x + stepX * hitT;
        const iy = proj.y + stepY * hitT;
        if (proj.splashRadius > 0) {
          this.detonateSplash(
            ix,
            iy,
            proj.splashRadius,
            proj.damage,
            proj.shieldMultiplier,
            proj.knockback,
            proj.ownerId,
            proj.team,
            WEAPONS[proj.weaponId].shortName,
            proj.color,
            true
          );
        } else {
          const attacker = this.players.get(proj.ownerId);
          const dmgRes = applyDamageToPlayer(hitPlayer, proj.damage, proj.shieldMultiplier);
          const vLen = Math.max(1, Math.hypot(proj.vx, proj.vy));
          hitPlayer.vx += (proj.vx / vLen) * proj.knockback;
          hitPlayer.vy += (proj.vy / vLen) * proj.knockback;
          if (dmgRes.totalApplied > 0) {
            if (
              attacker &&
              hitPlayer.id !== proj.ownerId &&
              (this.config.mode === 'ffa' || hitPlayer.team !== proj.team)
            ) {
              attacker.shotsHit += 1;
            }
            this.pendingEvents.push({
              type: 'hit',
              x: ix,
              y: iy,
              damage: dmgRes.totalApplied,
              shieldHit: dmgRes.shieldHit,
              shieldBreak: dmgRes.shieldBreak,
              killed: dmgRes.killed,
              crit: Boolean(proj.isCrit),
              targetId: hitPlayer.id,
              attackerId: proj.ownerId,
            });
          }
          if (dmgRes.killed) {
            this.handleKill(attacker ?? null, hitPlayer, WEAPONS[proj.weaponId].shortName);
          }
        }
        continue;
      }

      if (hitKind === 'barrel' && hitBarrel) {
        const ix = proj.x + stepX * hitT;
        const iy = proj.y + stepY * hitT;
        if (proj.splashRadius > 0) {
          this.detonateSplash(
            ix,
            iy,
            proj.splashRadius,
            proj.damage,
            proj.shieldMultiplier,
            proj.knockback,
            proj.ownerId,
            proj.team,
            WEAPONS[proj.weaponId].shortName,
            proj.color,
            true
          );
        } else {
          this.damageBarrel(hitBarrel, proj.damage, proj.ownerId, proj.team);
        }
        continue;
      }

      if (hitKind === 'wall' || hitKind === 'hazard') {
        if (proj.splashRadius > 0) {
          const ix = proj.x + stepX * hitT + hitNormal.nx * 2;
          const iy = proj.y + stepY * hitT + hitNormal.ny * 2;
          this.detonateSplash(
            ix,
            iy,
            proj.splashRadius,
            proj.damage,
            proj.shieldMultiplier,
            proj.knockback,
            proj.ownerId,
            proj.team,
            WEAPONS[proj.weaponId].shortName,
            proj.color,
            true
          );
        }
        continue;
      }

      proj.x = nextX;
      proj.y = nextY;
      proj.distanceLeft -= stepDist;
      if (proj.distanceLeft > 0) {
        surviving.push(proj);
      }
    }

    this.projectiles = surviving;
  }

  private stepGrenades(dt: number): void {
    const remaining: GrenadeState[] = [];
    for (const g of this.grenades) {
      const exploded = stepGrenade(
        g,
        dt,
        this.grid,
        this.map.width,
        this.map.height,
        this.hazards
      );
      if (exploded) {
        const owner = this.players.get(g.ownerId);
        const ownerUpg = owner?.upgrades;
        const ddMult = owner && owner.doubleDamageTimer > 0 ? DOUBLE_DAMAGE_MULT : 1.0;
        const gRadius = Math.round(GRENADE_CONFIG.splashRadius * (ownerUpg?.grenadeRadiusMult ?? 1));
        const gDamage = Math.round(GRENADE_CONFIG.maxDamage * (ownerUpg?.grenadeDamageMult ?? 1) * ddMult);
        this.detonateSplash(
          g.x,
          g.y,
          gRadius,
          gDamage,
          GRENADE_CONFIG.shieldMultiplier,
          GRENADE_CONFIG.knockback,
          g.ownerId,
          g.team,
          'FRAG',
          '#fbbf24'
        );
      } else {
        remaining.push(g);
      }
    }
    this.grenades = remaining;
  }

  private detonateSplash(
    x: number,
    y: number,
    radius: number,
    maxDamage: number,
    shieldMult: number,
    knockback: number,
    ownerId: string,
    ownerTeam: TeamId,
    weaponLabel: string,
    color: string,
    countAccuracyHit = false
  ): void {
    this.pendingEvents.push({ type: 'explosion', x, y, radius, color });
    const attacker = this.players.get(ownerId);
    let hitAnyEnemy = false;

    for (const target of this.players.values()) {
      if (!target.alive) continue;
      // Allow self-damage, block friendly fire in team modes
      if (
        target.id !== ownerId &&
        this.config.mode !== 'ffa' &&
        target.team === ownerTeam
      ) {
        continue;
      }
      const dx = target.x - x;
      const dy = target.y - y;
      const dist = Math.hypot(dx, dy);
      if (dist > radius + PLAYER_RADIUS) continue;
      if (!this.grid.hasLineOfSight(x, y, target.x, target.y)) continue;

      const falloff = Math.max(0.25, 1 - dist / (radius + PLAYER_RADIUS));
      const selfMult = target.id === ownerId ? 0.55 : 1.0;
      const raw = maxDamage * falloff * selfMult;
      const res = applyDamageToPlayer(target, raw, shieldMult);

      if (dist > 0.1) {
        target.vx += (dx / dist) * knockback * falloff;
        target.vy += (dy / dist) * knockback * falloff;
      }

      if (res.totalApplied > 0) {
        if (target.id !== ownerId) {
          hitAnyEnemy = true;
        }
        this.pendingEvents.push({
          type: 'hit',
          x: target.x,
          y: target.y,
          damage: res.totalApplied,
          shieldHit: res.shieldHit,
          shieldBreak: res.shieldBreak,
          killed: res.killed,
          targetId: target.id,
          attackerId: ownerId,
        });
      }
      if (res.killed) {
        this.handleKill(attacker ?? null, target, weaponLabel);
      }
    }

    if (countAccuracyHit && hitAnyEnemy && attacker) {
      attacker.shotsHit += 1;
    }

    // Trigger damage & chain reactions on nearby explosive barrels
    for (const barrel of this.barrels) {
      if (!barrel.active) continue;
      const dx = barrel.x - x;
      const dy = barrel.y - y;
      const dist = Math.hypot(dx, dy);
      if (dist > radius + barrel.radius) continue;
      if (!this.grid.hasLineOfSight(x, y, barrel.x, barrel.y)) continue;

      const falloff = Math.max(0.25, 1 - dist / (radius + barrel.radius));
      this.damageBarrel(barrel, maxDamage * falloff, ownerId, ownerTeam);
    }
  }

  private damageBarrel(
    barrel: BarrelState,
    rawDamage: number,
    attackerId: string,
    attackerTeam: TeamId
  ): void {
    if (!barrel.active || rawDamage <= 0) return;

    const applied = Math.max(1, Math.round(rawDamage));
    barrel.hp = Math.max(0, barrel.hp - applied);
    barrel.hitFlashTimer = 0.1;

    this.pendingEvents.push({
      type: 'hit',
      x: barrel.x,
      y: barrel.y,
      damage: applied,
      shieldHit: false,
      killed: false,
      targetId: barrel.id,
      attackerId,
    });

    if (barrel.hp <= 0) {
      // Deactivate BEFORE splash so chain reactions cannot recurse infinitely
      barrel.active = false;
      barrel.respawnTimer = this.config.mode === 'practice' ? 5 : BARREL_RESPAWN_TIME;
      this.detonateSplash(
        barrel.x,
        barrel.y,
        82,
        105,
        1.25,
        260,
        attackerId,
        attackerTeam,
        'BARREL',
        '#fb923c'
      );
    }
  }

  private stepBarrels(dt: number): void {
    for (const b of this.barrels) {
      if (b.hitFlashTimer > 0) {
        b.hitFlashTimer = Math.max(0, b.hitFlashTimer - dt);
      }
      if (!b.active) {
        b.respawnTimer -= dt;
        if (b.respawnTimer <= 0) {
          // Wait briefly if a player is standing right on the barrel pad
          let blocked = false;
          for (const p of this.players.values()) {
            if (!p.alive) continue;
            if (Math.hypot(p.x - b.x, p.y - b.y) < b.radius + PLAYER_RADIUS + 4) {
              blocked = true;
              break;
            }
          }
          if (blocked) {
            b.respawnTimer = 0.5;
          } else {
            b.active = true;
            b.hp = b.maxHp;
            b.respawnTimer = 0;
            b.hitFlashTimer = 0;
          }
        }
      }
    }
  }

  private stepHazards(dt: number): void {
    for (const [key, cd] of this.hazardHitCooldowns.entries()) {
      if (cd - dt <= 0) this.hazardHitCooldowns.delete(key);
      else this.hazardHitCooldowns.set(key, cd - dt);
    }

    const nearbyWalls: Rect[] = [];

    for (let i = 0; i < this.hazards.length; i++) {
      const h = this.hazards[i];
      const cfg = this.map.hazards[i];
      if (!cfg) continue;

      const dir = this.hazardDir.get(h.id) ?? 1;
      const targetX = dir === 1 ? h.x2 : h.x1;
      const targetY = dir === 1 ? h.y2 : h.y1;
      const dx = targetX - h.x;
      const dy = targetY - h.y;
      const dist = Math.hypot(dx, dy);
      const step = cfg.speed * dt;

      if (dist <= step || dist < 0.5) {
        h.x = targetX;
        h.y = targetY;
        const nextDir: 1 | -1 = dir === 1 ? -1 : 1;
        this.hazardDir.set(h.id, nextDir);
        const revX = nextDir === 1 ? h.x2 : h.x1;
        const revY = nextDir === 1 ? h.y2 : h.y1;
        const rdx = revX - h.x;
        const rdy = revY - h.y;
        const rlen = Math.max(1, Math.hypot(rdx, rdy));
        h.vx = (rdx / rlen) * cfg.speed;
        h.vy = (rdy / rlen) * cfg.speed;
      } else {
        h.vx = (dx / dist) * cfg.speed;
        h.vy = (dy / dist) * cfg.speed;
        h.x += h.vx * dt;
        h.y += h.vy * dt;
      }

      for (const p of this.players.values()) {
        if (!p.alive) continue;
        const preX = p.x;
        const preY = p.y;
        const collided = resolveCircleAABB(p, PLAYER_RADIUS, h);
        if (!collided) continue;

        // Check if hazard squeezed the player against a static wall or boundary
        let pinned = false;
        this.grid.queryCircleWalls(p.x, p.y, PLAYER_RADIUS + 2, nearbyWalls);
        for (let w = 0; w < nearbyWalls.length; w++) {
          if (resolveCircleAABB(p, PLAYER_RADIUS, nearbyWalls[w])) {
            pinned = true;
          }
        }
        if (
          p.x < PLAYER_RADIUS ||
          p.x > this.map.width - PLAYER_RADIUS ||
          p.y < PLAYER_RADIUS ||
          p.y > this.map.height - PLAYER_RADIUS
        ) {
          pinned = true;
          p.x = Math.max(PLAYER_RADIUS, Math.min(this.map.width - PLAYER_RADIUS, p.x));
          p.y = Math.max(PLAYER_RADIUS, Math.min(this.map.height - PLAYER_RADIUS, p.y));
        }

        const pushX = p.x - preX;
        const pushY = p.y - preY;
        const pushLen = Math.hypot(pushX, pushY);
        if (pushLen > 0.01) {
          p.vx += (pushX / pushLen) * 180 + h.vx * 0.6;
          p.vy += (pushY / pushLen) * 180 + h.vy * 0.6;
        }

        const cdKey = `${h.id}:${p.id}`;
        if ((this.hazardHitCooldowns.get(cdKey) ?? 0) <= 0) {
          this.hazardHitCooldowns.set(cdKey, HAZARD_HIT_COOLDOWN);
          const dmg = pinned ? Math.max(cfg.damage, 75) : cfg.damage;
          const res = applyDamageToPlayer(p, dmg, 1.0);
          if (res.totalApplied > 0) {
            this.pendingEvents.push({
              type: 'hit',
              x: p.x,
              y: p.y,
              damage: res.totalApplied,
              shieldHit: res.shieldHit,
              shieldBreak: res.shieldBreak,
              killed: res.killed,
              targetId: p.id,
              attackerId: 'ENV_HAZARD',
            });
          }
          if (res.killed) {
            this.handleKill(null, p, cfg.kind === 'piston' ? 'PISTON' : 'CRUSHER');
          }
        }
      }
    }
  }

  private handleKill(killer: PlayerState | null, victim: PlayerState, weapon: string): void {
    victim.deaths += 1;
    const isSelfKill = killer !== null && killer.id === victim.id;
    const hasEnemyKiller = killer !== null && !isSelfKill;
    victim.deathCamTimer = !victim.isBot && hasEnemyKiller ? DEATH_CAM_TIME : 0;
    victim.lastKillerId = hasEnemyKiller ? killer.id : null;
    victim.respawnTimer = victim.botRole === 'dummy' ? 1.1 : RESPAWN_TIME;
    this.dropCarriedFlag(victim.id);
    this.killStreaks.delete(victim.id);

    if (killer && !isSelfKill) {
      killer.kills += 1;
      const bossBonus = 500 + Math.max(0, Math.floor(this.wave / 5) - 1) * 150;
      killer.score += victim.botRole === 'boss' ? bossBonus : 100;
      if (this.config.mode === 'tdm') {
        if (killer.team === 1) this.teamScores.alpha += 1;
        else if (killer.team === 2) this.teamScores.bravo += 1;
      }

      if (victim.botRole !== 'dummy') {
        let ks = this.killStreaks.get(killer.id);
        if (!ks) {
          ks = { streak: 0, multi: 0, timer: 0 };
          this.killStreaks.set(killer.id, ks);
        }
        ks.streak += 1;
        ks.multi = ks.timer > 0 ? ks.multi + 1 : 1;
        ks.timer = 4.5;

        let label: string | null = null;
        let tier = 0;
        if (ks.multi === 2) {
          label = 'DOUBLE KILL';
          tier = 1;
        } else if (ks.multi === 3) {
          label = 'TRIPLE KILL';
          tier = 2;
        } else if (ks.multi >= 4 || (ks.streak >= 5 && ks.streak % 5 === 0)) {
          label = 'RAMPAGE';
          tier = 3;
        }

        if (label && tier > 0) {
          this.pendingEvents.push({
            type: 'killstreak',
            playerId: killer.id,
            playerName: killer.name,
            label,
            tier,
          });
        }
      }
    } else if (isSelfKill) {
      victim.score = Math.max(0, victim.score - 50);
    }

    const killerName = !killer ? 'ENVIRONMENT' : isSelfKill ? `${victim.name} (SELF)` : killer.name;
    this.killFeed.unshift({
      id: this.nextKillId++,
      killerName,
      killerTeam: killer ? killer.team : 0,
      victimName: victim.name,
      victimTeam: victim.team,
      weapon,
      time: Date.now(),
    });
    if (this.killFeed.length > 5) this.killFeed.pop();

    this.pendingEvents.push({
      type: 'death',
      x: victim.x,
      y: victim.y,
      victimId: victim.id,
      killerId: killer?.id ?? '',
      killerName: killer?.name,
      weapon,
    });
  }

  private tryInteractWeaponPickup(p: PlayerState): void {
    for (const pickup of this.pickups) {
      if (!pickup.active || pickup.type !== 'weapon' || !pickup.weaponId) continue;
      if (Math.hypot(p.x - pickup.x, p.y - pickup.y) > 26) continue;

      // If already carrying this weapon in either slot, refill ammo instead of swapping
      const existingIdx = p.weapons.findIndex((w) => w.id === pickup.weaponId);
      if (existingIdx !== -1) {
        const slot = p.weapons[existingIdx];
        slot.reserve = WEAPONS[slot.id].reserveMax;
        if (this.config.mode !== 'practice') {
          pickup.active = false;
          pickup.respawnTimer = PICKUP_RESPAWN.weapon;
        }
        this.pendingEvents.push({
          type: 'pickup',
          x: pickup.x,
          y: pickup.y,
          playerId: p.id,
          label: `+${WEAPONS[slot.id].shortName} AMMO`,
        });
        return;
      }

      // Forced choice: replace currently equipped weapon
      p.weapons[p.activeSlot] = createWeaponSlot(pickup.weaponId);
      if (this.config.mode === 'practice') {
        p.weapons[p.activeSlot].reserve = WEAPONS[pickup.weaponId].reserveMax;
      } else {
        pickup.active = false;
        pickup.respawnTimer = PICKUP_RESPAWN.weapon;
      }
      p.reloadTimer = 0;
      this.pendingEvents.push({
        type: 'pickup',
        x: pickup.x,
        y: pickup.y,
        playerId: p.id,
        label: `EQUIPPED ${WEAPONS[pickup.weaponId].shortName}`,
      });
      return;
    }
  }

  private stepPickups(dt: number): void {
    const isPractice = this.config.mode === 'practice';
    for (const pickup of this.pickups) {
      if (!pickup.active) {
        pickup.respawnTimer -= dt;
        if (pickup.respawnTimer <= 0) {
          pickup.active = true;
          pickup.respawnTimer = 0;
        }
        continue;
      }

      for (const p of this.players.values()) {
        if (!p.alive || p.botRole) continue; // Wave enemies & dummies ignore pickups
        if (Math.hypot(p.x - pickup.x, p.y - pickup.y) > 22) continue;

        if (pickup.type === 'health' && p.hp < p.maxHp) {
          p.hp = Math.min(p.maxHp, p.hp + 55);
          pickup.active = false;
          pickup.respawnTimer = isPractice ? 3 : PICKUP_RESPAWN.health;
          this.pendingEvents.push({
            type: 'pickup',
            x: pickup.x,
            y: pickup.y,
            playerId: p.id,
            label: '+55 HEALTH',
          });
          break;
        } else if (pickup.type === 'overshield' && p.shield < MAX_OVERSHIELD) {
          p.shield = Math.min(MAX_OVERSHIELD, Math.max(p.shield, p.maxShield) + 75);
          pickup.active = false;
          pickup.respawnTimer = isPractice ? 3 : PICKUP_RESPAWN.overshield;
          this.pendingEvents.push({
            type: 'pickup',
            x: pickup.x,
            y: pickup.y,
            playerId: p.id,
            label: 'OVERSHIELD',
          });
          break;
        } else if (pickup.type === 'speed') {
          p.speedBoostTimer = 8.0;
          pickup.active = false;
          pickup.respawnTimer = isPractice ? 3 : PICKUP_RESPAWN.speed;
          this.pendingEvents.push({
            type: 'pickup',
            x: pickup.x,
            y: pickup.y,
            playerId: p.id,
            label: 'SPEED BOOST',
          });
          break;
        } else if (pickup.type === 'double_damage') {
          p.doubleDamageTimer = DOUBLE_DAMAGE_DURATION;
          pickup.active = false;
          pickup.respawnTimer = isPractice ? 3 : PICKUP_RESPAWN.double_damage;
          this.pendingEvents.push({
            type: 'pickup',
            x: pickup.x,
            y: pickup.y,
            playerId: p.id,
            label: '2X DAMAGE',
          });
          break;
        } else if (pickup.type === 'ammo') {
          const s0 = p.weapons[0];
          const s1 = p.weapons[1];
          const needsAmmo =
            s0.reserve < WEAPONS[s0.id].reserveMax ||
            s1.reserve < WEAPONS[s1.id].reserveMax ||
            p.grenades < p.upgrades.maxGrenades;
          if (needsAmmo) {
            s0.reserve = WEAPONS[s0.id].reserveMax;
            s1.reserve = WEAPONS[s1.id].reserveMax;
            p.grenades = p.upgrades.maxGrenades;
            pickup.active = false;
            pickup.respawnTimer = PICKUP_RESPAWN.ammo;
            this.pendingEvents.push({
              type: 'pickup',
              x: pickup.x,
              y: pickup.y,
              playerId: p.id,
              label: '+AMMO & FRAG',
            });
            break;
          }
        } else if (pickup.type === 'weapon' && pickup.weaponId) {
          // Auto-top-up ammo if already holding that weapon
          const same = p.weapons.find((w) => w.id === pickup.weaponId);
          if (same && same.reserve < WEAPONS[same.id].reserveMax) {
            same.reserve = WEAPONS[same.id].reserveMax;
            pickup.active = false;
            pickup.respawnTimer = PICKUP_RESPAWN.weapon;
            this.pendingEvents.push({
              type: 'pickup',
              x: pickup.x,
              y: pickup.y,
              playerId: p.id,
              label: `+${WEAPONS[same.id].shortName} AMMO`,
            });
            break;
          }
        }
      }
    }
  }

  private stepFlags(dt: number): void {
    if (this.config.mode !== 'ctf') return;

    for (const flag of this.flags) {
      if (flag.carrierId) {
        const carrier = this.players.get(flag.carrierId);
        if (!carrier || !carrier.alive) {
          this.dropCarriedFlag(flag.carrierId);
        } else {
          flag.x = carrier.x;
          flag.y = carrier.y;
          flag.isHome = false;

          // Check capture on carrier's home flag stand
          const homeFlag = this.flags.find((f) => f.team === carrier.team);
          if (
            homeFlag &&
            homeFlag.isHome &&
            Math.hypot(carrier.x - homeFlag.homeX, carrier.y - homeFlag.homeY) < 26
          ) {
            carrier.captures += 1;
            carrier.score += 300;
            if (carrier.team === 1) this.teamScores.alpha += 1;
            else this.teamScores.bravo += 1;

            flag.carrierId = null;
            flag.x = flag.homeX;
            flag.y = flag.homeY;
            flag.isHome = true;
            flag.droppedTimer = 0;

            this.pendingEvents.push({
              type: 'flag',
              team: flag.team,
              action: 'captured',
              actorName: carrier.name,
            });
          }
        }
        continue;
      }

      if (!flag.isHome) {
        flag.droppedTimer -= dt;
        if (flag.droppedTimer <= 0) {
          flag.x = flag.homeX;
          flag.y = flag.homeY;
          flag.isHome = true;
          this.pendingEvents.push({
            type: 'flag',
            team: flag.team,
            action: 'returned',
            actorName: 'AUTO',
          });
          continue;
        }
      }

      for (const p of this.players.values()) {
        if (!p.alive || (p.team !== 1 && p.team !== 2)) continue;
        if (Math.hypot(p.x - flag.x, p.y - flag.y) > 22) continue;

        if (p.team === flag.team && !flag.isHome) {
          flag.x = flag.homeX;
          flag.y = flag.homeY;
          flag.isHome = true;
          flag.droppedTimer = 0;
          this.pendingEvents.push({
            type: 'flag',
            team: flag.team,
            action: 'returned',
            actorName: p.name,
          });
          break;
        } else if (p.team !== flag.team) {
          flag.carrierId = p.id;
          flag.isHome = false;
          this.pendingEvents.push({
            type: 'flag',
            team: flag.team,
            action: 'taken',
            actorName: p.name,
          });
          break;
        }
      }
    }
  }

  private dropCarriedFlag(playerId: string): void {
    for (const flag of this.flags) {
      if (flag.carrierId === playerId) {
        const carrier = this.players.get(playerId);
        flag.carrierId = null;
        flag.droppedTimer = 12.0;
        flag.isHome = false;
        this.pendingEvents.push({
          type: 'flag',
          team: flag.team,
          action: 'dropped',
          actorName: carrier?.name ?? 'CARRIER',
        });
      }
    }
  }

  private checkWinConditions(): void {
    if (this.phase !== 'playing') return;

    if (this.config.mode === 'ffa') {
      for (const p of this.players.values()) {
        if (p.kills >= this.scoreLimit) {
          this.phase = 'ended';
          this.winnerText = `${p.name} WINS (${p.kills} KILLS)`;
          return;
        }
      }
    } else if (this.config.mode === 'tdm' || this.config.mode === 'ctf') {
      if (this.teamScores.alpha >= this.scoreLimit) {
        this.phase = 'ended';
        this.winnerText = 'ALPHA SQUAD VICTORY';
      } else if (this.teamScores.bravo >= this.scoreLimit) {
        this.phase = 'ended';
        this.winnerText = 'BRAVO SQUAD VICTORY';
      }
    }
  }

  private endMatchByTimer(): void {
    this.phase = 'ended';
    if (this.config.mode === 'ffa') {
      const sorted = Array.from(this.players.values()).sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
      const top = sorted[0];
      this.winnerText = top ? `${top.name} WINS (${top.kills} KILLS)` : 'MATCH COMPLETE';
    } else {
      if (this.teamScores.alpha > this.teamScores.bravo) this.winnerText = 'ALPHA SQUAD VICTORY';
      else if (this.teamScores.bravo > this.teamScores.alpha) this.winnerText = 'BRAVO SQUAD VICTORY';
      else this.winnerText = 'DRAW MATCH';
    }
  }

  private respawnPlayer(p: PlayerState, resetLoadout: boolean): void {
    const sp = this.pickSpawn(p.team);
    p.x = sp.x;
    p.y = sp.y;
    p.vx = 0;
    p.vy = 0;
    p.alive = true;
    p.hp = p.maxHp;
    p.shield = p.maxShield;
    p.deathCamTimer = 0;
    p.lastKillerId = null;
    p.respawnTimer = 0;
    p.spawnShieldTimer = 1.25;
    p.lastDamagedTimer = 10;
    p.reloadTimer = 0;
    p.dashCooldown = 0;
    p.dashTimer = 0;
    p.speedBoostTimer = 0;
    p.doubleDamageTimer = 0;
    p.hitFlashTimer = 0;
    this.clearHazardCooldownsForPlayer(p.id);
    if (resetLoadout || !p.isBot) {
      p.weapons = [createWeaponSlot('assault_rifle'), createWeaponSlot('pistol')];
      p.activeSlot = 0;
      p.grenades = p.upgrades.maxGrenades;
    }
  }

  private pickSpawn(team: TeamId): { x: number; y: number } {
    const candidates = this.map.spawns.filter((s) =>
      this.config.mode === 'ffa' ? true : s.team === team || s.team === 0
    );
    const pool = candidates.length > 0 ? candidates : this.map.spawns;

    // Pick spawn farthest from living enemies to prevent spawn trapping
    let best = pool[Math.floor(Math.random() * pool.length)];
    let bestMinDist = -1;

    for (const sp of pool) {
      let minEnemyDist = 9999;
      for (const other of this.players.values()) {
        if (!other.alive) continue;
        if (this.config.mode !== 'ffa' && other.team === team) continue;
        const d = Math.hypot(other.x - sp.x, other.y - sp.y);
        if (d < minEnemyDist) minEnemyDist = d;
      }
      if (minEnemyDist > bestMinDist) {
        bestMinDist = minEnemyDist;
        best = sp;
      }
    }
    return { x: best.x, y: best.y };
  }

  buildSnapshot(clearEvents = false): WorldSnapshot {
    const waveEnemiesRemaining =
      this.waveSpawnQueue.length +
      Array.from(this.players.values()).filter((p) => p.isBot && p.botRole && p.alive).length;

    const upgradeOffersObj: Record<string, UpgradeId[]> = {};
    for (const [pid, opts] of this.upgradeOffers.entries()) {
      upgradeOffersObj[pid] = [...opts];
    }

    const events = clearEvents ? this.pendingEvents : [...this.pendingEvents];
    if (clearEvents) {
      this.pendingEvents = [];
    }

    return {
      tick: this.tick,
      serverTime: Date.now(),
      phase: this.phase,
      mode: this.config.mode,
      mapId: this.config.mapId,
      roomCode: this.code,
      timeLeft: Math.ceil(this.timeLeft),
      teamScores: { ...this.teamScores },
      scoreLimit: this.scoreLimit,
      wave: this.wave,
      waveEnemiesRemaining,
      upgradeChoiceActive: this.upgradeChoiceActive,
      upgradeTimer: Math.ceil(this.upgradeTimer),
      upgradeOffers: upgradeOffersObj,
      winnerText: this.winnerText,
      players: Array.from(this.players.values()).map((p) => ({
        ...p,
        upgrades: { ...p.upgrades },
        bossTargetPoints: p.bossTargetPoints ? p.bossTargetPoints.map((pt) => ({ ...pt })) : undefined,
        weapons: [
          { ...p.weapons[0] },
          { ...p.weapons[1] },
        ],
      })),
      projectiles: this.projectiles.map((pr) => ({ ...pr })),
      grenades: this.grenades.map((g) => ({ ...g })),
      pickups: this.pickups.map((pk) => ({ ...pk })),
      barrels: this.barrels.map((b) => ({ ...b })),
      hazards: this.hazards.map((h) => ({ ...h })),
      flags: this.flags.map((fl) => ({ ...fl })),
      events,
      killFeed: [...this.killFeed],
    };
  }
}
