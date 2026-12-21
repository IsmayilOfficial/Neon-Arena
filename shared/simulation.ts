import {
  BASE_MOVE_SPEED,
  DASH_COOLDOWN,
  DASH_DURATION,
  DASH_SPEED,
  MAX_SHIELD,
  OVERSHIELD_DECAY_RATE,
  PLAYER_RADIUS,
  SHIELD_RECHARGE_DELAY,
  SHIELD_RECHARGE_RATE,
  SPEED_BOOST_MULT,
} from './types.ts';
import type {
  BarrelState,
  GrenadeState,
  HazardState,
  InputFrame,
  PlayerState,
  Rect,
} from './types.ts';
import { GRENADE_CONFIG, WEAPONS } from './weapons.ts';
import { segmentIntersectsAABB, type SpatialGrid } from './spatial.ts';

/**
 * Clamps and normalizes movement vector to prevent diagonal speed exploits
 * or malformed NaN/Infinity inputs from untrusted clients.
 */
export function sanitizeInput(raw: InputFrame): InputFrame {
  let mx = Number.isFinite(raw.moveX) ? raw.moveX : 0;
  let my = Number.isFinite(raw.moveY) ? raw.moveY : 0;
  const len = Math.hypot(mx, my);
  if (len > 1) {
    mx /= len;
    my /= len;
  }
  const aimAngle = Number.isFinite(raw.aimAngle) ? raw.aimAngle : 0;
  return {
    seq: Math.max(0, Math.floor(Number(raw.seq) || 0)),
    tick: Math.max(0, Math.floor(Number(raw.tick) || 0)),
    moveX: mx,
    moveY: my,
    aimAngle,
    fire: Boolean(raw.fire),
    reload: Boolean(raw.reload),
    swap: Boolean(raw.swap),
    grenade: Boolean(raw.grenade),
    melee: Boolean(raw.melee),
    interact: Boolean(raw.interact),
    dash: Boolean(raw.dash),
  };
}

/**
 * Deterministic dash cooldown + activation helper shared between server and client prediction.
 * Returns the dash angle (radians) when triggered, or null otherwise.
 */
export function stepPlayerDash(
  player: PlayerState,
  input: Pick<InputFrame, 'moveX' | 'moveY' | 'aimAngle' | 'dash'>,
  dt: number
): number | null {
  if (!player.alive) return null;
  if (player.dashCooldown > 0) {
    player.dashCooldown = Math.max(0, player.dashCooldown - dt);
  }
  if (player.dashTimer > 0) {
    player.dashTimer = Math.max(0, player.dashTimer - dt);
  }

  if (input.dash && player.dashCooldown <= 0) {
    let dx = input.moveX;
    let dy = input.moveY;
    const len = Math.hypot(dx, dy);
    if (len > 0.1) {
      dx /= len;
      dy /= len;
    } else {
      dx = Math.cos(player.aimAngle);
      dy = Math.sin(player.aimAngle);
    }
    const dashCdMult = player.upgrades?.dashCooldownMult ?? 1;
    player.dashCooldown = DASH_COOLDOWN * dashCdMult;
    player.dashTimer = DASH_DURATION;
    player.vx = dx * DASH_SPEED;
    player.vy = dy * DASH_SPEED;
    return Math.atan2(dy, dx);
  }
  return null;
}

/**
 * Deterministic player movement and wall-sliding resolution shared by both
 * server simulation and client-side prediction.
 */
