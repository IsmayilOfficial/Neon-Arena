import { MAPS } from '../shared/maps.ts';
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  DEATH_CAM_TIME,
  PLAYER_RADIUS,
} from '../shared/types.ts';
import type { CrosshairStyle } from './settings.ts';
import type {
  GameEvent,
  MapDefinition,
  MapId,
  PlayerState,
  WeaponId,
  WorldSnapshot,
} from '../shared/types.ts';
import { WEAPONS } from '../shared/weapons.ts';

const RENDER_SCALE = 2; // 960x600 HiDPI internal buffer mapped to 480x300 world viewport

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
  streak: boolean;
}

interface ShellCasing {
  x: number;
  y: number;
  vx: number;
  vy: number;
  z: number;
  vz: number;
  angle: number;
  spin: number;
  life: number;
  maxLife: number;
  color: string;
  length: number;
}

interface SmokePuff {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  growRate: number;
  life: number;
  maxLife: number;
  maxAlpha: number;
  color: string;
}

interface ScorchMark {
  x: number;
  y: number;
  radius: number;
  life: number;
  maxLife: number;
  seed: number;
}

interface Shockwave {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  life: number;
  maxLife: number;
  color: string;
}

interface FloatingText {
  x: number;
  y: number;
  vx: number;
  vy: number;
  text: string;
  color: string;
  life: number;
  maxLife: number;
  important: boolean;
  crit?: boolean;
}

interface MuzzleFlash {
  x: number;
  y: number;
  angle: number;
  life: number;
  maxLife: number;
  weaponId: WeaponId;
  color: string;
}

interface BeamTracer {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
  life: number;
  maxLife: number;
}

interface ImpactChip {
  x: number;
  y: number;
  radius: number;
  life: number;
  maxLife: number;
}

interface PrevProjectileEntry {
  x: number;
  y: number;
  vx: number;
  vy: number;
  weaponId: WeaponId;
  color: string;
}

interface DeathBurst {
  x: number;
  y: number;
  life: number;
  maxLife: number;
  color: string;
  isBoss: boolean;
}

type HitMarkerKind = 'normal' | 'shield' | 'crit' | 'break' | 'kill';

interface DeathCamState {
  corpseX: number;
  corpseY: number;
  killerId: string;
  killerName: string;
  weapon: string;
  killerX: number;
  killerY: number;
  elapsed: number;
  duration: number;
}

interface PlayerVisualState {
  prevX: number;
  prevY: number;
  stridePhase: number;
  smoothSpeed: number;
  recoilKick: number;
  recoilWeapon: WeaponId | null;
  hitFlash: number;
  shieldFlash: number;
  knockTimer: number;
  knockDirX: number;
  knockDirY: number;
}

interface CharacterPalette {
  primary: string;
  secondary: string;
  highlight: string;
  dark: string;
  visor: string;
  ringColor: string;
  glowRgba: string;
  roleKind: 'self' | 'ally' | 'enemy' | 'chaser' | 'tank' | 'boss';
}

interface BakedMapEnvironment {
  floorCanvas: HTMLCanvasElement;
  wallCanvas: HTMLCanvasElement;
}

