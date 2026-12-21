import { CANVAS_HEIGHT, CANVAS_WIDTH } from '../shared/types.ts';
import type { InputFrame } from '../shared/types.ts';
import { DEFAULT_KEY_BINDINGS, matchesBinding } from './settings.ts';
import type { KeyBindings } from './settings.ts';

/**
 * Handles Keyboard + Mouse aim/fire AND Mobile Twin-Stick Touch Controls.
 * Edge-triggered actions (swap, grenade, melee, interact) are latched until sampled
 * by the fixed-timestep loop so rapid taps are never missed between ticks.
 */
export class InputController {
  private keys = new Set<string>();
  private mouseFire = false;
  private mouseMelee = false;
  mouseCanvasX = CANVAS_WIDTH / 2 + 40;
  mouseCanvasY = CANVAS_HEIGHT / 2;
  aimAngle = 0;
  scoreboardHeld = false;

  // Latched one-shot actions
  private latchedSwap = false;
  private latchedGrenade = false;
  private latchedMelee = false;
  private latchedInteract = false;
  private latchedReload = false;
  private latchedDash = false;

  // Touch twin-stick state
  isTouchDevice = false;
  private moveTouchId: number | null = null;
  private moveOrigin = { x: 0, y: 0 };
  moveStickVec = { x: 0, y: 0 };

  private aimTouchId: number | null = null;
  private aimOrigin = { x: 0, y: 0 };
  aimStickVec = { x: 0, y: 0 };
  private touchAutoFire = false;

  private touchButtons = {
    reload: false,
    swap: false,
    grenade: false,
    melee: false,
    interact: false,
    dash: false,
  };

  private seq = 0;
  private canvas: HTMLCanvasElement;
  private onUnlockAudio: () => void;
  private onTouchDetected: () => void;
  private onPauseToggle?: () => void;
  private keyBindings: KeyBindings = { ...DEFAULT_KEY_BINDINGS };
  private captureSuspended = false;

  setKeyBindings(bindings: KeyBindings): void {
    this.keyBindings = { ...bindings };
  }

  setCaptureSuspended(suspended: boolean): void {
    this.captureSuspended = suspended;
    if (suspended) this.resetAll();
  }

  private keyDownHandler = (e: KeyboardEvent) => this.onKeyDown(e);
  private keyUpHandler = (e: KeyboardEvent) => this.onKeyUp(e);
  private mouseMoveHandler = (e: MouseEvent) => this.onMouseMove(e);
  private mouseDownHandler = (e: MouseEvent) => this.onMouseDown(e);
  private mouseUpHandler = (e: MouseEvent) => this.onMouseUp(e);
  private wheelHandler = (e: WheelEvent) => this.onWheel(e);
  private blurHandler = () => this.resetAll();

  constructor(
    canvas: HTMLCanvasElement,
    onUnlockAudio: () => void,
    onTouchDetected: () => void,
    onPauseToggle?: () => void
  ) {
    this.canvas = canvas;
    this.onUnlockAudio = onUnlockAudio;
    this.onTouchDetected = onTouchDetected;
    this.onPauseToggle = onPauseToggle;

    this.isTouchDevice =
      'ontouchstart' in window || navigator.maxTouchPoints > 0;

    window.addEventListener('keydown', this.keyDownHandler);
    window.addEventListener('keyup', this.keyUpHandler);
    window.addEventListener('mousemove', this.mouseMoveHandler);
    canvas.addEventListener('mousedown', this.mouseDownHandler);
    window.addEventListener('mouseup', this.mouseUpHandler);
    canvas.addEventListener('wheel', this.wheelHandler, { passive: true });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('blur', this.blurHandler);
  }

  destroy(): void {
    window.removeEventListener('keydown', this.keyDownHandler);
    window.removeEventListener('keyup', this.keyUpHandler);
    window.removeEventListener('mousemove', this.mouseMoveHandler);
    this.canvas.removeEventListener('mousedown', this.mouseDownHandler);
    window.removeEventListener('mouseup', this.mouseUpHandler);
    this.canvas.removeEventListener('wheel', this.wheelHandler);
    window.removeEventListener('blur', this.blurHandler);
  }

  private isTypingInInput(e: KeyboardEvent): boolean {
    const tag = (e.target as HTMLElement | null)?.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (this.captureSuspended || this.isTypingInInput(e)) return;
    this.onUnlockAudio();
    const code = e.code;

    if (code === 'Escape') {
      e.preventDefault();
      if (!this.keys.has(code)) {
        this.onPauseToggle?.();
      }
      this.keys.add(code);
      return;
    }

    if (code === 'Tab') {
      e.preventDefault();
      this.scoreboardHeld = true;
      return;
    }

    if (!this.keys.has(code)) {
      const kb = this.keyBindings;
      if (matchesBinding(code, kb.swap) || code === 'Digit1' || code === 'Digit2') this.latchedSwap = true;
      if (matchesBinding(code, kb.grenade)) this.latchedGrenade = true;
      if (matchesBinding(code, kb.melee) || code === 'KeyV') this.latchedMelee = true;
      if (matchesBinding(code, kb.interact)) this.latchedInteract = true;
      if (matchesBinding(code, kb.reload)) this.latchedReload = true;
      if (matchesBinding(code, kb.dash)) {
        e.preventDefault();
        this.latchedDash = true;
      }
    }

    this.keys.add(code);
  }

