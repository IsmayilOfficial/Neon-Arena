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

export type BossAction =
  | 'radial'
  | 'slam'
  | 'volley'
  | 'spiral'
  | 'mortar_lock'
  | 'cone';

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
): { input: InputFrame; bossActions?: BossAction[] } {
  mem.seq += 1;
  const bossActions: BossAction[] = [];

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

  // Mini-Boss readable multi-phase state machines (3 rotating variants + Phase 2 enrage)
  if (bot.botRole === 'boss' && bestTarget) {
    const dx = bestTarget.x - bot.x;
    const dy = bestTarget.y - bot.y;
    const dist = Math.hypot(dx, dy);
    const angleToTarget = Math.atan2(dy, dx);
    const variant = bot.bossVariant ?? 'juggernaut';
    const enraged = Boolean(bot.bossEnraged);
    const speedScale = enraged ? 0.76 : 1.0;

    bot.bossPhaseTimer = (bot.bossPhaseTimer ?? 1.6) - dt;
    const phase = bot.bossPhase ?? 'idle';

    const idleInput = (
      aim: number,
      moveX = 0,
      moveY = 0,
      meleeHit = false,
      dashTrigger = false
    ): { input: InputFrame; bossActions?: BossAction[] } => ({
      input: {
        seq: mem.seq,
        tick: 0,
        moveX,
        moveY,
        aimAngle: aim,
        fire: false,
        reload: false,
        swap: false,
        grenade: false,
        melee: meleeHit,
        interact: false,
        dash: dashTrigger,
      },
      bossActions,
    });

    if (variant === 'juggernaut') {
      if (phase === 'idle') {
        if (bot.bossPhaseTimer <= 0) {
          if (dist < 130) {
            bot.bossPhase = 'slam_windup';
            bot.bossPhaseTimer = 0.85 * speedScale;
            bot.bossTargetPoints = undefined;
          } else if (dist < 280 && bestHasLoS) {
            bot.bossPhase = 'charge_windup';
            bot.bossPhaseTimer = 0.85 * speedScale;
            bot.bossChargeAngle = angleToTarget;
          } else {
            bot.bossPhase = 'barrage_windup';
            bot.bossPhaseTimer = 0.68 * speedScale;
          }
        }
      } else if (phase === 'charge_windup') {
        if ((bot.bossPhaseTimer ?? 0) > 0.36 * speedScale) {
          bot.bossChargeAngle = angleToTarget;
        }
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bot.bossPhase = 'charging';
          bot.bossPhaseTimer = enraged ? 0.48 : 0.42;
        }
        return idleInput(bot.bossChargeAngle ?? angleToTarget);
      } else if (phase === 'charging') {
        const ca = bot.bossChargeAngle ?? angleToTarget;
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bot.bossPhase = dist < 110 ? 'slam_windup' : 'barrage_windup';
          bot.bossPhaseTimer = 0.68 * speedScale;
        }
        return idleInput(ca, Math.cos(ca), Math.sin(ca), dist < 48);
      } else if (phase === 'slam_windup') {
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bossActions.push('slam');
          bot.bossPhase = 'barrage_windup';
          bot.bossPhaseTimer = 0.72 * speedScale;
        }
        return idleInput(angleToTarget);
      } else if (phase === 'barrage_windup') {
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bossActions.push('radial');
          bot.bossPhase = 'burst';
          bot.bossPhaseTimer = (enraged ? 1.5 : 1.9) * speedScale;
        }
        return idleInput(angleToTarget);
      } else if (phase === 'burst') {
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bot.bossPhase = 'idle';
          bot.bossPhaseTimer = (enraged ? 1.1 : 1.5) * speedScale;
        }
      }
    } else if (variant === 'tempest') {
      if (phase === 'idle') {
        if (bot.bossPhaseTimer <= 0) {
          if (dist < 170 || bestHasLoS) {
            bot.bossPhase = 'volley_windup';
            bot.bossPhaseTimer = 0.88 * speedScale;
            bot.bossChargeAngle = angleToTarget;
          } else {
            bot.bossPhase = 'spiral';
            bot.bossPhaseTimer = enraged ? 2.1 : 1.75;
            bot.bossSubTimer = 0.05;
            bot.bossSpiralAngle = angleToTarget;
          }
        }
      } else if (phase === 'volley_windup') {
        // Track target early, then lock laser sightlines so players can dodge
        if ((bot.bossPhaseTimer ?? 0) > 0.34 * speedScale) {
          bot.bossChargeAngle = angleToTarget;
        }
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bossActions.push('volley');
          bot.bossPhase = 'spiral';
          bot.bossPhaseTimer = enraged ? 2.0 : 1.65;
          bot.bossSubTimer = 0.1;
          bot.bossSpiralAngle = bot.bossChargeAngle ?? angleToTarget;
        }
        return idleInput(bot.bossChargeAngle ?? angleToTarget);
      } else if (phase === 'spiral') {
        bot.bossSubTimer = (bot.bossSubTimer ?? 0.1) - dt;
        bot.bossSpiralAngle = (bot.bossSpiralAngle ?? angleToTarget) + dt * (enraged ? 3.8 : 2.9);
        if (bot.bossSubTimer <= 0) {
          bossActions.push('spiral');
          bot.bossSubTimer = enraged ? 0.14 : 0.19;
        }
        const orbitDir = mem.strafeDir;
        const moveX = Math.cos(angleToTarget + (Math.PI / 2) * orbitDir) * 0.72;
        const moveY = Math.sin(angleToTarget + (Math.PI / 2) * orbitDir) * 0.72;
        const shouldBlink = dist < 115 && bot.dashCooldown <= 0;
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bot.bossPhase = 'idle';
          bot.bossPhaseTimer = (enraged ? 1.0 : 1.45) * speedScale;
        }
        return idleInput(bot.bossSpiralAngle ?? angleToTarget, moveX, moveY, false, shouldBlink);
      } else {
        bot.bossPhase = 'idle';
        bot.bossPhaseTimer = 0.8;
      }
    } else {
      // 'pyro' — Vulcan Pyro: Cluster Mortar Barrage + Sweeping Flame Cone + Fire Ring
      if (phase === 'idle') {
        if (bot.bossPhaseTimer <= 0) {
          if (dist < 220 && bestHasLoS) {
            bot.bossPhase = 'cone_windup';
            bot.bossPhaseTimer = 0.75 * speedScale;
            bot.bossChargeAngle = angleToTarget;
          } else {
            bossActions.push('mortar_lock');
            bot.bossPhase = 'mortar_windup';
            bot.bossPhaseTimer = enraged ? 1.15 : 1.35;
          }
        }
      } else if (phase === 'mortar_windup') {
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bot.bossPhase = 'cone_windup';
          bot.bossPhaseTimer = 0.7 * speedScale;
          bot.bossChargeAngle = angleToTarget;
        }
        return idleInput(angleToTarget);
      } else if (phase === 'cone_windup') {
        if ((bot.bossPhaseTimer ?? 0) > 0.25 * speedScale) {
          bot.bossChargeAngle = angleToTarget;
        }
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bot.bossPhase = 'cone_fire';
          bot.bossPhaseTimer = enraged ? 1.45 : 1.25;
          bot.bossSubTimer = 0.02;
        }
        return idleInput(bot.bossChargeAngle ?? angleToTarget);
      } else if (phase === 'cone_fire') {
        const baseA = bot.bossChargeAngle ?? angleToTarget;
        const duration = enraged ? 1.45 : 1.25;
        const progress = Math.max(0, Math.min(1, 1 - (bot.bossPhaseTimer ?? 0) / duration));
        const sweepAngle = baseA + Math.sin(progress * Math.PI * 2) * (enraged ? 0.58 : 0.45);
        bot.bossSubTimer = (bot.bossSubTimer ?? 0.08) - dt;
        if (bot.bossSubTimer <= 0) {
          bossActions.push('cone');
          bot.bossSubTimer = enraged ? 0.1 : 0.14;
        }
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bot.bossPhase = 'barrage_windup';
          bot.bossPhaseTimer = 0.65 * speedScale;
        }
        return idleInput(sweepAngle, Math.cos(angleToTarget) * 0.25, Math.sin(angleToTarget) * 0.25);
      } else if (phase === 'barrage_windup') {
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bossActions.push('radial');
          bot.bossPhase = 'burst';
          bot.bossPhaseTimer = (enraged ? 1.2 : 1.55) * speedScale;
        }
        return idleInput(angleToTarget);
      } else if (phase === 'burst') {
        if ((bot.bossPhaseTimer ?? 0) <= 0) {
          bossActions.push('mortar_lock');
          bot.bossPhase = 'mortar_windup';
          bot.bossPhaseTimer = enraged ? 1.15 : 1.35;
        }
      } else {
        bot.bossPhase = 'idle';
        bot.bossPhaseTimer = 0.8;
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

  // Seek health/overshield if low, or contest nearby Double Damage power-up (non-wave bots)
  if (!bot.botRole) {
    let bestPickup: PickupState | null = null;
    let minD = bot.hp < 50 ? 320 : 210;
    for (const p of pickups) {
      if (!p.active) continue;
      const wantsVital = bot.hp < 50 && (p.type === 'health' || p.type === 'overshield');
      const wantsPower = p.type === 'double_damage' && bot.doubleDamageTimer <= 0.5;
      if (!wantsVital && !wantsPower) continue;
      const d = Math.hypot(p.x - bot.x, p.y - bot.y);
      if (d < minD) {
        minD = d;
        bestPickup = p;
      }
    }
    if (bestPickup) {
      goalX = bestPickup.x;
      goalY = bestPickup.y;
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
    bossActions,
  };
}
