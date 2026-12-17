import type { WeaponConfig, WeaponId } from './types.ts';

/**
 * Data-driven weapon tuning registry.
 * Every weapon occupies a distinct tactical role across engagement ranges:
 * - VX-7 Pulse Rifle: forgiving sustained midrange pressure & shield stripping
 * - M9 Tactical Sidearm: high-precision semi-auto duelist & unshielded finisher
 * - SG-12 Scattergun: devastating point-blank ambush & corner control
 * - X-44 Plasma Mortar: area-denial splash + 1.35x shield damage, slow dodgeable bolts
 * - LR-90 Rail Sniper: high-velocity long-lane dominator with movement spread penalty
 */
export const WEAPONS: Record<WeaponId, WeaponConfig> = {
  assault_rifle: {
    id: 'assault_rifle',
    name: 'VX-7 Pulse Rifle',
    shortName: 'PULSE',
    role: 'Sustained midrange pressure',
    damage: 13,
    shieldMultiplier: 1.0,
    fireInterval: 0.1,
    spread: 0.065,
    moveSpread: 0.035,
    pellets: 1,
    projectileSpeed: 540,
    range: 360,
    magSize: 32,
    reserveMax: 128,
    reloadTime: 1.45,
    moveSpeedMult: 1.0,
    splashRadius: 0,
    auto: true,
    color: '#38bdf8',
    projectileRadius: 2.2,
    knockback: 28,
  },
  pistol: {
    id: 'pistol',
    name: 'M9 Tactical Sidearm',
    shortName: 'SIDEARM',
    role: 'Precision mid-range finisher',
    damage: 27,
    shieldMultiplier: 1.05,
    fireInterval: 0.27,
    spread: 0.015,
    moveSpread: 0.012,
    pellets: 1,
    projectileSpeed: 680,
    range: 440,
    magSize: 12,
    reserveMax: 60,
    reloadTime: 1.05,
    moveSpeedMult: 1.05,
    splashRadius: 0,
    auto: false,
    color: '#fbbf24',
    projectileRadius: 2.3,
    knockback: 40,
  },
  shotgun: {
    id: 'shotgun',
    name: 'SG-12 Scattergun',
    shortName: 'SCATTER',
    role: 'Lethal close-quarters burst',
    damage: 14, // x7 pellets = 98 point-blank
    shieldMultiplier: 1.0,
    fireInterval: 0.78,
    spread: 0.23,
    moveSpread: 0.04,
    pellets: 7,
    projectileSpeed: 510,
    range: 175,
    magSize: 6,
    reserveMax: 24,
    reloadTime: 1.75,
    moveSpeedMult: 0.98,
    splashRadius: 0,
    auto: false,
    color: '#fb923c',
    projectileRadius: 2.0,
    knockback: 35,
  },
  plasma_launcher: {
    id: 'plasma_launcher',
    name: 'X-44 Plasma Mortar',
    shortName: 'PLASMA',
    role: 'Shield-shredding splash denial',
    damage: 56,
    shieldMultiplier: 1.35,
    fireInterval: 0.92,
    spread: 0.02,
    moveSpread: 0.02,
    pellets: 1,
    projectileSpeed: 280,
    range: 410,
    magSize: 4,
    reserveMax: 16,
    reloadTime: 1.95,
    moveSpeedMult: 0.92,
    splashRadius: 56,
    auto: false,
    color: '#a78bfa',
    projectileRadius: 4.5,
    knockback: 185,
  },
  sniper: {
    id: 'sniper',
    name: 'LR-90 Rail Sniper',
    shortName: 'RAIL',
    role: 'Long-lane precision pick',
    damage: 78,
    shieldMultiplier: 1.1,
    fireInterval: 1.25,
    spread: 0.004,
    moveSpread: 0.05,
    pellets: 1,
    projectileSpeed: 1180,
    range: 740,
    magSize: 4,
    reserveMax: 16,
    reloadTime: 2.1,
    moveSpeedMult: 0.9,
    splashRadius: 0,
    auto: false,
    color: '#34d399',
    projectileRadius: 2.6,
    knockback: 110,
  },
};

export const WEAPON_ORDER: WeaponId[] = [
  'assault_rifle',
  'pistol',
  'shotgun',
  'plasma_launcher',
  'sniper',
];

export const MELEE_CONFIG = {
  damage: 65,
  shieldMultiplier: 1.25,
  range: 36,
  arcCos: 0.35, // ~69 deg half-angle cone
  cooldown: 0.55,
  lungeSpeed: 135,
  knockback: 210,
};

export const GRENADE_CONFIG = {
  throwSpeed: 310,
  friction: 2.8,
  fuseTime: 1.25,
  radius: 5,
  splashRadius: 72,
  maxDamage: 92,
  shieldMultiplier: 1.15,
  knockback: 240,
  cooldown: 0.45,
};

export function createWeaponSlot(id: WeaponId) {
  const cfg = WEAPONS[id];
  return {
    id,
    mag: cfg.magSize,
    reserve: Math.floor(cfg.reserveMax * 0.75),
  };
}