  private onKeyUp(e: KeyboardEvent): void {
    if (e.code === 'Tab') {
      this.scoreboardHeld = false;
      return;
    }
    this.keys.delete(e.code);
  }

  private onMouseMove(e: MouseEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this.mouseCanvasX = ((e.clientX - rect.left) / rect.width) * CANVAS_WIDTH;
    this.mouseCanvasY = ((e.clientY - rect.top) / rect.height) * CANVAS_HEIGHT;
  }

  private onMouseDown(e: MouseEvent): void {
    this.onUnlockAudio();
    if (e.button === 0) this.mouseFire = true;
    if (e.button === 2) {
      this.mouseMelee = true;
      this.latchedMelee = true;
    }
  }

  private onMouseUp(e: MouseEvent): void {
    if (e.button === 0) this.mouseFire = false;
    if (e.button === 2) this.mouseMelee = false;
  }

  private onWheel(e: WheelEvent): void {
    if (Math.abs(e.deltaY) > 4) {
      this.latchedSwap = true;
    }
  }

  /** Binds twin-stick and action touch zones cleanly. */
  bindTouchZones(
    leftZone: HTMLElement,
    rightZone: HTMLElement,
    buttons: {
      swap: HTMLElement;
      reload: HTMLElement;
      grenade: HTMLElement;
      melee: HTMLElement;
      interact: HTMLElement;
      dash: HTMLElement;
    }
  ): void {
    const maxR = 44;
    const leftKnob = leftZone.firstElementChild as HTMLElement | null;
    const rightKnob = rightZone.firstElementChild as HTMLElement | null;

    const setKnob = (knob: HTMLElement | null, vec: { x: number; y: number }) => {
      if (!knob) return;
      knob.style.transform = `translate3d(${(vec.x * 26).toFixed(1)}px, ${(vec.y * 26).toFixed(1)}px, 0)`;
    };

    leftZone.addEventListener(
      'touchstart',
      (e) => {
        e.preventDefault();
        this.onUnlockAudio();
        if (!this.isTouchDevice) {
          this.isTouchDevice = true;
          this.onTouchDetected();
        }
        const t = e.changedTouches[0];
        if (this.moveTouchId === null && t) {
          this.moveTouchId = t.identifier;
          const rect = leftZone.getBoundingClientRect();
          this.moveOrigin = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          this.updateStick(t.clientX, t.clientY, this.moveOrigin, maxR, this.moveStickVec);
          setKnob(leftKnob, this.moveStickVec);
        }
      },
      { passive: false }
    );

    leftZone.addEventListener(
      'touchmove',
      (e) => {
        e.preventDefault();
        for (let i = 0; i < e.changedTouches.length; i++) {
          const t = e.changedTouches[i];
          if (t.identifier === this.moveTouchId) {
            this.updateStick(t.clientX, t.clientY, this.moveOrigin, maxR, this.moveStickVec);
            setKnob(leftKnob, this.moveStickVec);
          }
        }
      },
      { passive: false }
    );

    const endMove = (e: TouchEvent) => {
      for (let i = 0; i < e.changedTouches.length; i++) {
        if (e.changedTouches[i].identifier === this.moveTouchId) {
          this.moveTouchId = null;
          this.moveStickVec.x = 0;
          this.moveStickVec.y = 0;
          setKnob(leftKnob, this.moveStickVec);
        }
      }
    };
    leftZone.addEventListener('touchend', endMove);
    leftZone.addEventListener('touchcancel', endMove);

    rightZone.addEventListener(
      'touchstart',
      (e) => {
        e.preventDefault();
        this.onUnlockAudio();
        if (!this.isTouchDevice) {
          this.isTouchDevice = true;
          this.onTouchDetected();
        }
        const t = e.changedTouches[0];
        if (this.aimTouchId === null && t) {
          this.aimTouchId = t.identifier;
          const rect = rightZone.getBoundingClientRect();
          this.aimOrigin = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          this.updateStick(t.clientX, t.clientY, this.aimOrigin, maxR, this.aimStickVec);
          setKnob(rightKnob, this.aimStickVec);
        }
      },
      { passive: false }
    );

    rightZone.addEventListener(
      'touchmove',
      (e) => {
        e.preventDefault();
        for (let i = 0; i < e.changedTouches.length; i++) {
          const t = e.changedTouches[i];
          if (t.identifier === this.aimTouchId) {
            this.updateStick(t.clientX, t.clientY, this.aimOrigin, maxR, this.aimStickVec);
            setKnob(rightKnob, this.aimStickVec);
            const mag = Math.hypot(this.aimStickVec.x, this.aimStickVec.y);
            if (mag > 0.2) {
              this.aimAngle = Math.atan2(this.aimStickVec.y, this.aimStickVec.x);
            }
            this.touchAutoFire = mag > 0.38;
          }
        }
      },
      { passive: false }
    );

    const endAim = (e: TouchEvent) => {
      for (let i = 0; i < e.changedTouches.length; i++) {
        if (e.changedTouches[i].identifier === this.aimTouchId) {
          this.aimTouchId = null;
          this.aimStickVec.x = 0;
          this.aimStickVec.y = 0;
          this.touchAutoFire = false;
          setKnob(rightKnob, this.aimStickVec);
        }
      }
    };
    rightZone.addEventListener('touchend', endAim);
    rightZone.addEventListener('touchcancel', endAim);

    const bindBtn = (el: HTMLElement, onPress: () => void) => {
      el.addEventListener(
        'touchstart',
        (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.onUnlockAudio();
          onPress();
        },
        { passive: false }
      );
    };

    bindBtn(buttons.swap, () => {
      this.latchedSwap = true;
      this.touchButtons.swap = true;
    });
    bindBtn(buttons.reload, () => {
      this.latchedReload = true;
      this.touchButtons.reload = true;
    });
    bindBtn(buttons.grenade, () => {
      this.latchedGrenade = true;
      this.touchButtons.grenade = true;
    });
    bindBtn(buttons.melee, () => {
      this.latchedMelee = true;
      this.touchButtons.melee = true;
    });
    bindBtn(buttons.interact, () => {
      this.latchedInteract = true;
      this.touchButtons.interact = true;
    });
    bindBtn(buttons.dash, () => {
      this.latchedDash = true;
      this.touchButtons.dash = true;
    });
  }

