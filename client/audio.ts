import type { WeaponId } from '../shared/types.ts';

/**
 * Procedural retro sound synthesizer using Web Audio API.
 * Zero external audio files required.
 */
export class RetroAudio {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  muted = false;

  unlock(): void {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();
      this.noiseBuffer = this.createNoiseBuffer(this.ctx);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  private createNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const length = ctx.sampleRate * 0.5;
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    return this.muted;
  }

  playShot(weaponId: WeaponId, volume = 0.22): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;

    if (weaponId === 'assault_rifle') {
      this.tone('square', 420, 140, 0.07, volume * 0.65, t);
      this.noiseBurst(0.05, 1600, volume * 0.45, t);
    } else if (weaponId === 'pistol') {
      this.tone('triangle', 580, 170, 0.09, volume * 0.85, t);
      this.noiseBurst(0.06, 2200, volume * 0.5, t);
    } else if (weaponId === 'shotgun') {
      this.tone('sawtooth', 220, 55, 0.16, volume * 0.9, t);
      this.noiseBurst(0.15, 950, volume * 0.85, t);
    } else if (weaponId === 'plasma_launcher') {
      this.tone('sawtooth', 320, 95, 0.2, volume * 0.8, t);
      this.tone('sine', 640, 210, 0.18, volume * 0.5, t);
    } else if (weaponId === 'sniper') {
      this.tone('sawtooth', 1100, 180, 0.22, volume * 0.85, t);
      this.noiseBurst(0.12, 3200, volume * 0.65, t);
    }
  }

  playHit(shieldHit: boolean, shieldBreak: boolean): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    if (shieldBreak) {
      this.tone('sawtooth', 980, 260, 0.16, 0.2, t);
      this.noiseBurst(0.14, 2800, 0.18, t);
    } else if (shieldHit) {
      this.tone('sine', 860, 540, 0.05, 0.12, t);
    } else {
      this.tone('triangle', 520, 340, 0.045, 0.14, t);
    }
  }

  playMelee(hit: boolean): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.noiseBurst(0.09, 900, 0.16, t);
    if (hit) {
      this.tone('square', 160, 55, 0.11, 0.24, t);
    }
  }

  playExplosion(): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.tone('sawtooth', 140, 32, 0.34, 0.3, t);
    this.noiseBurst(0.32, 520, 0.32, t);
  }

  playPickup(): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.tone('square', 520, 680, 0.07, 0.12, t);
    this.tone('square', 780, 1040, 0.08, 0.12, t + 0.06);
  }

  playFlagEvent(captured: boolean): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    if (captured) {
      this.tone('square', 440, 440, 0.08, 0.14, t);
      this.tone('square', 554, 554, 0.08, 0.14, t + 0.09);
      this.tone('square', 659, 880, 0.18, 0.16, t + 0.18);
    } else {
      this.tone('triangle', 390, 520, 0.1, 0.12, t);
    }
  }

  playWaveAlert(isBoss: boolean): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    if (isBoss) {
      this.tone('sawtooth', 180, 120, 0.22, 0.22, t);
      this.tone('sawtooth', 180, 120, 0.22, 0.22, t + 0.26);
    } else {
      this.tone('square', 330, 660, 0.14, 0.12, t);
    }
  }

  private tone(
    type: OscillatorType,
    freqStart: number,
    freqEnd: number,
    duration: number,
    gainVal: number,
    startTime: number
  ): void {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freqStart, startTime);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), startTime + duration);

    gain.gain.setValueAtTime(gainVal, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.01);
  }

  private noiseBurst(duration: number, filterFreq: number, gainVal: number, startTime: number): void {
    if (!this.ctx || !this.noiseBuffer) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(filterFreq, startTime);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(gainVal, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.ctx.destination);
    src.start(startTime);
    src.stop(startTime + duration + 0.01);
  }
}
