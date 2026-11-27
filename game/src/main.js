// main.js — SKYHOOK game loop and state machine.
// Phases: menu → countdown → flying ⇄ paused → crashed / finished.
// Fully self-contained: no network, no files loaded at run time, every
// texture and sound drawn or synthesised in code. Fonts are the system
// stack — nothing external is ever fetched.
import { MISSIONS, CARRIER, BEACON_PAD, heightAt, canyonX } from './world.js';
import { createPlane, stepPlane, ringPassed, MIN_SPEED } from './physics.js';
import { Input } from './input.js';
import { SoundEngine } from './audio.js';
import { Renderer, VW, VH } from './render.js';
import { clamp, wrapAngle } from './random.js';

const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const renderer = new Renderer(canvas);
const input = new Input(canvas);
const sound = new SoundEngine();

const bestStore = {
  load() {
    try {
      const raw = window.localStorage.getItem('skyhook-best-v3');
      if (!raw) return [0, 0, 0];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [0, 0, 0];
    } catch (err) {
      return [0, 0, 0];
    }
  },
  save(v) {
    try {
      window.localStorage.setItem('skyhook-best-v3', JSON.stringify(v));
    } catch (err) { /* memory-only fallback */ }
  },
};

const params = new URLSearchParams(window.location.search);
const AUTOPILOT = params.get('autopilot') === '1';
const SHOT = params.get('shot');
const SHOT_MISSION = parseInt(params.get('mission') || '0', 10) || 0;

const S = {
  phase: 'menu',
  mission: MISSIONS[0],
  missionIndex: 0,
  plane: null,
  rings: [],
  ringsHit: [],
  nextRing: 0,
  ringsTotal: 0,
  score: 0,
  streak: 0,
  timeLeft: 0,
  countdown: 0,
  countShown: 0,
  menuSel: 0,
  best: bestStore.load(),
  muted: false,
  banner: null,
  reason: null,
  finishStats: null,
  now: 0,
  elapsed: 0,
  groundBelow: null,
  nextTarget: null,
  objective: '',
  storm: null,
  demoZ: 200,
  shotReady: false,
  shotFrames: 0,
  autopilot: AUTOPILOT,
  flash: 0,
  landBonus: 0,
  missLog: [],
};

function setBanner(text, sub, seconds) {
  S.banner = { text, sub: sub || '', until: S.now + (seconds || 1.8) * 1000 };
}

function startMission(index) {
  const m = MISSIONS[index];
  S.missionIndex = index;
  S.mission = m;
  S.plane = createPlane(m);
  S.rings = m.rings.map((r) => ({ ...r }));
  S.ringsHit = S.rings.map(() => false);
  S.nextRing = 0;
  S.ringsTotal = S.rings.length;
  S.score = 0;
  S.streak = 0;
  S.timeLeft = m.time;
  S.countdown = 3.2;
  S.countShown = 4;
  S.reason = null;
  S.finishStats = null;
  S.elapsed = 0;
  S.flash = 0;
  S.landBonus = 0;
  S.objective = m.kind === 'rings'
    ? `Thread ${S.ringsTotal} rings — next ring glows cyan`
    : m.kind === 'carrier'
      ? 'Land on the carrier deck — touch down soft, slow and centred'
      : 'Land on the beacon pad — watch the gusts';
  setBanner(m.name, m.brief, 2.6);
  S.phase = 'countdown';
}

function finishMission(success, reason) {
  const p = S.plane;
  let bonus = 0;
  if (success) {
    bonus = Math.round(S.timeLeft) * 5;
    S.score += bonus;
    if (p.landed) S.score += p.landScore;
  }
  if (S.score > S.best[S.missionIndex]) {
    S.best[S.missionIndex] = S.score;
    bestStore.save(S.best);
  }
  S.finishStats = {
    success,
    reason,
    score: S.score,
    rings: S.ringsHit.filter(Boolean).length,
    ringsTotal: S.ringsTotal,
    timeLeft: Math.max(0, S.timeLeft),
    timeBonus: bonus,
    landScore: p.landed ? p.landScore : 0,
    best: S.best[S.missionIndex],
  };
  S.phase = 'finished';
}

function crashMission(reason) {
  S.reason = reason;
  sound.crash();
  S.flash = 1;
  S.phase = 'crashed';
}

