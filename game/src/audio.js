// audio.js — synthesised WebAudio for SKYHOOK. No audio files, no
// network: engine drone, wind, ring chime, alarms and touchdown thud are
// all built from oscillators and filtered noise. Everything is wrapped
// so a missing or blocked AudioContext can never stop the game.
export class SoundEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.engineOsc = null;
    this.engineOsc2 = null;
    this.engineGain = null;
    this.windGain = null;
    this.muted = false;
    this._started = false;
  }

  // Call from any user gesture (or the first keydown). Safe to call twice.
  ensure() {
    if (this._started) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : 0.5;
      this.master.connect(this.ctx.destination);
      // Engine: two detuned saws through a lowpass.
      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 420;
      this.engineGain = this.ctx.createGain();
      this.engineGain.gain.value = 0;
      this.engineOsc = this.ctx.createOscillator();
      this.engineOsc.type = 'sawtooth';
      this.engineOsc.frequency.value = 62;
      this.engineOsc2 = this.ctx.createOscillator();
      this.engineOsc2.type = 'sawtooth';
      this.engineOsc2.frequency.value = 93;
      this.engineOsc.connect(lp);
      this.engineOsc2.connect(lp);
      lp.connect(this.engineGain);
      this.engineGain.connect(this.master);
      this.engineOsc.start();
      this.engineOsc2.start();
      // Wind: looped noise buffer through a bandpass.
      const len = this.ctx.sampleRate * 2;
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      const noise = this.ctx.createBufferSource();
      noise.buffer = buf;
      noise.loop = true;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 700;
      bp.Q.value = 0.6;
      this.windGain = this.ctx.createGain();
      this.windGain.gain.value = 0;
      noise.connect(bp);
      bp.connect(this.windGain);
      this.windGain.connect(this.master);
      noise.start();
      this._started = true;
    } catch (err) {
      this.ctx = null;
    }
  }

  setMuted(m) {
    this.muted = m;
    try {
      if (this.master) this.master.gain.value = m ? 0 : 0.5;
    } catch (err) { /* audio is optional */ }
  }

  // Called every frame while flying: throttle 0..1, speed m/s, boosting.
  update(throttle, speed, boosting) {
    if (!this.ctx || !this._started) return;
    try {
      const t = this.ctx.currentTime;
      const rpm = 52 + throttle * 88 + (boosting ? 26 : 0);
      this.engineOsc.frequency.setTargetAtTime(rpm, t, 0.08);
      this.engineOsc2.frequency.setTargetAtTime(rpm * 1.5 + 2, t, 0.08);
      this.engineGain.gain.setTargetAtTime(0.05 + throttle * 0.075, t, 0.1);
      this.windGain.gain.setTargetAtTime(Math.min(0.16, speed * 0.0016), t, 0.15);
    } catch (err) { /* audio is optional */ }
  }

  _tone(freq, dur, type, vol, when) {
    if (!this.ctx || !this._started) return;
    try {
      const t0 = this.ctx.currentTime + (when || 0);
      const o = this.ctx.createOscillator();
      o.type = type || 'sine';
      o.frequency.value = freq;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(vol || 0.2, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g);
      g.connect(this.master);
      o.start(t0);
      o.stop(t0 + dur + 0.05);
    } catch (err) { /* audio is optional */ }
  }

  ring() {
    this._tone(880, 0.35, 'sine', 0.22);
    this._tone(1318, 0.4, 'sine', 0.18, 0.07);
  }

  alarm() {
    this._tone(520, 0.16, 'square', 0.1);
    this._tone(520, 0.16, 'square', 0.1, 0.22);
  }

  thud() {
    if (!this.ctx || !this._started) return;
    try {
      const t0 = this.ctx.currentTime;
      const o = this.ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(90, t0);
      o.frequency.exponentialRampToValueAtTime(38, t0 + 0.25);
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.5, t0);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.35);
      o.connect(g);
      g.connect(this.master);
      o.start(t0);
      o.stop(t0 + 0.4);
    } catch (err) { /* audio is optional */ }
  }

  crash() {
    if (!this.ctx || !this._started) return;
    try {
      const t0 = this.ctx.currentTime;
      const len = this.ctx.sampleRate * 0.5;
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      const g = this.ctx.createGain();
      g.gain.value = 0.5;
      src.connect(g);
      g.connect(this.master);
      src.start(t0);
    } catch (err) { /* audio is optional */ }
  }
}
