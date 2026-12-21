export type CrosshairStyle = 'crosshair' | 'dot' | 'ring' | 'tshape';

export type ActionKey = 'dash' | 'reload' | 'grenade' | 'melee' | 'swap' | 'interact';

export type KeyBindings = Record<ActionKey, string>;

export interface GameSettings {
  sfxVolume: number;       // 0..100
  musicVolume: number;     // 0..100
  screenShake: number;     // 0..150 (0 = Off)
  crosshairStyle: CrosshairStyle;
  crosshairColor: string;  // hex color
  keyBindings: KeyBindings;
}

export const SETTINGS_STORAGE_KEY = 'neon_arena_settings';

export const DEFAULT_KEY_BINDINGS: KeyBindings = {
  dash: 'ShiftLeft',
  reload: 'KeyR',
  grenade: 'KeyG',
  melee: 'KeyF',
  swap: 'KeyQ',
  interact: 'KeyE',
};

export const ACTION_LABELS: Array<{ key: ActionKey; label: string; hint: string }> = [
  { key: 'dash', label: 'Dash', hint: 'Burst dodge' },
  { key: 'reload', label: 'Reload', hint: 'Refill mag' },
  { key: 'grenade', label: 'Grenade', hint: 'Throw frag' },
  { key: 'melee', label: 'Melee', hint: 'Close strike' },
  { key: 'swap', label: 'Swap Weapon', hint: 'Toggle slot' },
  { key: 'interact', label: 'Interact', hint: 'Pick up gun' },
];

export const CROSSHAIR_PRESET_COLORS = [
  '#22d3ee',
  '#34d399',
  '#fbbf24',
  '#f472b6',
  '#f43f5e',
  '#e2e8f0',
];

export function createDefaultSettings(): GameSettings {
  return {
    sfxVolume: 100,
    musicVolume: 100,
    screenShake: 100,
    crosshairStyle: 'crosshair',
    crosshairColor: '#22d3ee',
    keyBindings: { ...DEFAULT_KEY_BINDINGS },
  };
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Number.isFinite(val) ? val : min));
}

function isValidHex(color: unknown): color is string {
  return typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color);
}

function isValidStyle(style: unknown): style is CrosshairStyle {
  return style === 'crosshair' || style === 'dot' || style === 'ring' || style === 'tshape';
}

export function loadSettings(): GameSettings {
  const base = createDefaultSettings();
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<GameSettings>;
    if (typeof parsed.sfxVolume === 'number') base.sfxVolume = Math.round(clamp(parsed.sfxVolume, 0, 100));
    if (typeof parsed.musicVolume === 'number') base.musicVolume = Math.round(clamp(parsed.musicVolume, 0, 100));
    if (typeof parsed.screenShake === 'number') base.screenShake = Math.round(clamp(parsed.screenShake, 0, 150));
    if (isValidStyle(parsed.crosshairStyle)) base.crosshairStyle = parsed.crosshairStyle;
    if (isValidHex(parsed.crosshairColor)) base.crosshairColor = parsed.crosshairColor;
    if (parsed.keyBindings && typeof parsed.keyBindings === 'object') {
      for (const action of Object.keys(DEFAULT_KEY_BINDINGS) as ActionKey[]) {
        const val = parsed.keyBindings[action];
        if (typeof val === 'string' && val.length > 0 && val.length <= 24) {
          base.keyBindings[action] = val;
        }
      }
    }
  } catch {
    // Ignore storage read / JSON parse errors
  }
  return base;
}

export function saveSettings(settings: GameSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage write errors
  }
}

export function formatKeyCode(code: string): string {
  if (code === 'ShiftLeft' || code === 'ShiftRight') return 'SHIFT';
  if (code === 'ControlLeft' || code === 'ControlRight') return 'CTRL';
  if (code === 'AltLeft' || code === 'AltRight') return 'ALT';
  if (code === 'Space') return 'SPACE';
  if (code.startsWith('Key')) return code.slice(3).toUpperCase();
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Arrow')) return code.slice(5).toUpperCase();
  return code.toUpperCase();
}

export function matchesBinding(code: string, bound: string): boolean {
  if (code === bound) return true;
  if ((bound === 'ShiftLeft' || bound === 'ShiftRight') && (code === 'ShiftLeft' || code === 'ShiftRight')) {
    return true;
  }
  if ((bound === 'ControlLeft' || bound === 'ControlRight') && (code === 'ControlLeft' || code === 'ControlRight')) {
    return true;
  }
  if ((bound === 'AltLeft' || bound === 'AltRight') && (code === 'AltLeft' || code === 'AltRight')) {
    return true;
  }
  return false;
}