export function stepPlayerMovement(
  player: PlayerState,
  input: Pick<InputFrame, 'moveX' | 'moveY'>,
  dt: number,
  grid: SpatialGrid,
  mapWidth: number,
  mapHeight: number,
  barrels?: BarrelState[],
  hazards?: HazardState[]
): void {
  if (!player.alive) return;

  const activeWeapon = WEAPONS[player.weapons[player.activeSlot].id];
  const speedBoost = player.speedBoostTimer > 0 ? SPEED_BOOST_MULT : 1.0;
  const roleMult =
    player.botRole === 'chaser'
      ? 1.18
      : player.botRole === 'tank'
      ? 0.72
      : player.botRole === 'boss'
      ? 0.8
      : 1.0;

  const upgradeSpeed = player.upgrades?.speedMult ?? 1.0;
  const targetSpeed = BASE_MOVE_SPEED * activeWeapon.moveSpeedMult * speedBoost * upgradeSpeed * roleMult;

  let mx = input.moveX;
  let my = input.moveY;
  const len = Math.hypot(mx, my);
  if (len > 1) {
    mx /= len;
    my /= len;
  }

  // Preserve high-speed dash velocity during dashTimer; otherwise blend toward walk speed
  if (player.dashTimer <= 0) {
    const desiredVx = mx * targetSpeed;
    const desiredVy = my * targetSpeed;
    const accel = Math.min(1, dt * 16);
    player.vx += (desiredVx - player.vx) * accel;
    player.vy += (desiredVy - player.vy) * accel;
  }

  // Sub-step movement (extra fine during dash) to strictly prevent wall tunneling
  const totalDx = player.vx * dt;
  const totalDy = player.vy * dt;
  const dist = Math.hypot(totalDx, totalDy);
  const maxStep = player.dashTimer > 0 ? PLAYER_RADIUS * 0.35 : PLAYER_RADIUS * 0.5;
  const steps = Math.max(1, Math.ceil(dist / maxStep));
  const stepDx = totalDx / steps;
  const stepDy = totalDy / steps;
  const nearby: Rect[] = [];

  for (let s = 0; s < steps; s++) {
    player.x += stepDx;
    player.y += stepDy;

    grid.queryCircleWalls(player.x, player.y, PLAYER_RADIUS + 4, nearby);
    for (let i = 0; i < nearby.length; i++) {
      resolveCircleAABB(player, PLAYER_RADIUS, nearby[i]);
    }

    if (hazards) {
      for (let i = 0; i < hazards.length; i++) {
        resolveCircleAABB(player, PLAYER_RADIUS, hazards[i]);
      }
    }

    if (barrels) {
      for (let i = 0; i < barrels.length; i++) {
        const b = barrels[i];
        if (!b.active) continue;
        resolveCircleCircle(player, PLAYER_RADIUS, b.x, b.y, b.radius);
      }
    }

    // Clamp inside map outer bounds
    player.x = Math.max(PLAYER_RADIUS, Math.min(mapWidth - PLAYER_RADIUS, player.x));
    player.y = Math.max(PLAYER_RADIUS, Math.min(mapHeight - PLAYER_RADIUS, player.y));
  }
}

export function resolveCircleCircle(
  pos: { x: number; y: number },
  radius: number,
  cx: number,
  cy: number,
  cRadius: number
): boolean {
  const dx = pos.x - cx;
  const dy = pos.y - cy;
  const minDist = radius + cRadius;
  const distSq = dx * dx + dy * dy;
  if (distSq >= minDist * minDist) return false;

  if (distSq > 1e-6) {
    const dist = Math.sqrt(distSq);
    const overlap = minDist - dist;
    pos.x += (dx / dist) * overlap;
    pos.y += (dy / dist) * overlap;
  } else {
    pos.x += minDist;
  }
  return true;
}

