// world.js — SKYHOOK terrain and missions.
// A 2048 x 2048 m island: a carved canyon running north, open sea to the
// west with a carrier deck, and a lone storm peak to the north-east.
// Heightmap is generated once from a fixed seed, so every run (and every
// screenshot) sees the same world.
import { makeNoise, mulberry32, clamp, lerp } from './random.js';

export const WORLD = 2048; // metres, square
export const SEA_LEVEL = 0;
export const GRID = 512; // heightmap cells per side
export const CELL = WORLD / GRID; // 4 m per cell
export const WORLD_SEED = 20261127;

const noise = makeNoise(WORLD_SEED);
const ridgeNoise = makeNoise(WORLD_SEED + 77);

// Canyon centreline: x as a function of z (meanders north).
export function canyonX(z) {
  return 1024 + 220 * Math.sin(z * 0.0016) + 120 * Math.sin(z * 0.004 + 1.7);
}

function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

// Raw terrain height (metres) at world coords, before sea flattening.
function baseHeight(x, z) {
  const nx = x / WORLD;
  const nz = z / WORLD;
  // Rolling hills + ridges.
  let h = 34 + 96 * noise(nx * 9, nz * 9, 4);
  h += 58 * ridgeNoise(nx * 17 + 3.1, nz * 17 + 7.7, 3);
  // Carve the canyon: a valley floor along the centreline.
  const d = Math.abs(x - canyonX(z));
  const valley = 1 - smoothstep(48, 230, d); // 1 inside the valley
  const floorH = 20 + 10 * noise(nx * 23, nz * 23, 2);
  h = lerp(h, floorH, valley * 0.96);
  // Steepen the walls: extra lift just outside the floor.
  const wall = smoothstep(48, 130, d) * (1 - smoothstep(130, 320, d));
  h += wall * 70;
  // Storm peak: a tall lone mountain north-east.
  const pdx = x - 1500;
  const pdz = z - 1520;
  const pd = Math.sqrt(pdx * pdx + pdz * pdz);
  h += 250 * Math.exp(-(pd * pd) / (2 * 190 * 190));
  return h;
}

function buildHeightmap() {
  const g = new Float32Array(GRID * GRID);
  for (let gz = 0; gz < GRID; gz++) {
    for (let gx = 0; gx < GRID; gx++) {
      const x = (gx + 0.5) * CELL;
      const z = (gz + 0.5) * CELL;
      let h = baseHeight(x, z);
      // Sea to the west: blend terrain down below sea level.
      const sea = 1 - smoothstep(330, 430, x);
      h = lerp(h, -14, sea);
      g[gz * GRID + gx] = h;
    }
  }
  return g;
}

export const HEIGHTMAP = buildHeightmap();

// Bilinear height sample. Outside the world, return the edge value.
export function heightAt(x, z) {
  const gx = clamp(x / CELL - 0.5, 0, GRID - 1.001);
  const gz = clamp(z / CELL - 0.5, 0, GRID - 1.001);
  const x0 = Math.floor(gx);
  const z0 = Math.floor(gz);
  const fx = gx - x0;
  const fz = gz - z0;
  const i = z0 * GRID + x0;
  const h00 = HEIGHTMAP[i];
  const h10 = HEIGHTMAP[i + 1];
  const h01 = HEIGHTMAP[i + GRID];
  const h11 = HEIGHTMAP[i + GRID + 1];
  return lerp(lerp(h00, h10, fx), lerp(h01, h11, fx), fz);
}

// Flatten a mountaintop plateau around the beacon pad so the pad sits on
// level ground instead of a steep gaussian flank.
const PAD_CX = 1500;
const PAD_CZ = 1520;
const PAD_TARGET_Y = heightAt(PAD_CX, PAD_CZ);
for (let gz = 0; gz < GRID; gz++) {
  for (let gx = 0; gx < GRID; gx++) {
    const x = (gx + 0.5) * CELL;
    const z = (gz + 0.5) * CELL;
    const d = Math.hypot(x - PAD_CX, z - PAD_CZ);
    if (d < 120) {
      const t = 1 - smoothstep(70, 120, d); // 1 inside 70 m, 0 past 120 m
      const i = gz * GRID + gx;
      HEIGHTMAP[i] = HEIGHTMAP[i] * (1 - t) + PAD_TARGET_Y * t;
    }
  }
}

// Approximate slope (metres of rise per metre) for shading.
export function slopeAt(x, z) {
  const e = 6;
  const dx = (heightAt(x + e, z) - heightAt(x - e, z)) / (2 * e);
  const dz = (heightAt(x, z + e) - heightAt(x, z - e)) / (2 * e);
  return Math.sqrt(dx * dx + dz * dz);
}

// ---- Static world objects -------------------------------------------------

export const CARRIER = {
  // Deck centre, deck top height, deck heading (0 = +z, north).
  x: 180, z: 1560, deckY: 14, heading: 0,
  length: 260, width: 58,
};

export const BEACON_PAD = {
  x: 1500, z: 1520,
  y: 0, // filled in below from the terrain
  radius: 26,
};
BEACON_PAD.y = heightAt(BEACON_PAD.x, BEACON_PAD.z);

// Ring course along the canyon for mission 0.
function buildCanyonRings() {
  const rand = mulberry32(9917);
  const rings = [];
  for (let i = 0; i < 12; i++) {
    const z = 240 + i * 132;
    const x = canyonX(z);
    const floorH = heightAt(x, z);
    rings.push({
      x, z,
      y: floorH + 34 + rand() * 34,
      r: 20,
    });
  }
  return rings;
}

export const CANYON_RINGS = buildCanyonRings();

// Bonus rings on the storm route (mission 2): two down the canyon,
// then one on the climb to the beacon peak.
export const STORM_RINGS = [
  { x: canyonX(650), z: 650, y: heightAt(canyonX(650), 650) + 80, r: 20 },
  { x: canyonX(1050), z: 1050, y: heightAt(canyonX(1050), 1050) + 160, r: 20 },
  { x: 1400, z: 1300, y: 380, r: 20 },
];

// ---- Missions -------------------------------------------------------------

export const MISSIONS = [
  {
    id: 'canyon',
    name: 'CANYON RUN',
    tag: 'Thread 12 rings through the gorge',
    time: 180,
    start: { x: canyonX(120), z: 120, y: heightAt(canyonX(120), 120) + 55, heading: 0, speed: 52 },
    rings: CANYON_RINGS,
    kind: 'rings',
    brief: 'Full throttle down the gorge. Thread every ring — miss one and the clock keeps burning.',
  },
  {
    id: 'carrier',
    name: 'CARRIER LANDING',
    tag: 'Trap on CV-07 in open sea',
    time: 150,
    start: { x: 180, z: 300, y: 170, heading: 0, speed: 58 },
    rings: [],
    kind: 'carrier',
    brief: 'Line up on the carrier 1,100 m ahead. Gear down, flare late, catch the wire zone.',
  },
  {
    id: 'storm',
    name: 'STORM RIDGE RESCUE',
    tag: 'Land on the beacon peak in a gale',
    time: 180,
    start: { x: canyonX(260), z: 260, y: heightAt(canyonX(260), 260) + 80, heading: 0, speed: 56 },
    rings: STORM_RINGS,
    kind: 'pad',
    brief: 'Gusts will shove you sideways. Ride them to the beacon pad on the storm peak and set down soft.',
  },
];
