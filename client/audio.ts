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
    const jitter = 0.96 + Math.random() * 0.08;

    if (weaponId === 'assault_rifle') {
      // Crisp high-tech pulse snap + tight mechanical click
      this.tone('square', 460 * jitter, 155 * jitter, 0.065, volume * 0.6, t);
      this.tone('triangle', 220 * jitter, 85, 0.055, volume * 0.45, t);
      this.noiseBurst(0.045, 2200, volume * 0.42, t, 'bandpass');
    } else if (weaponId === 'pistol') {
      // Sharp snappy tactical sidearm crack
      this.tone('triangle', 680 * jitter, 165, 0.085, volume * 0.9, t);
      this.tone('square', 320 * jitter, 110, 0.05, volume * 0.35, t);
      this.noiseBurst(0.055, 2800, volume * 0.55, t, 'highpass');
    } else if (weaponId === 'shotgun') {
      // Heavy chest-thump scatter blast + delayed pump clack
      this.tone('sawtooth', 210 * jitter, 48, 0.17, volume * 0.95, t);
      this.tone('sine', 130, 38, 0.16, volume * 0.85, t);
      this.noiseBurst(0.16, 1150, volume * 0.95, t, 'lowpass');
      this.noiseBurst(0.035, 2600, volume * 0.28, t + 0.13, 'bandpass');
    } else if (weaponId === 'plasma_launcher') {
      // Resonant sci-fi mortar thoomp + harmonic plasma whoosh
      this.tone('sawtooth', 280 * jitter, 72, 0.22, volume * 0.85, t);
      this.tone('sine', 760 * jitter, 190, 0.2, volume * 0.6, t);
      this.noiseBurst(0.14, 900, volume * 0.45, t, 'bandpass');
    } else if (weaponId === 'sniper') {
      // Supersonic railgun crack + electromagnetic whine-down
      this.tone('sawtooth', 1320 * jitter, 160, 0.21, volume * 0.85, t);
      this.tone('sine', 1900 * jitter, 420, 0.18, volume * 0.45, t);
      this.noiseBurst(0.14, 3400, volume * 0.75, t, 'highpass');
    }
  }

  playHit(shieldHit: boolean, shieldBreak: boolean, killed = false): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    if (killed) {
      // Crisp arcade kill confirm double-tick + punch
      this.tone('triangle', 680, 960, 0.06, 0.16, t);
      this.tone('sine', 960, 1280, 0.09, 0.16, t + 0.045);
      this.noiseBurst(0.05, 2600, 0.12, t, 'bandpass');
    }
    if (shieldBreak) {
      this.tone('sawtooth', 1050, 220, 0.18, 0.22, t);
      this.noiseBurst(0.15, 3200, 0.2, t, 'highpass');
    } else if (shieldHit) {
      this.tone('sine', 920, 560, 0.05, 0.13, t);
    } else if (!killed) {
      this.tone('triangle', 540, 320, 0.045, 0.15, t);
    }
  }

  playDeath(isBoss = false, volume = 0.2): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    if (isBoss) {
      this.tone('sawtooth', 190, 36, 0.42, volume * 1.3, t);
      this.tone('square', 440, 88, 0.35, volume * 0.8, t + 0.04);
      this.noiseBurst(0.36, 850, volume * 1.1, t, 'lowpass');
    } else {
      this.tone('sawtooth', 260, 62, 0.14, volume * 0.85, t);
      this.noiseBurst(0.12, 1400, volume * 0.7, t, 'bandpass');
    }
  }

  playMelee(hit: boolean): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.noiseBurst(0.09, 1100, 0.18, t, 'bandpass');
    if (hit) {
      this.tone('square', 175, 52, 0.12, 0.26, t);
    }
  }

  playExplosion(): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.tone('sawtooth', 145, 30, 0.34, 0.32, t);
    this.noiseBurst(0.32, 560, 0.34, t, 'lowpass');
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

  private noiseBurst(
    duration: number,
    filterFreq: number,
    gainVal: number,
    startTime: number,
    filterType: BiquadFilterType = 'lowpass'
  ): void {
    if (!this.ctx || !this.noiseBuffer) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = filterType;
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