  private updateStick(
    tx: number,
    ty: number,
    origin: { x: number; y: number },
    maxR: number,
    out: { x: number; y: number }
  ): void {
    const dx = tx - origin.x;
    const dy = ty - origin.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 4) {
      out.x = 0;
      out.y = 0;
      return;
    }
    const clamped = Math.min(dist, maxR) / maxR;
    out.x = (dx / dist) * clamped;
    out.y = (dy / dist) * clamped;
  }

  updateAimFromCamera(playerScreenX: number, playerScreenY: number): void {
    if (this.aimTouchId !== null) return;
    if (this.isTouchDevice && this.moveTouchId !== null && !this.mouseFire) return;
    this.aimAngle = Math.atan2(
      this.mouseCanvasY - playerScreenY,
      this.mouseCanvasX - playerScreenX
    );
  }

  sampleFrame(tick: number): InputFrame {
    this.seq += 1;
    let mx = this.moveStickVec.x;
    let my = this.moveStickVec.y;

    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) mx -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) mx += 1;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) my -= 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) my += 1;

    const len = Math.hypot(mx, my);
    if (len > 1) {
      mx /= len;
      my /= len;
    }

    const frame: InputFrame = {
      seq: this.seq,
      tick,
      moveX: mx,
      moveY: my,
      aimAngle: this.aimAngle,
      fire: this.mouseFire || this.touchAutoFire,
      reload: this.keys.has('KeyR') || this.latchedReload,
      swap: this.latchedSwap,
      grenade: this.latchedGrenade,
      melee: this.mouseMelee || this.latchedMelee,
      interact: this.latchedInteract,
      dash: this.latchedDash,
    };

    this.latchedSwap = false;
    this.latchedGrenade = false;
    this.latchedMelee = false;
    this.latchedInteract = false;
    this.latchedReload = false;
    this.latchedDash = false;

    return frame;
  }

  sampleIdleFrame(tick: number): InputFrame {
    this.seq += 1;
    this.latchedSwap = false;
    this.latchedGrenade = false;
    this.latchedMelee = false;
    this.latchedInteract = false;
    this.latchedReload = false;
    this.latchedDash = false;
    return {
      seq: this.seq,
      tick,
      moveX: 0,
      moveY: 0,
      aimAngle: this.aimAngle,
      fire: false,
      reload: false,
      swap: false,
      grenade: false,
      melee: false,
      interact: false,
      dash: false,
    };
  }

  resetAll(): void {
    this.keys.clear();
    this.mouseFire = false;
    this.mouseMelee = false;
    this.scoreboardHeld = false;
    this.moveTouchId = null;
    this.aimTouchId = null;
    this.moveStickVec = { x: 0, y: 0 };
    this.aimStickVec = { x: 0, y: 0 };
    this.touchAutoFire = false;
  }
}