// --- Autopilot (used by playtests and shot modes) -------------------------
function autopilotControls() {
  const p = S.plane;
  const m = S.mission;
  let tx;
  let ty;
  let tz;
  let targetSpeed = 62;
  let vsWant = null; // when set, overrides the velocity-vector pitch below
  if (m.kind === 'rings' || (m.kind === 'pad' && S.nextRing < S.ringsTotal)) {
    const r = S.rings[S.nextRing];
    tx = r.x; ty = r.y; tz = r.z;
    targetSpeed = 58;
  } else if (m.kind === 'carrier') {
    tx = CARRIER.x; tz = CARRIER.z;
    const dist = Math.hypot(tx - p.x, tz - p.z);
    // Gentle 5.5% glideslope from the start — never dive for the deck —
    // and aim AT the deck in the last 120 m so the touchdown check fires.
    ty = CARRIER.deckY + Math.max(0.5, dist * 0.055);
    if (dist < 120) ty = CARRIER.deckY + 0.5;
    targetSpeed = dist > 500 ? 62 : dist > 140 ? 55 : 46;
    if (dist < 700 && !p.gearDown) { p.gearDown = true; p.flaps = true; }
    // Follow the slope: descend along it, plus a correction for the offset.
    if (dist < 150) vsWant = clamp((ty - p.y) * 0.6, -8, 8);
    else vsWant = clamp(-0.055 * p.speed + (ty - p.y) * 0.5, -20, 20);
  } else {
    // pad final approach
    tx = BEACON_PAD.x; tz = BEACON_PAD.z;
    const dist = Math.hypot(tx - p.x, tz - p.z);
    ty = BEACON_PAD.y + Math.max(0.5, dist * 0.09);
    if (dist < 120) ty = BEACON_PAD.y + 0.5;
    // Climb first, land second: if we are still far below the pad's
    // height, climb over the clear air west of the peak instead of
    // ploughing straight into its flank.
    if (p.y < BEACON_PAD.y - 40 && dist > 200) {
      tx = BEACON_PAD.x - 420;
      tz = BEACON_PAD.z - 120;
      ty = BEACON_PAD.y + 45;
      targetSpeed = 55;
    }
    // Never fly into the peak's flank: stay above the terrain halfway to
    // the pad, plus a margin, until the final descent.
    if (dist > 150) {
      const midH = heightAt((p.x + BEACON_PAD.x) / 2, (p.z + BEACON_PAD.z) / 2);
      ty = Math.max(ty, midH + 55);
    }
    targetSpeed = dist > 300 ? 58 : 42;
    if (dist < 500 && !p.gearDown) { p.gearDown = true; p.flaps = true; }
    if (dist < 150) vsWant = clamp((ty - p.y) * 0.6, -8, 8);
    else vsWant = clamp(-0.09 * p.speed + (ty - p.y) * 0.5, -20, 20);
  }
  const dx = tx - p.x;
  const dz = tz - p.z;
  const dist = Math.hypot(dx, dz);
  const wantHeading = Math.atan2(dx, dz);
  const hErr = wrapAngle(wantHeading - p.heading);
  // PD roll control: bank toward the target, damped by current bank so
  // the heading doesn't overshoot and weave.
  const rollIn = clamp(hErr * 1.2 - p.roll * 0.5, -1, 1);
  const dy = ty - p.y;
  // Point the velocity vector at the target: vertical speed needed to
  // arrive at the target's altitude exactly when we get there.
  // (Landing legs override vsWant with a glideslope follower above.)
  if (vsWant === null) {
    const ttg = Math.max(0.5, dist / Math.max(20, p.speed));
    vsWant = clamp(dy / ttg, -30, 30);
  }
  const wantPitch = clamp(Math.asin(clamp(vsWant / Math.max(20, p.speed), -0.5, 0.5)), -0.35, 0.45);
  let pitchIn = clamp((wantPitch - p.pitch) * 3.2, -1, 1);
  // Terrain ahead: if the ground 300 m in front is above us, climb now.
  const aheadX = p.x + Math.sin(p.heading) * 300;
  const aheadZ = p.z + Math.cos(p.heading) * 300;
  const aheadH = heightAt(aheadX, aheadZ);
  const landingDist = m.kind === 'carrier'
    ? Math.hypot(CARRIER.x - p.x, CARRIER.z - p.z)
    : m.kind === 'pad'
      ? Math.hypot(BEACON_PAD.x - p.x, BEACON_PAD.z - p.z)
      : 1e9;
  const ringClose = S.nextRing < S.ringsTotal
    && Math.hypot(S.rings[S.nextRing].x - p.x, S.rings[S.nextRing].z - p.z) < 250;
  if (!ringClose && landingDist > 260 && aheadH > p.y - 5) {
    pitchIn = Math.max(pitchIn, 0.9);
  }
  // Last resort: never fly into the dirt directly below.
  if (!ringClose && landingDist > 260 && S.groundBelow !== null && S.groundBelow < 22) {
    pitchIn = Math.max(pitchIn, 0.85);
  }
  const boost = m.kind !== 'carrier' && dist > 350 && Math.abs(hErr) < 0.1 && p.boost > 30;
  // On final approach keep some power on (cutting throttle to zero sinks
  // the plane into a hard touchdown); wider speed deadband there too.
  const finalApproach = (m.kind === 'carrier' || m.kind === 'pad') && dist < 250;
  return {
    pitch: pitchIn,
    roll: rollIn,
    throttleUp: p.speed < targetSpeed || (finalApproach && p.throttle < 0.3),
    throttleDown: p.speed > targetSpeed + (finalApproach ? 10 : 6),
    boost,
    gear: false,
    flaps: false,
    dt: 0,
  };
}

