// input.js — keyboard + mouse for SKYHOOK.
// Keys are read as a live state object; the game polls it every frame.
// Mouse: moving the mouse steers (pointer position offsets pitch/roll).
export class Input {
  constructor(canvas) {
    this.keys = new Set();
    this.mouse = { x: 0, y: 0, active: false };
    this._pressed = new Set();
    window.addEventListener('keydown', (e) => {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '].includes(e.key)) {
        e.preventDefault();
      }
      if (!e.repeat) this._pressed.add(e.code);
      this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
    canvas.addEventListener('mousemove', (e) => {
      const r = canvas.getBoundingClientRect();
      this.mouse.x = (e.clientX - r.left) / r.width - 0.5;
      this.mouse.y = (e.clientY - r.top) / r.height - 0.5;
      this.mouse.active = true;
    });
    canvas.addEventListener('mouseleave', () => { this.mouse.active = false; });
  }

  // Edge-triggered: true once per physical press.
  pressed(code) {
    if (this._pressed.has(code)) {
      this._pressed.delete(code);
      return true;
    }
    return false;
  }

  down(code) {
    return this.keys.has(code);
  }

  // Continuous flight controls, -1..1.
  readFlight() {
    let pitch = 0;
    let roll = 0;
    if (this.down('KeyW') || this.down('ArrowUp')) pitch += 1;
    if (this.down('KeyS') || this.down('ArrowDown')) pitch -= 1;
    if (this.down('KeyD') || this.down('ArrowRight')) roll += 1;
    if (this.down('KeyA') || this.down('ArrowLeft')) roll -= 1;
    // Mouse steering blends in gently when the mouse has moved recently.
    if (this.mouse.active) {
      roll += this.mouse.x * 1.4;
      pitch += -this.mouse.y * 1.1;
    }
    return {
      pitch: Math.max(-1, Math.min(1, pitch)),
      roll: Math.max(-1, Math.min(1, roll)),
      throttleUp: this.down('ShiftLeft') || this.down('ShiftRight') || this.down('Equal'),
      throttleDown: this.down('ControlLeft') || this.down('ControlRight') || this.down('Minus'),
      boost: this.down('Space'),
      gear: this.pressed('KeyG'),
      flaps: this.pressed('KeyF'),
    };
  }
}
