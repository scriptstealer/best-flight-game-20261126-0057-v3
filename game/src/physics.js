// physics.js — SKYHOOK arcade flight model.
// First-person: position, heading, pitch, roll, speed, throttle.
// Lift grows with speed, gravity always pulls, slow flight stalls,
// and the ground (or the sea) ends the flight.
import { clamp, wrapAngle } from './random.js';
import { heightAt, SEA_LEVEL, CARRIER, BEACON_PAD } from './world.js';

export const MIN_SPEED = 26; // m/s — below this the wing stops flying
export const MAX_SPEED = 118;

export function createPlane(mission) {
  const s = mission.start;
  return {
    x: s.x, z: s.z, y: s.y,
    heading: s.heading,
    pitch: 0,
    roll: 0,
    speed: s.speed,
    throttle: 0.72,
    boost: 100,
    gearDown: false,
    flaps: false,
    crashed: false,
    crashReason: null,
    landed: false,
    landScore: 0,
  };
}

// input: { pitch: -1..1 (pull up positive), roll: -1..1 (right positive),
//          throttleUp, throttleDown, boost, gear, flaps, dt }
export function stepPlane(p, input, mission, storm) {
  const dt = input.dt;
  if (p.crashed || p.landed) return p;

  // --- throttle & boost ---------------------------------------------------
  if (input.throttleUp) p.throttle = clamp(p.throttle + dt * 0.55, 0, 1);
  if (input.throttleDown) p.throttle = clamp(p.throttle - dt * 0.55, 0, 1);
  const boosting = input.boost && p.boost > 0 && p.throttle > 0.25;
  if (boosting) p.boost = Math.max(0, p.boost - dt * 34);
  else p.boost = Math.min(100, p.boost + dt * 7);

  // --- attitude -----------------------------------------------------------
  const speedFactor = clamp(p.speed / 70, 0.35, 1); // mushy controls when slow
  const pitchRate = 0.62 * speedFactor;
  const rollRate = 2.1 * speedFactor;
  p.pitch = clamp(p.pitch + input.pitch * pitchRate * dt, -0.62, 0.62);
  p.roll = clamp(p.roll + input.roll * rollRate * dt, -1.15, 1.15);
  // Roll damps back toward level when the stick is centred.
  if (Math.abs(input.roll) < 0.05) p.roll *= Math.max(0, 1 - dt * 1.4);
  if (Math.abs(input.pitch) < 0.05) p.pitch *= Math.max(0, 1 - dt * 0.35);

  // Heading follows the bank: banking right (positive roll) turns right.
  p.heading += p.roll * clamp(p.speed / 60, 0.2, 1.25) * 0.65 * dt;
  p.heading = wrapAngle(p.heading);

  // --- speed --------------------------------------------------------------
  // Prop thrust falls off with speed; drag grows with it, so each throttle
  // setting has a natural cruise speed, and cutting throttle (plus gear
  // and flaps) genuinely slows the plane down for landing.
  const drag = 0.045 + (p.flaps ? 0.03 : 0) + (p.gearDown ? 0.02 : 0);
  const thrust = (15 * p.throttle + (boosting ? 18 : 0)) * Math.max(0, 1 - p.speed / 135);
  // Climbing bleeds speed, diving gains it.
  const accel = thrust - drag * p.speed - 9.8 * Math.sin(p.pitch) * 0.9;
  p.speed = clamp(p.speed + accel * dt, 0, MAX_SPEED);

  // --- position -----------------------------------------------------------
  const stalled = p.speed < MIN_SPEED;
  const lift = stalled ? 0.25 : 1;
  const fwdX = Math.sin(p.heading);
  const fwdZ = Math.cos(p.heading);
  const climb = Math.sin(p.pitch) * p.speed * lift;
  // Gravity sink when slow or at low throttle.
  const sink = stalled ? 14 : Math.max(0, (0.42 - p.throttle) * 6);
  // Storm gusts shove the plane sideways and bob it (wind speed in m/s,
  // applied as a direct drift — strong enough to matter, weak enough to
  // correct by banking into it).
  let gustX = 0;
  let gustY = 0;
  if (storm) {
    gustX = storm.gx * dt * 1.0;
    gustY = storm.gy * dt * 0.6;
  }
  p.x += (fwdX * p.speed * Math.cos(p.pitch)) * dt + gustX;
  p.z += (fwdZ * p.speed * Math.cos(p.pitch)) * dt;
  p.y += (climb - sink) * dt + gustY;

  // World edge: turn the plane back with a warning instead of crashing.
  if (p.x < 40 || p.x > 2008 || p.z < 40 || p.z > 2008) {
    p.heading = wrapAngle(p.heading + Math.PI);
    p.x = clamp(p.x, 40, 2008);
    p.z = clamp(p.z, 40, 2008);
  }

  // --- ground / water / landing ------------------------------------------
  const ground = heightAt(p.x, p.z);
  const vSpeed = (climb - sink); // m/s vertical, negative = descending

  // Carrier deck landing check.
  if (mission.kind === 'carrier') {
    const dx = p.x - CARRIER.x;
    const dz = p.z - CARRIER.z;
    const along = Math.abs(dz);
    const across = Math.abs(dx);
    const overDeck = along < CARRIER.length / 2 && across < CARRIER.width / 2;
    if (overDeck && p.y <= CARRIER.deckY + 2.5 && p.y > CARRIER.deckY - 4) {
      const vs = Math.abs(vSpeed);
      const align = Math.abs(wrapAngle(p.heading - CARRIER.heading));
      if (vs <= 8 && p.speed <= 78 && align < 0.35) {
        p.landed = true;
        const zone = 1 - along / (CARRIER.length / 2); // 1 = dead centre
        const soft = 1 - vs / 8;
        const spd = 1 - Math.max(0, p.speed - 45) / 33;
        p.landScore = Math.round(600 + 500 * zone + 300 * soft + 200 * Math.max(0, spd));
        p.y = CARRIER.deckY;
        return p;
      }
      if (vs > 8 || p.speed > 78) {
        p.crashed = true;
        p.crashReason = vs > 8 ? 'SLAMMED INTO THE DECK' : 'TOO FAST — OVERRAN THE DECK';
        return p;
      }
    }
    if (overDeck && p.y < CARRIER.deckY - 4) {
      p.crashed = true;
      p.crashReason = 'HIT THE CARRIER SIDE';
      return p;
    }
  }

  // Beacon pad landing check.
  if (mission.kind === 'pad') {
    const dx = p.x - BEACON_PAD.x;
    const dz = p.z - BEACON_PAD.z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (dist < BEACON_PAD.radius && p.y <= BEACON_PAD.y + 2.5 && p.y > BEACON_PAD.y - 4) {
      const vs = Math.abs(vSpeed);
      if (vs <= 8 && p.speed <= 55) {
        p.landed = true;
        const centre = 1 - dist / BEACON_PAD.radius;
        const soft = 1 - vs / 8;
        p.landScore = Math.round(700 + 500 * centre + 300 * soft);
        p.y = BEACON_PAD.y;
        return p;
      }
      p.crashed = true;
      p.crashReason = 'HARD LANDING ON THE PAD';
      return p;
    }
  }

  // Terrain / sea impact.
  if (p.y <= ground + 1.5) {
    p.crashed = true;
    p.crashReason = ground <= SEA_LEVEL + 0.5 ? 'DITCHED IN THE SEA' : 'FLEW INTO THE TERRAIN';
    p.y = ground + 1.5;
    return p;
  }
  if (p.y < 4) {
    p.crashed = true;
    p.crashReason = 'DITCHED IN THE SEA';
    return p;
  }
  return p;
}

// Distance from the plane to a ring centre, and whether the plane just
// passed through it (plane within the ring's disc, moving toward it).
export function ringPassed(p, ring) {
  const dx = p.x - ring.x;
  const dy = p.y - ring.y;
  const dz = p.z - ring.z;
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  return d < ring.r;
}