// --- Storm gusts -----------------------------------------------------------
function stormAt(t) {
  // Slowly varying gusts, strongest sideways.
  return {
    gx: Math.sin(t * 0.45) * 5 + Math.sin(t * 1.13 + 2) * 3,
    gy: Math.sin(t * 0.8 + 1) * 2.4,
  };
}

// --- Update ----------------------------------------------------------------
function update(dt) {
  S.now += dt * 1000;
  const p = S.plane;
  if (S.phase === 'menu') {
    // Demo camera drifting down the canyon behind the menu.
    S.demoZ += dt * 42;
    if (S.demoZ > 1900) S.demoZ = 160;
    const demo = {
      x: canyonX(S.demoZ), z: S.demoZ, y: 120,
      heading: 0, pitch: -0.04, roll: 0, speed: 42, throttle: 0.6,
      boost: 100, gearDown: false, flaps: false,
    };
    S.plane = demo;
    S.mission = MISSIONS[0];
    S.groundBelow = demo.y - heightAt(demo.x, demo.z);
    S.nextTarget = null;
    S.objective = '';
    return;
  }
  if (S.phase === 'countdown') {
    S.countdown -= dt;
    const n = Math.ceil(S.countdown);
    if (n !== S.countShown && n > 0) {
      S.countShown = n;
    }
    if (S.countdown <= 0) {
      S.phase = 'flying';
      setBanner('GO!', '', 0.9);
    }
    return;
  }
  if (S.phase !== 'flying') return;
  S.elapsed += dt;
  S.timeLeft -= dt;
  if (S.timeLeft <= 0) {
    S.timeLeft = 0;
    finishMission(false, 'OUT OF TIME');
    return;
  }
  // Storm gusts on the rescue mission.
  S.storm = S.mission.id === 'storm' ? stormAt(S.elapsed) : null;

  const raw = S.autopilot ? autopilotControls() : input.readFlight();
  const ctrl = { ...raw, dt };
  if (raw.gear) p.gearDown = !p.gearDown;
  if (raw.flaps) p.flaps = !p.flaps;
  stepPlane(p, ctrl, S.mission, S.storm);
  sound.update(p.throttle, p.speed, ctrl.boost && p.boost > 0);

  S.groundBelow = p.y - heightAt(p.x, p.z);

  // Rings: pass through one to score it; fly past one and it counts as
  // missed (no suicidal turn-back in a canyon).
  if (S.nextRing < S.ringsTotal) {
    const r = S.rings[S.nextRing];
    const rdx = r.x - p.x;
    const rdy = r.y - p.y;
    const rdz = r.z - p.z;
    const rDist = Math.sqrt(rdx * rdx + rdy * rdy + rdz * rdz);
    const fx = Math.sin(p.heading);
    const fz = Math.cos(p.heading);
    const toward = (rdx * fx + rdz * fz) / Math.max(1, Math.hypot(rdx, rdz));
    if (rDist > 70 && toward < -0.25) {
      S.nextRing++;
      S.streak = 0;
      S.missLog.push({
        ring: S.nextRing - 1, dx: Math.round(rdx), dy: Math.round(rdy), dz: Math.round(rdz),
        dist: Math.round(rDist), speed: Math.round(p.speed),
      });
      setBanner('RING MISSED', '', 1.0);
      if (S.nextRing >= S.ringsTotal) {
        if (S.mission.kind === 'rings') {
          finishMission(false, 'MISSED RINGS');
          return;
        }
        S.objective = 'Bonus rings done — now land on the beacon pad';
      }
    } else if (ringPassed(p, r)) {
      S.ringsHit[S.nextRing] = true;
      S.nextRing++;
      S.streak++;
      const pts = 100 + (S.streak - 1) * 25;
      S.score += pts;
      sound.ring();
      setBanner(`RING ${S.nextRing}/${S.ringsTotal}`, `+${pts}  •  streak x${S.streak}`, 1.2);
      if (S.nextRing >= S.ringsTotal && S.mission.kind === 'rings') {
        finishMission(true, 'ALL RINGS');
        return;
      }
      if (S.nextRing >= S.ringsTotal && S.mission.kind === 'pad') {
        S.objective = 'All bonus rings cleared — now land on the beacon pad';
      }
    }
  }
  // Next target for the HUD arrow.
  if (S.mission.kind === 'rings' && S.nextRing < S.ringsTotal) {
    S.nextTarget = S.rings[S.nextRing];
  } else if (S.mission.kind === 'carrier') {
    S.nextTarget = { x: CARRIER.x, y: CARRIER.deckY + 12, z: CARRIER.z };
  } else if (S.mission.kind === 'pad') {
    S.nextTarget = { x: BEACON_PAD.x, y: BEACON_PAD.y + 30, z: BEACON_PAD.z };
  } else {
    S.nextTarget = null;
  }
  // Stall warning beep.
  if (p.speed < MIN_SPEED + 3 && Math.floor(S.elapsed * 2) !== Math.floor((S.elapsed - dt) * 2)) {
    sound.alarm();
  }
  if (p.crashed) {
    crashMission(p.crashReason || 'CRASHED');
    return;
  }
  if (p.landed) {
    sound.thud();
    finishMission(true, 'TOUCHDOWN');
  }
}