export function resolveCircleAABB(
  pos: { x: number; y: number },
  radius: number,
  rect: { x: number; y: number; w: number; h: number }
): boolean {
  const closestX = Math.max(rect.x, Math.min(pos.x, rect.x + rect.w));
  const closestY = Math.max(rect.y, Math.min(pos.y, rect.y + rect.h));
  const dx = pos.x - closestX;
  const dy = pos.y - closestY;
  const distSq = dx * dx + dy * dy;

  if (distSq >= radius * radius) return false;

  if (distSq > 1e-6) {
    const dist = Math.sqrt(distSq);
    const overlap = radius - dist;
    pos.x += (dx / dist) * overlap;
    pos.y += (dy / dist) * overlap;
  } else {
    // Center is inside rect: push out via shortest axis
    const left = pos.x - rect.x;
    const right = rect.x + rect.w - pos.x;
    const top = pos.y - rect.y;
    const bottom = rect.y + rect.h - pos.y;
    const min = Math.min(left, right, top, bottom);
    if (min === left) pos.x = rect.x - radius;
    else if (min === right) pos.x = rect.x + rect.w + radius;
    else if (min === top) pos.y = rect.y - radius;
    else pos.y = rect.y + rect.h + radius;
  }
  return true;
}

/**
 * Advances shield recharge (after 3s without damage) and overshield decay.
 */
export function stepPlayerVitals(player: PlayerState, dt: number): void {
  if (!player.alive) return;
  if (player.spawnShieldTimer > 0) {
    player.spawnShieldTimer = Math.max(0, player.spawnShieldTimer - dt);
  }
  if (player.speedBoostTimer > 0) {
    player.speedBoostTimer = Math.max(0, player.speedBoostTimer - dt);
  }
  if (player.doubleDamageTimer > 0) {
    player.doubleDamageTimer = Math.max(0, player.doubleDamageTimer - dt);
  }
  if (player.hitFlashTimer > 0) {
    player.hitFlashTimer = Math.max(0, player.hitFlashTimer - dt);
  }
  player.lastDamagedTimer += dt;

  // Overshield slowly decays down to maxShield
  if (player.shield > player.maxShield) {
    player.shield = Math.max(player.maxShield, player.shield - OVERSHIELD_DECAY_RATE * dt);
  } else if (
    player.lastDamagedTimer >= SHIELD_RECHARGE_DELAY &&
    player.shield < player.maxShield &&
    player.maxShield > 0
  ) {
    const regenMult = player.upgrades?.shieldRegenMult ?? 1.0;
    player.shield = Math.min(player.maxShield, player.shield + SHIELD_RECHARGE_RATE * regenMult * dt);
  }
}

/**
 * Applies Halo-style shield-first damage, returning breakdown for hit feedback.
 */
export function applyDamageToPlayer(
  target: PlayerState,
  rawDamage: number,
  shieldMultiplier: number
): { totalApplied: number; shieldHit: boolean; shieldBreak: boolean; killed: boolean } {
  if (!target.alive || target.spawnShieldTimer > 0) {
    return { totalApplied: 0, shieldHit: false, shieldBreak: false, killed: false };
  }

  target.lastDamagedTimer = 0;
  target.hitFlashTimer = 0.12;

  let remaining = rawDamage;
  let totalApplied = 0;
  let shieldHit = false;
  let shieldBreak = false;

  if (target.shield > 0) {
    shieldHit = true;
    const shieldDmg = remaining * shieldMultiplier;
    if (target.shield >= shieldDmg) {
      target.shield -= shieldDmg;
      totalApplied += Math.round(shieldDmg);
      remaining = 0;
    } else {
      // Spill remaining unmultiplied damage into health
      const fractionUsed = target.shield / shieldDmg;
      totalApplied += Math.round(target.shield);
      target.shield = 0;
      shieldBreak = true;
      remaining = remaining * (1 - fractionUsed);
    }
  }

  if (remaining > 0) {
    const hpDmg = Math.min(target.hp, remaining);
    target.hp -= hpDmg;
    totalApplied += Math.round(hpDmg);
  }

  const killed = target.hp <= 0;
  if (killed) {
    target.hp = 0;
    target.shield = 0;
    target.alive = false;
  }

  return { totalApplied, shieldHit, shieldBreak, killed };
}

/**
 * Steps a grenade with sub-stepped ray-bounce and AABB pushout so it
 * cleanly ricochets off walls without ever getting trapped inside geometry.
 */
