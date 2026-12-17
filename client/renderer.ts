import { MAPS } from '../shared/maps.ts';
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  DEATH_CAM_TIME,
  PLAYER_RADIUS,
} from '../shared/types.ts';
import type {
  GameEvent,
  MapDefinition,
  PlayerState,
  WeaponId,
  WorldSnapshot,
} from '../shared/types.ts';
import { WEAPONS } from '../shared/weapons.ts';

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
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

interface DeathBurst {
  x: number;
  y: number;
  life: number;
  maxLife: number;
  color: string;
  isBoss: boolean;
}

type HitMarkerKind = 'normal' | 'shield' | 'break' | 'kill';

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

/**
 * Low-resolution 480x300 pixel-art HTML5 Canvas renderer.
 * Renders arena tiles, 2.5D cover walls, entities, particles, hitmarkers,
 * dynamic crosshair, boss telegraphs, death cam pan, and corner minimap.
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
  bannerText: string | null = null;
  bannerTimer = 0;
  private deathCam: DeathCamState | null = null;

  private particles: Particle[] = [];
  private shockwaves: Shockwave[] = [];
  private floatingTexts: FloatingText[] = [];
  private muzzleFlashes: MuzzleFlash[] = [];
  private deathBursts: DeathBurst[] = [];
  private meleeArcs: Array<{ x: number; y: number; angle: number; life: number; hit: boolean }> = [];
  private playerVisuals = new Map<string, PlayerVisualState>();

  constructor(canvas: HTMLCanvasElement) {
    canvas.width = CANVAS_WIDTH;
    canvas.height = CANVAS_HEIGHT;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('2D canvas unavailable');
    this.ctx = ctx;
    this.ctx.imageSmoothingEnabled = false;
  }

  addShake(amount: number): void {
    this.shakeTrauma = Math.min(1, this.shakeTrauma + amount);
  }

  clearDeathCam(): void {
    this.deathCam = null;
    this.playerVisuals.clear();
    this.deathBursts = [];
    this.kickX = 0;
    this.kickY = 0;
    this.crosshairRecoil = 0;
  }

  showBanner(text: string, duration = 2.4): void {
    this.bannerText = text;
    this.bannerTimer = duration;
  }

  ingestEvents(events: GameEvent[], localPlayerId: string, players?: PlayerState[]): void {
    // Coalesce multi-pellet hits against the same enemy in one server tick into a clean summed pop-up
    const aggregatedHits = new Map<
      string,
      {
        x: number;
        y: number;
        damage: number;
        shieldHit: boolean;
        shieldBreak: boolean;
        killed: boolean;
        isLocalAttacker: boolean;
      }
    >();

    for (const ev of events) {
      if (ev.type === 'shot') {
        const cfg = WEAPONS[ev.weaponId];
        const flashDur =
          ev.weaponId === 'shotgun' || ev.weaponId === 'sniper' || ev.weaponId === 'plasma_launcher'
            ? 0.085
            : 0.055;
        this.muzzleFlashes.push({
          x: ev.x,
          y: ev.y,
          angle: ev.angle,
          life: flashDur,
          maxLife: flashDur,
          weaponId: ev.weaponId,
          color: cfg.color,
        });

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
              ? 0.3
              : ev.weaponId === 'sniper'
              ? 0.34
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
          this.crosshairRecoil = Math.min(1, this.crosshairRecoil + (ev.weaponId === 'assault_rifle' ? 0.4 : 0.85));
        }

        // Per-weapon muzzle & casing particles (tightly budgeted for 60 FPS)
        if (ev.weaponId === 'plasma_launcher') {
          this.spawnParticles(ev.x, ev.y, ev.angle, 4, 65, '#c084fc', 1.8, 0.24);
        } else if (ev.weaponId === 'sniper') {
          this.spawnParticles(ev.x, ev.y, ev.angle, 4, 110, '#6ee7b7', 1.5, 0.22);
        } else if (ev.weaponId === 'shotgun') {
          this.spawnParticles(ev.x, ev.y, ev.angle, 5, 95, '#fdba74', 1.8, 0.24);
          this.spawnParticles(ev.x, ev.y, ev.angle + Math.PI * 0.55, 1, 55, '#f87171', 1.6, 0.32);
        } else {
          const sideAngle = ev.angle + Math.PI * 0.5;
          this.spawnParticles(ev.x, ev.y, sideAngle, 2, 48, '#fcd34d', 1.4, 0.3);
        }
      } else if (ev.type === 'hit') {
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
          const nextKind: HitMarkerKind = ev.killed
            ? 'kill'
            : ev.shieldBreak
            ? 'break'
            : ev.shieldHit
            ? 'shield'
            : 'normal';
          const priority: Record<HitMarkerKind, number> = {
            normal: 1,
            shield: 2,
            break: 3,
            kill: 4,
          };
          if (this.hitMarkerTimer <= 0 || priority[nextKind] >= priority[this.hitMarkerKind]) {
            this.hitMarkerKind = nextKind;
          }
          const dur = nextKind === 'kill' ? 0.24 : nextKind === 'break' ? 0.2 : 0.16;
          this.hitMarkerTimer = dur;
          this.hitMarkerMaxTimer = dur;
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
            maxRadius: 20,
            life: 0.18,
            maxLife: 0.18,
            color: '#22d3ee',
          });
        }

        this.spawnParticles(
          ev.x,
          ev.y,
          Math.random() * Math.PI * 2,
          ev.shieldBreak ? 12 : 5,
          ev.shieldBreak ? 125 : 75,
          ev.shieldHit ? '#38bdf8' : '#f43f5e',
          2,
          0.3
        );

        const key = `${ev.attackerId}->${ev.targetId}`;
        const existing = aggregatedHits.get(key);
        if (existing) {
          existing.damage += ev.damage;
          existing.shieldHit = existing.shieldHit || ev.shieldHit;
          existing.shieldBreak = existing.shieldBreak || Boolean(ev.shieldBreak);
          existing.killed = existing.killed || Boolean(ev.killed);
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
            isLocalAttacker: isEnemyHitByLocal,
          });
        }
      } else if (ev.type === 'explosion') {
        this.shockwaves.push({
          x: ev.x,
          y: ev.y,
          radius: 6,
          maxRadius: ev.radius,
          life: 0.28,
          maxLife: 0.28,
          color: ev.color,
        });
        this.spawnParticles(ev.x, ev.y, 0, 16, 155, ev.color, 2.5, 0.42);
        this.spawnParticles(ev.x, ev.y, 0, 10, 95, '#fbbf24', 2, 0.32);
        this.addShake(0.48);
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
          life: isBoss ? 0.22 : 0.14,
          maxLife: isBoss ? 0.22 : 0.14,
          color: burstColor,
          isBoss,
        });
        this.shockwaves.push({
          x: ev.x,
          y: ev.y,
          radius: 4,
          maxRadius: isBoss ? 44 : 24,
          life: isBoss ? 0.32 : 0.22,
          maxLife: isBoss ? 0.32 : 0.22,
          color: burstColor,
        });
        if (isBoss) {
          this.shockwaves.push({
            x: ev.x,
            y: ev.y,
            radius: 2,
            maxRadius: 30,
            life: 0.24,
            maxLife: 0.24,
            color: '#f43f5e',
          });
          this.addShake(0.55);
        } else if (ev.killerId === localPlayerId || ev.victimId === localPlayerId) {
          this.addShake(0.22);
        }

        this.spawnParticles(ev.x, ev.y, 0, isBoss ? 22 : 14, isBoss ? 165 : 125, burstColor, 2.2, 0.48);
        this.spawnParticles(ev.x, ev.y, 0, isBoss ? 10 : 6, 90, '#ffffff', 1.5, 0.25);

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
        this.showBanner(
          ev.boss ? `WAVE ${ev.wave} — OVERLORD BOSS INBOUND` : `WAVE ${ev.wave}`,
          2.6
        );
      }
    }

    for (const hit of aggregatedHits.values()) {
      const label = hit.killed
        ? `-${hit.damage} KILL!`
        : hit.shieldBreak
        ? `-${hit.damage} BREAK!`
        : `-${hit.damage}`;
      const color = hit.killed
        ? '#fb7185'
        : hit.shieldBreak
        ? '#22d3ee'
        : hit.shieldHit
        ? '#7dd3fc'
        : '#fbbf24';
      const life = hit.killed || hit.shieldBreak ? 0.85 : 0.68;

      if (this.floatingTexts.length > 64) this.floatingTexts.shift();
      this.floatingTexts.push({
        x: hit.x + (Math.random() - 0.5) * 10,
        y: hit.y - 11,
        vx: (Math.random() - 0.5) * 26,
        vy: hit.isLocalAttacker ? -42 : -28,
        text: label,
        color,
        life,
        maxLife: life,
        important: hit.isLocalAttacker,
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
    life: number
  ): void {
    const spread = count > 4 ? Math.PI * 2 : 0.7;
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
      });
    }
  }

  stepEffects(dt: number): void {
    this.shakeTrauma = Math.max(0, this.shakeTrauma - dt * 4.4);
    const kickDecay = Math.exp(-22 * dt);
    this.kickX *= kickDecay;
    this.kickY *= kickDecay;
    this.crosshairRecoil = Math.max(0, this.crosshairRecoil - dt * 9.5);
    this.hitMarkerTimer = Math.max(0, this.hitMarkerTimer - dt);
    this.damageVignette = Math.max(0, this.damageVignette - dt * 1.8);
    if (this.deathCam) {
      this.deathCam.elapsed = Math.min(this.deathCam.duration, this.deathCam.elapsed + dt);
    }
    if (this.bannerTimer > 0) {
      this.bannerTimer = Math.max(0, this.bannerTimer - dt);
      if (this.bannerTimer === 0) this.bannerText = null;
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
      p.vx *= 0.92;
      p.vy *= 0.92;
      p.life -= dt;
      if (p.life <= 0) this.particles.splice(i, 1);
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
      ft.vy += 42 * dt; // Gentle gravity arc so pop-ups settle instead of drifting linearly
      ft.life -= dt;
      if (ft.life <= 0) this.floatingTexts.splice(i, 1);
    }

    for (let i = this.muzzleFlashes.length - 1; i >= 0; i--) {
      this.muzzleFlashes[i].life -= dt;
      if (this.muzzleFlashes[i].life <= 0) this.muzzleFlashes.splice(i, 1);
    }

    for (let i = this.meleeArcs.length - 1; i >= 0; i--) {
      this.meleeArcs[i].life -= dt;
      if (this.meleeArcs[i].life <= 0) this.meleeArcs.splice(i, 1);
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
    const map = MAPS[snapshot.mapId];
    const localPlayer = renderPlayers.find((p) => p.id === localPlayerId);

    if (localPlayer && localPlayer.alive) {
      this.deathCam = null;
    }

    // Track killer's live position during death cam; freeze if killer dies/respawns away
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
      // Smoothstep ease-in-out pan from corpse to killer's current position
      const ease = rawT * rawT * (3 - 2 * rawT);
      const focusX = this.deathCam.corpseX + (this.deathCam.killerX - this.deathCam.corpseX) * ease;
      const focusY = this.deathCam.corpseY + (this.deathCam.killerY - this.deathCam.corpseY) * ease;
      this.camX = focusX - CANVAS_WIDTH / 2;
      this.camY = focusY - CANVAS_HEIGHT / 2;
    } else if (localPlayer && localPlayer.alive) {
      // Framerate-independent smooth camera tracking with subtle aim lookahead
      const lookX = Math.cos(localPlayer.aimAngle) * 28;
      const lookY = Math.sin(localPlayer.aimAngle) * 20;
      const targetCamX = localPlayer.x + lookX - CANVAS_WIDTH / 2;
      const targetCamY = localPlayer.y + lookY - CANVAS_HEIGHT / 2;
      const camBlend = 1 - Math.exp(-12 * Math.min(0.1, dt));
      this.camX += (targetCamX - this.camX) * camBlend;
      this.camY += (targetCamY - this.camY) * camBlend;
    } else if (localPlayer) {
      // Self-kill or environment death: linger on corpse
      this.camX = localPlayer.x - CANVAS_WIDTH / 2;
      this.camY = localPlayer.y - CANVAS_HEIGHT / 2;
    } else {
      this.camX = map.width / 2 - CANVAS_WIDTH / 2;
      this.camY = map.height / 2 - CANVAS_HEIGHT / 2;
    }

    this.camX = Math.max(0, Math.min(map.width - CANVAS_WIDTH, this.camX));
    this.camY = Math.max(0, Math.min(map.height - CANVAS_HEIGHT, this.camY));

    const shakeAmt = this.shakeTrauma * this.shakeTrauma * 6;
    const ox = Math.round(this.camX + this.kickX + (Math.random() - 0.5) * 2 * shakeAmt);
    const oy = Math.round(this.camY + this.kickY + (Math.random() - 0.5) * 2 * shakeAmt);

    const ctx = this.ctx;
    ctx.fillStyle = '#0b0f17';
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    ctx.save();
    ctx.translate(-ox, -oy);

    this.drawFloor(map, ox, oy);
    this.drawHazardTracks(snapshot);
    this.drawFlags(snapshot, nowSec);
    if (deathCamActive && this.deathCam) {
      this.drawCorpse(this.deathCam.corpseX, this.deathCam.corpseY, localPlayer?.team ?? 1);
    }
    const nearWeaponPrompt = this.drawPickups(snapshot, localPlayer, nowSec);
    this.drawWalls(map, ox, oy);
    this.drawHazards(snapshot, nowSec);
    this.drawBarrels(snapshot, nowSec);
    this.drawBossTelegraphs(renderPlayers, nowSec);
    this.drawPlayers(renderPlayers, snapshot, localPlayerId, nowSec, dt);
    if (deathCamActive && this.deathCam) {
      this.drawKillerTargetBracket(this.deathCam.killerX, this.deathCam.killerY, nowSec);
    }
    this.drawProjectiles(snapshot, nowSec);
    this.drawGrenades(snapshot, nowSec);
    this.drawEffects();

    ctx.restore();

    // Subtle death cam crimson vignette + banner
    if (deathCamActive && this.deathCam && localPlayer && localPlayer.deathCamTimer > 0) {
      ctx.fillStyle = 'rgba(15, 6, 12, 0.22)';
      ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.45)';
      ctx.lineWidth = 4;
      ctx.strokeRect(2, 2, CANVAS_WIDTH - 4, CANVAS_HEIGHT - 4);

      const label = `KILLCAM · ${this.deathCam.killerName} [${this.deathCam.weapon}]`;
      const bw = Math.min(260, label.length * 5.2 + 18);
      ctx.fillStyle = 'rgba(9, 13, 20, 0.86)';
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

    // Minimap in top-left of canvas
    this.drawMinimap(map, snapshot, renderPlayers, localPlayerId);

    // Pickup prompt above bottom HUD
    if (nearWeaponPrompt) {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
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
      ctx.fillStyle = 'rgba(9, 13, 20, 0.78)';
      ctx.fillRect(CANVAS_WIDTH / 2 - 120, 34, 240, 16);
      ctx.fillStyle = '#22d3ee';
      ctx.font = 'bold 9px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(this.bannerText, CANVAS_WIDTH / 2, 45);
    }

    // Dynamic crosshair & hit-marker
    if (localPlayer && localPlayer.alive) {
      if (showCrosshair) {
        this.drawCrosshair(mouseCanvasX, mouseCanvasY, localPlayer);
      } else if (this.hitMarkerTimer > 0) {
        // Touch-device fallback: show hit-marker along aim vector ahead of player
        const hx = Math.max(
          16,
          Math.min(CANVAS_WIDTH - 16, localPlayer.x - ox + Math.cos(localPlayer.aimAngle) * 38)
        );
        const hy = Math.max(
          16,
          Math.min(CANVAS_HEIGHT - 16, localPlayer.y - oy + Math.sin(localPlayer.aimAngle) * 38)
        );
        this.drawHitMarker(Math.round(hx), Math.round(hy));
      }
    }

    return { camX: ox, camY: oy, nearWeaponPrompt };
  }

  private drawFloor(map: MapDefinition, ox: number, oy: number): void {
    const ctx = this.ctx;
    const tile = 32;
    const startX = Math.max(0, Math.floor(ox / tile) * tile);
    const endX = Math.min(map.width, ox + CANVAS_WIDTH + tile);
    const startY = Math.max(0, Math.floor(oy / tile) * tile);
    const endY = Math.min(map.height, oy + CANVAS_HEIGHT + tile);

    ctx.fillStyle = '#0e1420';
    ctx.fillRect(startX, startY, endX - startX, endY - startY);

    ctx.strokeStyle = '#151f30';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = startX; x <= endX; x += tile) {
      ctx.moveTo(x + 0.5, startY);
      ctx.lineTo(x + 0.5, endY);
    }
    for (let y = startY; y <= endY; y += tile) {
      ctx.moveTo(startX, y + 0.5);
      ctx.lineTo(endX, y + 0.5);
    }
    ctx.stroke();

    // Map tactical floor decals
    for (const d of map.decals) {
      if (d.style === 'hazard') {
        ctx.fillStyle = '#151c29';
        ctx.fillRect(d.x, d.y, d.w, d.h);
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.22)';
        ctx.strokeRect(d.x + 1, d.y + 1, d.w - 2, d.h - 2);
      } else if (d.style === 'pad') {
        ctx.fillStyle = d.x < map.width / 2 ? 'rgba(34, 211, 238, 0.08)' : 'rgba(244, 63, 94, 0.08)';
        ctx.fillRect(d.x, d.y, d.w, d.h);
      } else {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.05)';
        ctx.fillRect(d.x, d.y, d.w, d.h);
      }
    }
  }

  private drawWalls(map: MapDefinition, ox: number, oy: number): void {
    const ctx = this.ctx;
    for (const w of map.walls) {
      if (
        w.x + w.w < ox - 16 ||
        w.x > ox + CANVAS_WIDTH + 16 ||
        w.y + w.h < oy - 16 ||
        w.y > oy + CANVAS_HEIGHT + 16
      ) {
        continue;
      }

      // Drop shadow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.fillRect(w.x + 3, w.y + 4, w.w, w.h);

      // Wall body + beveled top lip for 2.5D retro pixel depth
      if (w.kind === 'crate') {
        ctx.fillStyle = '#334155';
        ctx.fillRect(w.x, w.y, w.w, w.h);
        ctx.fillStyle = '#475569';
        ctx.fillRect(w.x + 2, w.y + 2, w.w - 4, w.h - 6);
        ctx.strokeStyle = '#64748b';
        ctx.strokeRect(w.x + 0.5, w.y + 0.5, w.w - 1, w.h - 1);
      } else if (w.kind === 'pillar') {
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(w.x, w.y, w.w, w.h);
        ctx.fillStyle = '#334155';
        ctx.fillRect(w.x + 3, w.y + 3, w.w - 6, w.h - 8);
        ctx.fillStyle = map.themeColor;
        ctx.fillRect(w.x + w.w / 2 - 2, w.y + w.h / 2 - 2, 4, 4);
      } else {
        ctx.fillStyle = '#182234';
        ctx.fillRect(w.x, w.y, w.w, w.h);
        ctx.fillStyle = '#27354d';
        ctx.fillRect(w.x, w.y, w.w, Math.max(4, w.h - 5));
        ctx.fillStyle = '#3b4e6e';
        ctx.fillRect(w.x, w.y, w.w, 2);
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

      ctx.strokeStyle = '#070b12';
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.moveTo(cx1, cy1);
      ctx.lineTo(cx2, cy2);
      ctx.stroke();

      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx1, cy1);
      ctx.lineTo(cx2, cy2);
      ctx.stroke();

      ctx.fillStyle = h.kind === 'piston' ? '#9f1239' : '#92400e';
      ctx.fillRect(Math.round(cx1 - 2), Math.round(cy1 - 2), 4, 4);
      ctx.fillRect(Math.round(cx2 - 2), Math.round(cy2 - 2), 4, 4);
    }
  }

  private drawHazards(snapshot: WorldSnapshot, nowSec: number): void {
    const ctx = this.ctx;
    const blink = Math.floor(nowSec * 8) % 2 === 0;

    for (const h of snapshot.hazards) {
      const hx = Math.round(h.x);
      const hy = Math.round(h.y);
      const accent = h.kind === 'piston' ? '#f43f5e' : '#fbbf24';

      // Drop shadow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.fillRect(hx + 2, hy + 3, h.w, h.h);

      // Armored moving chassis
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(hx, hy, h.w, h.h);
      ctx.fillStyle = '#334155';
      ctx.fillRect(hx + 2, hy + 2, h.w - 4, h.h - 5);

      // Hazard warning border & corner chevrons
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1;
      ctx.strokeRect(hx + 0.5, hy + 0.5, h.w - 1, h.h - 1);

      ctx.fillStyle = accent;
      ctx.fillRect(hx + 2, hy + 2, 4, 2);
      ctx.fillRect(hx + h.w - 6, hy + 2, 4, 2);
      ctx.fillRect(hx + 2, hy + h.h - 4, 4, 2);
      ctx.fillRect(hx + h.w - 6, hy + h.h - 4, 4, 2);

      // Pulsing kinetic core LED
      const cx = Math.round(hx + h.w / 2);
      const cy = Math.round(hy + h.h / 2);
      ctx.fillStyle = '#090d14';
      ctx.fillRect(cx - 5, cy - 5, 10, 10);
      ctx.fillStyle = blink ? accent : '#f8fafc';
      ctx.fillRect(cx - 2, cy - 2, 4, 4);
    }
  }

  private drawBarrels(snapshot: WorldSnapshot, nowSec: number): void {
    const ctx = this.ctx;
    for (const b of snapshot.barrels) {
      const bx = Math.round(b.x);
      const by = Math.round(b.y);

      if (!b.active) {
        // Scorched respawn pad with subtle progress arc
        ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
        ctx.beginPath();
        ctx.arc(bx, by, 7, 0, Math.PI * 2);
        ctx.fill();

        const pct = Math.max(0, Math.min(1, 1 - b.respawnTimer / 20));
        ctx.strokeStyle = 'rgba(251, 146, 60, 0.45)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(bx, by, 8, -Math.PI / 2, -Math.PI / 2 + pct * Math.PI * 2);
        ctx.stroke();
        continue;
      }

      // Shadow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.fillRect(bx - 7, by + 5, 14, 5);

      if (b.hitFlashTimer > 0) {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(bx, by, b.radius, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }

      // Cylindrical volatile drum
      ctx.fillStyle = '#991b1b';
      ctx.fillRect(bx - 7, by - 7, 14, 15);
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(bx - 6, by - 8, 12, 14);
      // Hazard stripe & top cap
      ctx.fillStyle = '#fbbf24';
      ctx.fillRect(bx - 6, by - 1, 12, 3);
      ctx.fillStyle = '#ef4444';
      ctx.fillRect(bx - 5, by - 7, 10, 4);
      ctx.fillStyle = '#fca5a5';
      ctx.fillRect(bx - 3, by - 6, 6, 2);

      // Damaged warning pulse when low HP
      if (b.hp < b.maxHp) {
        const pulse = Math.floor(nowSec * 14) % 2 === 0;
        ctx.strokeStyle = pulse ? '#fde047' : '#f97316';
        ctx.lineWidth = 1;
        ctx.strokeRect(bx - 7.5, by - 8.5, 15, 17);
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
    const bob = Math.sin(nowSec * 4.5) * 1.6;

    for (const pk of snapshot.pickups) {
      if (!pk.active) {
        // Dimmed pad timer ring
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.3)';
        ctx.beginPath();
        ctx.arc(pk.x, pk.y, 7, 0, Math.PI * 2);
        ctx.stroke();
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
      } else if (pk.type === 'ammo') {
        color = '#94a3b8';
        label = 'A';
      } else if (pk.type === 'weapon' && pk.weaponId) {
        color = WEAPONS[pk.weaponId].color;
        label = WEAPONS[pk.weaponId].shortName.slice(0, 3);
      }

      const py = pk.y + bob;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.8)';
      ctx.fillRect(pk.x - 8, py - 6, 16, 12);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.strokeRect(pk.x - 7.5, py - 5.5, 15, 11);

      ctx.fillStyle = color;
      ctx.font = 'bold 7px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(label, pk.x, py + 2.5);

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
      // Home stand circle
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(fl.homeX, fl.homeY, 12, 0, Math.PI * 2);
      ctx.stroke();

      if (fl.carrierId) continue; // Drawn on carrier

      const wave = Math.sin(nowSec * 6) * 1.5;
      ctx.fillStyle = '#e2e8f0';
      ctx.fillRect(fl.x - 1, fl.y - 12, 2, 14);
      ctx.fillStyle = color;
      ctx.fillRect(fl.x + 1, fl.y - 12 + wave * 0.4, 9, 6);
    }
  }

  private drawCorpse(x: number, y: number, team: number): void {
    const ctx = this.ctx;
    const px = Math.round(x);
    const py = Math.round(y);
    ctx.fillStyle = 'rgba(244, 63, 94, 0.22)';
    ctx.beginPath();
    ctx.arc(px, py, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = team === 2 ? '#881337' : '#164e63';
    ctx.fillRect(px - 6, py - 4, 12, 8);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(px - 3, py - 2, 6, 4);
    ctx.strokeStyle = '#fb7185';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px - 4, py - 4);
    ctx.lineTo(px + 4, py + 4);
    ctx.moveTo(px + 4, py - 4);
    ctx.lineTo(px - 4, py + 4);
    ctx.stroke();
  }

  private drawKillerTargetBracket(x: number, y: number, nowSec: number): void {
    const ctx = this.ctx;
    const px = Math.round(x);
    const py = Math.round(y);
    const pulse = Math.round(Math.sin(nowSec * 12) * 1.5);
    const r = 14 + pulse;
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px - r, py - r + 4);
    ctx.lineTo(px - r, py - r);
    ctx.lineTo(px - r + 4, py - r);
    ctx.moveTo(px + r - 4, py - r);
    ctx.lineTo(px + r, py - r);
    ctx.lineTo(px + r, py - r + 4);
    ctx.moveTo(px - r, py + r - 4);
    ctx.lineTo(px - r, py + r);
    ctx.lineTo(px - r + 4, py + r);
    ctx.moveTo(px + r - 4, py + r);
    ctx.lineTo(px + r, py + r);
    ctx.lineTo(px + r, py + r - 4);
    ctx.stroke();
  }

  private drawBossTelegraphs(players: PlayerState[], nowSec: number): void {
    const ctx = this.ctx;
    for (const p of players) {
      if (!p.alive || p.botRole !== 'boss') continue;
      if (p.bossPhase === 'charge_windup') {
        const a = p.bossChargeAngle ?? p.aimAngle;
        ctx.strokeStyle = Math.floor(nowSec * 16) % 2 === 0 ? '#f43f5e' : '#fbbf24';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x + Math.cos(a) * 210, p.y + Math.sin(a) * 210);
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (p.bossPhase === 'barrage_windup') {
        const pulse = 18 + Math.sin(nowSec * 20) * 6;
        ctx.strokeStyle = '#a78bfa';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(p.x, p.y, pulse, 0, Math.PI * 2);
        ctx.stroke();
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

      // Guard against respawn teleports producing a fake speed spike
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
        dark: '#082f49',
        visor: '#ffffff',
        ringColor: '#22d3ee',
        glowRgba: 'rgba(34, 211, 238, 0.20)',
        roleKind: 'self',
      };
    }

    if (p.botRole === 'boss') {
      return {
        primary: '#be123c',
        secondary: '#f43f5e',
        highlight: '#fda4af',
        dark: '#3b0716',
        visor: '#fde047',
        ringColor: '#f43f5e',
        glowRgba: 'rgba(244, 63, 94, 0.26)',
        roleKind: 'boss',
      };
    }

    if (p.botRole === 'tank') {
      return {
        primary: '#6d28d9',
        secondary: '#a78bfa',
        highlight: '#ddd6fe',
        dark: '#2e1065',
        visor: '#fb7185',
        ringColor: '#a78bfa',
        glowRgba: 'rgba(167, 139, 250, 0.22)',
        roleKind: 'tank',
      };
    }

    if (p.botRole === 'chaser') {
      return {
        primary: '#ea580c',
        secondary: '#fb923c',
        highlight: '#fed7aa',
        dark: '#431407',
        visor: '#fef08a',
        ringColor: '#fb923c',
        glowRgba: 'rgba(251, 146, 60, 0.22)',
        roleKind: 'chaser',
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
        dark: '#0c2d48',
        visor: '#34d399',
        ringColor: '#34d399',
        glowRgba: 'rgba(52, 211, 153, 0.16)',
        roleKind: 'ally',
      };
    }

    return {
      primary: '#e11d48',
      secondary: '#fb7185',
      highlight: '#fecdd3',
      dark: '#4c0519',
      visor: '#fde047',
      ringColor: '#f43f5e',
      glowRgba: 'rgba(244, 63, 94, 0.18)',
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

    // Draw local player last so they always remain crisply visible in close-quarters brawls
    const ordered = [...players].sort((a, b) => {
      if (a.id === localPlayerId) return 1;
      if (b.id === localPlayerId) return -1;
      return a.y - b.y;
    });

    for (const p of ordered) {
      if (!p.alive) continue;

      const isLocal = p.id === localPlayerId;
      const isBoss = p.botRole === 'boss';
      const isTank = p.botRole === 'tank';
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
      const bob = isMoving ? Math.abs(Math.cos(vis.stridePhase)) * 1.1 : Math.sin(nowSec * 3.5) * 0.3;

      const px = Math.round(p.x);
      const py = Math.round(p.y);

      // 1. Tactical ground ring & soft neon floor aura (zero shadowBlur)
      ctx.fillStyle = palette.glowRgba;
      ctx.beginPath();
      ctx.arc(p.x, p.y, radius + 3, 0, Math.PI * 2);
      ctx.fill();

      if (isLocal) {
        // Rotating crisp self-identification bracket ring + short cyan sightline
        const rot = nowSec * 1.8;
        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 1;
        for (let i = 0; i < 4; i++) {
          const a = rot + (i * Math.PI) / 2;
          ctx.beginPath();
          ctx.arc(p.x, p.y, radius + 4, a - 0.32, a + 0.32);
          ctx.stroke();
        }
        // Subtle laser aim sightline so local aim angle is effortless to read
        const lx1 = p.x + Math.cos(p.aimAngle) * (radius + 6);
        const ly1 = p.y + Math.sin(p.aimAngle) * (radius + 6);
        const lx2 = p.x + Math.cos(p.aimAngle) * (radius + 38);
        const ly2 = p.y + Math.sin(p.aimAngle) * (radius + 38);
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.35)';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(lx1, ly1);
        ctx.lineTo(lx2, ly2);
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (isBoss) {
        // Boss dreadnought rotating threat aura
        const rot = nowSec * 2.4;
        ctx.strokeStyle = '#f43f5e';
        ctx.lineWidth = 1.5;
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
        ctx.strokeStyle = 'rgba(244, 63, 94, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + 2.5, -0.55, 0.55);
        ctx.stroke();
      }

      // Speed boost aura
      if (p.speedBoostTimer > 0) {
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + 3.5, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Knockback wake lines & skid sparks when hit hard or blasted
      if (vis.knockTimer > 0 || vis.smoothSpeed > 185) {
        const speedMag = Math.hypot(p.vx, p.vy);
        const kx = speedMag > 30 ? p.vx / speedMag : vis.knockDirX;
        const ky = speedMag > 30 ? p.vy / speedMag : vis.knockDirY;
        if (Math.hypot(kx, ky) > 0.1) {
          const perpX = -ky;
          const perpY = kx;
          ctx.strokeStyle = vis.knockTimer > 0 ? 'rgba(251, 191, 36, 0.65)' : 'rgba(148, 163, 184, 0.5)';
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

      // Ground drop shadow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.beginPath();
      ctx.ellipse(p.x, p.y + radius * 0.65, radius * 0.9, radius * 0.45, 0, 0, Math.PI * 2);
      ctx.fill();

      // 2. Articulated animated character sprite rotated toward aimAngle
      this.drawCharacterSprite(p, radius, palette, stride, bob, nowSec, vis);

      // 3. Shield bubble outline & impact flash ripple
      if (p.shield > 0) {
        const isOver = p.shield > p.maxShield;
        const ripple = vis.shieldFlash > 0;
        ctx.fillStyle = ripple
          ? 'rgba(125, 211, 252, 0.24)'
          : isOver
          ? 'rgba(253, 224, 71, 0.08)'
          : 'rgba(56, 189, 248, 0.08)';
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + 2, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = ripple
          ? '#ffffff'
          : isOver
          ? '#fde047'
          : p.spawnShieldTimer > 0 && Math.floor(nowSec * 12) % 2 === 0
          ? '#ffffff'
          : 'rgba(56, 189, 248, 0.72)';
        ctx.lineWidth = ripple || isOver ? 1.5 : 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + (ripple ? 3 : 2), 0, Math.PI * 2);
        ctx.stroke();
      }

      // 4. Carried CTF flag on back
      const carriedFlag = snapshot.flags.find((f) => f.carrierId === p.id);
      if (carriedFlag) {
        const fc = carriedFlag.team === 1 ? '#22d3ee' : '#f43f5e';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(px - 1, py - radius - 11, 2, 10);
        ctx.fillStyle = fc;
        ctx.fillRect(px + 1, py - radius - 11, 7, 5);
      }

      // 5. Overhead identifiers, role markers & vitals
      this.drawPlayerOverhead(p, px, py, radius, palette, isLocal, isBoss, isTank, isChaser, nowSec);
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
      p.y - bob * 0.5 + kickOffsetY - Math.sin(p.aimAngle) * bodyRecoil
    );
    ctx.rotate(p.aimAngle);

    // Subtle directional aim chevron just ahead of character so every player's aim is instant to read
    ctx.fillStyle = flash ? '#ffffff' : palette.secondary;
    const tipDist = radius + 8;
    ctx.beginPath();
    ctx.moveTo(tipDist + 3, 0);
    ctx.lineTo(tipDist - 1, -2.2);
    ctx.lineTo(tipDist - 1, 2.2);
    ctx.closePath();
    ctx.fill();

    ctx.scale(scale, scale);

    // Animated Left / Right Boots (offset forward/back along X by stride)
    const leftFootX = stride * 3.4;
    const rightFootX = -stride * 3.4;
    ctx.fillStyle = flash ? '#ffffff' : '#0f172a';
    ctx.fillRect(Math.round(leftFootX - 3), -6, 5, 3);
    ctx.fillRect(Math.round(rightFootX - 3), 3, 5, 3);
    ctx.fillStyle = flash ? '#ffffff' : palette.primary;
    ctx.fillRect(Math.round(leftFootX), -6, 2, 3);
    ctx.fillRect(Math.round(rightFootX), 3, 2, 3);

    // Rear Backpack / Thruster Unit
    ctx.fillStyle = flash ? '#ffffff' : palette.dark;
    ctx.fillRect(-8, -5, 4, 10);
    ctx.fillStyle = flash ? '#ffffff' : p.speedBoostTimer > 0 ? '#fde047' : palette.secondary;
    ctx.fillRect(-9, -4, 1.5, 2.5);
    ctx.fillRect(-9, 1.5, 1.5, 2.5);

    if (palette.roleKind === 'chaser') {
      // Stalker: sleek spiked torso + twin glowing orange plasma mantis blades
      ctx.fillStyle = flash ? '#ffffff' : palette.dark;
      ctx.fillRect(-5, -5, 9, 10);
      ctx.fillStyle = flash ? '#ffffff' : palette.primary;
      ctx.fillRect(-4, -4, 7, 8);
      // Swept dorsal spikes
      ctx.fillStyle = flash ? '#ffffff' : palette.secondary;
      ctx.fillRect(-7, -6, 4, 2);
      ctx.fillRect(-7, 4, 4, 2);

      // Twin mantis blades animated with stride
      const slash = Math.abs(stride) * 2.2;
      ctx.fillStyle = flash ? '#ffffff' : '#fdba74';
      ctx.fillRect(2, -7, Math.round(9 + slash), 2);
      ctx.fillRect(2, 5, Math.round(9 + slash), 2);
      ctx.fillStyle = flash ? '#ffffff' : '#fef08a';
      ctx.fillRect(Math.round(8 + slash), -7, 4, 1.5);
      ctx.fillRect(Math.round(8 + slash), 5.5, 4, 1.5);
    } else if (palette.roleKind === 'boss') {
      // Overlord Dreadnought: wide armored hull, twin plasma shoulder pods & reactor core
      ctx.fillStyle = flash ? '#ffffff' : palette.dark;
      ctx.fillRect(-6, -10, 12, 20);
      ctx.fillStyle = flash ? '#ffffff' : palette.primary;
      ctx.fillRect(-5, -9, 10, 18);

      // Twin armored shoulder weapon pods
      ctx.fillStyle = flash ? '#ffffff' : '#1e293b';
      ctx.fillRect(-3, -11, 9, 4);
      ctx.fillRect(-3, 7, 9, 4);
      const podColor =
        p.bossPhase === 'barrage_windup'
          ? '#c084fc'
          : p.bossPhase === 'charge_windup' || p.bossPhase === 'charging'
          ? '#fde047'
          : palette.secondary;
      ctx.fillStyle = flash ? '#ffffff' : podColor;
      ctx.fillRect(4, -10, 3, 2);
      ctx.fillRect(4, 8, 3, 2);

      // Pulsing chest/reactor core
      const corePulse = Math.floor(nowSec * 10) % 2 === 0;
      ctx.fillStyle = flash ? '#ffffff' : corePulse ? '#fde047' : '#f43f5e';
      ctx.fillRect(-4, -2, 3, 4);

      this.drawWeaponInHands(p, palette, flash, stride, vis.recoilKick);
    } else if (palette.roleKind === 'tank') {
      // Ironclad Juggernaut: heavy shoulder shields + hazard stripes
      ctx.fillStyle = flash ? '#ffffff' : palette.dark;
      ctx.fillRect(-5, -9, 10, 18);
      ctx.fillStyle = flash ? '#ffffff' : palette.primary;
      ctx.fillRect(-4, -8, 8, 16);
      // Heavy pauldrons with caution stripes
      ctx.fillStyle = flash ? '#ffffff' : palette.secondary;
      ctx.fillRect(-3, -9, 6, 3);
      ctx.fillRect(-3, 6, 6, 3);
      ctx.fillStyle = flash ? '#ffffff' : '#fde047';
      ctx.fillRect(-1, -9, 2, 2);
      ctx.fillRect(-1, 7, 2, 2);

      this.drawWeaponInHands(p, palette, flash, stride, vis.recoilKick);
    } else {
      // Tactical Spartan/Raider Trooper: armored chest + swaying pauldrons + articulated arms
      const shoulderSwing = stride * 0.7;
      ctx.fillStyle = flash ? '#ffffff' : palette.dark;
      ctx.fillRect(-5, -7, 10, 14);
      ctx.fillStyle = flash ? '#ffffff' : palette.primary;
      ctx.fillRect(-4, -6, 8, 12);

      // Shoulder pauldrons
      ctx.fillStyle = flash ? '#ffffff' : palette.secondary;
      ctx.fillRect(Math.round(-2 + shoulderSwing), -8, 5, 3);
      ctx.fillRect(Math.round(-2 - shoulderSwing), 5, 5, 3);

      // Subtle chest plate seam & armor highlight
      ctx.fillStyle = flash ? '#ffffff' : palette.highlight;
      ctx.fillRect(-3, -4, 2, 8);

      // Ally shoulder emblem / Shooter tactical antenna
      if (palette.roleKind === 'ally') {
        ctx.fillStyle = flash ? '#ffffff' : '#34d399';
        ctx.fillRect(-1, -7, 2, 2);
      }

      this.drawWeaponInHands(p, palette, flash, stride, vis.recoilKick);
    }

    // Helmet & Glowing Forward Visor (drawn on top of torso/arms)
    ctx.fillStyle = flash ? '#ffffff' : palette.dark;
    ctx.fillRect(-3.5, -4.5, 8.5, 9);
    ctx.fillStyle = flash ? '#ffffff' : palette.primary;
    ctx.fillRect(-2.5, -3.5, 6.5, 7);
    // Helmet crest stripe (points forward toward aim)
    ctx.fillStyle = flash ? '#ffffff' : palette.highlight;
    ctx.fillRect(-2.5, -1, 5, 2);
    // Glowing tactical visor slit facing +X
    ctx.fillStyle = flash ? '#ffffff' : palette.visor;
    ctx.fillRect(2.5, -3, 3, 6);
    if (!flash && palette.roleKind === 'boss') {
      // Boss armored horns
      ctx.fillStyle = '#fda4af';
      ctx.fillRect(0, -6, 4, 2);
      ctx.fillRect(0, 4, 4, 2);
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
    // Tilt weapon inward slightly during reload animation, or kick backward on firing
    if (p.reloadTimer > 0) {
      ctx.translate(1, 2);
      ctx.rotate(0.42);
    } else {
      ctx.translate(stride * 0.4 - recoilKick * 3.6, 0);
      if (recoilKick > 0.05) {
        ctx.rotate(-recoilKick * 0.14);
      }
    }

    // Articulated arms reaching forward into grip
    ctx.fillStyle = flash ? '#ffffff' : palette.primary;
    ctx.fillRect(1, 3, 6, 2.5); // Right trigger arm
    ctx.fillRect(2, -4, 6, 2); // Left support arm
    ctx.fillStyle = flash ? '#ffffff' : palette.highlight;
    ctx.fillRect(6, 1, 2.5, 3); // Trigger gauntlet
    ctx.fillRect(7, -2.5, 2.5, 2.5); // Foregrip gauntlet

    // Weapon silhouette by WeaponId
    ctx.fillStyle = flash ? '#ffffff' : '#0f172a';
    if (weaponId === 'pistol') {
      ctx.fillRect(6, -1.5, 6.5, 3);
      ctx.fillStyle = flash ? '#ffffff' : wColor;
      ctx.fillRect(8, -1, 4.5, 1.5);
    } else if (weaponId === 'shotgun') {
      ctx.fillRect(3, -2, 10, 4);
      ctx.fillStyle = flash ? '#ffffff' : '#475569';
      ctx.fillRect(7, -1.5, 6, 3);
      ctx.fillStyle = flash ? '#ffffff' : wColor;
      ctx.fillRect(6, -0.8, 5, 1.6);
    } else if (weaponId === 'plasma_launcher') {
      ctx.fillRect(3, -3, 9.5, 6);
      ctx.fillStyle = flash ? '#ffffff' : wColor;
      ctx.fillRect(8, -2.5, 5, 1.5);
      ctx.fillRect(8, 1, 5, 1.5);
      ctx.fillStyle = flash ? '#ffffff' : '#f5d0fe';
      ctx.fillRect(9, -1, 3, 2);
    } else if (weaponId === 'sniper') {
      ctx.fillRect(2, -1.8, 15, 3.6);
      ctx.fillStyle = flash ? '#ffffff' : '#334155';
      ctx.fillRect(3, -2.2, 6, 4.4);
      ctx.fillStyle = flash ? '#ffffff' : wColor;
      ctx.fillRect(9, -0.8, 8, 1.6);
    } else {
      // assault_rifle
      ctx.fillRect(3, -1.8, 11, 3.6);
      ctx.fillStyle = flash ? '#ffffff' : '#334155';
      ctx.fillRect(4, -2, 6, 4);
      ctx.fillStyle = flash ? '#ffffff' : wColor;
      ctx.fillRect(7, -0.7, 7, 1.4);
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
        const frac = 1 - p.reloadTimer / cfg.reloadTime;
        ctx.fillStyle = '#090d14';
        ctx.fillRect(px - 11, py - radius - 10, 22, 4);
        ctx.fillStyle = '#fbbf24';
        ctx.fillRect(px - 10, py - radius - 9, Math.round(frac * 20), 2);
      } else {
        // Subtle bobbing cyan marker above local player for instant tracking
        const arrowY = py - radius - 9 + Math.round(Math.sin(nowSec * 6) * 1);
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

    // Nameplate with subtle dark backing for contrast
    const label = isBoss ? `★ ${p.name}` : p.name;
    ctx.font = isBoss ? 'bold 7px monospace' : '7px monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#06090f';
    ctx.fillText(label, px + 1, barY - 2);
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

    // Role / Team pip beside bar (emerald '+' for allies, red/gold dot for enemies/boss)
    if (palette.roleKind === 'ally') {
      ctx.fillStyle = '#34d399';
      ctx.fillRect(barX - 5, barY + 1, 3, 1);
      ctx.fillRect(barX - 4, barY, 1, 3);
    }

    ctx.fillStyle = '#090d14';
    ctx.fillRect(barX - 1, barY - 1, barW + 2, 5);

    ctx.fillStyle = '#f43f5e';
    ctx.fillRect(barX, barY + 2, Math.round((p.hp / p.maxHp) * barW), 2);
    if (p.maxShield > 0) {
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(
        barX,
        barY,
        Math.round((Math.min(p.shield, p.maxShield) / p.maxShield) * barW),
        2
      );
    }
  }

  private drawProjectiles(snapshot: WorldSnapshot, nowSec: number): void {
    const ctx = this.ctx;
    for (const pr of snapshot.projectiles) {
      const spd = Math.max(1, Math.hypot(pr.vx, pr.vy));
      const nx = pr.vx / spd;
      const ny = pr.vy / spd;

      if (pr.weaponId === 'plasma_launcher') {
        // Animated pulsing violet plasma orb with orbiting energy sparks
        const pulse = 4.2 + Math.sin(nowSec * 28 + pr.id) * 0.8;
        ctx.fillStyle = 'rgba(167, 139, 250, 0.32)';
        ctx.beginPath();
        ctx.arc(pr.x, pr.y, pulse + 2.5, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = pr.color;
        ctx.beginPath();
        ctx.arc(pr.x, pr.y, pulse, 0, Math.PI * 2);
        ctx.fill();

        const orbitA = nowSec * 18 + pr.id;
        ctx.fillStyle = '#f5d0fe';
        ctx.fillRect(Math.round(pr.x + Math.cos(orbitA) * 4 - 1), Math.round(pr.y + Math.sin(orbitA) * 4 - 1), 2, 2);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(Math.round(pr.x - 1.5), Math.round(pr.y - 1.5), 3, 3);
      } else if (pr.weaponId === 'sniper') {
        // High-contrast emerald railgun beam streak with white laser core
        const len = 30;
        const tx = pr.x - nx * len;
        const ty = pr.y - ny * len;
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.45)';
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
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pr.x - nx * 12, pr.y - ny * 12);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();
      } else if (pr.weaponId === 'shotgun') {
        // Fiery hot buckshot pellet with short amber streak
        const len = 7;
        ctx.strokeStyle = '#fb923c';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(pr.x - nx * len, pr.y - ny * len);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();
        ctx.fillStyle = '#fef08a';
        ctx.fillRect(Math.round(pr.x - 1), Math.round(pr.y - 1), 2, 2);
      } else if (pr.weaponId === 'pistol') {
        // Crisp golden tactical tracer
        const len = 12;
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(pr.x - nx * len, pr.y - ny * len);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(Math.round(pr.x - 1), Math.round(pr.y - 1), 2, 2);
      } else {
        // VX-7 Pulse Rifle cyan plasma bolt
        const len = 10;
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
        ctx.moveTo(tx, ty);
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(Math.round(pr.x - 1), Math.round(pr.y - 1), 2, 2);
      }
    }
  }

  private drawGrenades(snapshot: WorldSnapshot, nowSec: number): void {
    const ctx = this.ctx;
    for (const g of snapshot.grenades) {
      const blink = Math.floor(nowSec * (g.fuse < 0.45 ? 18 : 8)) % 2 === 0;
      ctx.fillStyle = '#1e293b';
      ctx.beginPath();
      ctx.arc(g.x, g.y, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = blink ? '#f43f5e' : '#fbbf24';
      ctx.fillRect(Math.round(g.x - 1), Math.round(g.y - 1), 2, 2);
    }
  }

  private drawEffects(): void {
    const ctx = this.ctx;
    for (const mf of this.muzzleFlashes) {
      const t = Math.max(0, mf.life / Math.max(0.01, mf.maxLife));
      ctx.save();
      ctx.translate(mf.x, mf.y);
      ctx.rotate(mf.angle);
      ctx.globalAlpha = Math.min(1, t * 1.4);

      if (mf.weaponId === 'shotgun') {
        // Wide triple-cone fiery blast
        ctx.fillStyle = mf.color;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(11 * t + 3, -6);
        ctx.lineTo(9 * t + 3, 0);
        ctx.lineTo(11 * t + 3, 6);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, -2, 5, 4);
      } else if (mf.weaponId === 'sniper') {
        // Elongated emerald railgun discharge + perpendicular ring
        ctx.fillStyle = mf.color;
        ctx.fillRect(0, -1.5, 16, 3);
        ctx.fillRect(3, -5, 2, 10);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, -1, 10, 2);
      } else if (mf.weaponId === 'plasma_launcher') {
        // Violet plasma discharge flare ring
        ctx.fillStyle = mf.color;
        ctx.beginPath();
        ctx.arc(3, 0, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#f5d0fe';
        ctx.beginPath();
        ctx.arc(2, 0, 3, 0, Math.PI * 2);
        ctx.fill();
      } else if (mf.weaponId === 'pistol') {
        // Tight golden star flash
        ctx.fillStyle = mf.color;
        ctx.fillRect(0, -1.5, 7, 3);
        ctx.fillRect(1, -4, 2, 8);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, -1.5, 4, 3);
      } else {
        // Pulse rifle twin-prong flash
        ctx.fillStyle = mf.color;
        ctx.fillRect(1, -3, 7, 2);
        ctx.fillRect(1, 1, 7, 2);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, -1.5, 5, 3);
      }
      ctx.restore();
    }
    ctx.globalAlpha = 1;

    for (const db of this.deathBursts) {
      const t = Math.max(0, db.life / Math.max(0.01, db.maxLife));
      const r = (db.isBoss ? 18 : 11) * (1 - t * 0.4);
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
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(arc.x, arc.y, 16, arc.angle - 0.85, arc.angle + 0.85);
      ctx.stroke();
    }

    for (const sw of this.shockwaves) {
      ctx.strokeStyle = sw.color;
      ctx.globalAlpha = Math.max(0, sw.life / sw.maxLife);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sw.x, sw.y, sw.radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    for (const p of this.particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = p.color;
      ctx.fillRect(Math.round(p.x), Math.round(p.y), p.size, p.size);
    }
    ctx.globalAlpha = 1;

    ctx.textAlign = 'center';
    for (const ft of this.floatingTexts) {
      const alpha = Math.min(1, (ft.life / ft.maxLife) * 1.6);
      ctx.globalAlpha = ft.important ? alpha : alpha * 0.65;
      ctx.font = ft.important ? 'bold 9px monospace' : 'bold 7px monospace';
      const tx = Math.round(ft.x);
      const ty = Math.round(ft.y);
      // Crisp 1px pixel dark outline for high contrast over floor/walls
      ctx.fillStyle = '#06090f';
      ctx.fillText(ft.text, tx - 1, ty);
      ctx.fillText(ft.text, tx + 1, ty);
      ctx.fillText(ft.text, tx, ty - 1);
      ctx.fillText(ft.text, tx, ty + 1);
      ctx.fillStyle = ft.color;
      ctx.fillText(ft.text, tx, ty);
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

    ctx.fillStyle = 'rgba(9, 13, 20, 0.78)';
    ctx.fillRect(mx, my, mw, mh);
    ctx.strokeStyle = '#334155';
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

    // Flags
    for (const fl of snapshot.flags) {
      ctx.fillStyle = fl.team === 1 ? '#22d3ee' : '#f43f5e';
      ctx.fillRect(mx + Math.round(fl.x * sx) - 1, my + Math.round(fl.y * sy) - 1, 3, 3);
    }

    // Interactive hazards & active barrels
    ctx.fillStyle = '#fbbf24';
    for (const h of snapshot.hazards) {
      ctx.fillRect(mx + Math.floor(h.x * sx), my + Math.floor(h.y * sy), 2, 2);
    }
    ctx.fillStyle = '#fb923c';
    for (const b of snapshot.barrels) {
      if (!b.active) continue;
      ctx.fillRect(mx + Math.round(b.x * sx), my + Math.round(b.y * sy), 1, 1);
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
    const gap = Math.round(3 + w.spread * 36 + this.crosshairRecoil * 4.5);
    const x = Math.round(cx);
    const y = Math.round(cy);

    ctx.strokeStyle = local.reloadTimer > 0 ? '#fbbf24' : '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x - gap - 4, y + 0.5);
    ctx.lineTo(x - gap, y + 0.5);
    ctx.moveTo(x + gap, y + 0.5);
    ctx.lineTo(x + gap + 4, y + 0.5);
    ctx.moveTo(x + 0.5, y - gap - 4);
    ctx.lineTo(x + 0.5, y - gap);
    ctx.moveTo(x + 0.5, y + gap);
    ctx.lineTo(x + 0.5, y + gap + 4);
    ctx.stroke();

    if (this.hitMarkerTimer > 0) {
      this.drawHitMarker(x, y);
    }
  }

  private drawHitMarker(x: number, y: number): void {
    const ctx = this.ctx;
    const progress = this.hitMarkerTimer / Math.max(0.01, this.hitMarkerMaxTimer);
    const pop = Math.round(progress * 2.5);
    const inner = 2 + pop;
    const outer = (this.hitMarkerKind === 'kill' ? 7 : 5) + pop;

    const color =
      this.hitMarkerKind === 'kill'
        ? '#f43f5e'
        : this.hitMarkerKind === 'break'
        ? '#22d3ee'
        : this.hitMarkerKind === 'shield'
        ? '#7dd3fc'
        : '#ffffff';

    ctx.save();
    ctx.globalAlpha = Math.min(1, progress * 1.5);
    ctx.lineWidth = this.hitMarkerKind === 'kill' ? 1.5 : 1;

    // Dark outline pass for visibility over bright muzzle flashes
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