// --- Screens ----------------------------------------------------------------
function drawMenu() {
  ctx.save();
  ctx.fillStyle = 'rgba(6, 10, 14, 0.45)';
  ctx.fillRect(0, 0, VW, VH);
  ctx.textAlign = 'center';
  ctx.fillStyle = '#fff';
  ctx.font = '700 64px system-ui, sans-serif';
  ctx.fillText('SKYHOOK', VW / 2, 130);
  ctx.fillStyle = '#37f2ff';
  ctx.font = '600 22px system-ui, sans-serif';
  ctx.fillText('FIRST-PERSON CANYON FLIGHT', VW / 2, 164);
  ctx.fillStyle = '#cfe3f2';
  ctx.font = '600 16px system-ui, sans-serif';
  ctx.fillText('Fly the canyon, trap on the carrier, land the storm peak. Keyboard + mouse. No network, ever.', VW / 2, 196);
  const cards = MISSIONS.map((m, i) => ({
    x: VW / 2 - 560 + i * 380, y: 250, w: 360, h: 220, m, i,
  }));
  for (const c of cards) {
    const sel = c.i === S.menuSel;
    ctx.fillStyle = sel ? 'rgba(55, 242, 255, 0.16)' : 'rgba(10, 14, 18, 0.82)';
    ctx.strokeStyle = sel ? '#37f2ff' : '#39424c';
    ctx.lineWidth = sel ? 3 : 2;
    ctx.beginPath();
    ctx.roundRect(c.x, c.y, c.w, c.h, 14);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = '700 26px system-ui, sans-serif';
    ctx.fillText(c.m.name, c.x + c.w / 2, c.y + 48);
    ctx.fillStyle = '#9fc3d8';
    ctx.font = '600 16px system-ui, sans-serif';
    ctx.fillText(c.m.tag, c.x + c.w / 2, c.y + 78);
    ctx.fillStyle = '#cfe3f2';
    ctx.font = '600 15px system-ui, sans-serif';
    const lines = wrapText(c.m.brief, 34);
    lines.forEach((ln, li) => ctx.fillText(ln, c.x + c.w / 2, c.y + 110 + li * 22));
    ctx.fillStyle = '#ffd23e';
    ctx.font = '700 16px system-ui, sans-serif';
    const best = S.best[c.i];
    ctx.fillText(best > 0 ? `BEST ${best}` : 'NOT FLOWN YET', c.x + c.w / 2, c.y + c.h - 20);
  }
  ctx.fillStyle = '#9fc3d8';
  ctx.font = '600 16px system-ui, sans-serif';
  ctx.fillText('↑ ↓ select mission   •   ENTER fly   •   W/S pitch   A/D bank   SHIFT/CTRL throttle   SPACE boost   G gear   F flaps   M mute   P pause', VW / 2, 540);
  ctx.fillStyle = '#5a6672';
  ctx.font = '600 13px system-ui, sans-serif';
  ctx.fillText('An original game by @silver-puffin-10 — built for the make.fun best flight game bounty', VW / 2, 570);
  ctx.restore();
}