export function stepGrenade(
  g: GrenadeState,
  dt: number,
  grid: SpatialGrid,
  mapWidth: number,
  mapHeight: number,
  hazards?: HazardState[]
): boolean {
  g.fuse -= dt;

  const subSteps = 2;
  const subDt = dt / subSteps;
  const damp = Math.exp(-GRENADE_CONFIG.friction * subDt);
  const nearby: Rect[] = [];

  for (let s = 0; s < subSteps; s++) {
    const nextX = g.x + g.vx * subDt;
    const nextY = g.y + g.vy * subDt;

    let hit = grid.segmentHitsWall(g.x, g.y, nextX, nextY, GRENADE_CONFIG.radius);
    if (hazards) {
      for (const h of hazards) {
        const res = segmentIntersectsAABB(
          g.x,
          g.y,
          nextX,
          nextY,
          h.x - GRENADE_CONFIG.radius,
          h.y - GRENADE_CONFIG.radius,
          h.w + GRENADE_CONFIG.radius * 2,
          h.h + GRENADE_CONFIG.radius * 2
        );
        if (res && (!hit.hit || res.t < hit.t)) {
          hit = {
            hit: true,
            t: res.t,
            x: g.x + (nextX - g.x) * res.t,
            y: g.y + (nextY - g.y) * res.t,
            nx: res.nx,
            ny: res.ny,
          };
        }
      }
    }

    if (hit.hit) {
      g.x = hit.x + hit.nx * 0.6;
      g.y = hit.y + hit.ny * 0.6;
      if (hit.nx !== 0) g.vx = -g.vx * 0.58;
      if (hit.ny !== 0) g.vy = -g.vy * 0.58;
      const remDt = subDt * Math.max(0, 1 - hit.t);
      g.x += g.vx * remDt;
      g.y += g.vy * remDt;
    } else {
      g.x = nextX;
      g.y = nextY;
    }

    g.vx *= damp;
    g.vy *= damp;

    grid.queryCircleWalls(g.x, g.y, GRENADE_CONFIG.radius + 2, nearby);
    for (let i = 0; i < nearby.length; i++) {
      resolveCircleAABB(g, GRENADE_CONFIG.radius, nearby[i]);
    }
    if (hazards) {
      for (const h of hazards) {
        resolveCircleAABB(g, GRENADE_CONFIG.radius, h);
      }
    }
    g.x = Math.max(GRENADE_CONFIG.radius, Math.min(mapWidth - GRENADE_CONFIG.radius, g.x));
    g.y = Math.max(GRENADE_CONFIG.radius, Math.min(mapHeight - GRENADE_CONFIG.radius, g.y));
  }

  return g.fuse <= 0;
}

/**
 * Computes projectile-vs-circle (player) intersection along movement segment.
 */
export function segmentHitsCircle(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
  r: number
): { hit: boolean; t: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const fx = x1 - cx;
  const fy = y1 - cy;

  const a = dx * dx + dy * dy;
  if (a < 1e-8) {
    return { hit: fx * fx + fy * fy <= r * r, t: 0 };
  }
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - r * r;
  let disc = b * b - 4 * a * c;
  if (disc < 0) return { hit: false, t: 1 };
  disc = Math.sqrt(disc);
  const t1 = (-b - disc) / (2 * a);
  const t2 = (-b + disc) / (2 * a);
  if (t1 >= 0 && t1 <= 1) return { hit: true, t: t1 };
  if (t2 >= 0 && t2 <= 1) return { hit: true, t: 0 };
  return { hit: false, t: 1 };
}

export function getDefaultMaxShield(isBot: boolean, role?: string): number {
  if (!isBot) return MAX_SHIELD;
  if (role === 'chaser') return 0;
  if (role === 'shooter') return 50;
  if (role === 'tank') return 140;
  if (role === 'boss') return 260;
  return MAX_SHIELD;
}
