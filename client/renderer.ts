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
  color: string;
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
  private meleeArcs: Array<{ x: number; y: number; angle: number; life: number; hit: boolean }> = [];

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
  }

  showBanner(text: string, duration = 2.4): void {
    this.bannerText = text;
    this.bannerTimer = duration;
  }

  ingestEvents(events: GameEvent[], localPlayerId: string): void {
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
        this.muzzleFlashes.push({
          x: ev.x,
          y: ev.y,
          angle: ev.angle,
          life: 0.06,
          color: cfg.color,
        });
        if (ev.ownerId === localPlayerId) {
          this.addShake(ev.weaponId === 'shotgun' || ev.weaponId === 'sniper' ? 0.28 : 0.1);
        }
        // Shell casing / spark
        const sideAngle = ev.angle + Math.PI * 0.5;
        this.spawnParticles(ev.x, ev.y, sideAngle, 2, 45, '#fcd34d', 1.5, 0.35);
      } else if (ev.type === 'hit') {
        const isEnemyHitByLocal =
          ev.attackerId === localPlayerId && ev.targetId !== localPlayerId;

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
          this.addShake(0.24);
        }

        this.spawnParticles(
          ev.x,
          ev.y,
          Math.random() * Math.PI * 2,
          ev.shieldBreak ? 14 : 6,
          ev.shieldBreak ? 110 : 70,
          ev.shieldHit ? '#38bdf8' : '#f43f5e',
          2,
          0.35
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
        this.spawnParticles(ev.x, ev.y, 0, 20, 150, ev.color, 2.5, 0.45);
        this.spawnParticles(ev.x, ev.y, 0, 12, 95, '#fbbf24', 2, 0.35);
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
          this.addShake(0.22);
        }
      } else if (ev.type === 'death') {
        this.spawnParticles(ev.x, ev.y, 0, 18, 120, '#f43f5e', 2.5, 0.55);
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
      if (this.particles.length > 260) this.particles.shift();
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
    this.shakeTrauma = Math.max(0, this.shakeTrauma - dt * 2.2);
    this.hitMarkerTimer = Math.max(0, this.hitMarkerTimer - dt);
    this.damageVignette = Math.max(0, this.damageVignette - dt * 1.8);
    if (this.deathCam) {
      this.deathCam.elapsed = Math.min(this.deathCam.duration, this.deathCam.elapsed + dt);
    }
    if (this.bannerTimer > 0) {
      this.bannerTimer = Math.max(0, this.bannerTimer - dt);
      if (this.bannerTimer === 0) this.bannerText = null;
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

    const shakeAmt = this.shakeTrauma * this.shakeTrauma * 7;
    const ox = Math.round(this.camX + (Math.random() - 0.5) * 2 * shakeAmt);
    const oy = Math.round(this.camY + (Math.random() - 0.5) * 2 * shakeAmt);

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
    this.drawPlayers(renderPlayers, snapshot, localPlayerId, nowSec);
    if (deathCamActive && this.deathCam) {
      this.drawKillerTargetBracket(this.deathCam.killerX, this.deathCam.killerY, nowSec);
    }
    this.drawProjectiles(snapshot);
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

  private drawPlayers(
    players: PlayerState[],
    snapshot: WorldSnapshot,
    localPlayerId: string,
    nowSec: number
  ): void {
    const ctx = this.ctx;
    const localPlayer = players.find((p) => p.id === localPlayerId);

    for (const p of players) {
      if (!p.alive) continue;

      const isLocal = p.id === localPlayerId;
      const isBoss = p.botRole === 'boss';
      const isTank = p.botRole === 'tank';
      const radius = isBoss ? 14 : isTank ? 12 : PLAYER_RADIUS;

      let bodyColor = '#38bdf8';
      if (snapshot.mode === 'ffa') {
        bodyColor = isLocal ? '#22d3ee' : '#fb7185';
      } else {
        bodyColor = p.team === 1 ? '#22d3ee' : '#f43f5e';
      }
      if (p.botRole === 'chaser') bodyColor = '#fb923c';
      if (p.botRole === 'tank') bodyColor = '#a78bfa';
      if (p.botRole === 'boss') bodyColor = '#e11d48';

      // Speed boost aura
      if (p.speedBoostTimer > 0) {
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.7)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + 3.5, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Shield bubble outline when shield > 0
      if (p.shield > 0) {
        const isOver = p.shield > p.maxShield;
        ctx.strokeStyle = isOver
          ? '#fde047'
          : p.spawnShieldTimer > 0 && Math.floor(nowSec * 12) % 2 === 0
          ? '#ffffff'
          : 'rgba(56, 189, 248, 0.65)';
        ctx.lineWidth = isOver ? 2 : 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius + 2, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Shadow
      ctx.fillStyle = 'rgba(0,0,0,0.4)';
      ctx.fillRect(Math.round(p.x - radius + 1), Math.round(p.y + radius - 3), radius * 2, 4);

      // Armor body (pixel square/rounded pixel sprite)
      const px = Math.round(p.x);
      const py = Math.round(p.y);
      ctx.fillStyle = p.hitFlashTimer > 0 ? '#ffffff' : bodyColor;
      ctx.fillRect(px - radius + 2, py - radius + 2, (radius - 2) * 2, (radius - 2) * 2);

      // Inner chest plate
      ctx.fillStyle = p.hitFlashTimer > 0 ? '#ffffff' : '#0f172a';
      ctx.fillRect(px - 4, py - 4, 8, 8);

      // Helmet visor pointing toward aimAngle
      const vx = Math.round(px + Math.cos(p.aimAngle) * 4);
      const vy = Math.round(py + Math.sin(p.aimAngle) * 4);
      ctx.fillStyle = p.team === 2 ? '#fda4af' : '#bae6fd';
      ctx.fillRect(vx - 2, vy - 2, 4, 4);

      // Weapon barrel
      const activeWeapon = WEAPONS[p.weapons[p.activeSlot].id];
      const bx1 = px + Math.cos(p.aimAngle) * 5;
      const by1 = py + Math.sin(p.aimAngle) * 5;
      const bx2 = px + Math.cos(p.aimAngle) * (radius + 6);
      const by2 = py + Math.sin(p.aimAngle) * (radius + 6);
      ctx.strokeStyle = activeWeapon.color;
      ctx.lineWidth = p.weapons[p.activeSlot].id === 'sniper' ? 2 : 3;
      ctx.beginPath();
      ctx.moveTo(bx1, by1);
      ctx.lineTo(bx2, by2);
      ctx.stroke();

      // Carried flag on back
      const carriedFlag = snapshot.flags.find((f) => f.carrierId === p.id);
      if (carriedFlag) {
        const fc = carriedFlag.team === 1 ? '#22d3ee' : '#f43f5e';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(px - 1, py - radius - 10, 2, 10);
        ctx.fillStyle = fc;
        ctx.fillRect(px + 1, py - radius - 10, 7, 5);
      }

      // Name + mini Shield/HP bars above non-local players (or local reload bar)
      if (!isLocal) {
        const isEnemy = snapshot.mode === 'ffa' || (localPlayer && p.team !== localPlayer.team);
        ctx.fillStyle = isEnemy ? '#fecdd3' : '#cffafe';
        ctx.font = '7px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(p.name, px, py - radius - 9);

        const barW = isBoss ? 32 : 20;
        const barX = px - barW / 2;
        const barY = py - radius - 6;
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
      } else if (p.reloadTimer > 0) {
        const cfg = WEAPONS[p.weapons[p.activeSlot].id];
        const frac = 1 - p.reloadTimer / cfg.reloadTime;
        ctx.fillStyle = '#090d14';
        ctx.fillRect(px - 11, py - radius - 8, 22, 4);
        ctx.fillStyle = '#fbbf24';
        ctx.fillRect(px - 10, py - radius - 7, Math.round(frac * 20), 2);
      }
    }
  }

  private drawProjectiles(snapshot: WorldSnapshot): void {
    const ctx = this.ctx;
    for (const pr of snapshot.projectiles) {
      if (pr.weaponId === 'plasma_launcher') {
        ctx.fillStyle = pr.color;
        ctx.beginPath();
        ctx.arc(pr.x, pr.y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(Math.round(pr.x - 1), Math.round(pr.y - 1), 2, 2);
      } else {
        const len = pr.weaponId === 'sniper' ? 22 : 9;
        const spd = Math.max(1, Math.hypot(pr.vx, pr.vy));
        const tx = pr.x - (pr.vx / spd) * len;
        const ty = pr.y - (pr.vy / spd) * len;
        ctx.strokeStyle = pr.color;
        ctx.lineWidth = pr.weaponId === 'sniper' ? 2 : 1.5;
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
      ctx.save();
      ctx.translate(mf.x, mf.y);
      ctx.rotate(mf.angle);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, -2, 6, 4);
      ctx.fillStyle = mf.color;
      ctx.fillRect(2, -3, 7, 6);
      ctx.restore();
    }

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
    const gap = Math.round(3 + w.spread * 36);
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