function wrapText(text, width) {
  const words = text.split(' ');
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > width) {
      lines.push(cur.trim());
      cur = w;
    } else {
      cur += ' ' + w;
    }
  }
  if (cur.trim()) lines.push(cur.trim());
  return lines.slice(0, 3);
}

function drawCountdown() {
  const n = Math.ceil(S.countdown);
  ctx.save();
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(6, 10, 14, 0.25)';
  ctx.fillRect(0, 0, VW, VH);
  ctx.fillStyle = '#fff';
  ctx.font = '700 120px system-ui, sans-serif';
  ctx.fillText(n > 0 ? String(n) : 'GO!', VW / 2, VH / 2);
  ctx.fillStyle = '#9fc3d8';
  ctx.font = '600 22px system-ui, sans-serif';
  ctx.fillText(`${S.mission.name} — ${S.mission.tag}`, VW / 2, VH / 2 + 60);
  ctx.restore();
}

function drawEndScreen() {
  const fin = S.phase === 'finished' ? S.finishStats : null;
  ctx.save();
  ctx.fillStyle = 'rgba(6, 10, 14, 0.62)';
  ctx.fillRect(0, 0, VW, VH);
  ctx.textAlign = 'center';
  if (S.phase === 'crashed') {
    ctx.fillStyle = '#ff5a3c';
    ctx.font = '700 56px system-ui, sans-serif';
    ctx.fillText(S.reason || 'CRASHED', VW / 2, 220);
    ctx.fillStyle = '#cfe3f2';
    ctx.font = '600 22px system-ui, sans-serif';
    ctx.fillText(`Score ${S.score}  •  Rings ${S.ringsHit.filter(Boolean).length}/${S.ringsTotal}`, VW / 2, 270);
  } else if (fin) {
    ctx.fillStyle = fin.success ? '#37e08a' : '#ffb02e';
    ctx.font = '700 56px system-ui, sans-serif';
    ctx.fillText(fin.success ? 'MISSION COMPLETE' : 'TIME UP', VW / 2, 200);
    ctx.fillStyle = '#fff';
    ctx.font = '700 34px system-ui, sans-serif';
    ctx.fillText(`SCORE ${fin.score}`, VW / 2, 260);
    ctx.fillStyle = '#cfe3f2';
    ctx.font = '600 20px system-ui, sans-serif';
    ctx.fillText(`Rings ${fin.rings}/${fin.ringsTotal}   •   Time bonus +${fin.timeBonus}   •   Landing +${fin.landScore}`, VW / 2, 300);
    ctx.fillStyle = '#ffd23e';
    ctx.fillText(`Best on this mission: ${fin.best}`, VW / 2, 336);
  }
  ctx.fillStyle = '#9fc3d8';
  ctx.font = '600 20px system-ui, sans-serif';
  ctx.fillText('ENTER — fly again      •      ESC — mission select', VW / 2, 420);
  ctx.restore();
}

function drawPaused() {
  ctx.save();
  ctx.fillStyle = 'rgba(6, 10, 14, 0.6)';
  ctx.fillRect(0, 0, VW, VH);
  ctx.textAlign = 'center';
  ctx.fillStyle = '#fff';
  ctx.font = '700 52px system-ui, sans-serif';
  ctx.fillText('PAUSED', VW / 2, VH / 2 - 10);
  ctx.fillStyle = '#9fc3d8';
  ctx.font = '600 20px system-ui, sans-serif';
  ctx.fillText('P resume   •   R restart mission   •   ESC mission select', VW / 2, VH / 2 + 34);
  ctx.restore();
}

