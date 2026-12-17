import type {
  FlagState,
  GameMode,
  InputFrame,
  MapDefinition,
  PickupState,
  PlayerState,
} from '../shared/types.ts';
import type { SpatialGrid } from '../shared/spatial.ts';
import { WEAPONS } from '../shared/weapons.ts';

export interface BotMemory {
  strafeDir: number;
  strafeTimer: number;
  targetId: string | null;
  stuckTimer: number;
  lastX: number;
  lastY: number;
  avoidAngle: number;
  avoidTimer: number;
  seq: number;
}

export function createBotMemory(): BotMemory {
  return {
    strafeDir: Math.random() < 0.5 ? -1 : 1,
    strafeTimer: 1 + Math.random() * 1.5,
    targetId: null,
    stuckTimer: 0,
    lastX: 0,
    lastY: 0,
    avoidAngle: 0,
    avoidTimer: 0,
    seq: 1,
  };
}

/**
 * Generates deterministic-style tactical inputs for AI bots and Survival wave enemies.
 * Includes obstacle avoidance, strafing, CTF objective awareness, and readable Boss phases.
 */
export function computeBotInput(
  bot: PlayerState,
  mem: BotMemory,
  players: PlayerState[],
  pickups: PickupState[],
  flags: FlagState[],
  mode: GameMode,
  map: MapDefinition,
  grid: SpatialGrid,
  dt: number
): { input: InputFrame; bossRadialFire?: boolean } {
  mem.seq += 1;
  let bossRadialFire = false;

  if (!bot.alive) {
    return {
      input: {
        seq: mem.seq,
        tick: 0,
        moveX: 0,
        moveY: 0,
        aimAngle: bot.aimAngle,
        fire: false,
        reload: false,
        swap: false,
        grenade: false,
        melee: false,
        interact: false,
        dash: false,
      },
    };
  }

  // Track stuck state so bots never pin themselves on wall corners
  const movedDist = Math.hypot(bot.x - mem.lastX, bot.y - mem.lastY);
  mem.lastX = bot.x;
  mem.lastY = bot.y;
  if (movedDist < 0.45 && mem.avoidTimer <= 0) {
    mem.stuckTimer += dt;
    if (mem.stuckTimer > 0.35) {
      mem.avoidTimer = 0.65;
      mem.avoidAngle = bot.aimAngle + (Math.random() < 0.5 ? Math.PI * 0.6 : -Math.PI * 0.6);
      mem.stuckTimer = 0;
    }
  } else {
    mem.stuckTimer = Math.max(0, mem.stuckTimer - dt * 2);
  }
  if (mem.avoidTimer > 0) mem.avoidTimer -= dt;

  mem.strafeTimer -= dt;
  if (mem.strafeTimer <= 0) {
    mem.strafeDir = -mem.strafeDir;
    mem.strafeTimer = 0.8 + Math.random() * 1.4;
  }

  // Find closest visible enemy (or closest enemy overall)
  let bestTarget: PlayerState | null = null;
  let bestScore = Infinity;
  let bestHasLoS = false;

  for (const other of players) {
    if (other.id === bot.id || !other.alive) continue;
    if (mode !== 'ffa' && other.team === bot.team) continue;
    const d = Math.hypot(other.x - bot.x, other.y - bot.y);
    const los = grid.hasLineOfSight(bot.x, bot.y, other.x, other.y);
    const score = los ? d * 0.6 : d * 1.4;
    if (score < bestScore) {
      bestScore = score;
      bestTarget = other;
      bestHasLoS = los;
    }
  }

  // Boss readable 3-phase state machine
  if (bot.botRole === 'boss' && bestTarget) {
    const dx = bestTarget.x - bot.x;
    const dy = bestTarget.y - bot.y;
    const dist = Math.hypot(dx, dy);
    const angleToTarget = Math.atan2(dy, dx);

    bot.bossPhaseTimer = (bot.bossPhaseTimer ?? 2.0) - dt;
    const phase = bot.bossPhase ?? 'idle';

    if (phase === 'idle') {
      if (bot.bossPhaseTimer <= 0) {
        if (dist < 250 && bestHasLoS) {
          bot.bossPhase = 'charge_windup';
          bot.bossPhaseTimer = 0.85;
          bot.bossChargeAngle = angleToTarget;
        } else {
          bot.bossPhase = 'barrage_windup';
          bot.bossPhaseTimer = 0.65;
        }
      }
    } else if (phase === 'charge_windup') {
      // Lock angle during last 0.4s so player can sidestep
      if ((bot.bossPhaseTimer ?? 0) > 0.4) {
        bot.bossChargeAngle = angleToTarget;
      }
      if ((bot.bossPhaseTimer ?? 0) <= 0) {
        bot.bossPhase = 'charging';
        bot.bossPhaseTimer = 0.42;
      }
      return {
        input: {
          seq: mem.seq,
          tick: 0,
          moveX: 0,
          moveY: 0,
          aimAngle: bot.bossChargeAngle ?? angleToTarget,
          fire: false,
          reload: false,
          swap: false,
          grenade: false,
          melee: false,
          interact: false,
          dash: false,
        },
      };
    } else if (phase === 'charging') {
      const ca = bot.bossChargeAngle ?? angleToTarget;
      if ((bot.bossPhaseTimer ?? 0) <= 0) {
        bot.bossPhase = 'barrage_windup';
        bot.bossPhaseTimer = 0.7;
      }
      return {
        input: {
          seq: mem.seq,
          tick: 0,
          moveX: Math.cos(ca) * 1.0,
          moveY: Math.sin(ca) * 1.0,
          aimAngle: ca,
          fire: false,
          reload: false,
          swap: false,
          grenade: false,
          melee: dist < 44,
          interact: false,
          dash: false,
        },
      };
    } else if (phase === 'barrage_windup') {
      if ((bot.bossPhaseTimer ?? 0) <= 0) {
        bossRadialFire = true;
        bot.bossPhase = 'burst';
        bot.bossPhaseTimer = 1.9;
      }
      return {
        input: {
          seq: mem.seq,
          tick: 0,
          moveX: 0,
          moveY: 0,
          aimAngle: angleToTarget,
          fire: false,
          reload: false,
          swap: false,
          grenade: false,
          melee: false,
          interact: false,
          dash: false,
        },
      };
    } else if (phase === 'burst') {
      if ((bot.bossPhaseTimer ?? 0) <= 0) {
        bot.bossPhase = 'idle';
        bot.bossPhaseTimer = 1.6;
      }
    }
  }

  let goalX = map.width / 2;
  let goalY = map.height / 2;
  let aimAngle = bot.aimAngle;
  let fire = false;
  let melee = false;
  let grenade = false;
  let swap = false;
  let reload = false;
  let dash = false;

  // CTF objective priority
  if (mode === 'ctf' && (bot.team === 1 || bot.team === 2)) {
    const myFlag = flags.find((f) => f.team === bot.team);
    const enemyFlag = flags.find((f) => f.team !== bot.team);
    if (enemyFlag && enemyFlag.carrierId === bot.id) {
      goalX = myFlag ? myFlag.homeX : map.width / 2;
      goalY = myFlag ? myFlag.homeY : map.height / 2;
    } else if (myFlag && !myFlag.isHome && !myFlag.carrierId) {
      goalX = myFlag.x;
      goalY = myFlag.y;
    } else if (enemyFlag && !enemyFlag.carrierId) {
      goalX = enemyFlag.x;
      goalY = enemyFlag.y;
    } else if (bestTarget) {
      goalX = bestTarget.x;
      goalY = bestTarget.y;
    }
  } else if (bestTarget) {
    goalX = bestTarget.x;
    goalY = bestTarget.y;
  }

  // Seek health or overshield if low and not in CTF carry
  if (bot.hp < 50 && bot.botRole !== 'chaser' && bot.botRole !== 'boss') {
    let closestHp: PickupState | null = null;
    let minD = 320;
    for (const p of pickups) {
      if (!p.active) continue;
      if (p.type !== 'health' && p.type !== 'overshield') continue;
      const d = Math.hypot(p.x - bot.x, p.y - bot.y);
      if (d < minD) {
        minD = d;
        closestHp = p;
      }
    }
    if (closestHp) {
      goalX = closestHp.x;
      goalY = closestHp.y;
    }
  }

  let moveX = 0;
  let moveY = 0;

  if (mem.avoidTimer > 0) {
    moveX = Math.cos(mem.avoidAngle);
    moveY = Math.sin(mem.avoidAngle);
  } else {
    const gx = goalX - bot.x;
    const gy = goalY - bot.y;
    const gDist = Math.hypot(gx, gy);
    if (gDist > 12) {
      moveX = gx / gDist;
      moveY = gy / gDist;
    }
  }

  // Combat aiming & spacing
  if (bestTarget) {
    const dx = bestTarget.x - bot.x;
    const dy = bestTarget.y - bot.y;
    const dist = Math.hypot(dx, dy);
    const activeSlot = bot.weapons[bot.activeSlot];
    const weapon = WEAPONS[activeSlot.id];

    // Slight lead prediction for slower projectiles
    const leadT = Math.min(0.4, dist / Math.max(200, weapon.projectileSpeed));
    const aimX = bestTarget.x + bestTarget.vx * leadT * 0.65;
    const aimY = bestTarget.y + bestTarget.vy * leadT * 0.65;
    const jitter = bot.botRole === 'boss' ? 0.04 : 0.07;
    aimAngle = Math.atan2(aimY - bot.y, aimX - bot.x) + (Math.random() - 0.5) * jitter;

    if (bot.botRole === 'chaser') {
      // Melee rusher
      if (dist < 38) melee = true;
    } else {
      // Tactical spacing based on weapon range
      const idealDist =
        weapon.id === 'shotgun'
          ? 90
          : weapon.id === 'sniper'
          ? 280
          : weapon.id === 'plasma_launcher'
          ? 210
          : 175;

      if (bestHasLoS && mem.avoidTimer <= 0 && !(mode === 'ctf' && flags.some((f) => f.carrierId === bot.id))) {
        const nx = dx / Math.max(1, dist);
        const ny = dy / Math.max(1, dist);
        const sx = -ny * mem.strafeDir;
        const sy = nx * mem.strafeDir;

        if (dist < idealDist * 0.7) {
          // Backpedal while strafing
          moveX = -nx * 0.7 + sx * 0.7;
          moveY = -ny * 0.7 + sy * 0.7;
        } else if (dist < idealDist * 1.25) {
          // Pure combat strafe
          moveX = sx;
          moveY = sy;
        }
      }

      if (bestHasLoS && dist <= weapon.range * 1.05) {
        if (activeSlot.mag > 0) {
          fire = true;
        } else if (activeSlot.reserve > 0) {
          reload = true;
        } else {
          swap = true;
        }
      }

      if (dist < 34 && bestHasLoS && bot.meleeCooldown <= 0) {
        melee = true;
      }

      if (
        !bot.botRole &&
        bestHasLoS &&
        dist > 110 &&
        dist < 260 &&
        bot.grenades > 0 &&
        bot.grenadeCooldown <= 0 &&
        Math.random() < 0.012
      ) {
        grenade = true;
      }
    }
  } else {
    aimAngle = Math.atan2(moveY, moveX) || bot.aimAngle;
  }

  // Wall whisker steering when moving
  const moveLen = Math.hypot(moveX, moveY);
  if (moveLen > 0.1) {
    moveX /= moveLen;
    moveY /= moveLen;
    const probeDist = 26;
    const hitAhead = grid.segmentHitsWall(
      bot.x,
      bot.y,
      bot.x + moveX * probeDist,
      bot.y + moveY * probeDist,
      8
    );
    if (hitAhead.hit) {
      // Slide along tangent
      const tx = -hitAhead.ny * mem.strafeDir;
      const ty = hitAhead.nx * mem.strafeDir;
      moveX = tx;
      moveY = ty;
    }
  }

  if (
    !bot.botRole &&
    bot.dashCooldown <= 0 &&
    moveLen > 0.25 &&
    ((bestTarget && bestHasLoS && bot.shield <= 15 && Math.random() < 0.08) || Math.random() < 0.008)
  ) {
    dash = true;
  }

  return {
    input: {
      seq: mem.seq,
      tick: 0,
      moveX,
      moveY,
      aimAngle,
      fire,
      reload,
      swap,
      grenade,
      melee,
      interact: false,
      dash,
    },
    bossRadialFire,
  };
}
