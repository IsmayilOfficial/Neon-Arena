import type { WeaponId } from '../shared/types.ts';

const SFX_STORAGE_KEY = 'neon_arena_sfx';
const MUSIC_STORAGE_KEY = 'neon_arena_music';

export type SynthTrackMode = 'menu' | 'combat';

// Pentatonic / minor neon-arcade arpeggio & bass frequencies (Hz)
const MENU_BASS_NOTES = [110, 110, 130.81, 98, 110, 110, 146.83, 130.81]; // A2, C3, G2, D3
const MENU_ARP_NOTES = [440, 523.25, 659.25, 523.25, 392, 493.88, 587.33, 493.88];

const COMBAT_BASS_NOTES = [
  110, 110, 220, 110, 130.81, 130.81, 146.83, 130.81,
  98, 98, 196, 98, 146.83, 146.83, 164.81, 130.81,
];
const COMBAT_LEAD_NOTES = [
  440, 0, 523.25, 659.25, 587.33, 0, 523.25, 440,
  392, 0, 493.88, 587.33, 659.25, 587.33, 523.25, 0,
];

/**
 * Procedural retro sound synthesizer + background synth track sequencer
 * using Web Audio API. Zero external audio files required.
 */
export class RetroAudio {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private musicMaster: GainNode | null = null;
  private sfxMaster: GainNode | null = null;

  sfxEnabled = true;
  musicEnabled = true;
  sfxVolume = 1.0;
  musicVolume = 1.0;
  private trackMode: SynthTrackMode = 'menu';
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private nextStepTime = 0;
  private stepIndex = 0;

  constructor() {
    try {
      const savedSfx = window.localStorage.getItem(SFX_STORAGE_KEY);
      const savedMusic = window.localStorage.getItem(MUSIC_STORAGE_KEY);
      if (savedSfx !== null) this.sfxEnabled = savedSfx === 'true';
      if (savedMusic !== null) this.musicEnabled = savedMusic === 'true';
    } catch {
      // Ignore storage access failures
    }
  }

  get muted(): boolean {
    return !this.sfxEnabled && !this.musicEnabled;
  }