// --- Main loop ---------------------------------------------------------------
let last = performance.now();
function frame(now) {
  const dt = clamp((now - last) / 1000, 0, 0.05);
  last = now;
  // Global keys. (Read Enter once: pressed() consumes the press.)
  const enterPressed = input.pressed('Enter');
  if (enterPressed) sound.ensure();
  if (input.pressed('KeyM')) {
    S.muted = !S.muted;
    sound.setMuted(S.muted);
  }
  if (S.phase === 'menu') {
    if (input.pressed('ArrowUp') || input.pressed('KeyW')) S.menuSel = (S.menuSel + MISSIONS.length - 1) % MISSIONS.length;
    if (input.pressed('ArrowDown') || input.pressed('KeyS')) S.menuSel = (S.menuSel + 1) % MISSIONS.length;
    if (enterPressed || input.pressed('Space')) {
      sound.ensure();
      startMission(S.menuSel);
    }
  } else if (S.phase === 'flying' || S.phase === 'countdown') {
    if (input.pressed('KeyP')) S.phase = S.phase === 'flying' ? 'paused' : 'flying';
    if (input.pressed('KeyR')) startMission(S.missionIndex);
    if (input.pressed('Escape')) S.phase = 'menu';
  } else if (S.phase === 'paused') {
    if (input.pressed('KeyP')) S.phase = 'flying';
    if (input.pressed('KeyR')) startMission(S.missionIndex);
    if (input.pressed('Escape')) S.phase = 'menu';
  } else if (S.phase === 'crashed' || S.phase === 'finished') {
    if (enterPressed) startMission(S.missionIndex);
    if (input.pressed('Escape')) S.phase = 'menu';
  }
  if (S.phase !== 'paused') update(dt);
  if (S.flash > 0) S.flash = Math.max(0, S.flash - dt * 1.5);

  renderer.render(S);
  if (S.phase === 'menu') drawMenu();
  if (S.phase === 'countdown') drawCountdown();
  if (S.phase === 'paused') drawPaused();
  if (S.phase === 'crashed' || S.phase === 'finished') drawEndScreen();
  if (S.flash > 0) {
    ctx.fillStyle = `rgba(255, 60, 40, ${S.flash * 0.25})`;
    ctx.fillRect(0, 0, VW, VH);
  }

  // Debug handle for playtests and screenshots.
  window.__skyhook = {
    phase: S.phase,
    mission: S.mission.id,
    score: S.score,
    ringsHit: S.ringsHit.filter(Boolean).length,
    ringsTotal: S.ringsTotal,
    nextRing: S.nextRing,
    speed: S.plane ? Math.round(S.plane.speed) : 0,
    throttle: S.plane ? +S.plane.throttle.toFixed(2) : 0,
    boost: S.plane ? Math.round(S.plane.boost) : 0,
    x: S.plane ? Math.round(S.plane.x) : 0,
    y: S.plane ? Math.round(S.plane.y) : 0,
    z: S.plane ? Math.round(S.plane.z) : 0,
    heading: S.plane ? +S.plane.heading.toFixed(2) : 0,
    pitch: S.plane ? +S.plane.pitch.toFixed(2) : 0,
    roll: S.plane ? +S.plane.roll.toFixed(2) : 0,
    timeLeft: Math.round(S.timeLeft),
    reason: S.reason,
    finishStats: S.finishStats,
    groundBelow: S.groundBelow === null ? null : Math.round(S.groundBelow),
    missLog: S.missLog,
  };

  // Shot modes: reach a good frame, then flag ready.
  if (SHOT && !S.shotReady) {
    S.shotFrames++;
    if (SHOT === 'menu' && S.phase === 'menu' && S.shotFrames > 90) {
      S.shotReady = true;
    } else if (SHOT === 'play' && S.phase === 'flying' && S.ringsHit.filter(Boolean).length >= 2) {
      S.shotReady = true;
    } else if (SHOT === 'carrier' && S.phase === 'flying') {
      const d = Math.hypot(CARRIER.x - S.plane.x, CARRIER.z - S.plane.z);
      if (d < 700) S.shotReady = true;
    } else if (SHOT === 'storm' && S.phase === 'flying' && S.elapsed > 14) {
      S.shotReady = true;
    }
    if (S.shotReady) window.__shotReady = true;
  }
  requestAnimationFrame(frame);
}

// Shot / autopilot entry: start the requested mission automatically.
if (SHOT === 'menu') {
  S.phase = 'menu';
} else if (SHOT || AUTOPILOT) {
  const mi = SHOT ? SHOT_MISSION : parseInt(params.get('mission') || '0', 10) || 0;
  startMission(mi);
  if (SHOT === 'play') S.missionIndex = 0;
  if (SHOT === 'carrier') { /* mission 1, autopilot on */ }
  if (SHOT === 'storm') { /* mission 2, autopilot on */ }
}
if (AUTOPILOT || SHOT) S.autopilot = true;

requestAnimationFrame(frame);