function hash2d(x: number, y: number): number {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

/**
 * High-definition 2D tactical canvas renderer (960x600 internal buffer over 480x300 world viewport).
 * Uses pre-baked metallic map surfaces, ambient occlusion, additive dynamic light pools,
 * bouncing brass shell casings, billowing gunsmoke, scorch craters, and articulated characters at 60 FPS.
 */
export class ArenaRenderer {
  private ctx: CanvasRenderingContext2D;
  camX = 0;
  camY = 0;
  shakeTrauma = 0;
  kickX = 0;
  kickY = 0;
  crosshairRecoil = 0;
  hitMarkerTimer = 0;
  hitMarkerMaxTimer = 0.16;
  hitMarkerKind: HitMarkerKind = 'normal';
  damageVignette = 0;
  private critFlash = 0;
  private critFlashColor = '#fde047';
  bannerText: string | null = null;
  bannerTimer = 0;
  private streakBanner: { label: string; tier: number; life: number; maxLife: number } | null = null;
  private deathCam: DeathCamState | null = null;

  private particles: Particle[] = [];
  private casings: ShellCasing[] = [];
  private smokePuffs: SmokePuff[] = [];
  private scorchMarks: ScorchMark[] = [];
  private shockwaves: Shockwave[] = [];
  private floatingTexts: FloatingText[] = [];
  private muzzleFlashes: MuzzleFlash[] = [];
  private beamTracers: BeamTracer[] = [];
  private impactChips: ImpactChip[] = [];
  private deathBursts: DeathBurst[] = [];
  private meleeArcs: Array<{ x: number; y: number; angle: number; life: number; hit: boolean }> = [];
  private playerVisuals = new Map<string, PlayerVisualState>();
  private prevProjectiles = new Map<number, PrevProjectileEntry>();
  private recentHitPoints: Array<{ x: number; y: number; age: number }> = [];
  private currentMapId: MapId = 'gridline_relay';

  private mapCache = new Map<MapId, BakedMapEnvironment>();
  private glowSprites = new Map<string, HTMLCanvasElement>();
  private vignetteCanvas: HTMLCanvasElement | null = null;

  constructor(canvas: HTMLCanvasElement) {
    canvas.width = CANVAS_WIDTH * RENDER_SCALE;
    canvas.height = CANVAS_HEIGHT * RENDER_SCALE;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('2D canvas unavailable');
    this.ctx = ctx;
    this.ctx.imageSmoothingEnabled = true;
    this.ctx.imageSmoothingQuality = 'high';
  }

  private screenShakeScale = 1.0;
  private crosshairStyle: CrosshairStyle = 'crosshair';
  private crosshairColor = '#22d3ee';

  setScreenShakeScale(pct: number): void {
    this.screenShakeScale = Math.max(0, Math.min(1.5, pct / 100));
    if (this.screenShakeScale === 0) {
      this.shakeTrauma = 0;
    }
  }

  setCrosshair(style: CrosshairStyle, color: string): void {
    this.crosshairStyle = style;
    this.crosshairColor = color;
  }

  addShake(amount: number): void {
    if (this.screenShakeScale <= 0) return;
    this.shakeTrauma = Math.min(1, this.shakeTrauma + amount * this.screenShakeScale);
  }

  clearDeathCam(): void {
    this.deathCam = null;
    this.streakBanner = null;
    this.playerVisuals.clear();
    this.deathBursts = [];
    this.casings = [];
    this.smokePuffs = [];
    this.scorchMarks = [];
    this.beamTracers = [];
    this.impactChips = [];
    this.prevProjectiles.clear();
    this.recentHitPoints = [];
    this.kickX = 0;
    this.kickY = 0;
    this.crosshairRecoil = 0;
  }

  showBanner(text: string, duration = 2.4): void {
    this.bannerText = text;
    this.bannerTimer = duration;
  }

  private getFirePoint(
    ownerId: string,
    fallbackX: number,
    fallbackY: number,
    angle: number,
    weaponId: WeaponId,
    players?: PlayerState[]
  ): { x: number; y: number } {
    const shooter = players?.find((pl) => pl.id === ownerId && pl.alive);
    if (!shooter) return { x: fallbackX, y: fallbackY };
    const reach =
      weaponId === 'sniper'
        ? 18
        : weaponId === 'assault_rifle'
        ? 14.5
        : weaponId === 'shotgun'
        ? 14
        : weaponId === 'plasma_launcher'
        ? 13.5
        : 12.8;
    const scale = shooter.botRole === 'boss' ? 1.42 : shooter.botRole === 'tank' ? 1.22 : 1.0;
    return {
      x: shooter.x + Math.cos(angle) * reach * scale,
      y: shooter.y + Math.sin(angle) * reach * scale,
    };
  }

  private raycastWalls(
    x: number,
    y: number,
    dx: number,
    dy: number,
    maxDist: number,
    map: MapDefinition
  ): { hit: boolean; x: number; y: number; nx: number; ny: number; dist: number } {
    let bestT = maxDist;
    let hit = false;
    let hitNx = -dx;
    let hitNy = -dy;

    const testSegmentVsRect = (rx: number, ry: number, rw: number, rh: number) => {
      let tmin = 0;
      let tmax = bestT;
      let nx = 0;
      let ny = 0;

      if (Math.abs(dx) < 1e-6) {
        if (x < rx || x > rx + rw) return;
      } else {
        const invX = 1 / dx;
        let t1 = (rx - x) * invX;
        let t2 = (rx + rw - x) * invX;
        let side = -Math.sign(dx);
        if (t1 > t2) {
          const tmp = t1;
          t1 = t2;
          t2 = tmp;
          side = Math.sign(dx);
        }
        if (t1 > tmin) {
          tmin = t1;
          nx = side;
          ny = 0;
        }
        tmax = Math.min(tmax, t2);
        if (tmin > tmax) return;
      }

      if (Math.abs(dy) < 1e-6) {
        if (y < ry || y > ry + rh) return;
      } else {
        const invY = 1 / dy;
        let t1 = (ry - y) * invY;
        let t2 = (ry + rh - y) * invY;
        let side = -Math.sign(dy);
        if (t1 > t2) {
          const tmp = t1;
          t1 = t2;
          t2 = tmp;
          side = Math.sign(dy);
        }
        if (t1 > tmin) {
          tmin = t1;
          nx = 0;
          ny = side;
        }
        tmax = Math.min(tmax, t2);
        if (tmin > tmax) return;
      }

      if (tmin >= 0 && tmin < bestT) {
        bestT = tmin;
        hit = true;
        hitNx = nx;
        hitNy = ny;
      }
    };

    for (const w of map.walls) {
      testSegmentVsRect(w.x, w.y, w.w, w.h);
    }

    // Arena boundary walls
    if (dx < -1e-6) {
      const t = (12 - x) / dx;
      if (t >= 0 && t < bestT) {
        bestT = t;
        hit = true;
        hitNx = 1;
        hitNy = 0;
      }
    } else if (dx > 1e-6) {
      const t = (map.width - 12 - x) / dx;
      if (t >= 0 && t < bestT) {
        bestT = t;
        hit = true;
        hitNx = -1;
        hitNy = 0;
      }
    }
    if (dy < -1e-6) {
      const t = (12 - y) / dy;
      if (t >= 0 && t < bestT) {
        bestT = t;
        hit = true;
        hitNx = 0;
        hitNy = 1;
      }
    } else if (dy > 1e-6) {
      const t = (map.height - 12 - y) / dy;
      if (t >= 0 && t < bestT) {
        bestT = t;
        hit = true;
        hitNx = 0;
        hitNy = -1;
      }
    }

    return {
      hit,
      x: x + dx * bestT,
      y: y + dy * bestT,
      nx: hitNx,
      ny: hitNy,
      dist: bestT,
    };
  }

  private spawnWallImpactEffect(
    x: number,
    y: number,
    nx: number,
    ny: number,
    vx: number,
    vy: number,
    color: string,
    weaponId: WeaponId
  ): void {
    const spd = Math.max(1, Math.hypot(vx, vy));
    const dx = vx / spd;
    const dy = vy / spd;
    const dot = dx * nx + dy * ny;
    const rx = dx - 2 * dot * nx;
    const ry = dy - 2 * dot * ny;
    const reflectAngle = Math.atan2(ry, rx);

    // Brackeys-style ImpactEffect burst: directional ricochet sparks + dust puff + chip mark
    const sparkCount = weaponId === 'sniper' ? 8 : weaponId === 'shotgun' ? 4 : 5;
    this.spawnParticles(x, y, reflectAngle, sparkCount, 95, color, 1.4, 0.22, true);
    this.spawnParticles(x, y, reflectAngle, 3, 65, '#ffffff', 1.1, 0.14, true);
    this.spawnSmoke(x + nx * 2, y + ny * 2, reflectAngle, 2.8, 0.28, 0.22, '#94a3b8');

    this.shockwaves.push({
      x,
      y,
      radius: 1.5,
      maxRadius: weaponId === 'sniper' ? 10 : 6.5,
      life: 0.12,
      maxLife: 0.12,
      color,
    });

    if (this.impactChips.length >= 48) this.impactChips.shift();
    this.impactChips.push({
      x: x - nx * 0.5,
      y: y - ny * 0.5,
      radius: weaponId === 'sniper' ? 2.1 : 1.4,
      life: 10,
      maxLife: 10,
    });
  }

  ingestEvents(events: GameEvent[], localPlayerId: string, players?: PlayerState[]): void {
    const aggregatedHits = new Map<
      string,
      {
        x: number;
        y: number;
        damage: number;
        shieldHit: boolean;
        shieldBreak: boolean;
        killed: boolean;
        crit: boolean;
        isLocalAttacker: boolean;
      }
    >();

    for (const ev of events) {
      if (ev.type === 'shot') {
        const cfg = WEAPONS[ev.weaponId];
        const firePt = this.getFirePoint(ev.ownerId, ev.x, ev.y, ev.angle, ev.weaponId, players);
        const flashDur =
          ev.weaponId === 'shotgun' || ev.weaponId === 'sniper' || ev.weaponId === 'plasma_launcher'
            ? 0.085
            : 0.055;
        this.muzzleFlashes.push({
          x: firePt.x,
          y: firePt.y,
          angle: ev.angle,
          life: flashDur,
          maxLife: flashDur,
          weaponId: ev.weaponId,
          color: cfg.color,
        });

        // Brackeys LineRenderer laser/tracer flash from barrel FirePoint on high-velocity railgun & tracer shots
        if (ev.weaponId === 'sniper') {
          const map = MAPS[this.currentMapId];
          const dx = Math.cos(ev.angle);
          const dy = Math.sin(ev.angle);
          const wallRay = this.raycastWalls(firePt.x, firePt.y, dx, dy, cfg.range, map);
          let endX = wallRay.x;
          let endY = wallRay.y;
          let hitPlayer = false;

          if (players) {
            let bestPlayerDist = wallRay.dist;
            for (const target of players) {
              if (!target.alive || target.id === ev.ownerId) continue;
              const toTx = target.x - firePt.x;
              const toTy = target.y - firePt.y;
              const proj = toTx * dx + toTy * dy;
              if (proj <= 0 || proj >= bestPlayerDist) continue;
              const perpSq = toTx * toTx + toTy * toTy - proj * proj;
              const hitR = (target.botRole === 'boss' ? 14 : target.botRole === 'tank' ? 12 : PLAYER_RADIUS) + 2;
              if (perpSq <= hitR * hitR) {
                bestPlayerDist = proj;
                endX = firePt.x + dx * proj;
                endY = firePt.y + dy * proj;
                hitPlayer = true;
              }
            }
          }

          if (this.beamTracers.length >= 24) this.beamTracers.shift();
          this.beamTracers.push({
            x1: firePt.x,
            y1: firePt.y,
            x2: endX,
            y2: endY,
            color: cfg.color,
            width: 2.2,
            life: 0.14,
            maxLife: 0.14,
          });

          if (wallRay.hit && !hitPlayer) {
            this.spawnWallImpactEffect(
              wallRay.x,
              wallRay.y,
              wallRay.nx,
              wallRay.ny,
              dx,
              dy,
              cfg.color,
              ev.weaponId
            );
          }
        }

        const shooterVis = this.playerVisuals.get(ev.ownerId);
        if (shooterVis) {
          shooterVis.recoilKick =
            ev.weaponId === 'sniper' || ev.weaponId === 'shotgun'
              ? 1.0
              : ev.weaponId === 'plasma_launcher'
              ? 0.9
              : ev.weaponId === 'pistol'
              ? 0.58
              : 0.36;
          shooterVis.recoilWeapon = ev.weaponId;
        }

        if (ev.ownerId === localPlayerId) {
          const shakeAmt =
            ev.weaponId === 'shotgun'
              ? 0.32
              : ev.weaponId === 'sniper'
              ? 0.36
              : ev.weaponId === 'plasma_launcher'
              ? 0.25
              : ev.weaponId === 'pistol'
              ? 0.14
              : 0.09;
          this.addShake(shakeAmt);

          const kickMag =
            ev.weaponId === 'sniper'
              ? 3.8
              : ev.weaponId === 'shotgun'
              ? 3.4
              : ev.weaponId === 'plasma_launcher'
              ? 2.6
              : ev.weaponId === 'pistol'
              ? 1.4
              : 0.75;
          this.kickX = Math.max(-6, Math.min(6, this.kickX - Math.cos(ev.angle) * kickMag));
          this.kickY = Math.max(-6, Math.min(6, this.kickY - Math.sin(ev.angle) * kickMag));
          this.crosshairRecoil = Math.min(
            1,
            this.crosshairRecoil + (ev.weaponId === 'assault_rifle' ? 0.4 : 0.85)
          );
        }

        // Gunsmoke wisp + ballistic brass casings or plasma discharge sparks at FirePoint
        if (ev.weaponId === 'plasma_launcher') {
          this.spawnParticles(firePt.x, firePt.y, ev.angle, 4, 65, '#c084fc', 1.6, 0.24, true);
          this.spawnSmoke(firePt.x, firePt.y, ev.angle, 3.2, 0.34, 0.26, '#c4b5fd');
        } else if (ev.weaponId === 'sniper') {
          this.spawnParticles(firePt.x, firePt.y, ev.angle, 5, 130, '#6ee7b7', 1.4, 0.22, true);
          this.spawnSmoke(firePt.x, firePt.y, ev.angle, 3.4, 0.42, 0.24, '#cbd5e1');
        } else if (ev.weaponId === 'shotgun') {
          this.spawnParticles(firePt.x, firePt.y, ev.angle, 6, 105, '#fdba74', 1.6, 0.24, true);
          this.spawnSmoke(firePt.x, firePt.y, ev.angle, 4.4, 0.48, 0.32, '#94a3b8');
          this.spawnCasing(firePt.x, firePt.y, ev.angle, '#ef4444', 3.0);
        } else {
          this.spawnParticles(firePt.x, firePt.y, ev.angle, 2, 72, '#fde68a', 1.1, 0.16, true);
          this.spawnSmoke(firePt.x, firePt.y, ev.angle, 2.5, 0.28, 0.18, '#94a3b8');
          this.spawnCasing(firePt.x, firePt.y, ev.angle, '#eab308', ev.weaponId === 'pistol' ? 2.1 : 2.5);
        }
      } else if (ev.type === 'hit') {
        this.recentHitPoints.push({ x: ev.x, y: ev.y, age: 0.12 });
        const isEnemyHitByLocal =
          ev.attackerId === localPlayerId && ev.targetId !== localPlayerId;

        const targetVis = this.playerVisuals.get(ev.targetId);
        if (targetVis) {
          targetVis.hitFlash = 0.095;
          if (ev.shieldHit) targetVis.shieldFlash = 0.16;
          const attacker = players?.find((pl) => pl.id === ev.attackerId);
          const dx = attacker ? targetVis.prevX - attacker.x : targetVis.prevX - ev.x;
          const dy = attacker ? targetVis.prevY - attacker.y : targetVis.prevY - ev.y;
          const d = Math.hypot(dx, dy);
          if (d > 0.1) {
            targetVis.knockDirX = dx / d;
            targetVis.knockDirY = dy / d;
          } else {
            const randA = Math.random() * Math.PI * 2;
            targetVis.knockDirX = Math.cos(randA);
            targetVis.knockDirY = Math.sin(randA);
          }
          targetVis.knockTimer = 0.15;
        }

        if (isEnemyHitByLocal) {
          const isCrit = Boolean(ev.crit);
          const nextKind: HitMarkerKind = ev.killed
            ? 'kill'
            : ev.shieldBreak
            ? 'break'
            : isCrit
            ? 'crit'
            : ev.shieldHit
            ? 'shield'
            : 'normal';
          const priority: Record<HitMarkerKind, number> = {
            normal: 1,
            shield: 2,
            crit: 3,
            break: 4,
            kill: 5,
          };
          if (this.hitMarkerTimer <= 0 || priority[nextKind] >= priority[this.hitMarkerKind]) {
            this.hitMarkerKind = nextKind;
          }
          const dur = nextKind === 'kill' ? 0.26 : nextKind === 'break' || nextKind === 'crit' ? 0.22 : 0.16;
          this.hitMarkerTimer = dur;
          this.hitMarkerMaxTimer = dur;

          if (isCrit) {
            this.critFlash = Math.max(this.critFlash, 0.85);
            this.critFlashColor = '#fde047';
            this.addShake(0.16);
          } else if (ev.killed) {
            this.critFlash = Math.max(this.critFlash, 0.48);
            this.critFlashColor = '#fb7185';
          } else if (ev.shieldBreak) {
            this.critFlash = Math.max(this.critFlash, 0.42);
            this.critFlashColor = '#22d3ee';
          }
        }

        if (ev.targetId === localPlayerId) {
          this.damageVignette = Math.min(1, this.damageVignette + 0.45);
          this.addShake(ev.shieldBreak ? 0.36 : 0.22);
        }

        if (ev.shieldBreak) {
          this.shockwaves.push({
            x: ev.x,
            y: ev.y,
            radius: 4,
            maxRadius: 22,
            life: 0.2,
            maxLife: 0.2,
            color: '#22d3ee',
          });
        }

        this.spawnParticles(
          ev.x,
          ev.y,
          Math.random() * Math.PI * 2,
          ev.shieldBreak ? 12 : 6,
          ev.shieldBreak ? 135 : 85,
          ev.shieldHit ? '#38bdf8' : '#f43f5e',
          1.7,
          0.28,
          true
        );

        if (ev.crit) {
          this.spawnParticles(ev.x, ev.y, Math.random() * Math.PI * 2, 10, 145, '#fde047', 2.0, 0.34, true);
        }

        const key = `${ev.attackerId}->${ev.targetId}`;
        const existing = aggregatedHits.get(key);
        if (existing) {
          existing.damage += ev.damage;
          existing.shieldHit = existing.shieldHit || ev.shieldHit;
          existing.shieldBreak = existing.shieldBreak || Boolean(ev.shieldBreak);
          existing.killed = existing.killed || Boolean(ev.killed);
          existing.crit = existing.crit || Boolean(ev.crit);
          existing.x = (existing.x + ev.x) * 0.5;
          existing.y = Math.min(existing.y, ev.y);
        } else {
          aggregatedHits.set(key, {
            x: ev.x,
            y: ev.y,
            damage: ev.damage,
            shieldHit: ev.shieldHit,
            shieldBreak: Boolean(ev.shieldBreak),
            killed: Boolean(ev.killed),
            crit: Boolean(ev.crit),
            isLocalAttacker: isEnemyHitByLocal,
          });
        }
      } else if (ev.type === 'explosion') {
        this.recentHitPoints.push({ x: ev.x, y: ev.y, age: 0.14 });
        this.shockwaves.push({
          x: ev.x,
          y: ev.y,
          radius: 6,
          maxRadius: ev.radius,
          life: 0.3,
          maxLife: 0.3,
          color: ev.color,
        });
        this.spawnScorch(ev.x, ev.y, Math.max(14, ev.radius * 0.58));
        this.spawnParticles(ev.x, ev.y, 0, 18, 175, ev.color, 2.2, 0.44, true);
        this.spawnParticles(ev.x, ev.y, 0, 10, 105, '#fbbf24', 1.8, 0.32, true);
        for (let s = 0; s < 4; s++) {
          const a = Math.random() * Math.PI * 2;
          this.spawnSmoke(
            ev.x + Math.cos(a) * 6,
            ev.y + Math.sin(a) * 6,
            a,
            8 + Math.random() * 5,
            0.75,
            0.35,
            '#334155'
          );
        }
        this.addShake(0.5);
      } else if (ev.type === 'melee') {
        this.meleeArcs.push({
          x: ev.x,
          y: ev.y,
          angle: ev.angle,
          life: 0.14,
          hit: ev.hit,
        });
        if (ev.hit && ev.ownerId === localPlayerId) {
          this.addShake(0.24);
          this.kickX += Math.cos(ev.angle) * 2.2;
          this.kickY += Math.sin(ev.angle) * 2.2;
        }
      } else if (ev.type === 'dash') {
        const dasher = players?.find((pl) => pl.id === ev.playerId);
        const dashColor = dasher?.team === 2 ? '#fb7185' : '#22d3ee';
        this.shockwaves.push({
          x: ev.x,
          y: ev.y,
          radius: 4,
          maxRadius: 20,
          life: 0.16,
          maxLife: 0.16,
          color: dashColor,
        });
        this.spawnParticles(ev.x, ev.y, ev.angle + Math.PI, 8, 125, dashColor, 1.8, 0.24, true);
        if (ev.playerId === localPlayerId) {
          this.addShake(0.08);
        }
      } else if (ev.type === 'death') {
        const victim = players?.find((pl) => pl.id === ev.victimId);
        const isBoss = victim?.botRole === 'boss';
        const burstColor = isBoss
          ? '#fde047'
          : victim?.team === 1
          ? '#22d3ee'
          : victim?.botRole === 'tank'
          ? '#a78bfa'
          : victim?.botRole === 'chaser'
          ? '#fb923c'
          : '#f43f5e';

        this.deathBursts.push({
          x: ev.x,
          y: ev.y,
          life: isBoss ? 0.24 : 0.16,
          maxLife: isBoss ? 0.24 : 0.16,
          color: burstColor,
          isBoss,
        });
        this.shockwaves.push({
          x: ev.x,
          y: ev.y,
          radius: 4,
          maxRadius: isBoss ? 46 : 25,
          life: isBoss ? 0.34 : 0.22,
          maxLife: isBoss ? 0.34 : 0.22,
          color: burstColor,
        });
        this.spawnScorch(ev.x, ev.y, isBoss ? 22 : 12);
        if (isBoss) {
          this.shockwaves.push({
            x: ev.x,
            y: ev.y,
            radius: 2,
            maxRadius: 32,
            life: 0.24,
            maxLife: 0.24,
            color: '#f43f5e',
          });
          this.addShake(0.58);
        } else if (ev.killerId === localPlayerId || ev.victimId === localPlayerId) {
          this.addShake(0.24);
        }

        this.spawnParticles(ev.x, ev.y, 0, isBoss ? 24 : 14, isBoss ? 175 : 130, burstColor, 2.0, 0.48, true);
        this.spawnParticles(ev.x, ev.y, 0, isBoss ? 10 : 6, 95, '#ffffff', 1.4, 0.25, true);
        this.spawnSmoke(ev.x, ev.y, 0, isBoss ? 12 : 7, 0.65, 0.3, '#1e293b');

        if (ev.victimId === localPlayerId && ev.killerId && ev.killerId !== localPlayerId) {
          this.deathCam = {
            corpseX: ev.x,
            corpseY: ev.y,
            killerId: ev.killerId,
            killerName: ev.killerName || 'HOSTILE',
            weapon: ev.weapon,
            killerX: ev.x,
            killerY: ev.y,
            elapsed: 0,
            duration: DEATH_CAM_TIME,
          };
        }
      } else if (ev.type === 'pickup') {
        this.floatingTexts.push({
          x: ev.x,
          y: ev.y - 10,
          vx: 0,
          vy: -22,
          text: ev.label,
          color: '#34d399',
          life: 0.9,
          maxLife: 0.9,
          important: true,
        });
      } else if (ev.type === 'flag') {
        const teamLabel = ev.team === 1 ? 'ALPHA' : 'BRAVO';
        this.showBanner(`${ev.actorName} ${ev.action.toUpperCase()} ${teamLabel} FLAG`, 2.2);
      } else if (ev.type === 'wave') {
        const label = ev.boss
          ? `WAVE ${ev.wave} — ${ev.bossName ?? 'MINI-BOSS INBOUND'}`
          : `WAVE ${ev.wave}`;
        this.showBanner(label, ev.boss ? 3.2 : 2.6);
        if (ev.boss) this.addShake(0.22);
      } else if (ev.type === 'boss_enrage') {
        this.showBanner(`${ev.name} — ENRAGED!`, 2.8);
        this.addShake(0.32);
        this.shockwaves.push({
          x: ev.x,
          y: ev.y,
          radius: 12,
          maxRadius: 110,
          life: 0.45,
          maxLife: 0.45,
          color: ev.variant === 'pyro' ? '#f97316' : ev.variant === 'tempest' ? '#c084fc' : '#f43f5e',
        });
      } else if (ev.type === 'boss_slam') {
        this.addShake(0.3);
        this.shockwaves.push({
          x: ev.x,
          y: ev.y,
          radius: 10,
          maxRadius: ev.radius,
          life: 0.42,
          maxLife: 0.42,
          color: ev.color,
        });
      } else if (ev.type === 'killstreak') {
        if (ev.playerId === localPlayerId) {
          this.streakBanner = {
            label: ev.label,
            tier: ev.tier,
            life: 2.1,
            maxLife: 2.1,
          };
          this.addShake(ev.tier >= 3 ? 0.24 : 0.12);
        } else if (ev.tier >= 3) {
          this.showBanner(`${ev.playerName} IS ON A RAMPAGE!`, 2.2);
        }
      } else if (ev.type === 'upgrade_picked' && ev.playerId === localPlayerId) {
        const upgPlayer = players?.find((pl) => pl.id === ev.playerId);
        if (upgPlayer) {
          this.floatingTexts.push({
            x: upgPlayer.x,
            y: upgPlayer.y - 16,
            vx: 0,
            vy: -24,
            text: `+${ev.title.toUpperCase()}`,
            color: '#34d399',
            life: 1.35,
            maxLife: 1.35,
            important: true,
          });
        }
      }
    }

    for (const hit of aggregatedHits.values()) {
      const label = hit.killed
        ? hit.crit
          ? `CRIT -${hit.damage} KILL!`
          : `-${hit.damage} KILL!`
        : hit.shieldBreak
        ? `-${hit.damage} BREAK!`
        : hit.crit
        ? `CRIT -${hit.damage}!`
        : `-${hit.damage}`;
      const color = hit.crit
        ? '#fde047'
        : hit.killed
        ? '#fb7185'
        : hit.shieldBreak
        ? '#22d3ee'
        : hit.shieldHit
        ? '#7dd3fc'
        : '#f8fafc';
      const life = hit.crit || hit.killed || hit.shieldBreak ? 0.92 : 0.7;

      if (this.floatingTexts.length > 64) this.floatingTexts.shift();
      this.floatingTexts.push({
        x: hit.x + (Math.random() - 0.5) * 10,
        y: hit.y - 12,
        vx: (Math.random() - 0.5) * 26,
        vy: hit.crit ? -52 : hit.isLocalAttacker ? -42 : -28,
        text: label,
        color,
        life,
        maxLife: life,
        important: hit.isLocalAttacker || hit.crit,
        crit: hit.crit,
      });
    }
  }

  private spawnParticles(
    x: number,
    y: number,
    baseAngle: number,
    count: number,
    speed: number,
    color: string,
    size: number,
    life: number,
    streak = false
  ): void {
    const spread = count > 4 ? Math.PI * 2 : 0.75;
    for (let i = 0; i < count; i++) {
      if (this.particles.length >= 220) this.particles.shift();
      const a = baseAngle + (Math.random() - 0.5) * spread;
      const spd = speed * (0.35 + Math.random() * 0.75);
      this.particles.push({
        x,
        y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        life: life * (0.6 + Math.random() * 0.5),
        maxLife: life,
        size,
        color,
        streak,
      });
    }
  }

  private spawnCasing(x: number, y: number, fireAngle: number, color: string, length: number): void {
    if (this.casings.length >= 45) this.casings.shift();
    const ejectA = fireAngle + Math.PI * 0.52 + (Math.random() - 0.5) * 0.4;
    const spd = 28 + Math.random() * 24;
    this.casings.push({
      x: x - Math.cos(fireAngle) * 5,
      y: y - Math.sin(fireAngle) * 5,
      vx: Math.cos(ejectA) * spd,
      vy: Math.sin(ejectA) * spd,
      z: 3,
      vz: 26 + Math.random() * 14,
      angle: Math.random() * Math.PI * 2,
      spin: (Math.random() - 0.5) * 26,
      life: 1.5,
      maxLife: 1.5,
      color,
      length,
    });
  }

  private spawnSmoke(
    x: number,
    y: number,
    angle: number,
    radius: number,
    life: number,
    maxAlpha: number,
    color: string
  ): void {
    if (this.smokePuffs.length >= 48) this.smokePuffs.shift();
    const spd = 14 + Math.random() * 16;
    const a = angle + (Math.random() - 0.5) * 0.5;
    this.smokePuffs.push({
      x,
      y,
      vx: Math.cos(a) * spd,
      vy: Math.sin(a) * spd - 4,
      radius,
      growRate: radius * 1.4,
      life,
      maxLife: life,
      maxAlpha,
      color,
    });
  }

  private spawnScorch(x: number, y: number, radius: number): void {
    if (this.scorchMarks.length >= 24) this.scorchMarks.shift();
    this.scorchMarks.push({
      x,
      y,
      radius,
      life: 14,
      maxLife: 14,
      seed: Math.random() * 100,
    });
  }

  stepEffects(dt: number): void {
    this.shakeTrauma = Math.max(0, this.shakeTrauma - dt * 4.4);
    const kickDecay = Math.exp(-22 * dt);
    this.kickX *= kickDecay;
    this.kickY *= kickDecay;
    this.crosshairRecoil = Math.max(0, this.crosshairRecoil - dt * 9.5);
    this.hitMarkerTimer = Math.max(0, this.hitMarkerTimer - dt);
    this.damageVignette = Math.max(0, this.damageVignette - dt * 1.8);
    this.critFlash = Math.max(0, this.critFlash - dt * 4.8);
    if (this.deathCam) {
      this.deathCam.elapsed = Math.min(this.deathCam.duration, this.deathCam.elapsed + dt);
    }
    if (this.bannerTimer > 0) {
      this.bannerTimer = Math.max(0, this.bannerTimer - dt);
      if (this.bannerTimer === 0) this.bannerText = null;
    }
    if (this.streakBanner) {
      this.streakBanner.life = Math.max(0, this.streakBanner.life - dt);
      if (this.streakBanner.life === 0) this.streakBanner = null;
    }

    for (const vis of this.playerVisuals.values()) {
      if (vis.recoilKick > 0) vis.recoilKick = Math.max(0, vis.recoilKick - dt * 12);
      if (vis.hitFlash > 0) vis.hitFlash = Math.max(0, vis.hitFlash - dt);
      if (vis.shieldFlash > 0) vis.shieldFlash = Math.max(0, vis.shieldFlash - dt);
      if (vis.knockTimer > 0) vis.knockTimer = Math.max(0, vis.knockTimer - dt);
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 0.9;
      p.vy *= 0.9;
      p.life -= dt;
      if (p.life <= 0) this.particles.splice(i, 1);
    }

    for (let i = this.casings.length - 1; i >= 0; i--) {
      const c = this.casings[i];
      c.x += c.vx * dt;
      c.y += c.vy * dt;
      c.z += c.vz * dt;
      c.vz -= 125 * dt;
      if (c.z <= 0) {
        c.z = 0;
        if (Math.abs(c.vz) > 10) {
          c.vz = -c.vz * 0.42;
          c.vx *= 0.6;
          c.vy *= 0.6;
          c.spin *= 0.55;
        } else {
          c.vz = 0;
          c.vx *= 0.82;
          c.vy *= 0.82;
          c.spin *= 0.8;
        }
      }
      c.angle += c.spin * dt;
      c.life -= dt;
      if (c.life <= 0) this.casings.splice(i, 1);
    }

    for (let i = this.smokePuffs.length - 1; i >= 0; i--) {
      const sm = this.smokePuffs[i];
      sm.x += sm.vx * dt;
      sm.y += sm.vy * dt;
      sm.vx *= 0.92;
      sm.vy *= 0.92;
      sm.radius += sm.growRate * dt;
      sm.life -= dt;
      if (sm.life <= 0) this.smokePuffs.splice(i, 1);
    }

    for (let i = this.scorchMarks.length - 1; i >= 0; i--) {
      this.scorchMarks[i].life -= dt;
      if (this.scorchMarks[i].life <= 0) this.scorchMarks.splice(i, 1);
    }

    for (let i = this.shockwaves.length - 1; i >= 0; i--) {
      const s = this.shockwaves[i];
      s.life -= dt;
      s.radius = s.maxRadius * (1 - s.life / s.maxLife);
      if (s.life <= 0) this.shockwaves.splice(i, 1);
    }

    for (let i = this.deathBursts.length - 1; i >= 0; i--) {
      this.deathBursts[i].life -= dt;
      if (this.deathBursts[i].life <= 0) this.deathBursts.splice(i, 1);
    }

    for (let i = this.floatingTexts.length - 1; i >= 0; i--) {
      const ft = this.floatingTexts[i];
      ft.x += ft.vx * dt;
      ft.y += ft.vy * dt;
      ft.vx *= 0.92;
      ft.vy += 42 * dt;
      ft.life -= dt;
      if (ft.life <= 0) this.floatingTexts.splice(i, 1);
    }

    for (let i = this.muzzleFlashes.length - 1; i >= 0; i--) {
      this.muzzleFlashes[i].life -= dt;
      if (this.muzzleFlashes[i].life <= 0) this.muzzleFlashes.splice(i, 1);
    }

    for (let i = this.beamTracers.length - 1; i >= 0; i--) {
      this.beamTracers[i].life -= dt;
      if (this.beamTracers[i].life <= 0) this.beamTracers.splice(i, 1);
    }

    for (let i = this.impactChips.length - 1; i >= 0; i--) {
      this.impactChips[i].life -= dt;
      if (this.impactChips[i].life <= 0) this.impactChips.splice(i, 1);
    }

    for (let i = this.recentHitPoints.length - 1; i >= 0; i--) {
      this.recentHitPoints[i].age -= dt;
      if (this.recentHitPoints[i].age <= 0) this.recentHitPoints.splice(i, 1);
    }

    for (let i = this.meleeArcs.length - 1; i >= 0; i--) {
      this.meleeArcs[i].life -= dt;
      if (this.meleeArcs[i].life <= 0) this.meleeArcs.splice(i, 1);
    }
  }

  private getGlowSprite(color: string): HTMLCanvasElement {
    let sprite = this.glowSprites.get(color);
    if (sprite) return sprite;

    sprite = document.createElement('canvas');
    sprite.width = 64;
    sprite.height = 64;
    const gctx = sprite.getContext('2d');
    if (gctx) {
      const grad = gctx.createRadialGradient(32, 32, 0, 32, 32, 32);
      grad.addColorStop(0, color);
      grad.addColorStop(0.28, this.withAlpha(color, 0.52));
      grad.addColorStop(0.65, this.withAlpha(color, 0.14));
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      gctx.fillStyle = grad;
      gctx.fillRect(0, 0, 64, 64);
    }
    this.glowSprites.set(color, sprite);
    return sprite;
  }

  private withAlpha(hexOrColor: string, alpha: number): string {
    if (hexOrColor.startsWith('#') && (hexOrColor.length === 7 || hexOrColor.length === 4)) {
      let r = 255;
      let g = 255;
      let b = 255;
      if (hexOrColor.length === 7) {
        r = parseInt(hexOrColor.slice(1, 3), 16);
        g = parseInt(hexOrColor.slice(3, 5), 16);
        b = parseInt(hexOrColor.slice(5, 7), 16);
      } else {
        r = parseInt(hexOrColor[1] + hexOrColor[1], 16);
        g = parseInt(hexOrColor[2] + hexOrColor[2], 16);
        b = parseInt(hexOrColor[3] + hexOrColor[3], 16);
      }
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
    return hexOrColor;
  }

  private stampGlow(x: number, y: number, radius: number, color: string, alpha = 1): void {
    const sprite = this.getGlowSprite(color);
    const ctx = this.ctx;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = alpha;
    ctx.drawImage(sprite, x - radius, y - radius, radius * 2, radius * 2);
    ctx.restore();
  }

  private getVignetteCanvas(): HTMLCanvasElement {
    if (this.vignetteCanvas) return this.vignetteCanvas;
    const c = document.createElement('canvas');
    c.width = CANVAS_WIDTH * RENDER_SCALE;
    c.height = CANVAS_HEIGHT * RENDER_SCALE;
    const vctx = c.getContext('2d');
    if (vctx) {
      const cx = c.width / 2;
      const cy = c.height / 2;
      const grad = vctx.createRadialGradient(cx, cy, c.height * 0.34, cx, cy, c.width * 0.66);
      grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
      grad.addColorStop(0.65, 'rgba(4, 7, 13, 0.14)');
      grad.addColorStop(1, 'rgba(2, 4, 9, 0.56)');
      vctx.fillStyle = grad;
      vctx.fillRect(0, 0, c.width, c.height);
    }
    this.vignetteCanvas = c;
    return c;
  }

  private getMapEnvironment(map: MapDefinition): BakedMapEnvironment {
    const cached = this.mapCache.get(map.id);
    if (cached) return cached;

    const wPx = map.width * RENDER_SCALE;
    const hPx = map.height * RENDER_SCALE;

    const floorCanvas = document.createElement('canvas');
    floorCanvas.width = wPx;
    floorCanvas.height = hPx;
    const fctx = floorCanvas.getContext('2d', { alpha: false })!;
    fctx.scale(RENDER_SCALE, RENDER_SCALE);

    // Map-calibrated material palette
    const isFoundry = map.id === 'foundry_sector';
    const isCryo = map.id === 'cryo_outpost';
    const isPractice = map.id === 'practice_range';
    const baseBg = isFoundry ? '#121318' : isCryo ? '#0d1622' : isPractice ? '#081519' : '#0b111b';
    const plateLight = isFoundry ? '#181a21' : isCryo ? '#121e2e' : isPractice ? '#0d2026' : '#101826';
    const plateDark = isFoundry ? '#0e1015' : isCryo ? '#0b131e' : isPractice ? '#071317' : '#090e17';
    const seamDark = 'rgba(2, 4, 8, 0.72)';
    const edgeRim = isCryo
      ? 'rgba(186, 230, 253, 0.055)'
      : isFoundry
      ? 'rgba(251, 191, 36, 0.04)'
      : isPractice
      ? 'rgba(45, 212, 191, 0.06)'
      : 'rgba(148, 163, 184, 0.05)';

    fctx.fillStyle = baseBg;
    fctx.fillRect(0, 0, map.width, map.height);

    // Subtle overhead directional studio ambient light falloff across the arena center
    const arenaLight = fctx.createRadialGradient(
      map.width * 0.5,
      map.height * 0.45,
      30,
      map.width * 0.5,
      map.height * 0.5,
      Math.max(map.width, map.height) * 0.65
    );
    arenaLight.addColorStop(
      0,
      isCryo
        ? 'rgba(56, 189, 248, 0.07)'
        : isFoundry
        ? 'rgba(251, 146, 60, 0.06)'
        : isPractice
        ? 'rgba(45, 212, 191, 0.075)'
        : 'rgba(34, 211, 238, 0.05)'
    );
    arenaLight.addColorStop(1, 'rgba(0, 0, 0, 0.25)');
    fctx.fillStyle = arenaLight;
    fctx.fillRect(0, 0, map.width, map.height);

    // Brushed steel / tactical floor plates (32x32 grid with deterministic weathering & vents)
    const tile = 32;
    const cols = Math.ceil(map.width / tile);
    const rows = Math.ceil(map.height / tile);

    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        const tx = gx * tile;
        const ty = gy * tile;
        const rnd = hash2d(gx + 3, gy + 7);
        const rnd2 = hash2d(gx * 2 + 11, gy * 3 + 5);

        // Subtle panel tone variation
        fctx.fillStyle = rnd > 0.52 ? plateLight : plateDark;
        fctx.fillRect(tx + 1, ty + 1, tile - 2, tile - 2);

        // Subtle metallic brushed sheen streaks
        if (rnd2 > 0.35) {
          fctx.fillStyle = 'rgba(255, 255, 255, 0.015)';
          fctx.fillRect(tx + 2, ty + 4 + Math.floor(rnd * 14), tile - 4, 2);
        }

        // Occasional industrial floor grate vent
        if (rnd > 0.87 && gx > 1 && gx < cols - 2 && gy > 1 && gy < rows - 2) {
          fctx.fillStyle = '#070a10';
          fctx.fillRect(tx + 6, ty + 6, tile - 12, tile - 12);
          fctx.fillStyle = '#1e293b';
          for (let s = 8; s < tile - 8; s += 3) {
            fctx.fillRect(tx + 7, ty + s, tile - 14, 1.4);
          }
          fctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
          fctx.lineWidth = 0.6;
          fctx.strokeRect(tx + 6, ty + 6, tile - 12, tile - 12);
        }

        // Beveled panel rim + recessed shadow seam + corner micro-rivets
        fctx.fillStyle = edgeRim;
        fctx.fillRect(tx + 1, ty + 1, tile - 2, 1);
        fctx.fillRect(tx + 1, ty + 1, 1, tile - 2);

        fctx.fillStyle = seamDark;
        fctx.fillRect(tx, ty + tile - 1, tile, 1);
        fctx.fillRect(tx + tile - 1, ty, 1, tile);

        fctx.fillStyle = 'rgba(148, 163, 184, 0.18)';
        fctx.fillRect(tx + 3, ty + 3, 1, 1);
        fctx.fillRect(tx + tile - 4, ty + 3, 1, 1);
        fctx.fillRect(tx + 3, ty + tile - 4, 1, 1);
        fctx.fillRect(tx + tile - 4, ty + tile - 4, 1, 1);
      }
    }

    // Subtle micro-scuff & concrete speckle pass
    for (let i = 0; i < 650; i++) {
      const sx = hash2d(i, 19) * map.width;
      const sy = hash2d(i, 47) * map.height;
      const dark = hash2d(i, 83) > 0.5;
      fctx.fillStyle = dark ? 'rgba(0, 0, 0, 0.16)' : 'rgba(255, 255, 255, 0.025)';
      fctx.fillRect(sx, sy, 1.5, 1);
    }

    // Tactical floor decals (hazard chevrons, armored spawn pads, lane conduits)
    for (const d of map.decals) {
      if (d.style === 'hazard') {
        fctx.save();
        fctx.beginPath();
        fctx.rect(d.x, d.y, d.w, d.h);
        fctx.clip();
        fctx.fillStyle = 'rgba(15, 20, 29, 0.85)';
        fctx.fillRect(d.x, d.y, d.w, d.h);

        fctx.strokeStyle = 'rgba(245, 158, 11, 0.18)';
        fctx.lineWidth = 4;
        for (let sx = d.x - d.h; sx < d.x + d.w + d.h; sx += 10) {
          fctx.beginPath();
          fctx.moveTo(sx, d.y + d.h);
          fctx.lineTo(sx + d.h, d.y);
          fctx.stroke();
        }
        fctx.restore();
        fctx.strokeStyle = 'rgba(251, 191, 36, 0.34)';
        fctx.lineWidth = 1;
        fctx.strokeRect(d.x + 0.5, d.y + 0.5, d.w - 1, d.h - 1);
      } else if (d.style === 'pad') {
        const isAlphaSide = d.x < map.width / 2;
        const padGlow = isAlphaSide ? 'rgba(34, 211, 238, 0.11)' : 'rgba(244, 63, 94, 0.11)';
        const padStroke = isAlphaSide ? 'rgba(34, 211, 238, 0.34)' : 'rgba(244, 63, 94, 0.34)';
        fctx.fillStyle = padGlow;
        fctx.fillRect(d.x, d.y, d.w, d.h);
        fctx.strokeStyle = padStroke;
        fctx.lineWidth = 1;
        fctx.strokeRect(d.x + 1.5, d.y + 1.5, d.w - 3, d.h - 3);
        // Corner anchor plates
        fctx.fillStyle = padStroke;
        fctx.fillRect(d.x + 1, d.y + 1, 5, 2);
        fctx.fillRect(d.x + d.w - 6, d.y + 1, 5, 2);
        fctx.fillRect(d.x + 1, d.y + d.h - 3, 5, 2);
        fctx.fillRect(d.x + d.w - 6, d.y + d.h - 3, 5, 2);
      } else {
        fctx.fillStyle = 'rgba(148, 163, 184, 0.045)';
        fctx.fillRect(d.x, d.y, d.w, d.h);
        fctx.strokeStyle = 'rgba(148, 163, 184, 0.1)';
        fctx.lineWidth = 0.8;
        fctx.strokeRect(d.x + 0.5, d.y + 0.5, d.w - 1, d.h - 1);
      }
    }

    // Practice Range distance rails & firing bay markings
    if (isPractice) {
      fctx.save();
      fctx.font = 'bold 9px monospace';
      fctx.textAlign = 'center';
      const markers = [
        { x: 336, label: 'CLOSE · 100M', rail: false },
        { x: 500, label: 'MID · 250M', rail: true },
        { x: 690, label: 'HEAVY · 450M', rail: true },
        { x: 920, label: 'LONG · 680M', rail: true },
      ];
      for (const m of markers) {
        fctx.strokeStyle = 'rgba(45, 212, 191, 0.22)';
        fctx.lineWidth = 1;
        fctx.setLineDash([4, 4]);
        fctx.beginPath();
        fctx.moveTo(m.x, 120);
        fctx.lineTo(m.x, 500);
        fctx.stroke();
        fctx.setLineDash([]);
        if (m.rail) {
          // Subtle recessed patrol track
          fctx.fillStyle = 'rgba(45, 212, 191, 0.08)';
          fctx.fillRect(m.x - 3, 148, 6, 324);
          fctx.strokeStyle = 'rgba(45, 212, 191, 0.28)';
          fctx.strokeRect(m.x - 3, 148, 6, 324);
        }
        fctx.fillStyle = 'rgba(94, 234, 212, 0.65)';
        fctx.fillText(m.label, m.x, 58);
      }
      fctx.fillStyle = 'rgba(45, 212, 191, 0.5)';
      fctx.fillText('WEAPON RACK', 129, 64);
      fctx.fillText('FIRING LINE', 238, 92);
      fctx.restore();
    }

    // Baked Ambient Occlusion & directional drop shadows under walls onto floor
    for (const w of map.walls) {
      // Soft directional shadow cast toward bottom-right (+5, +6)
      fctx.fillStyle = 'rgba(2, 4, 9, 0.32)';
      fctx.fillRect(w.x + 3, w.y + 4, w.w + 3, w.h + 3);
      fctx.fillStyle = 'rgba(2, 4, 9, 0.48)';
      fctx.fillRect(w.x + 1.5, w.y + 2.5, w.w + 1, w.h + 1.5);
      // Tight contact AO halo
      fctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
      fctx.lineWidth = 3;
      fctx.strokeRect(w.x, w.y, w.w, w.h);
    }

    // Bake architectural 2.5D walls onto wallCanvas
    const wallCanvas = document.createElement('canvas');
    wallCanvas.width = wPx;
    wallCanvas.height = hPx;
    const wctx = wallCanvas.getContext('2d')!;
    wctx.scale(RENDER_SCALE, RENDER_SCALE);

    for (const w of map.walls) {
      if (w.kind === 'crate') {
        // Heavy riveted steel cargo crate with diagonal structural bracing
        wctx.fillStyle = '#1e293b';
        wctx.fillRect(w.x, w.y, w.w, w.h);

        const crateGrad = wctx.createLinearGradient(w.x, w.y, w.x, w.y + w.h);
        crateGrad.addColorStop(0, '#475569');
        crateGrad.addColorStop(0.75, '#334155');
        crateGrad.addColorStop(1, '#1e293b');
        wctx.fillStyle = crateGrad;
        wctx.fillRect(w.x + 1, w.y + 1, w.w - 2, w.h - 4);

        // Recessed inner bay & X-rib
        if (w.w >= 14 && w.h >= 14) {
          wctx.fillStyle = '#263347';
          wctx.fillRect(w.x + 3.5, w.y + 3.5, w.w - 7, w.h - 9);
          wctx.strokeStyle = '#3f506b';
          wctx.lineWidth = 1.4;
          wctx.beginPath();
          wctx.moveTo(w.x + 4, w.y + 4);
          wctx.lineTo(w.x + w.w - 4, w.y + w.h - 6);
          wctx.moveTo(w.x + w.w - 4, w.y + 4);
          wctx.lineTo(w.x + 4, w.y + w.h - 6);
          wctx.stroke();
        }

        // Specular top edge & rivets
        wctx.fillStyle = 'rgba(226, 232, 240, 0.25)';
        wctx.fillRect(w.x + 1, w.y + 1, w.w - 2, 1.2);
        wctx.fillStyle = '#94a3b8';
        wctx.fillRect(w.x + 2, w.y + 2, 1.2, 1.2);
        wctx.fillRect(w.x + w.w - 3.2, w.y + 2, 1.2, 1.2);
        wctx.fillRect(w.x + 2, w.y + w.h - 5.2, 1.2, 1.2);
        wctx.fillRect(w.x + w.w - 3.2, w.y + w.h - 5.2, 1.2, 1.2);

        wctx.strokeStyle = '#0f172a';
        wctx.lineWidth = 1;
        wctx.strokeRect(w.x + 0.5, w.y + 0.5, w.w - 1, w.h - 1);
      } else if (w.kind === 'pillar') {
        // Armored pylon with chamfered core and recessed neon telemetry core
        wctx.fillStyle = '#111827';
        wctx.fillRect(w.x, w.y, w.w, w.h);

        const pilGrad = wctx.createLinearGradient(w.x, w.y, w.x + w.w, w.y + w.h);
        pilGrad.addColorStop(0, '#334155');
        pilGrad.addColorStop(1, '#1e293b');
        wctx.fillStyle = pilGrad;
        wctx.fillRect(w.x + 2, w.y + 2, w.w - 4, w.h - 6);

        // Top metallic specular cap
        wctx.fillStyle = 'rgba(226, 232, 240, 0.22)';
        wctx.fillRect(w.x + 2, w.y + 2, w.w - 4, 1.2);

        // Recessed emitter housing
        const cx = w.x + w.w / 2;
        const cy = w.y + w.h / 2 - 1;
        wctx.fillStyle = '#090d14';
        wctx.fillRect(cx - 4, cy - 4, 8, 8);
        wctx.fillStyle = map.themeColor;
        wctx.fillRect(cx - 2.5, cy - 2.5, 5, 5);
        wctx.fillStyle = '#ffffff';
        wctx.fillRect(cx - 1, cy - 1, 2, 2);

        wctx.strokeStyle = '#090d14';
        wctx.lineWidth = 1;
        wctx.strokeRect(w.x + 0.5, w.y + 0.5, w.w - 1, w.h - 1);
      } else {
        // Composite reinforced bunker wall with segmented armored cladding & front elevation face
        const frontLip = Math.min(6, Math.max(4, Math.floor(w.h * 0.22)));
        const topH = Math.max(4, w.h - frontLip);

        // Front vertical elevation wall face (darker shaded steel)
        wctx.fillStyle = '#111927';
        wctx.fillRect(w.x, w.y, w.w, w.h);

        // Top horizontal roof armor plate
        const topGrad = wctx.createLinearGradient(w.x, w.y, w.x, w.y + topH);
        topGrad.addColorStop(0, '#334259');
        topGrad.addColorStop(1, '#1e293b');
        wctx.fillStyle = topGrad;
        wctx.fillRect(w.x, w.y, w.w, topH);

        // Segmented panel joints every 28px along long walls
        wctx.strokeStyle = 'rgba(9, 13, 20, 0.55)';
        wctx.lineWidth = 1;
        if (w.w > w.h) {
          for (let sx = w.x + 28; sx < w.x + w.w - 12; sx += 28) {
            wctx.beginPath();
            wctx.moveTo(sx, w.y + 1);
            wctx.lineTo(sx, w.y + w.h - 1);
            wctx.stroke();
          }
        } else {
          for (let sy = w.y + 28; sy < w.y + w.h - 12; sy += 28) {
            wctx.beginPath();
            wctx.moveTo(w.x + 1, sy);
            wctx.lineTo(w.x + w.w - 1, sy);
            wctx.stroke();
          }
        }

        // Top specular rim & subtle theme trim line on lower lip
        wctx.fillStyle = 'rgba(226, 232, 240, 0.22)';
        wctx.fillRect(w.x + 1, w.y + 1, w.w - 2, 1.3);
        wctx.fillStyle = this.withAlpha(map.themeColor, 0.35);
        wctx.fillRect(w.x + 1, w.y + topH - 1, w.w - 2, 1);

        wctx.strokeStyle = '#090d14';
        wctx.lineWidth = 1;
        wctx.strokeRect(w.x + 0.5, w.y + 0.5, w.w - 1, w.h - 1);
      }
    }

    const env: BakedMapEnvironment = { floorCanvas, wallCanvas };
    this.mapCache.set(map.id, env);
    return env;
  }

  private trackProjectileImpacts(snapshot: WorldSnapshot, map: MapDefinition): void {
    const activeIds = new Set<number>();
    for (const pr of snapshot.projectiles) {
      activeIds.add(pr.id);
    }

    for (const [id, prev] of this.prevProjectiles.entries()) {
      if (activeIds.has(id) || prev.weaponId === 'sniper') continue;
      // Check if this projectile hit a player or exploded instead of hitting a wall
      const hitEnemyOrExploded = this.recentHitPoints.some(
        (hp) => Math.hypot(hp.x - prev.x, hp.y - prev.y) < 28
      );
      if (hitEnemyOrExploded) continue;

      const spd = Math.max(1, Math.hypot(prev.vx, prev.vy));
      const dx = prev.vx / spd;
      const dy = prev.vy / spd;
      const ray = this.raycastWalls(prev.x, prev.y, dx, dy, Math.min(48, spd * 0.08 + 10), map);
      if (ray.hit) {
        this.spawnWallImpactEffect(
          ray.x,
          ray.y,
          ray.nx,
          ray.ny,
          prev.vx,
          prev.vy,
          prev.color,
          prev.weaponId
        );
      }
    }

    this.prevProjectiles.clear();
    for (const pr of snapshot.projectiles) {
      this.prevProjectiles.set(pr.id, {
        x: pr.x,
        y: pr.y,
        vx: pr.vx,
        vy: pr.vy,
        weaponId: pr.weaponId,
        color: pr.color,
      });
    }
  }

  render(
    snapshot: WorldSnapshot,
    renderPlayers: PlayerState[],
    localPlayerId: string,
    mouseCanvasX: number,
    mouseCanvasY: number,
    showCrosshair: boolean,
    nowSec: number,
    dt = 1 / 60
  ): { camX: number; camY: number; nearWeaponPrompt: string | null } {
    this.currentMapId = snapshot.mapId;
    const map = MAPS[snapshot.mapId];
    this.trackProjectileImpacts(snapshot, map);
    const localPlayer = renderPlayers.find((p) => p.id === localPlayerId);

    if (localPlayer && localPlayer.alive) {
      this.deathCam = null;
    }

    let deathCamActive = false;
    if (localPlayer && !localPlayer.alive && this.deathCam) {
      deathCamActive = true;
      const killer = renderPlayers.find((p) => p.id === this.deathCam!.killerId);
      if (killer && killer.alive) {
        const jumpDist = Math.hypot(killer.x - this.deathCam.killerX, killer.y - this.deathCam.killerY);
        if (this.deathCam.elapsed < 0.1 || jumpDist < 120) {
          this.deathCam.killerX = killer.x;
          this.deathCam.killerY = killer.y;
        }
      }
      const rawT = Math.min(1, this.deathCam.elapsed / Math.max(0.1, this.deathCam.duration));
      const ease = rawT * rawT * (3 - 2 * rawT);
      const focusX = this.deathCam.corpseX + (this.deathCam.killerX - this.deathCam.corpseX) * ease;
      const focusY = this.deathCam.corpseY + (this.deathCam.killerY - this.deathCam.corpseY) * ease;
      this.camX = focusX - CANVAS_WIDTH / 2;
      this.camY = focusY - CANVAS_HEIGHT / 2;
    } else if (localPlayer && localPlayer.alive) {
      const lookX = Math.cos(localPlayer.aimAngle) * 28;
      const lookY = Math.sin(localPlayer.aimAngle) * 20;
      const targetCamX = localPlayer.x + lookX - CANVAS_WIDTH / 2;
      const targetCamY = localPlayer.y + lookY - CANVAS_HEIGHT / 2;
      const camBlend = 1 - Math.exp(-12 * Math.min(0.1, dt));
      this.camX += (targetCamX - this.camX) * camBlend;
      this.camY += (targetCamY - this.camY) * camBlend;
    } else if (localPlayer) {
      this.camX = localPlayer.x - CANVAS_WIDTH / 2;
      this.camY = localPlayer.y - CANVAS_HEIGHT / 2;
    } else {
      this.camX = map.width / 2 - CANVAS_WIDTH / 2;
      this.camY = map.height / 2 - CANVAS_HEIGHT / 2;
    }

    this.camX = Math.max(0, Math.min(map.width - CANVAS_WIDTH, this.camX));
    this.camY = Math.max(0, Math.min(map.height - CANVAS_HEIGHT, this.camY));

    const shakeAmt = this.shakeTrauma * this.shakeTrauma * 6;
    // Snap to 0.5 world-pixel increments (= exact 1px steps in 960x600 HiDPI buffer)
    const ox = Math.round((this.camX + this.kickX + (Math.random() - 0.5) * 2 * shakeAmt) * 2) / 2;
    const oy = Math.round((this.camY + this.kickY + (Math.random() - 0.5) * 2 * shakeAmt) * 2) / 2;

    const ctx = this.ctx;
    ctx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);
    ctx.fillStyle = '#070b12';
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    const env = this.getMapEnvironment(map);

    ctx.save();
    ctx.translate(-ox, -oy);

    // 1. Pre-baked metallic deck + decals + wall ambient occlusion
    const sx = Math.max(0, ox);
    const sy = Math.max(0, oy);
    const sw = Math.min(map.width - sx, CANVAS_WIDTH + (ox < 0 ? ox : 0));
    const sh = Math.min(map.height - sy, CANVAS_HEIGHT + (oy < 0 ? oy : 0));
    if (sw > 0 && sh > 0) {
      ctx.drawImage(
        env.floorCanvas,
        sx * RENDER_SCALE,
        sy * RENDER_SCALE,
        sw * RENDER_SCALE,
        sh * RENDER_SCALE,
        sx,
        sy,
        sw,
        sh
      );
    }

    // 2. Floor decals from combat (scorch craters, bullet chips, bounced shell casings, hazard rails)
    this.drawScorchMarks();
    this.drawImpactChips();
    this.drawHazardTracks(snapshot);
    this.drawFlags(snapshot, nowSec);
    if (deathCamActive && this.deathCam) {
      this.drawCorpse(this.deathCam.corpseX, this.deathCam.corpseY, localPlayer?.team ?? 1);
    }
    this.drawShellCasings();
    const nearWeaponPrompt = this.drawPickups(snapshot, localPlayer, nowSec);

    // 3. Pre-baked 2.5D armored walls, crates, and pillars (single draw call)
    if (sw > 0 && sh > 0) {
      ctx.drawImage(
        env.wallCanvas,
        sx * RENDER_SCALE,
        sy * RENDER_SCALE,
        sw * RENDER_SCALE,
        sh * RENDER_SCALE,
        sx,
        sy,
        sw,
        sh
      );
    }

    this.drawHazards(snapshot, nowSec);
    this.drawBarrels(snapshot, nowSec);
    this.drawBossTelegraphs(renderPlayers, nowSec);
    this.drawPlayers(renderPlayers, snapshot, localPlayerId, nowSec, dt);
    if (deathCamActive && this.deathCam) {
      this.drawKillerTargetBracket(this.deathCam.killerX, this.deathCam.killerY, nowSec);
    }
    this.drawProjectiles(snapshot, nowSec);
    this.drawGrenades(snapshot, nowSec);
    this.drawDynamicLighting(snapshot, nowSec);
    this.drawEffects();

    ctx.restore();

    // Subtle cinematic edge vignette (baked once)
    ctx.drawImage(this.getVignetteCanvas(), 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    // Subtle death cam crimson vignette + banner
    if (deathCamActive && this.deathCam && localPlayer && localPlayer.deathCamTimer > 0) {
      ctx.fillStyle = 'rgba(15, 6, 12, 0.22)';
      ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.45)';
      ctx.lineWidth = 4;
      ctx.strokeRect(2, 2, CANVAS_WIDTH - 4, CANVAS_HEIGHT - 4);

      const label = `KILLCAM · ${this.deathCam.killerName} [${this.deathCam.weapon}]`;
      const bw = Math.min(260, label.length * 5.2 + 18);
      ctx.fillStyle = 'rgba(9, 13, 20, 0.88)';
      ctx.fillRect(CANVAS_WIDTH / 2 - bw / 2, CANVAS_HEIGHT - 28, bw, 15);
      ctx.strokeStyle = '#f43f5e';
      ctx.lineWidth = 1;
      ctx.strokeRect(CANVAS_WIDTH / 2 - bw / 2 + 0.5, CANVAS_HEIGHT - 27.5, bw - 1, 14);
      ctx.fillStyle = '#fda4af';
      ctx.font = 'bold 8px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(label, CANVAS_WIDTH / 2, CANVAS_HEIGHT - 18);
    }

    // Screen-space damage vignette
    if (this.damageVignette > 0.01) {
      ctx.strokeStyle = `rgba(244, 63, 94, ${(this.damageVignette * 0.55).toFixed(2)})`;
      ctx.lineWidth = 10;
      ctx.strokeRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    }

    // Screen-space critical / break / kill flash
    if (this.critFlash > 0.01) {
      ctx.save();
      const grad = ctx.createRadialGradient(
        CANVAS_WIDTH / 2,
        CANVAS_HEIGHT / 2,
        CANVAS_HEIGHT * 0.2,
        CANVAS_WIDTH / 2,
        CANVAS_HEIGHT / 2,
        CANVAS_WIDTH * 0.62
      );
      grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
      grad.addColorStop(1, this.critFlashColor);
      ctx.globalAlpha = this.critFlash * 0.28;
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
      ctx.globalAlpha = this.critFlash * 0.5;
      ctx.strokeStyle = this.critFlashColor;
      ctx.lineWidth = 5;
      ctx.strokeRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
      ctx.restore();
    }

    // Minimap in top-left of canvas
    this.drawMinimap(map, snapshot, renderPlayers, localPlayerId);

    // Pickup prompt above bottom HUD
    if (nearWeaponPrompt) {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
      const w = nearWeaponPrompt.length * 5 + 16;
      ctx.fillRect(CANVAS_WIDTH / 2 - w / 2, CANVAS_HEIGHT - 54, w, 14);
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1;
      ctx.strokeRect(CANVAS_WIDTH / 2 - w / 2 + 0.5, CANVAS_HEIGHT - 53.5, w - 1, 13);
      ctx.fillStyle = '#fef3c7';
      ctx.font = 'bold 8px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(nearWeaponPrompt, CANVAS_WIDTH / 2, CANVAS_HEIGHT - 44);
    }

    // Center world banner (Wave / Flag)
    if (this.bannerText) {
      ctx.fillStyle = 'rgba(9, 13, 20, 0.82)';
      ctx.fillRect(CANVAS_WIDTH / 2 - 120, 34, 240, 16);
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.45)';
      ctx.lineWidth = 0.8;
      ctx.strokeRect(CANVAS_WIDTH / 2 - 119.5, 34.5, 239, 15);
      ctx.fillStyle = '#22d3ee';
      ctx.font = 'bold 9px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(this.bannerText, CANVAS_WIDTH / 2, 45);
    }

    // Killstreak announcement banner (Double Kill / Triple Kill / Rampage)
    if (this.streakBanner) {
      const sb = this.streakBanner;
      const age = sb.maxLife - sb.life;
      const pop = age < 0.14 ? 1.28 - (age / 0.14) * 0.28 : 1;
      const alpha = Math.min(1, sb.life / 0.32, age / 0.06);
      const y = this.bannerText ? 68 : 54;
      const accent = sb.tier >= 3 ? '#fb7185' : sb.tier === 2 ? '#fbbf24' : '#22d3ee';
      const textFill = sb.tier >= 3 ? '#fde047' : sb.tier === 2 ? '#fef3c7' : '#cffafe';
      const subLabel = sb.tier >= 3 ? 'UNSTOPPABLE' : sb.tier === 2 ? 'MULTI-KILL' : 'STREAK';

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(CANVAS_WIDTH / 2, y);
      ctx.scale(pop, pop);

      const boxW = sb.tier >= 3 ? 148 : 128;
      const boxH = 22;
      ctx.fillStyle = 'rgba(9, 13, 20, 0.88)';
      ctx.fillRect(-boxW / 2, -boxH / 2, boxW, boxH);

      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.1;
      ctx.strokeRect(-boxW / 2 + 0.5, -boxH / 2 + 0.5, boxW - 1, boxH - 1);

      // Side accent pips
      ctx.fillStyle = accent;
      ctx.fillRect(-boxW / 2, -boxH / 2, 3, boxH);
      ctx.fillRect(boxW / 2 - 3, -boxH / 2, 3, boxH);

      ctx.font = 'bold 5.5px monospace';
      ctx.textAlign = 'center';
      ctx.fillStyle = accent;
      ctx.fillText(subLabel, 0, -2.5);

      ctx.font = 'bold 10px monospace';
      ctx.fillStyle = textFill;
      ctx.fillText(sb.label, 0, 7.5);
      ctx.restore();
    }

    // Dynamic crosshair & hit-marker
    if (localPlayer && localPlayer.alive) {
      if (showCrosshair) {
        this.drawCrosshair(mouseCanvasX, mouseCanvasY, localPlayer);
      } else if (this.hitMarkerTimer > 0) {
        const hx = Math.max(
          16,
          Math.min(CANVAS_WIDTH - 16, localPlayer.x - ox + Math.cos(localPlayer.aimAngle) * 38)
        );
        const hy = Math.max(
          16,
          Math.min(CANVAS_HEIGHT - 16, localPlayer.y - oy + Math.sin(localPlayer.aimAngle) * 38)
        );
        this.drawHitMarker(hx, hy);
      }
    }

    return { camX: ox, camY: oy, nearWeaponPrompt };
  }

  private drawImpactChips(): void {
    const ctx = this.ctx;
    for (const ic of this.impactChips) {
      const fade = Math.min(1, ic.life / (ic.maxLife * 0.3));
      ctx.globalAlpha = fade * 0.72;
      ctx.fillStyle = '#05070c';
      ctx.beginPath();
      ctx.arc(ic.x, ic.y, ic.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#475569';
      ctx.beginPath();
      ctx.arc(ic.x - 0.3, ic.y - 0.3, ic.radius * 0.45, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  private drawScorchMarks(): void {
    const ctx = this.ctx;
    for (const sc of this.scorchMarks) {
      const fade = Math.min(1, sc.life / (sc.maxLife * 0.35));
      ctx.save();
      ctx.translate(sc.x, sc.y);
      ctx.globalAlpha = fade * 0.58;

      ctx.fillStyle = '#05070b';
      ctx.beginPath();
      ctx.ellipse(0, 0, sc.radius, sc.radius * 0.82, sc.seed, 0, Math.PI * 2);
      ctx.fill();

      ctx.globalAlpha = fade * 0.38;
      ctx.fillStyle = '#18181b';
      ctx.beginPath();
      ctx.arc(0, 0, sc.radius * 0.5, 0, Math.PI * 2);
      ctx.fill();

      // Radial blast fissures
      ctx.strokeStyle = '#090d14';
      ctx.lineWidth = 1;
      for (let i = 0; i < 6; i++) {
        const a = sc.seed + (i * Math.PI) / 3;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * sc.radius * 0.3, Math.sin(a) * sc.radius * 0.3);
        ctx.lineTo(Math.cos(a) * sc.radius * 1.15, Math.sin(a) * sc.radius * 1.15);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  private drawShellCasings(): void {
    const ctx = this.ctx;
    for (const c of this.casings) {
      const alpha = Math.min(1, (c.life / c.maxLife) * 2.5);
      ctx.save();
      ctx.globalAlpha = alpha;
      // Tiny shadow on floor below bouncing casing
      if (c.z > 0.5) {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
        ctx.fillRect(c.x - 1, c.y + 1, c.length, 1);
      }
      ctx.translate(c.x, c.y - c.z);
      ctx.rotate(c.angle);
      ctx.fillStyle = c.color;
      ctx.fillRect(-c.length / 2, -0.7, c.length, 1.4);
      ctx.fillStyle = '#fef9c3';
      ctx.fillRect(-c.length / 2, -0.7, c.length * 0.35, 0.7);
      ctx.restore();
    }
  }

  private drawDynamicLighting(snapshot: WorldSnapshot, nowSec: number): void {
    // Additive soft floor light pools from muzzle flashes, blasts, projectiles, hazards & pickups
    for (const mf of this.muzzleFlashes) {
      const t = Math.max(0, mf.life / Math.max(0.01, mf.maxLife));
      const lx = mf.x + Math.cos(mf.angle) * 14;
      const ly = mf.y + Math.sin(mf.angle) * 14;
      this.stampGlow(lx, ly, mf.weaponId === 'shotgun' ? 38 : 28, mf.color, t * 0.45);
    }

    for (const db of this.deathBursts) {
      const t = Math.max(0, db.life / Math.max(0.01, db.maxLife));
      this.stampGlow(db.x, db.y, db.isBoss ? 58 : 36, db.color, t * 0.55);
    }

    for (const pr of snapshot.projectiles) {
      if (pr.weaponId === 'plasma_launcher') {
        this.stampGlow(pr.x, pr.y, 20, '#c084fc', 0.42);
      } else if (pr.weaponId === 'sniper') {
        this.stampGlow(pr.x, pr.y, 16, '#34d399', 0.32);
      } else {
        this.stampGlow(pr.x, pr.y, 10, pr.color, 0.22);
      }
    }

    const pulse = 0.2 + Math.sin(nowSec * 6) * 0.06;
    for (const h of snapshot.hazards) {
      this.stampGlow(
        h.x + h.w / 2,
        h.y + h.h / 2,
        24,
        h.kind === 'piston' ? '#f43f5e' : '#fbbf24',
        pulse
      );
    }
    for (const fl of snapshot.flags) {
      if (!fl.carrierId) {
        this.stampGlow(fl.x, fl.y, 22, fl.team === 1 ? '#22d3ee' : '#f43f5e', 0.24);
      }
    }
  }

  private drawHazardTracks(snapshot: WorldSnapshot): void {
    const ctx = this.ctx;
    for (const h of snapshot.hazards) {
      const cx1 = h.x1 + h.w / 2;
      const cy1 = h.y1 + h.h / 2;
      const cx2 = h.x2 + h.w / 2;
      const cy2 = h.y2 + h.h / 2;

      // Recessed steel guide trench
      ctx.strokeStyle = '#06090f';
      ctx.lineWidth = 8;
      ctx.beginPath();
      ctx.moveTo(cx1, cy1);
      ctx.lineTo(cx2, cy2);
      ctx.stroke();

      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.moveTo(cx1, cy1);
      ctx.lineTo(cx2, cy2);
      ctx.stroke();

      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx1, cy1);
      ctx.lineTo(cx2, cy2);
      ctx.stroke();

      // Hydraulic end-stops
      const endColor = h.kind === 'piston' ? '#be123c' : '#b45309';
      for (const [ex, ey] of [
        [cx1, cy1],
        [cx2, cy2],
      ]) {
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(ex - 4, ey - 4, 8, 8);
        ctx.fillStyle = endColor;
        ctx.fillRect(ex - 2, ey - 2, 4, 4);
      }
    }
  }

  private drawHazards(snapshot: WorldSnapshot, nowSec: number): void {
    const ctx = this.ctx;
    const blink = Math.floor(nowSec * 8) % 2 === 0;

    for (const h of snapshot.hazards) {
      const hx = h.x;
      const hy = h.y;
      const accent = h.kind === 'piston' ? '#f43f5e' : '#fbbf24';

      // Grounded drop shadow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
      ctx.fillRect(hx + 2.5, hy + 3.5, h.w, h.h);

      // Metallic armored chassis with directional bevel
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(hx, hy, h.w, h.h);
      const grad = ctx.createLinearGradient(hx, hy, hx, hy + h.h);
      grad.addColorStop(0, '#475569');
      grad.addColorStop(1, '#1e293b');
      ctx.fillStyle = grad;
      ctx.fillRect(hx + 1.5, hy + 1.5, h.w - 3, h.h - 4);

      // Specular rim & warning border
      ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
      ctx.fillRect(hx + 1.5, hy + 1.5, h.w - 3, 1);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1;
      ctx.strokeRect(hx + 0.5, hy + 0.5, h.w - 1, h.h - 1);

      // Corner warning brackets
      ctx.fillStyle = accent;
      ctx.fillRect(hx + 2, hy + 2, 4, 2);
      ctx.fillRect(hx + h.w - 6, hy + 2, 4, 2);
      ctx.fillRect(hx + 2, hy + h.h - 4, 4, 2);
      ctx.fillRect(hx + h.w - 6, hy + h.h - 4, 4, 2);

      // Recessed lens core
      const cx = hx + h.w / 2;
      const cy = hy + h.h / 2;
      ctx.fillStyle = '#090d14';
      ctx.beginPath();
      ctx.arc(cx, cy, 5.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = blink ? accent : '#fffbeb';
      ctx.beginPath();
      ctx.arc(cx, cy, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawBarrels(snapshot: WorldSnapshot, nowSec: number): void {
    const ctx = this.ctx;
    for (const b of snapshot.barrels) {
      const bx = b.x;
      const by = b.y;

      if (!b.active) {
        ctx.fillStyle = 'rgba(9, 13, 20, 0.6)';
        ctx.beginPath();
        ctx.arc(bx, by, 7.5, 0, Math.PI * 2);
        ctx.fill();

        const pct = Math.max(0, Math.min(1, 1 - b.respawnTimer / 20));
        ctx.strokeStyle = 'rgba(251, 146, 60, 0.5)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(bx, by, 8.2, -Math.PI / 2, -Math.PI / 2 + pct * Math.PI * 2);
        ctx.stroke();
        continue;
      }

      // Grounded shadow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
      ctx.beginPath();
      ctx.ellipse(bx + 1.5, by + 5.5, 8, 4.5, 0, 0, Math.PI * 2);
      ctx.fill();

      if (b.hitFlashTimer > 0) {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(bx, by, b.radius, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }

      // Cylindrical shaded volatile steel drum
      const bodyGrad = ctx.createLinearGradient(bx - 7, by, bx + 7, by);
      bodyGrad.addColorStop(0, '#991b1b');
      bodyGrad.addColorStop(0.32, '#ef4444');
      bodyGrad.addColorStop(0.75, '#dc2626');
      bodyGrad.addColorStop(1, '#7f1d1d');
      ctx.fillStyle = bodyGrad;
      ctx.beginPath();
      ctx.roundRect(bx - 6.5, by - 7.5, 13, 15, 2.5);
      ctx.fill();

      // Reinforced steel ribs + yellow hazmat band
      ctx.fillStyle = '#fbbf24';
      ctx.fillRect(bx - 6.5, by - 1, 13, 2.8);
      ctx.fillStyle = '#450a0a';
      ctx.fillRect(bx - 6.5, by - 3.2, 13, 0.9);
      ctx.fillRect(bx - 6.5, by + 3.2, 13, 0.9);

      // Top lid rim + metallic bung plug
      ctx.fillStyle = '#b91c1c';
      ctx.beginPath();
      ctx.ellipse(bx, by - 6.5, 6.2, 2.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fca5a5';
      ctx.lineWidth = 0.7;
      ctx.stroke();
      ctx.fillStyle = '#cbd5e1';
      ctx.fillRect(bx + 1.5, by - 7.2, 2, 1.4);

      if (b.hp < b.maxHp) {
        const pulse = Math.floor(nowSec * 14) % 2 === 0;
        ctx.strokeStyle = pulse ? '#fde047' : '#f97316';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.roundRect(bx - 7.5, by - 8.5, 15, 17, 3);
        ctx.stroke();
      }
    }
  }

  private drawPickups(
    snapshot: WorldSnapshot,
    localPlayer: PlayerState | undefined,
    nowSec: number
  ): string | null {
    const ctx = this.ctx;
    let prompt: string | null = null;
    const bob = Math.sin(nowSec * 4.2) * 1.4;

    for (const pk of snapshot.pickups) {
      if (!pk.active) {
        ctx.strokeStyle =
          pk.type === 'double_damage'
            ? 'rgba(244, 114, 182, 0.35)'
            : pk.type === 'overshield'
            ? 'rgba(34, 211, 238, 0.32)'
            : pk.type === 'speed'
            ? 'rgba(251, 191, 36, 0.32)'
            : 'rgba(100, 116, 139, 0.28)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(pk.x, pk.y, 7, 0, Math.PI * 2);
        ctx.stroke();
        if (
          (pk.type === 'double_damage' || pk.type === 'overshield' || pk.type === 'speed') &&
          pk.respawnTimer > 0
        ) {
          const totalRespawn =
            snapshot.mode === 'practice'
              ? 3
              : pk.type === 'double_damage'
              ? 28
              : pk.type === 'overshield'
              ? 24
              : 18;
          const pct = Math.max(0, Math.min(1, 1 - pk.respawnTimer / totalRespawn));
          ctx.strokeStyle =
            pk.type === 'double_damage'
              ? '#f472b6'
              : pk.type === 'overshield'
              ? '#22d3ee'
              : '#fbbf24';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(pk.x, pk.y, 7, -Math.PI / 2, -Math.PI / 2 + pct * Math.PI * 2);
          ctx.stroke();
        }
        continue;
      }

      let color = '#34d399';
      let label = '+';
      if (pk.type === 'overshield') {
        color = '#22d3ee';
        label = 'S';
      } else if (pk.type === 'speed') {
        color = '#fbbf24';
        label = '>';
      } else if (pk.type === 'double_damage') {
        color = '#f472b6';
        label = '2X';
      } else if (pk.type === 'ammo') {
        color = '#cbd5e1';
        label = 'A';
      } else if (pk.type === 'weapon' && pk.weaponId) {
        color = WEAPONS[pk.weaponId].color;
        label = WEAPONS[pk.weaponId].shortName.slice(0, 3);
      }

      // Ground supply pad shadow + subtle glow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.beginPath();
      ctx.ellipse(pk.x, pk.y + 5.5, 8.5, 3.5, 0, 0, Math.PI * 2);
      ctx.fill();

      const py = pk.y + bob;
      ctx.fillStyle = '#0b1220';
      ctx.beginPath();
      ctx.roundRect(pk.x - 8.5, py - 6.5, 17, 13, 2);
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.stroke();

      // Specular metallic top highlight
      ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
      ctx.fillRect(pk.x - 7, py - 5.5, 14, 1.5);

      ctx.fillStyle = color;
      ctx.font = 'bold 7px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(label, pk.x, py + 2.5);

      if (snapshot.mode === 'practice') {
        const subLabel =
          pk.type === 'weapon' && pk.weaponId
            ? WEAPONS[pk.weaponId].shortName
            : pk.type === 'double_damage'
            ? '2X DMG'
            : pk.type === 'overshield'
            ? 'SHIELD'
            : pk.type === 'speed'
            ? 'SPEED'
            : '';
        if (subLabel) {
          ctx.fillStyle = 'rgba(226, 232, 240, 0.85)';
          ctx.font = 'bold 6px monospace';
          ctx.fillText(subLabel, pk.x, pk.y + 13.5);
        }
      }

      if (
        localPlayer &&
        localPlayer.alive &&
        pk.type === 'weapon' &&
        pk.weaponId &&
        Math.hypot(localPlayer.x - pk.x, localPlayer.y - pk.y) <= 26
      ) {
        const alreadyHas = localPlayer.weapons.some((w) => w.id === pk.weaponId);
        if (!alreadyHas) {
          prompt = `[E] SWAP FOR ${WEAPONS[pk.weaponId].name.toUpperCase()}`;
        }
      }
    }

    return prompt;
  }

  private drawFlags(snapshot: WorldSnapshot, nowSec: number): void {
    const ctx = this.ctx;
    for (const fl of snapshot.flags) {
      const color = fl.team === 1 ? '#22d3ee' : '#f43f5e';
      // Beveled base socket
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.beginPath();
      ctx.arc(fl.homeX, fl.homeY, 12.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(fl.homeX, fl.homeY, 12, 0, Math.PI * 2);
      ctx.stroke();

      if (fl.carrierId) continue;

      // Ground shadow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.beginPath();
      ctx.ellipse(fl.x + 2, fl.y + 2, 6, 2.5, 0, 0, Math.PI * 2);
      ctx.fill();

      // Flagpole + metallic finial
      ctx.fillStyle = '#e2e8f0';
      ctx.fillRect(fl.x - 0.8, fl.y - 13, 1.6, 15);
      ctx.fillStyle = '#fbbf24';
      ctx.beginPath();
      ctx.arc(fl.x, fl.y - 13.5, 1.5, 0, Math.PI * 2);
      ctx.fill();

      // Rippling cloth pennant
      const w1 = Math.sin(nowSec * 7) * 1.4;
      const w2 = Math.cos(nowSec * 7) * 1.8;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(fl.x + 0.8, fl.y - 12.5);
      ctx.quadraticCurveTo(fl.x + 5.5, fl.y - 12.5 + w1, fl.x + 11, fl.y - 11.5 + w2);
      ctx.lineTo(fl.x + 10, fl.y - 6.5 + w2);
      ctx.quadraticCurveTo(fl.x + 5, fl.y - 7 + w1, fl.x + 0.8, fl.y - 6.5);
      ctx.closePath();
      ctx.fill();
    }
  }

  private drawCorpse(x: number, y: number, team: number): void {
    const ctx = this.ctx;
    ctx.fillStyle = 'rgba(190, 18, 60, 0.25)';
    ctx.beginPath();
    ctx.ellipse(x, y, 11, 8, 0.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = team === 2 ? '#881337' : '#164e63';
    ctx.beginPath();
    ctx.roundRect(x - 6, y - 4, 12, 8, 2);
    ctx.fill();
    ctx.fillStyle = '#0f172a';
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#fb7185';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(x - 4, y - 4);
    ctx.lineTo(x + 4, y + 4);
    ctx.moveTo(x + 4, y - 4);
    ctx.lineTo(x - 4, y + 4);
    ctx.stroke();
  }

  private drawKillerTargetBracket(x: number, y: number, nowSec: number): void {
    const ctx = this.ctx;
    const pulse = Math.sin(nowSec * 12) * 1.5;
    const r = 14 + pulse;
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(x - r, y - r + 4);
    ctx.lineTo(x - r, y - r);
    ctx.lineTo(x - r + 4, y - r);
    ctx.moveTo(x + r - 4, y - r);
    ctx.lineTo(x + r, y - r);
    ctx.lineTo(x + r, y - r + 4);
    ctx.moveTo(x - r, y + r - 4);
    ctx.lineTo(x - r, y + r);
    ctx.lineTo(x - r + 4, y + r);
    ctx.moveTo(x + r - 4, y + r);
    ctx.lineTo(x + r, y + r);
    ctx.lineTo(x + r, y + r - 4);
    ctx.stroke();
  }

  private drawBossTelegraphs(players: PlayerState[], nowSec: number): void {
    const ctx = this.ctx;
    for (const p of players) {
      if (!p.alive || p.botRole !== 'boss') continue;
      const variant = p.bossVariant ?? 'juggernaut';
      const enraged = Boolean(p.bossEnraged);

      // Enraged phase-2 pulsing floor aura
      if (enraged) {
        const auraR = 21 + Math.sin(nowSec * 14) * 3.5;
        ctx.save();
        ctx.strokeStyle =
          variant === 'pyro'
            ? 'rgba(249, 115, 22, 0.72)'
            : variant === 'tempest'
            ? 'rgba(192, 132, 252, 0.72)'
            : 'rgba(244, 63, 94, 0.75)';
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.arc(p.x, p.y, auraR, nowSec * 2.5, nowSec * 2.5 + Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }

      // Mortar ground impact telegraphs (synced accurately from server)
      if (p.bossTargetPoints && p.bossTargetPoints.length > 0) {
        ctx.save();
        for (const pt of p.bossTargetPoints) {
          const outerR = pt.radius;
          const innerR = Math.max(2, outerR * (1 - pt.progress));
          const blink = Math.floor(nowSec * (pt.progress > 0.7 ? 20 : 10)) % 2 === 0;
          ctx.fillStyle = `rgba(249, 115, 22, ${0.12 + pt.progress * 0.22})`;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, outerR, 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = blink ? '#fde047' : '#f97316';
          ctx.lineWidth = 1.6;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, outerR, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.strokeStyle = '#ef4444';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, innerR, 0, Math.PI * 2);
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(pt.x - 5, pt.y);
          ctx.lineTo(pt.x + 5, pt.y);
          ctx.moveTo(pt.x, pt.y - 5);
          ctx.lineTo(pt.x, pt.y + 5);
          ctx.stroke();
        }
        ctx.restore();
      }

      if (p.bossPhase === 'charge_windup') {
        const a = p.bossChargeAngle ?? p.aimAngle;
        const len = 215;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(a);
        ctx.fillStyle = 'rgba(244, 63, 94, 0.14)';
        ctx.fillRect(0, -14, len, 28);
        ctx.strokeStyle = Math.floor(nowSec * 16) % 2 === 0 ? '#f43f5e' : '#fbbf24';
        ctx.lineWidth = 1.7;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(0, -14);
        ctx.lineTo(len, -14);
        ctx.moveTo(0, 14);
        ctx.lineTo(len, 14);
        ctx.stroke();
        ctx.setLineDash([]);
        // Moving chevrons indicating charge direction
        const shift = (nowSec * 120) % 28;
        ctx.strokeStyle = '#fde047';
        ctx.lineWidth = 1.6;
        for (let cx = 24 + shift; cx < len - 12; cx += 28) {
          ctx.beginPath();
          ctx.moveTo(cx - 5, -6);
          ctx.lineTo(cx + 3, 0);
          ctx.lineTo(cx - 5, 6);
          ctx.stroke();
        }
        ctx.restore();
      } else if (p.bossPhase === 'slam_windup') {
        const slamR = enraged ? 128 : 108;
        const blink = Math.floor(nowSec * 18) % 2 === 0;
        ctx.save();
        ctx.fillStyle = 'rgba(244, 63, 94, 0.12)';
        ctx.beginPath();
        ctx.arc(p.x, p.y, slamR, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = blink ? '#fde047' : '#f43f5e';
        ctx.lineWidth = 2.1;
        ctx.setLineDash([7, 5]);
        ctx.beginPath();
        ctx.arc(p.x, p.y, slamR, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        const pulseR = 24 + ((nowSec * 180) % (slamR - 24));
        ctx.strokeStyle = 'rgba(253, 224, 71, 0.65)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(p.x, p.y, pulseR, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      } else if (p.bossPhase === 'barrage_windup') {
        const pulse = 20 + Math.sin(nowSec * 20) * 6;
        ctx.strokeStyle = variant === 'pyro' ? '#fb923c' : '#a78bfa';
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(p.x, p.y, pulse, 0, Math.PI * 2);
        ctx.stroke();
      } else if (p.bossPhase === 'volley_windup') {
        const baseA = p.bossChargeAngle ?? p.aimAngle;
        const count = enraged ? 5 : 3;
        const spread = 0.135;
        ctx.save();
        ctx.strokeStyle = Math.floor(nowSec * 22) % 2 === 0 ? '#22d3ee' : '#f472b6';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([6, 4]);
        for (let i = 0; i < count; i++) {
          const offset = (i - (count - 1) / 2) * spread;
          const a = baseA + offset;
          ctx.beginPath();
          ctx.moveTo(p.x + Math.cos(a) * 14, p.y + Math.sin(a) * 14);
          ctx.lineTo(p.x + Math.cos(a) * 320, p.y + Math.sin(a) * 320);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.restore();
      } else if (p.bossPhase === 'cone_windup' || p.bossPhase === 'cone_fire') {
        const a = p.bossPhase === 'cone_fire' ? p.aimAngle : p.bossChargeAngle ?? p.aimAngle;
        const halfSpread = enraged ? 0.56 : 0.44;
        const range = 185;
        ctx.save();
        ctx.fillStyle = p.bossPhase === 'cone_fire' ? 'rgba(249, 115, 22, 0.22)' : 'rgba(251, 146, 60, 0.14)';
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.arc(p.x, p.y, range, a - halfSpread, a + halfSpread);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = Math.floor(nowSec * 16) % 2 === 0 ? '#fde047' : '#f97316';
        ctx.lineWidth = 1.4;
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  private updatePlayerVisuals(players: PlayerState[], dt: number): void {
    const activeIds = new Set<string>();
    const safeDt = Math.max(0.004, Math.min(0.1, dt));

    for (const p of players) {
      activeIds.add(p.id);
      let vis = this.playerVisuals.get(p.id);
      if (!vis) {
        vis = {
          prevX: p.x,
          prevY: p.y,
          stridePhase: 0,
          smoothSpeed: 0,
          recoilKick: 0,
          recoilWeapon: null,
          hitFlash: 0,
          shieldFlash: 0,
          knockTimer: 0,
          knockDirX: 0,
          knockDirY: 0,
        };
        this.playerVisuals.set(p.id, vis);
      }

      if (!p.alive) {
        vis.prevX = p.x;
        vis.prevY = p.y;
        vis.smoothSpeed = 0;
        continue;
      }

      const moveDist = Math.hypot(p.x - vis.prevX, p.y - vis.prevY);
      vis.prevX = p.x;
      vis.prevY = p.y;

      const frameSpeed = moveDist > 45 ? 0 : moveDist / safeDt;
      const velSpeed = Math.hypot(p.vx, p.vy);
      const targetSpeed = Math.min(260, Math.max(frameSpeed, velSpeed * 0.75));
      vis.smoothSpeed += (targetSpeed - vis.smoothSpeed) * Math.min(1, safeDt * 14);

      if (vis.smoothSpeed > 12) {
        vis.stridePhase += (vis.smoothSpeed / 16) * safeDt * Math.PI;
      }
    }

    for (const id of this.playerVisuals.keys()) {
      if (!activeIds.has(id)) {
        this.playerVisuals.delete(id);
      }
    }
  }

  private getCharacterPalette(
    p: PlayerState,
    snapshot: WorldSnapshot,
    localPlayer: PlayerState | undefined,
    isLocal: boolean
  ): CharacterPalette {
    if (isLocal) {
      return {
        primary: '#0891b2',
        secondary: '#22d3ee',
        highlight: '#cffafe',
        dark: '#0a2538',
        visor: '#e0f2fe',
        ringColor: '#22d3ee',
        glowRgba: 'rgba(34, 211, 238, 0.16)',
        roleKind: 'self',
      };
    }

    if (p.botRole === 'boss') {
      if (p.bossVariant === 'tempest') {
        return {
          primary: '#5b21b6',
          secondary: '#22d3ee',
          highlight: '#e9d5ff',
          dark: '#1e1038',
          visor: '#67e8f9',
          ringColor: p.bossEnraged ? '#f472b6' : '#a78bfa',
          glowRgba: p.bossEnraged ? 'rgba(244, 114, 182, 0.30)' : 'rgba(167, 139, 250, 0.24)',
          roleKind: 'boss',
        };
      }
      if (p.bossVariant === 'pyro') {
        return {
          primary: '#c2410c',
          secondary: '#fb923c',
          highlight: '#fed7aa',
          dark: '#3b1106',
          visor: '#fef08a',
          ringColor: p.bossEnraged ? '#ef4444' : '#fb923c',
          glowRgba: p.bossEnraged ? 'rgba(239, 68, 68, 0.30)' : 'rgba(251, 146, 60, 0.24)',
          roleKind: 'boss',
        };
      }
      return {
        primary: '#be123c',
        secondary: '#f43f5e',
        highlight: '#fda4af',
        dark: '#310a15',
        visor: '#fef08a',
        ringColor: p.bossEnraged ? '#fbbf24' : '#f43f5e',
        glowRgba: p.bossEnraged ? 'rgba(251, 191, 36, 0.28)' : 'rgba(244, 63, 94, 0.22)',
        roleKind: 'boss',
      };
    }

    if (p.botRole === 'tank') {
      return {
        primary: '#6d28d9',
        secondary: '#a78bfa',
        highlight: '#ddd6fe',
        dark: '#25104d',
        visor: '#fb7185',
        ringColor: '#a78bfa',
        glowRgba: 'rgba(167, 139, 250, 0.18)',
        roleKind: 'tank',
      };
    }

    if (p.botRole === 'chaser') {
      return {
        primary: '#ea580c',
        secondary: '#fb923c',
        highlight: '#fed7aa',
        dark: '#3b1507',
        visor: '#fef08a',
        ringColor: '#fb923c',
        glowRgba: 'rgba(251, 146, 60, 0.18)',
        roleKind: 'chaser',
      };
    }

    if (p.botRole === 'dummy') {
      const heavy = p.maxHp >= 180;
      return {
        primary: heavy ? '#b45309' : '#d97706',
        secondary: heavy ? '#f59e0b' : '#fbbf24',
        highlight: '#fef3c7',
        dark: '#2b1806',
        visor: '#2dd4bf',
        ringColor: heavy ? '#f59e0b' : '#2dd4bf',
        glowRgba: heavy ? 'rgba(245, 158, 11, 0.22)' : 'rgba(45, 212, 191, 0.18)',
        roleKind: heavy ? 'tank' : 'enemy',
      };
    }

    const isAlly =
      snapshot.mode !== 'ffa' &&
      ((localPlayer && p.team === localPlayer.team) || (!localPlayer && p.team === 1));

    if (isAlly) {
      return {
        primary: '#0284c7',
        secondary: '#38bdf8',
        highlight: '#bae6fd',
        dark: '#0c2840',
        visor: '#6ee7b7',
        ringColor: '#34d399',
        glowRgba: 'rgba(52, 211, 153, 0.14)',
        roleKind: 'ally',
      };
    }

    return {
      primary: '#e11d48',
      secondary: '#fb7185',
      highlight: '#fecdd3',
      dark: '#3f0717',
      visor: '#fde047',
      ringColor: '#f43f5e',
      glowRgba: 'rgba(244, 63, 94, 0.15)',
      roleKind: 'enemy',
    };
  }

  private drawPlayers(
    players: PlayerState[],
    snapshot: WorldSnapshot,
    localPlayerId: string,
    nowSec: number,
    dt: number
  ): void {
    const ctx = this.ctx;
    this.updatePlayerVisuals(players, dt);
    const localPlayer = players.find((p) => p.id === localPlayerId);

    const ordered = [...players].sort((a, b) => {
      if (a.id === localPlayerId) return 1;
      if (b.id === localPlayerId) return -1;
      return a.y - b.y;
    });

    for (const p of ordered) {
      if (!p.alive) continue;

      const isLocal = p.id === localPlayerId;
      const isBoss = p.botRole === 'boss';
      const isTank = p.botRole === 'tank' || (p.botRole === 'dummy' && p.maxHp >= 180);
      const isChaser = p.botRole === 'chaser';
      const radius = isBoss ? 14 : isTank ? 12 : PLAYER_RADIUS;
      const palette = this.getCharacterPalette(p, snapshot, localPlayer, isLocal);
      const vis = this.playerVisuals.get(p.id) ?? {
        prevX: p.x,
        prevY: p.y,
        stridePhase: 0,
        smoothSpeed: 0,
        recoilKick: 0,
        recoilWeapon: null,
        hitFlash: 0,
        shieldFlash: 0,
        knockTimer: 0,
        knockDirX: 0,
        knockDirY: 0,
      };
      const isMoving = vis.smoothSpeed > 14;
      const stride = isMoving ? Math.sin(vis.stridePhase) : 0;
      const bob = isMoving ? Math.abs(Math.cos(vis.stridePhase)) * 1.0 : Math.sin(nowSec * 3.5) * 0.25;

      // 1. Tactical ground ring, dash afterimage trail & soft aura
      if (p.dashTimer > 0) {
        const spd = Math.max(1, Math.hypot(p.vx, p.vy));
        const bx = -p.vx / spd;
        const by = -p.vy / spd;
        ctx.save();
        for (let g = 1; g <= 2; g++) {
          ctx.globalAlpha = 0.28 / g;
          ctx.fillStyle = palette.ringColor;
          ctx.beginPath();
          ctx.arc(p.x + bx * g * 7, p.y + by * g * 7, radius * (0.95 - g * 0.12), 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      this.stampGlow(p.x, p.y, radius + 6, palette.ringColor, isLocal || isBoss ? 0.2 : 0.12);

      if (isLocal) {
        const rot = nowSec * 1.8;
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.78)';
        ctx.lineWidth = 1;
        for (let i = 0; i < 4; i++) {
          const a = rot + (i * Math.PI) / 2;
          ctx.beginPath();
          ctx.arc(p.x, p.y, radius + 4, a - 0.32, a + 0.32);
          ctx.stroke();
        }
        // Subtle laser sightline
        const lx1 = p.x + Math.cos(p.aimAngle) * (radius + 6);
        const ly1 = p.y + Math.sin(p.aimAngle) * (radius + 6);
        const lx2 = p.x + Math.cos(p.aimAngle) * (radius + 42);
        const ly2 = p.y + Math.sin(p.aimAngle) * (radius + 42);
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.26)';
        ctx.lineWidth = 0.9;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(lx1, ly1);
        ctx.lineTo(lx2, ly2);
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (isBoss) {
        const rot = nowSec * 2.4;
        ctx.strokeStyle = '#f43f5e';
        ctx.lineWidth = 1.4;
        for (let i = 0; i < 4; i++) {
          const a = rot + (i * Math.PI) / 2;
          ctx.beginPath();
          ctx.arc(p.x, p.y, radius + 5.5, a - 0.42, a + 0.42);
          ctx.stroke();
        }
      } else if (palette.roleKind === 'ally') {
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.7)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + 2.5, Math.PI * 0.15, Math.PI * 0.85);
        ctx.stroke();
      } else {
        ctx.strokeStyle = 'rgba(244, 63, 94, 0.5)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + 2.5, -0.55, 0.55);
        ctx.stroke();
      }

      if (p.speedBoostTimer > 0) {
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + 3.5, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (p.doubleDamageTimer > 0) {
        const pulse = Math.sin(nowSec * 16) * 0.9;
        ctx.strokeStyle = 'rgba(244, 114, 182, 0.9)';
        ctx.lineWidth = 1.8;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + 5.2 + pulse, nowSec * 3, nowSec * 3 + Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      if (vis.knockTimer > 0 || vis.smoothSpeed > 185) {
        const speedMag = Math.hypot(p.vx, p.vy);
        const kx = speedMag > 30 ? p.vx / speedMag : vis.knockDirX;
        const ky = speedMag > 30 ? p.vy / speedMag : vis.knockDirY;
        if (Math.hypot(kx, ky) > 0.1) {
          const perpX = -ky;
          const perpY = kx;
          ctx.strokeStyle = vis.knockTimer > 0 ? 'rgba(251, 191, 36, 0.65)' : 'rgba(148, 163, 184, 0.45)';
          ctx.lineWidth = 1;
          for (let s = -1; s <= 1; s += 2) {
            const sx = p.x - kx * (radius + 2) + perpX * s * 4;
            const sy = p.y - ky * (radius + 2) + perpY * s * 4;
            ctx.beginPath();
            ctx.moveTo(sx, sy);
            ctx.lineTo(sx - kx * 8, sy - ky * 8);
            ctx.stroke();
          }
        }
      }

      // Grounded directional contact shadow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
      ctx.beginPath();
      ctx.ellipse(p.x + 1.5, p.y + radius * 0.55, radius * 0.95, radius * 0.55, 0, 0, Math.PI * 2);
      ctx.fill();

      // 2. Articulated tactical character sprite
      this.drawCharacterSprite(p, radius, palette, stride, bob, nowSec, vis);

      // 3. Energy shield dome with fresnel rim
      if (p.shield > 0) {
        const isOver = p.shield > p.maxShield;
        const ripple = vis.shieldFlash > 0;
        ctx.fillStyle = ripple
          ? 'rgba(125, 211, 252, 0.24)'
          : isOver
          ? 'rgba(253, 224, 71, 0.08)'
          : 'rgba(56, 189, 248, 0.07)';
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + 2.2, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = ripple
          ? '#ffffff'
          : isOver
          ? '#fde047'
          : p.spawnShieldTimer > 0 && Math.floor(nowSec * 12) % 2 === 0
          ? '#ffffff'
          : 'rgba(56, 189, 248, 0.72)';
        ctx.lineWidth = ripple || isOver ? 1.4 : 0.9;
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + (ripple ? 3.2 : 2.2), 0, Math.PI * 2);
        ctx.stroke();
      }

      // 4. Carried CTF flag on back
      const carriedFlag = snapshot.flags.find((f) => f.carrierId === p.id);
      if (carriedFlag) {
        const fc = carriedFlag.team === 1 ? '#22d3ee' : '#f43f5e';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(p.x - 1, p.y - radius - 12, 1.8, 11);
        ctx.fillStyle = fc;
        ctx.fillRect(p.x + 0.8, p.y - radius - 12, 8, 5);
      }

      // 5. Overhead identifiers & crisp vitals
      this.drawPlayerOverhead(p, p.x, p.y, radius, palette, isLocal, isBoss, isTank, isChaser, nowSec);
    }
  }

  private drawCharacterSprite(
    p: PlayerState,
    radius: number,
    palette: CharacterPalette,
    stride: number,
    bob: number,
    nowSec: number,
    vis: PlayerVisualState
  ): void {
    const ctx = this.ctx;
    const flash = p.hitFlashTimer > 0 || vis.hitFlash > 0;
    const scale = palette.roleKind === 'boss' ? 1.42 : palette.roleKind === 'tank' ? 1.22 : 1.0;
    const knockAmt = vis.knockTimer > 0 ? (vis.knockTimer / 0.15) * 2.2 : 0;
    const kickOffsetX = vis.knockDirX * knockAmt;
    const kickOffsetY = vis.knockDirY * knockAmt;
    const bodyRecoil = vis.recoilKick > 0 ? vis.recoilKick * 1.1 : 0;

    ctx.save();
    ctx.translate(
      p.x + kickOffsetX - Math.cos(p.aimAngle) * bodyRecoil,
      p.y - bob * 0.45 + kickOffsetY - Math.sin(p.aimAngle) * bodyRecoil
    );
    ctx.rotate(p.aimAngle);

    // Tactical aim indicator chevron ahead of unit
    ctx.fillStyle = flash ? '#ffffff' : palette.secondary;
    const tipDist = radius + 8;
    ctx.beginPath();
    ctx.moveTo(tipDist + 3, 0);
    ctx.lineTo(tipDist - 1, -2);
    ctx.lineTo(tipDist - 1, 2);
    ctx.closePath();
    ctx.fill();

    ctx.scale(scale, scale);

    // Articulated boots with armored knee caps
    const leftFootX = stride * 3.5;
    const rightFootX = -stride * 3.5;
    ctx.fillStyle = flash ? '#ffffff' : '#0b101b';
    ctx.beginPath();
    ctx.roundRect(leftFootX - 3, -6.5, 5.5, 3, 1.2);
    ctx.roundRect(rightFootX - 3, 3.5, 5.5, 3, 1.2);
    ctx.fill();
    ctx.fillStyle = flash ? '#ffffff' : palette.primary;
    ctx.beginPath();
    ctx.roundRect(leftFootX - 0.5, -6.2, 2.5, 2.4, 0.8);
    ctx.roundRect(rightFootX - 0.5, 3.8, 2.5, 2.4, 0.8);
    ctx.fill();

    // Molded backpack / power pack with glowing vent slits
    ctx.fillStyle = flash ? '#ffffff' : palette.dark;
    ctx.beginPath();
    ctx.roundRect(-8.5, -5.2, 4.5, 10.4, 1.5);
    ctx.fill();
    ctx.strokeStyle = flash ? '#ffffff' : '#070a10';
    ctx.lineWidth = 0.7;
    ctx.stroke();
    ctx.fillStyle = flash
      ? '#ffffff'
      : p.doubleDamageTimer > 0
      ? '#f472b6'
      : p.speedBoostTimer > 0
      ? '#fde047'
      : palette.secondary;
    ctx.fillRect(-9.2, -3.8, 1.6, 2.4);
    ctx.fillRect(-9.2, 1.4, 1.6, 2.4);

    if (palette.roleKind === 'chaser') {
      // Cyber-stalker: sleek angular chassis + curved twin plasma mantis blades
      ctx.fillStyle = flash ? '#ffffff' : palette.dark;
      ctx.beginPath();
      ctx.roundRect(-5.5, -5.5, 10, 11, 3);
      ctx.fill();
      ctx.fillStyle = flash ? '#ffffff' : palette.primary;
      ctx.beginPath();
      ctx.roundRect(-4.5, -4.5, 8, 9, 2.5);
      ctx.fill();

      // Dorsal fins
      ctx.fillStyle = flash ? '#ffffff' : palette.secondary;
      ctx.beginPath();
      ctx.moveTo(-7, -6.5);
      ctx.lineTo(-2, -5);
      ctx.lineTo(-6, -3.5);
      ctx.closePath();
      ctx.moveTo(-7, 6.5);
      ctx.lineTo(-2, 5);
      ctx.lineTo(-6, 3.5);
      ctx.closePath();
      ctx.fill();

      // Twin articulated plasma blades
      const slash = Math.abs(stride) * 2.2;
      ctx.fillStyle = flash ? '#ffffff' : '#fdba74';
      ctx.beginPath();
      ctx.moveTo(1.5, -7);
      ctx.lineTo(11 + slash, -5.5);
      ctx.lineTo(9 + slash, -4.2);
      ctx.lineTo(1.5, -5);
      ctx.closePath();
      ctx.moveTo(1.5, 7);
      ctx.lineTo(11 + slash, 5.5);
      ctx.lineTo(9 + slash, 4.2);
      ctx.lineTo(1.5, 5);
      ctx.closePath();
      ctx.fill();
    } else if (palette.roleKind === 'boss') {
      const variant = p.bossVariant ?? 'juggernaut';
      // Contoured armored hull
      ctx.fillStyle = flash ? '#ffffff' : palette.dark;
      ctx.beginPath();
      ctx.roundRect(-6.5, -10.5, 13, 21, 3.5);
      ctx.fill();
      ctx.fillStyle = flash ? '#ffffff' : palette.primary;
      ctx.beginPath();
      ctx.roundRect(-5.2, -9.2, 10.4, 18.4, 3);
      ctx.fill();

      // Variant-specific shoulder pods / wings
      ctx.fillStyle = flash ? '#ffffff' : '#1e293b';
      if (variant === 'tempest') {
        // Swept rail-wings
        ctx.beginPath();
        ctx.moveTo(-4, -9.5);
        ctx.lineTo(-9, -13.5);
        ctx.lineTo(5, -11.5);
        ctx.lineTo(6.5, -8);
        ctx.closePath();
        ctx.moveTo(-4, 9.5);
        ctx.lineTo(-9, 13.5);
        ctx.lineTo(5, 11.5);
        ctx.lineTo(6.5, 8);
        ctx.closePath();
        ctx.fill();
      } else if (variant === 'pyro') {
        // Twin siege mortar drums
        ctx.beginPath();
        ctx.arc(-1.5, -10, 4.2, 0, Math.PI * 2);
        ctx.arc(-1.5, 10, 4.2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Juggernaut armored shoulder cannon pods
        ctx.beginPath();
        ctx.roundRect(-3.5, -11.5, 9.5, 4.2, 1.5);
        ctx.roundRect(-3.5, 7.3, 9.5, 4.2, 1.5);
        ctx.fill();
      }

      const podColor =
        p.bossPhase === 'barrage_windup' || p.bossPhase === 'spiral'
          ? '#c084fc'
          : p.bossPhase === 'charge_windup' || p.bossPhase === 'charging' || p.bossPhase === 'slam_windup'
          ? '#fde047'
          : p.bossPhase === 'volley_windup'
          ? '#22d3ee'
          : p.bossPhase === 'mortar_windup' || p.bossPhase === 'cone_windup' || p.bossPhase === 'cone_fire'
          ? '#fb923c'
          : palette.secondary;
      ctx.fillStyle = flash ? '#ffffff' : podColor;
      if (variant === 'pyro') {
        ctx.beginPath();
        ctx.arc(-1.5, -10, 1.9, 0, Math.PI * 2);
        ctx.arc(-1.5, 10, 1.9, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillRect(4.5, -10.4, 2.8, 2);
        ctx.fillRect(4.5, 8.4, 2.8, 2);
      }

      // Glowing reactor core
      const corePulse = Math.floor(nowSec * (p.bossEnraged ? 18 : 10)) % 2 === 0;
      ctx.fillStyle = flash
        ? '#ffffff'
        : corePulse
        ? '#fde047'
        : p.bossEnraged
        ? '#ef4444'
        : palette.secondary;
      ctx.beginPath();
      ctx.arc(-2.5, 0, p.bossEnraged ? 2.7 : 2.2, 0, Math.PI * 2);
      ctx.fill();

      this.drawWeaponInHands(p, palette, flash, stride, vis.recoilKick);
    } else if (palette.roleKind === 'tank') {
      // Heavy Juggernaut: layered blast shield pauldrons + caution markings
      ctx.fillStyle = flash ? '#ffffff' : palette.dark;
      ctx.beginPath();
      ctx.roundRect(-5.5, -9, 11, 18, 3.5);
      ctx.fill();
      ctx.fillStyle = flash ? '#ffffff' : palette.primary;
      ctx.beginPath();
      ctx.roundRect(-4.5, -8, 9, 16, 3);
      ctx.fill();

      ctx.fillStyle = flash ? '#ffffff' : palette.secondary;
      ctx.beginPath();
      ctx.roundRect(-3.2, -9.5, 6.5, 3.2, 1.5);
      ctx.roundRect(-3.2, 6.3, 6.5, 3.2, 1.5);
      ctx.fill();

      ctx.fillStyle = flash ? '#ffffff' : '#fde047';
      ctx.fillRect(-1.2, -9, 2.4, 1.8);
      ctx.fillRect(-1.2, 7.2, 2.4, 1.8);

      this.drawWeaponInHands(p, palette, flash, stride, vis.recoilKick);
    } else {
      // Tactical Operator: contoured composite armor torso + swaying armored pauldrons
      const shoulderSwing = stride * 0.7;
      ctx.fillStyle = flash ? '#ffffff' : palette.dark;
      ctx.beginPath();
      ctx.roundRect(-5.2, -7.2, 10.4, 14.4, 3.5);
      ctx.fill();

      ctx.fillStyle = flash ? '#ffffff' : palette.primary;
      ctx.beginPath();
      ctx.roundRect(-4.2, -6.2, 8.4, 12.4, 3);
      ctx.fill();

      // Contoured shoulder pauldrons with subtle rim specular
      ctx.fillStyle = flash ? '#ffffff' : palette.secondary;
      ctx.beginPath();
      ctx.roundRect(-2 + shoulderSwing, -8.3, 5.5, 3.2, 1.5);
      ctx.roundRect(-2 - shoulderSwing, 5.1, 5.5, 3.2, 1.5);
      ctx.fill();

      // Chest plate specular ridge
      ctx.fillStyle = flash ? '#ffffff' : palette.highlight;
      ctx.globalAlpha = flash ? 1 : 0.65;
      ctx.beginPath();
      ctx.roundRect(-3.2, -4, 2, 8, 1);
      ctx.fill();
      ctx.globalAlpha = 1;

      if (palette.roleKind === 'ally') {
        ctx.fillStyle = flash ? '#ffffff' : '#34d399';
        ctx.beginPath();
        ctx.arc(-1, -6.5, 1.2, 0, Math.PI * 2);
        ctx.fill();
      }

      this.drawWeaponInHands(p, palette, flash, stride, vis.recoilKick);
    }

    // Contoured Combat Helmet + Curved Reflective Visor
    ctx.fillStyle = flash ? '#ffffff' : '#090d14';
    ctx.beginPath();
    ctx.ellipse(0.6, 0, 4.9, 4.6, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = flash ? '#ffffff' : palette.primary;
    ctx.beginPath();
    ctx.ellipse(0.4, 0, 4.1, 3.8, 0, 0, Math.PI * 2);
    ctx.fill();

    // Specular ridge along helmet crown
    ctx.fillStyle = flash ? '#ffffff' : palette.highlight;
    ctx.beginPath();
    ctx.roundRect(-2.4, -1, 4.8, 2, 1);
    ctx.fill();

    // Curved reflective visor facing +X
    ctx.fillStyle = flash ? '#ffffff' : palette.visor;
    ctx.beginPath();
    ctx.arc(1.2, 0, 3.4, -0.82, 0.82);
    ctx.lineTo(2.2, 0);
    ctx.closePath();
    ctx.fill();

    if (!flash) {
      // Glossy reflection glint across visor
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.arc(1.2, 0, 3.0, -0.65, -0.08);
      ctx.stroke();

      if (palette.roleKind === 'boss') {
        ctx.fillStyle = '#fda4af';
        ctx.beginPath();
        ctx.moveTo(0, -4.5);
        ctx.lineTo(5, -6.5);
        ctx.lineTo(3, -3.5);
        ctx.closePath();
        ctx.moveTo(0, 4.5);
        ctx.lineTo(5, 6.5);
        ctx.lineTo(3, 3.5);
        ctx.closePath();
        ctx.fill();
      }
    }

    ctx.restore();
  }

  private drawWeaponInHands(
    p: PlayerState,
    palette: CharacterPalette,
    flash: boolean,
    stride: number,
    recoilKick: number
  ): void {
    const ctx = this.ctx;
    const weaponId = p.weapons[p.activeSlot].id;
    const wColor = WEAPONS[weaponId].color;

    ctx.save();
    if (p.reloadTimer > 0) {
      ctx.translate(1, 2);
      ctx.rotate(0.42);
    } else {
      ctx.translate(stride * 0.4 - recoilKick * 3.6, 0);
      if (recoilKick > 0.05) {
        ctx.rotate(-recoilKick * 0.14);
      }
    }

    // Articulated armored forearms & tactical gauntlets
    ctx.fillStyle = flash ? '#ffffff' : palette.primary;
    ctx.beginPath();
    ctx.roundRect(1, 2.8, 6.2, 2.4, 1);
    ctx.roundRect(1.8, -4.2, 6.4, 2.1, 1);
    ctx.fill();
    ctx.fillStyle = flash ? '#ffffff' : palette.highlight;
    ctx.beginPath();
    ctx.roundRect(5.8, 0.8, 2.6, 2.8, 0.8);
    ctx.roundRect(6.8, -2.6, 2.6, 2.4, 0.8);
    ctx.fill();

    // Detailed weapon chassis + optic + barrel silhouettes
    if (weaponId === 'pistol') {
      ctx.fillStyle = flash ? '#ffffff' : '#0f172a';
      ctx.fillRect(6, -1.5, 6.8, 3);
      ctx.fillStyle = flash ? '#ffffff' : '#475569';
      ctx.fillRect(6.5, -1.2, 5.5, 2.1);
      ctx.fillStyle = flash ? '#ffffff' : wColor;
      ctx.fillRect(9.5, -0.7, 3, 1.2);
    } else if (weaponId === 'shotgun') {
      // Stock + wide receiver + twin barrel + pump forend
      ctx.fillStyle = flash ? '#ffffff' : '#0f172a';
      ctx.fillRect(2.5, -2, 11.5, 4);
      ctx.fillStyle = flash ? '#ffffff' : '#475569';
      ctx.fillRect(7.5, -1.7, 6.5, 1.4);
      ctx.fillRect(7.5, 0.3, 6.5, 1.4);
      ctx.fillStyle = flash ? '#ffffff' : wColor;
      ctx.fillRect(6.5, -1.1, 4.5, 2.2);
    } else if (weaponId === 'plasma_launcher') {
      // Heavy containment cowling + twin glowing plasma rails + bright core
      ctx.fillStyle = flash ? '#ffffff' : '#0f172a';
      ctx.beginPath();
      ctx.roundRect(2.5, -3.1, 10.5, 6.2, 1.2);
      ctx.fill();
      ctx.fillStyle = flash ? '#ffffff' : '#334155';
      ctx.fillRect(4, -2.6, 5, 5.2);
      ctx.fillStyle = flash ? '#ffffff' : wColor;
      ctx.fillRect(8.5, -2.4, 5, 1.4);
      ctx.fillRect(8.5, 1, 5, 1.4);
      ctx.fillStyle = flash ? '#ffffff' : '#f5d0fe';
      ctx.fillRect(9.2, -0.9, 3.4, 1.8);
    } else if (weaponId === 'sniper') {
      // Precision railgun barrel + heavy receiver + magnified optic with lens glint
      ctx.fillStyle = flash ? '#ffffff' : '#0f172a';
      ctx.fillRect(2, -1.6, 16, 3.2);
      ctx.fillStyle = flash ? '#ffffff' : '#334155';
      ctx.fillRect(3, -2.2, 6.5, 4.4);
      ctx.fillStyle = flash ? '#ffffff' : wColor;
      ctx.fillRect(9.5, -0.7, 8.5, 1.4);
      // Scope housing + cyan optic glint
      ctx.fillStyle = flash ? '#ffffff' : '#1e293b';
      ctx.fillRect(5, -2.9, 4.5, 1.6);
      if (!flash) {
        ctx.fillStyle = '#6ee7b7';
        ctx.fillRect(9, -2.7, 1, 1.2);
      }
    } else {
      // Tactical Carbine / Pulse Rifle: receiver, red-dot housing, rail & suppressor muzzle
      ctx.fillStyle = flash ? '#ffffff' : '#0f172a';
      ctx.fillRect(2.8, -1.7, 11.8, 3.4);
      ctx.fillStyle = flash ? '#ffffff' : '#334155';
      ctx.fillRect(4, -2, 6.2, 4);
      ctx.fillStyle = flash ? '#ffffff' : wColor;
      ctx.fillRect(7.5, -0.6, 7.2, 1.2);
      if (!flash) {
        ctx.fillStyle = '#e2e8f0';
        ctx.fillRect(6.2, -1.2, 1.5, 0.8);
      }
    }

    ctx.restore();
  }

  private drawPlayerOverhead(
    p: PlayerState,
    px: number,
    py: number,
    radius: number,
    palette: CharacterPalette,
    isLocal: boolean,
    isBoss: boolean,
    isTank: boolean,
    isChaser: boolean,
    nowSec: number
  ): void {
    const ctx = this.ctx;

    if (isLocal) {
      if (p.reloadTimer > 0) {
        const cfg = WEAPONS[p.weapons[p.activeSlot].id];
        const totalReload = cfg.reloadTime * (p.upgrades?.reloadMult ?? 1);
        const frac = Math.max(0, Math.min(1, 1 - p.reloadTimer / totalReload));
        ctx.fillStyle = 'rgba(9, 13, 20, 0.9)';
        ctx.fillRect(px - 11, py - radius - 10, 22, 4);
        ctx.fillStyle = '#fbbf24';
        ctx.fillRect(px - 10, py - radius - 9, frac * 20, 2);
      } else {
        const arrowY = py - radius - 9 + Math.sin(nowSec * 6) * 0.9;
        ctx.fillStyle = '#090d14';
        ctx.beginPath();
        ctx.moveTo(px, arrowY + 4);
        ctx.lineTo(px - 4, arrowY - 1);
        ctx.lineTo(px + 4, arrowY - 1);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#22d3ee';
        ctx.beginPath();
        ctx.moveTo(px, arrowY + 3);
        ctx.lineTo(px - 3, arrowY - 1);
        ctx.lineTo(px + 3, arrowY - 1);
        ctx.closePath();
        ctx.fill();
      }
      return;
    }

    const barW = isBoss ? 34 : isTank ? 24 : 20;
    const barX = px - barW / 2;
    const barY = py - radius - 8;

    const label = isBoss ? `★ ${p.name}` : p.name;
    ctx.font = isBoss ? 'bold 7px monospace' : '7px monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#06090f';
    ctx.fillText(label, px + 0.8, barY - 2.2);
    ctx.fillStyle =
      palette.roleKind === 'ally'
        ? '#a7f3d0'
        : isBoss
        ? '#fde047'
        : isTank
        ? '#ddd6fe'
        : isChaser
        ? '#fed7aa'
        : '#fecdd3';
    ctx.fillText(label, px, barY - 3);

    if (palette.roleKind === 'ally') {
      ctx.fillStyle = '#34d399';
      ctx.fillRect(barX - 5, barY + 1, 3, 1);
      ctx.fillRect(barX - 4, barY, 1, 3);
    }

    ctx.fillStyle = 'rgba(9, 13, 20, 0.9)';
    ctx.fillRect(barX - 1, barY - 1, barW + 2, 5);

    ctx.fillStyle = '#f43f5e';
    ctx.fillRect(barX, barY + 2, (p.hp / p.maxHp) * barW, 2);
    if (p.maxShield > 0) {
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(barX, barY, (Math.min(p.shield, p.maxShield) / p.maxShield) * barW, 2);
    }

    if (p.botRole === 'dummy') {
      ctx.font = 'bold 6px monospace';
      ctx.fillStyle = '#fde68a';
      ctx.textAlign = 'center';
      const info = p.maxShield > 0 ? `${Math.ceil(p.shield)}S · ${Math.ceil(p.hp)}H` : `${Math.ceil(p.hp)}H`;
      ctx.fillText(info, px, barY + 10);
    }
  }

  private drawProjectiles(snapshot: WorldSnapshot, nowSec: number): void {
    const ctx = this.ctx;
    for (const pr of snapshot.projectiles) {
      const spd = Math.max(1, Math.hypot(pr.vx, pr.vy));
      const nx = pr.vx / spd;
      const ny = pr.vy / spd;

      if (pr.weaponId === 'plasma_launcher') {
        const pulse = 4.0 + Math.sin(nowSec * 28 + pr.id) * 0.7;
        ctx.fillStyle = 'rgba(167, 139, 250, 0.35)';
        ctx.beginPath();
        ctx.arc(pr.x, pr.y, pulse + 2.5, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = pr.color;
        ctx.beginPath();
        ctx.arc(pr.x, pr.y, pulse, 0, Math.PI * 2);
        ctx.fill();

        const orbitA = nowSec * 18 + pr.id;
        ctx.fillStyle = '#f5d0fe';
        ctx.beginPath();
        ctx.arc(pr.x + Math.cos(orbitA) * 4, pr.y + Math.sin(orbitA) * 4, 1.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(pr.x, pr.y, 1.8, 0, Math.PI * 2);
        ctx.fill();
      } else if (pr.weaponId === 'sniper') {
        const len = 34;
        const tx = pr.x - nx * len;
        const ty = pr.y - ny * len;
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.42)';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.moveTo(tx, ty);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();

        ctx.strokeStyle = '#34d399';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(tx + nx * 6, ty + ny * 6);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();

        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(pr.x - nx * 14, pr.y - ny * 14);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();
      } else if (pr.weaponId === 'shotgun') {
        const len = 8.5;
        ctx.strokeStyle = 'rgba(251, 146, 60, 0.72)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(pr.x - nx * len, pr.y - ny * len);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();
        ctx.fillStyle = '#fef08a';
        ctx.beginPath();
        ctx.arc(pr.x, pr.y, 1.2, 0, Math.PI * 2);
        ctx.fill();
      } else if (pr.weaponId === 'pistol') {
        const len = 14;
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.78)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(pr.x - nx * len, pr.y - ny * len);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(pr.x, pr.y, 1.2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Tapered ionized tracer round
        const len = 13;
        const tx = pr.x - nx * len;
        const ty = pr.y - ny * len;
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.35)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(tx, ty);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();

        ctx.strokeStyle = pr.color;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(tx + nx * 2, ty + ny * 2);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(pr.x, pr.y, 1.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private drawGrenades(snapshot: WorldSnapshot, nowSec: number): void {
    const ctx = this.ctx;
    for (const g of snapshot.grenades) {
      const blink = Math.floor(nowSec * (g.fuse < 0.45 ? 18 : 8)) % 2 === 0;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.beginPath();
      ctx.ellipse(g.x + 1, g.y + 3, 4.2, 2.2, 0, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#1e293b';
      ctx.beginPath();
      ctx.arc(g.x, g.y, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#64748b';
      ctx.lineWidth = 0.8;
      ctx.stroke();

      ctx.fillStyle = blink ? '#f43f5e' : '#fbbf24';
      ctx.beginPath();
      ctx.arc(g.x, g.y, 1.4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawEffects(): void {
    const ctx = this.ctx;

    // Brackeys LineRenderer-style railgun / instant beam tracers from FirePoint to hitPoint
    for (const b of this.beamTracers) {
      const t = Math.max(0, b.life / Math.max(0.01, b.maxLife));
      ctx.save();
      ctx.globalAlpha = t * 0.45;
      ctx.strokeStyle = b.color;
      ctx.lineWidth = b.width * (1.8 + t * 0.8);
      ctx.beginPath();
      ctx.moveTo(b.x1, b.y1);
      ctx.lineTo(b.x2, b.y2);
      ctx.stroke();

      ctx.globalAlpha = Math.min(1, t * 1.25);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(0.7, b.width * 0.55 * t);
      ctx.beginPath();
      ctx.moveTo(b.x1, b.y1);
      ctx.lineTo(b.x2, b.y2);
      ctx.stroke();
      ctx.restore();
    }

    // Gunsmoke & explosion smoke puffs underneath crisp flashes
    for (const sm of this.smokePuffs) {
      const t = Math.max(0, sm.life / sm.maxLife);
      ctx.globalAlpha = t * sm.maxAlpha;
      ctx.fillStyle = sm.color;
      ctx.beginPath();
      ctx.arc(sm.x, sm.y, sm.radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    for (const mf of this.muzzleFlashes) {
      const t = Math.max(0, mf.life / Math.max(0.01, mf.maxLife));
      ctx.save();
      ctx.translate(mf.x, mf.y);
      ctx.rotate(mf.angle);
      ctx.globalAlpha = Math.min(1, t * 1.4);

      if (mf.weaponId === 'shotgun') {
        ctx.fillStyle = mf.color;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(12 * t + 3, -6.5);
        ctx.lineTo(9.5 * t + 3, 0);
        ctx.lineTo(12 * t + 3, 6.5);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.ellipse(2.5, 0, 3.5, 2, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (mf.weaponId === 'sniper') {
        ctx.fillStyle = mf.color;
        ctx.beginPath();
        ctx.moveTo(0, -2);
        ctx.lineTo(17, 0);
        ctx.lineTo(0, 2);
        ctx.closePath();
        ctx.fill();
        ctx.fillRect(2.5, -5.5, 1.8, 11);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, -0.9, 10, 1.8);
      } else if (mf.weaponId === 'plasma_launcher') {
        ctx.fillStyle = mf.color;
        ctx.beginPath();
        ctx.arc(3, 0, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#f5d0fe';
        ctx.beginPath();
        ctx.arc(2, 0, 3, 0, Math.PI * 2);
        ctx.fill();
      } else if (mf.weaponId === 'pistol') {
        ctx.fillStyle = mf.color;
        ctx.beginPath();
        ctx.moveTo(0, -1.8);
        ctx.lineTo(8, 0);
        ctx.lineTo(0, 1.8);
        ctx.closePath();
        ctx.fill();
        ctx.fillRect(1, -4, 1.5, 8);
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(1.5, 0, 1.8, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = mf.color;
        ctx.beginPath();
        ctx.moveTo(0, -2.5);
        ctx.lineTo(9, -1);
        ctx.lineTo(5, 0);
        ctx.lineTo(9, 1);
        ctx.lineTo(0, 2.5);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.ellipse(2, 0, 3, 1.4, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
    ctx.globalAlpha = 1;

    for (const db of this.deathBursts) {
      const t = Math.max(0, db.life / Math.max(0.01, db.maxLife));
      const r = (db.isBoss ? 19 : 11.5) * (1 - t * 0.4);
      ctx.globalAlpha = t;
      ctx.fillStyle = db.color;
      ctx.beginPath();
      ctx.arc(db.x, db.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(db.x, db.y, r * 0.55, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    for (const arc of this.meleeArcs) {
      ctx.strokeStyle = arc.hit ? '#fbbf24' : '#e2e8f0';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.arc(arc.x, arc.y, 16, arc.angle - 0.85, arc.angle + 0.85);
      ctx.stroke();
    }

    for (const sw of this.shockwaves) {
      ctx.strokeStyle = sw.color;
      ctx.globalAlpha = Math.max(0, sw.life / sw.maxLife);
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(sw.x, sw.y, sw.radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    for (const p of this.particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      if (p.streak) {
        ctx.strokeStyle = p.color;
        ctx.lineWidth = Math.max(0.8, p.size * 0.8);
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - p.vx * 0.032, p.y - p.vy * 0.032);
        ctx.stroke();
      } else {
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * 0.55, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;

    ctx.textAlign = 'center';
    for (const ft of this.floatingTexts) {
      const progress = 1 - ft.life / Math.max(0.01, ft.maxLife);
      const alpha = Math.min(1, (ft.life / ft.maxLife) * 1.6);
      const popScale =
        progress < 0.16
          ? 1 + (ft.crit ? 0.5 : 0.22) * (1 - progress / 0.16)
          : 1;
      ctx.save();
      ctx.translate(ft.x, ft.y);
      ctx.scale(popScale, popScale);
      ctx.globalAlpha = ft.important ? alpha : alpha * 0.68;
      ctx.font = ft.crit
        ? 'bold 11px monospace'
        : ft.important
        ? 'bold 9.5px monospace'
        : 'bold 7.5px monospace';
      ctx.fillStyle = '#06090f';
      const o = ft.crit ? 1.1 : 0.85;
      ctx.fillText(ft.text, -o, 0);
      ctx.fillText(ft.text, o, 0);
      ctx.fillText(ft.text, 0, -o);
      ctx.fillText(ft.text, 0, o);
      ctx.fillStyle = ft.color;
      ctx.fillText(ft.text, 0, 0);
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }

  private drawMinimap(
    map: MapDefinition,
    snapshot: WorldSnapshot,
    players: PlayerState[],
    localPlayerId: string
  ): void {
    const ctx = this.ctx;
    const mw = 80;
    const mh = 50;
    const mx = 8;
    const my = 8;
    const sx = mw / map.width;
    const sy = mh / map.height;

    ctx.fillStyle = 'rgba(7, 11, 18, 0.84)';
    ctx.fillRect(mx, my, mw, mh);
    ctx.strokeStyle = 'rgba(71, 85, 105, 0.85)';
    ctx.lineWidth = 1;
    ctx.strokeRect(mx + 0.5, my + 0.5, mw - 1, mh - 1);

    ctx.fillStyle = '#475569';
    for (const w of map.walls) {
      ctx.fillRect(
        mx + Math.floor(w.x * sx),
        my + Math.floor(w.y * sy),
        Math.max(1, Math.ceil(w.w * sx)),
        Math.max(1, Math.ceil(w.h * sy))
      );
    }

    for (const fl of snapshot.flags) {
      ctx.fillStyle = fl.team === 1 ? '#22d3ee' : '#f43f5e';
      ctx.fillRect(mx + Math.round(fl.x * sx) - 1, my + Math.round(fl.y * sy) - 1, 3, 3);
    }

    ctx.fillStyle = '#fbbf24';
    for (const h of snapshot.hazards) {
      ctx.fillRect(mx + Math.floor(h.x * sx), my + Math.floor(h.y * sy), 2, 2);
    }
    ctx.fillStyle = '#fb923c';
    for (const b of snapshot.barrels) {
      if (!b.active) continue;
      ctx.fillRect(mx + Math.round(b.x * sx), my + Math.round(b.y * sy), 1.5, 1.5);
    }

    const localPlayer = players.find((p) => p.id === localPlayerId);
    for (const p of players) {
      if (!p.alive) continue;
      const isLocal = p.id === localPlayerId;
      const isAlly = localPlayer && snapshot.mode !== 'ffa' && p.team === localPlayer.team;
      ctx.fillStyle = isLocal ? '#ffffff' : isAlly ? '#22d3ee' : '#f43f5e';
      const dotSize = p.botRole === 'boss' ? 3 : 2;
      ctx.fillRect(
        mx + Math.round(p.x * sx) - 1,
        my + Math.round(p.y * sy) - 1,
        dotSize,
        dotSize
      );
    }
  }

  private drawCrosshair(cx: number, cy: number, local: PlayerState): void {
    const ctx = this.ctx;
    const w = WEAPONS[local.weapons[local.activeSlot].id];
    const gap = 3 + w.spread * 36 + this.crosshairRecoil * 4.5;
    const x = cx;
    const y = cy;
    const mainColor = local.reloadTimer > 0 ? '#fbbf24' : this.crosshairColor;
    const style = this.crosshairStyle;

    ctx.strokeStyle = mainColor;
    ctx.fillStyle = mainColor;
    ctx.lineWidth = 1.25;

    if (style === 'dot') {
      ctx.beginPath();
      ctx.arc(x, y, 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,0.65)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
    } else if (style === 'ring') {
      ctx.beginPath();
      ctx.arc(x, y, gap + 2.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 1.1, 0, Math.PI * 2);
      ctx.fill();
    } else if (style === 'tshape') {
      ctx.beginPath();
      ctx.moveTo(x - gap - 4.5, y);
      ctx.lineTo(x - gap, y);
      ctx.moveTo(x + gap, y);
      ctx.lineTo(x + gap + 4.5, y);
      ctx.moveTo(x, y + gap);
      ctx.lineTo(x, y + gap + 4.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 1.0, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(x - gap - 4, y);
      ctx.lineTo(x - gap, y);
      ctx.moveTo(x + gap, y);
      ctx.lineTo(x + gap + 4, y);
      ctx.moveTo(x, y - gap - 4);
      ctx.lineTo(x, y - gap);
      ctx.moveTo(x, y + gap);
      ctx.lineTo(x, y + gap + 4);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 0.9, 0, Math.PI * 2);
      ctx.fill();
    }

    if (this.hitMarkerTimer > 0) {
      this.drawHitMarker(x, y);
    }
  }

  private drawHitMarker(x: number, y: number): void {
    const ctx = this.ctx;
    const progress = this.hitMarkerTimer / Math.max(0.01, this.hitMarkerMaxTimer);
    const pop = progress * 2.5;
    const inner = 2 + pop;
    const outer =
      (this.hitMarkerKind === 'kill'
        ? 7.5
        : this.hitMarkerKind === 'crit'
        ? 7
        : 5) + pop;

    const color =
      this.hitMarkerKind === 'kill'
        ? '#f43f5e'
        : this.hitMarkerKind === 'crit'
        ? '#fde047'
        : this.hitMarkerKind === 'break'
        ? '#22d3ee'
        : this.hitMarkerKind === 'shield'
        ? '#7dd3fc'
        : '#ffffff';

    ctx.save();
    ctx.globalAlpha = Math.min(1, progress * 1.5);
    ctx.lineWidth = this.hitMarkerKind === 'kill' || this.hitMarkerKind === 'crit' ? 1.6 : 1.05;

    ctx.strokeStyle = '#06090f';
    ctx.beginPath();
    ctx.moveTo(x - outer - 1, y - outer - 1);
    ctx.lineTo(x - inner + 1, y - inner + 1);
    ctx.moveTo(x + outer + 1, y - outer - 1);
    ctx.lineTo(x + inner - 1, y - inner + 1);
    ctx.moveTo(x - outer - 1, y + outer + 1);
    ctx.lineTo(x - inner + 1, y + inner - 1);
    ctx.moveTo(x + outer + 1, y + outer + 1);
    ctx.lineTo(x + inner - 1, y + inner - 1);
    ctx.stroke();

    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(x - outer, y - outer);
    ctx.lineTo(x - inner, y - inner);
    ctx.moveTo(x + outer, y - outer);
    ctx.lineTo(x + inner, y - inner);
    ctx.moveTo(x - outer, y + outer);
    ctx.lineTo(x - inner, y + inner);
    ctx.moveTo(x + outer, y + outer);
    ctx.lineTo(x + inner, y + inner);
    ctx.stroke();

    if (this.hitMarkerKind === 'crit') {
      const o2 = outer + 2.5;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x - o2, y - o2);
      ctx.lineTo(x - o2 + 2.2, y - o2 + 2.2);
      ctx.moveTo(x + o2, y - o2);
      ctx.lineTo(x + o2 - 2.2, y - o2 + 2.2);
      ctx.moveTo(x - o2, y + o2);
      ctx.lineTo(x - o2 + 2.2, y + o2 - 2.2);
      ctx.moveTo(x + o2, y + o2);
      ctx.lineTo(x + o2 - 2.2, y + o2 - 2.2);
      ctx.stroke();
    }

    if (this.hitMarkerKind === 'break') {
      ctx.strokeStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(x, y, outer + 1, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }
}

export function getWeaponBadge(id: WeaponId): string {
  return WEAPONS[id].shortName;
}