  unlock(): void {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();
      this.noiseBuffer = this.createNoiseBuffer(this.ctx);
      this.musicMaster = this.ctx.createGain();
      this.musicMaster.gain.setValueAtTime(this.musicEnabled ? 0.14 * this.musicVolume : 0, this.ctx.currentTime);
      this.musicMaster.connect(this.ctx.destination);
      this.sfxMaster = this.ctx.createGain();
      this.sfxMaster.gain.setValueAtTime(this.sfxEnabled ? this.sfxVolume : 0, this.ctx.currentTime);
      this.sfxMaster.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx
        .resume()
        .then(() => {
          this.syncMusicScheduler();
        })
        .catch(() => {});
    } else {
      this.syncMusicScheduler();
    }
  }

  private persistPrefs(): void {
    try {
      window.localStorage.setItem(SFX_STORAGE_KEY, String(this.sfxEnabled));
      window.localStorage.setItem(MUSIC_STORAGE_KEY, String(this.musicEnabled));
    } catch {
      // Ignore storage write failures
    }
  }

  setSfxEnabled(enabled: boolean): boolean {
    this.sfxEnabled = enabled;
    this.persistPrefs();
    if (this.ctx && this.sfxMaster) {
      const now = this.ctx.currentTime;
      this.sfxMaster.gain.cancelScheduledValues(now);
      this.sfxMaster.gain.setTargetAtTime(enabled ? this.sfxVolume : 0, now, 0.02);
    }
    return this.sfxEnabled;
  }

  setSfxVolume(pct: number): void {
    this.sfxVolume = Math.max(0, Math.min(1, pct / 100));
    if (this.ctx && this.sfxMaster) {
      const now = this.ctx.currentTime;
      this.sfxMaster.gain.cancelScheduledValues(now);
      this.sfxMaster.gain.setTargetAtTime(this.sfxEnabled ? this.sfxVolume : 0, now, 0.02);
    }
  }

  toggleSfx(): boolean {
    return this.setSfxEnabled(!this.sfxEnabled);
  }

  setMusicEnabled(enabled: boolean): boolean {
    this.musicEnabled = enabled;
    this.persistPrefs();
    if (this.ctx && this.musicMaster) {
      const now = this.ctx.currentTime;
      this.musicMaster.gain.cancelScheduledValues(now);
      this.musicMaster.gain.setTargetAtTime(enabled ? 0.14 * this.musicVolume : 0, now, 0.04);
    }
    this.syncMusicScheduler();
    return this.musicEnabled;
  }

  setMusicVolume(pct: number): void {
    this.musicVolume = Math.max(0, Math.min(1, pct / 100));
    if (this.ctx && this.musicMaster) {
      const now = this.ctx.currentTime;
      this.musicMaster.gain.cancelScheduledValues(now);
      this.musicMaster.gain.setTargetAtTime(this.musicEnabled ? 0.14 * this.musicVolume : 0, now, 0.04);
    }
  }

  toggleMusic(): boolean {
    return this.setMusicEnabled(!this.musicEnabled);
  }

  setMusicTrack(mode: SynthTrackMode): void {
    if (this.trackMode === mode) return;
    this.trackMode = mode;
    this.stepIndex = 0;
  }

  toggleMute(): boolean {
    const nextAudioOn = this.muted;
    this.sfxEnabled = nextAudioOn;
    this.setMusicEnabled(nextAudioOn);
    return this.muted;
  }

  private syncMusicScheduler(): void {
    if (!this.musicEnabled || !this.ctx || this.ctx.state !== 'running') {
      if (this.schedulerTimer !== null) {
        clearInterval(this.schedulerTimer);
        this.schedulerTimer = null;
      }
      return;
    }

    if (this.schedulerTimer === null) {
      this.nextStepTime = Math.max(this.nextStepTime, this.ctx.currentTime + 0.05);
      this.schedulerTimer = setInterval(() => this.scheduleSynthSteps(), 80);
    }
  }

  private scheduleSynthSteps(): void {
    if (!this.ctx || !this.musicMaster || !this.musicEnabled || this.ctx.state !== 'running') {
      return;
    }

    const lookAhead = 0.22;
    const stepDuration = this.trackMode === 'combat' ? 0.118 : 0.165; // ~127 BPM 16ths vs ~91 BPM 8ths

    // Reset if tab was backgrounded
    if (this.nextStepTime < this.ctx.currentTime - 0.5) {
      this.nextStepTime = this.ctx.currentTime + 0.04;
    }

    while (this.nextStepTime < this.ctx.currentTime + lookAhead) {
      this.playSynthStep(this.stepIndex, this.nextStepTime, stepDuration);
      this.nextStepTime += stepDuration;
      this.stepIndex = (this.stepIndex + 1) % 16;
    }
  }

  private playSynthStep(step: number, time: number, stepDur: number): void {
    if (!this.ctx || !this.musicMaster) return;

    if (this.trackMode === 'menu') {
      // Warm neon-arcade ambient synthwave pulse
      const idx = step % MENU_BASS_NOTES.length;
      if (step % 2 === 0) {
        const bassFreq = MENU_BASS_NOTES[Math.floor(step / 2) % MENU_BASS_NOTES.length];
        this.synthVoice('sawtooth', bassFreq, time, stepDur * 1.6, 0.22, 420);
      }
      const arpFreq = MENU_ARP_NOTES[idx];
      if (arpFreq > 0) {
        this.synthVoice('triangle', arpFreq, time, stepDur * 0.9, 0.095, 1900);
      }
      if (step % 4 === 0) {
        // Subtle soft pulse kick
        this.synthKick(time, 0.18);
      }
    } else {
      // Energetic arcade arena synth track
      const bassFreq = COMBAT_BASS_NOTES[step % COMBAT_BASS_NOTES.length];
      this.synthVoice('sawtooth', bassFreq, time, stepDur * 0.85, 0.24, 580);

      const leadFreq = COMBAT_LEAD_NOTES[step % COMBAT_LEAD_NOTES.length];
      if (leadFreq > 0) {
        this.synthVoice('square', leadFreq, time, stepDur * 0.78, 0.075, 2100);
      }

      if (step % 4 === 0) {
        this.synthKick(time, 0.24);
      } else if (step % 4 === 2) {
        this.synthHiHat(time, 0.055);
      }
    }
  }

  private synthVoice(
    type: OscillatorType,
    freq: number,
    startTime: number,
    duration: number,
    gainVal: number,
    filterCutoff: number
  ): void {
    if (!this.ctx || !this.musicMaster) return;
    const osc = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(filterCutoff, startTime);

    gain.gain.setValueAtTime(0.001, startTime);
    gain.gain.linearRampToValueAtTime(gainVal, startTime + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.musicMaster);

    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  }

  private synthKick(startTime: number, gainVal: number): void {
    if (!this.ctx || !this.musicMaster) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(115, startTime);
    osc.frequency.exponentialRampToValueAtTime(38, startTime + 0.09);

    gain.gain.setValueAtTime(gainVal, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.1);

    osc.connect(gain);
    gain.connect(this.musicMaster);
    osc.start(startTime);
    osc.stop(startTime + 0.11);
  }

  private synthHiHat(startTime: number, gainVal: number): void {
    if (!this.ctx || !this.noiseBuffer || !this.musicMaster) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.setValueAtTime(5500, startTime);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(gainVal, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.035);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.musicMaster);
    src.start(startTime);
    src.stop(startTime + 0.04);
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

  playUiConfirm(): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.tone('triangle', 520, 740, 0.045, 0.09, t);
  }

  playShot(weaponId: WeaponId, volume = 0.22): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    const jitter = 0.96 + Math.random() * 0.08;

    if (weaponId === 'assault_rifle') {
      // Punchy rifle transient: sharp supersonic crack + chest sub-punch + bolt cycle + brass clink
      this.tone('sine', 165 * jitter, 48, 0.065, volume * 0.72, t);
      this.tone('sawtooth', 420 * jitter, 120 * jitter, 0.05, volume * 0.45, t);
      this.noiseBurst(0.065, 2400, volume * 0.65, t, 'bandpass');
      this.noiseBurst(0.11, 950, volume * 0.32, t + 0.015, 'lowpass');
      this.tone('triangle', 2600 * jitter, 2200, 0.02, volume * 0.14, t + 0.19);
    } else if (weaponId === 'pistol') {
      // Tight crisp 9mm/tactical crack + slide snap + brass clink
      this.tone('sine', 210 * jitter, 62, 0.06, volume * 0.75, t);
      this.tone('triangle', 740 * jitter, 175, 0.075, volume * 0.65, t);
      this.noiseBurst(0.075, 3100, volume * 0.7, t, 'highpass');
      this.tone('triangle', 3100 * jitter, 2500, 0.018, volume * 0.12, t + 0.21);
    } else if (weaponId === 'shotgun') {
      // Deep 12-gauge chest boom + wide propellant roar + crisp pump rack clack
      this.tone('sine', 145 * jitter, 34, 0.19, volume * 1.05, t);
      this.tone('sawtooth', 220 * jitter, 46, 0.16, volume * 0.75, t);
      this.noiseBurst(0.22, 1100, volume * 1.05, t, 'lowpass');
      this.noiseBurst(0.1, 2600, volume * 0.45, t, 'bandpass');
      // Pump rack two-click
      this.noiseBurst(0.032, 2400, volume * 0.34, t + 0.16, 'bandpass');
      this.noiseBurst(0.03, 3000, volume * 0.32, t + 0.23, 'bandpass');
    } else if (weaponId === 'plasma_launcher') {
      // Resonant magnetic launch thump + ionized plasma arc + tail hum
      this.tone('sine', 180 * jitter, 42, 0.22, volume * 0.9, t);
      this.tone('sawtooth', 320 * jitter, 76, 0.22, volume * 0.65, t);
      this.tone('sine', 780 * jitter, 185, 0.2, volume * 0.48, t);
      this.noiseBurst(0.18, 950, volume * 0.48, t, 'bandpass');
    } else if (weaponId === 'sniper') {
      // Supersonic whip crack + deep barrel boom + metallic capacitor whine-down
      this.tone('sine', 190, 38, 0.22, volume * 0.95, t);
      this.tone('sawtooth', 1360 * jitter, 145, 0.22, volume * 0.75, t);
      this.tone('sine', 1950 * jitter, 410, 0.18, volume * 0.38, t);
      this.noiseBurst(0.19, 3200, volume * 0.85, t, 'highpass');
      this.noiseBurst(0.24, 900, volume * 0.45, t + 0.02, 'lowpass');
    }
  }

  playHit(shieldHit: boolean, shieldBreak: boolean, killed = false, crit = false): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;

    // Crisp transient hit-marker tick on every hit
    this.tone('triangle', crit ? 2600 : 1850, crit ? 1400 : 920, 0.024, crit ? 0.14 : 0.09, t);
    this.noiseBurst(0.022, crit ? 4600 : 3200, crit ? 0.11 : 0.065, t, 'highpass');

    if (crit) {
      // Unmistakable bright golden critical chime
      this.tone('sine', 1568, 2093, 0.085, 0.18, t);
      this.tone('triangle', 2349, 2637, 0.11, 0.11, t + 0.032);
    }

    if (killed) {
      this.tone('triangle', 680, 960, 0.06, 0.16, t);
      this.tone('sine', 960, 1320, 0.11, 0.17, t + 0.045);
      this.noiseBurst(0.055, 2600, 0.14, t, 'bandpass');
    }
    if (shieldBreak) {
      this.tone('sawtooth', 1180, 210, 0.19, 0.22, t);
      this.noiseBurst(0.16, 3600, 0.22, t, 'highpass');
    } else if (shieldHit) {
      this.tone('sine', 980, 560, 0.055, 0.13, t);
      this.noiseBurst(0.03, 3900, 0.065, t, 'highpass');
    } else if (!killed && !crit) {
      this.tone('sine', 165, 62, 0.045, 0.15, t);
      this.noiseBurst(0.04, 1700, 0.1, t, 'bandpass');
    }
  }

  playDeath(isBoss = false, volume = 0.2): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    if (isBoss) {
      this.tone('sine', 120, 26, 0.48, volume * 1.35, t);
      this.tone('sawtooth', 190, 36, 0.42, volume * 1.1, t);
      this.tone('square', 440, 88, 0.35, volume * 0.65, t + 0.04);
      this.noiseBurst(0.45, 820, volume * 1.15, t, 'lowpass');
    } else {
      this.tone('sine', 140, 42, 0.16, volume * 0.9, t);
      this.tone('sawtooth', 240, 58, 0.14, volume * 0.72, t);
      this.noiseBurst(0.14, 1400, volume * 0.72, t, 'bandpass');
    }
  }

  playMelee(hit: boolean): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.noiseBurst(0.095, 1100, 0.19, t, 'bandpass');
    if (hit) {
      this.tone('sine', 145, 42, 0.13, 0.28, t);
      this.tone('square', 180, 55, 0.1, 0.18, t);
    }
  }

  playExplosion(): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    // Deep shockwave sub-boom + mid blast roar + falling debris crackle
    this.tone('sine', 110, 24, 0.44, 0.42, t);
    this.tone('sawtooth', 150, 30, 0.34, 0.28, t);
    this.noiseBurst(0.42, 520, 0.38, t, 'lowpass');
    this.noiseBurst(0.18, 1800, 0.16, t + 0.06, 'bandpass');
  }

  playPickup(): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.tone('square', 520, 680, 0.07, 0.12, t);
    this.tone('square', 780, 1040, 0.08, 0.12, t + 0.06);
  }

  playFlagEvent(captured: boolean): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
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
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    if (isBoss) {
      this.tone('sawtooth', 180, 120, 0.22, 0.22, t);
      this.tone('sawtooth', 180, 120, 0.22, 0.22, t + 0.26);
    } else {
      this.tone('square', 330, 660, 0.14, 0.12, t);
    }
  }

  playKillstreak(tier: number): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    if (tier <= 1) {
      // Double Kill: crisp 2-note ascending synth chime
      this.tone('triangle', 523.25, 540, 0.09, 0.18, t);
      this.tone('sawtooth', 523.25, 530, 0.07, 0.07, t);
      this.tone('triangle', 783.99, 800, 0.18, 0.2, t + 0.085);
      this.tone('sawtooth', 783.99, 790, 0.16, 0.08, t + 0.085);
    } else if (tier === 2) {
      // Triple Kill: 3-note higher power arpeggio
      const notes = [587.33, 880.0, 1174.66];
      notes.forEach((freq, i) => {
        const start = t + i * 0.08;
        const dur = i === notes.length - 1 ? 0.24 : 0.09;
        this.tone('sawtooth', freq, freq * 1.02, dur, 0.1, start);
        this.tone('triangle', freq * 0.5, freq * 0.5, dur, 0.16, start);
      });
    } else {
      // Rampage: 4-note ascending neon fanfare with bass punch + shimmer
      const notes = [659.25, 987.77, 1318.51, 1661.22];
      this.tone('sine', 164.81, 110, 0.22, 0.24, t);
      notes.forEach((freq, i) => {
        const start = t + i * 0.072;
        const dur = i === notes.length - 1 ? 0.34 : 0.085;
        this.tone('sawtooth', freq, freq * 1.015, dur, 0.11, start);
        this.tone('square', freq * 0.5, freq * 0.5, dur, 0.08, start);
      });
      this.tone('triangle', 1975.53, 1975.53, 0.28, 0.1, t + 0.22);
    }
  }

  playDash(vol = 0.18): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.tone('sine', 240, 620, 0.11, vol * 0.9, t);
    this.tone('triangle', 480, 210, 0.13, vol * 0.65, t + 0.01);
    this.noiseBurst(0.11, 2200, vol * 0.95, t, 'bandpass');
  }

  playUpgradePick(): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, i) => {
      const start = t + i * 0.055;
      this.tone('triangle', freq, freq * 1.01, i === notes.length - 1 ? 0.22 : 0.09, 0.16, start);
      this.tone('sine', freq * 0.5, freq * 0.5, 0.1, 0.08, start);
    });
  }

  playBossEnrage(): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.tone('sawtooth', 95, 290, 0.42, 0.18, t);
    this.tone('square', 142, 430, 0.36, 0.09, t + 0.08);
    this.tone('sine', 70, 52, 0.55, 0.22, t + 0.05);
    this.noiseBurst(0.28, 900, 0.16, t + 0.12, 'bandpass');
  }

  playBossSlam(): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    this.tone('sine', 120, 32, 0.36, 0.32, t);
    this.tone('triangle', 220, 48, 0.24, 0.18, t);
    this.noiseBurst(0.26, 650, 0.22, t, 'lowpass');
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
    gain.connect(this.sfxMaster ?? this.ctx.destination);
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
    gain.connect(this.sfxMaster ?? this.ctx.destination);
    src.start(startTime);
    src.stop(startTime + duration + 0.01);
  }
}
