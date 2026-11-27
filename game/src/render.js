// render.js — SKYHOOK first-person view.
// Voxel heightfield terrain (Comanche-style raycast into a low-res
// buffer, upscaled), projected 3D objects (rings, carrier, beacon pad,
// clouds), and a full cockpit + HUD drawn in 2D on top.
// No textures, no files: every colour is computed in code.
import { heightAt, slopeAt, CARRIER, BEACON_PAD, SEA_LEVEL, HEIGHTMAP, GRID, CELL } from './world.js';
import { clamp, wrapAngle, mulberry32 } from './random.js';

export const VW = 1280;
export const VH = 800;
const BW = 480;
const BH = 300;
const FOV_H = 1.745; // ~100 degrees
const FOCAL = (BW / 2) / Math.tan(FOV_H / 2); // 201.4, buffer px
const FOCAL_FULL = (VW / 2) / Math.tan(FOV_H / 2); // 537, full-res px
const TAN_HALF_V = Math.tan(FOV_H / 2) * (VH / VW);

export const PALETTES = {
  canyon: {
    skyTop: [38, 62, 110], skyMid: [214, 138, 82], horizon: [240, 170, 100],
    haze: [226, 158, 96], sun: [255, 214, 140],
  },
  carrier: {
    skyTop: [46, 100, 158], skyMid: [140, 188, 216], horizon: [196, 222, 234],
    haze: [178, 208, 224], sun: [255, 244, 200],
  },
  storm: {
    skyTop: [48, 56, 64], skyMid: [110, 108, 96], horizon: [150, 132, 100],
    haze: [128, 116, 100], sun: [232, 220, 180],
  },
};

// Terrain colour lookup by height (packed ABGR for the little-endian
// Uint32 view of ImageData: byte 0 is red, so red goes in the LOW byte),
// flat vs steep.
function buildPalettes() {
  const flat = new Uint32Array(320);
  const steep = new Uint32Array(320);
  const bands = [
    [-14, 28, 74, 110], // water (unused here, handled separately)
    [2, 194, 164, 110], // sand
    [28, 122, 138, 74], // scrub
    [80, 138, 106, 82], // rock
    [150, 110, 96, 88], // high rock
    [210, 232, 232, 228], // snow
  ];
  function bandColor(h) {
    for (let i = 0; i < bands.length - 1; i++) {
      const [h0, r0, g0, b0] = bands[i];
      const [h1, r1, g1, b1] = bands[i + 1];
      if (h < h1) {
        const t = clamp((h - h0) / Math.max(1, h1 - h0), 0, 1);
        const s = t * t * (3 - 2 * t);
        return [r0 + (r1 - r0) * s, g0 + (g1 - g0) * s, b0 + (b1 - b0) * s];
      }
    }
    return [232, 232, 228];
  }
  for (let i = 0; i < 320; i++) {
    const h = i - 14;
    const c = bandColor(h);
    flat[i] = (255 << 24) | ((c[2] | 0) << 16) | ((c[1] | 0) << 8) | (c[0] | 0);
    const s = [c[0] * 0.62, c[1] * 0.6, c[2] * 0.58];
    steep[i] = (255 << 24) | ((s[2] | 0) << 16) | ((s[1] | 0) << 8) | (s[0] | 0);
  }
  return { flat, steep };
}
const { flat: PAL_FLAT, steep: PAL_STEEP } = buildPalettes();

function hash2(x, z) {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

const CLOUDS = (() => {
  const rand = mulberry32(4242);
  const out = [];
  for (let i = 0; i < 12; i++) {
    out.push({
      x: 150 + rand() * 1750,
      z: 150 + rand() * 1750,
      y: 380 + rand() * 90,
      s: 60 + rand() * 90,
    });
  }
  return out;
})();

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.buf = document.createElement('canvas');
    this.buf.width = BW;
    this.buf.height = BH;
    this.bctx = this.buf.getContext('2d');
    this.img = this.bctx.createImageData(BW, BH);
    this.pix = new Uint32Array(this.img.data.buffer);
    this.maxY = new Float32Array(BW);
    window.__skyhookBuf = this.buf; // debug handle for playtests
  }

  // Project a world point to full-res screen coords (unrolled).
  // Returns { x, y, dist } or null when behind the camera.
  project(p, x, y, z) {
    const dx = x - p.x;
    const dy = y - p.y;
    const dz = z - p.z;
    const yawDiff = wrapAngle(Math.atan2(dx, dz) - p.heading);
    if (Math.cos(yawDiff) <= 0.04) return null;
    const hd = Math.sqrt(dx * dx + dz * dz);
    const sx = VW / 2 + Math.tan(yawDiff) * FOCAL_FULL;
    const elev = Math.atan2(dy, hd);
    const sy = VH / 2 - Math.tan(elev - p.pitch) * (VH / 2) / TAN_HALF_V;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    return { x: sx, y: sy, dist };
  }

  // Rotate a screen point by the bank angle, matching the buffer rotation.
  rotatePoint(x, y, roll) {
    const cx = VW / 2;
    const cy = VH / 2;
    const c = Math.cos(roll);
    const s = Math.sin(roll);
    const dx = x - cx;
    const dy = y - cy;
    return { x: cx + dx * c - dy * s, y: cy + dx * s + dy * c };
  }

  render(S) {
    const ctx = this.ctx;
    const p = S.plane;
    const pal = PALETTES[S.mission.id] || PALETTES.canyon;
    this._renderBuffer(p, pal, S);
    // Draw the terrain buffer, rolled with the bank, slightly oversized
    // so the corners stay covered.
    ctx.save();
    ctx.translate(VW / 2, VH / 2);
    ctx.rotate(p.roll * 0.9);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.buf, -VW / 2 - 40, -VH / 2 - 25, VW + 80, VH + 50);
    ctx.restore();

    this._drawObjects(S, pal);
    if (S.mission.id === 'storm') this._drawRain(S);
    if (S.phase !== 'menu') {
      this._drawCockpit(S);
      this._drawHUD(S);
    }
  }

  _renderBuffer(p, pal, S) {
    const pix = this.pix;
    const horizonY = BH / 2 + Math.tan(p.pitch) * FOCAL;
    // Sky gradient + sun.
    const top = pal.skyTop;
    const mid = pal.skyMid;
    const hor = pal.horizon;
    for (let y = 0; y < BH; y++) {
      let c;
      if (y < horizonY) {
        const t = clamp(y / Math.max(1, horizonY), 0, 1);
        const t2 = t * t;
        c = [
          top[0] + (mid[0] - top[0]) * t2 + (hor[0] - mid[0]) * Math.pow(t, 6),
          top[1] + (mid[1] - top[1]) * t2 + (hor[1] - mid[1]) * Math.pow(t, 6),
          top[2] + (mid[2] - top[2]) * t2 + (hor[2] - mid[2]) * Math.pow(t, 6),
        ];
      } else {
        c = hor;
      }
      const base = y * BW;
      // ABGR packing (see buildPalettes): blue in the high byte.
      const packed = (255 << 24) | ((c[2] | 0) << 16) | ((c[1] | 0) << 8) | (c[0] | 0);
      for (let x = 0; x < BW; x++) pix[base + x] = packed;
    }
    // Sun disc (fixed bearing west-northwest, elevation 14 deg).
    const sunYaw = -1.9;
    const sunElev = 0.24;
    const syaw = wrapAngle(sunYaw - p.heading);
    if (Math.abs(syaw) < FOV_H / 2 + 0.2) {
      const sx = Math.round(BW / 2 + Math.tan(syaw) * FOCAL);
      const sy = Math.round(horizonY - Math.tan(sunElev - p.pitch) * FOCAL);
      const sc = pal.sun;
      for (let r = 16; r >= 0; r--) {
        const alpha = r > 10 ? 0.25 : 1;
        const rr = r;
        const packed = (255 << 24)
          | ((Math.min(255, sc[2] + (255 - sc[2]) * (1 - alpha)) | 0) << 16)
          | ((Math.min(255, sc[1] + (255 - sc[1]) * (1 - alpha)) | 0) << 8)
          | (Math.min(255, sc[0] + (255 - sc[0]) * (1 - alpha)) | 0);
        for (let yy = -rr; yy <= rr; yy++) {
          const xx = Math.floor(Math.sqrt(rr * rr - yy * yy));
          const py = sy + yy;
          if (py < 0 || py >= BH) continue;
          const base = py * BW;
          for (let px = sx - xx; px <= sx + xx; px++) {
            if (px < 0 || px >= BW) continue;
            pix[base + px] = packed;
          }
        }
      }
    }
    // Terrain: one ray per column.
    const maxY = this.maxY;
    for (let col = 0; col < BW; col++) maxY[col] = BH;
    const haze = pal.haze;
    for (let col = 0; col < BW; col++) {
      const ang = p.heading + (col / BW - 0.5) * FOV_H;
      const dx = Math.sin(ang);
      const dz = Math.cos(ang);
      let t = 2;
      let prevH = 0;
      let my = BH;
      while (t < 1200 && my > 0) {
        const x = p.x + dx * t;
        const z = p.z + dz * t;
        let h;
        if (x < 0 || x >= 2048 || z < 0 || z >= 2048) h = -14;
        else {
          // Inline bilinear height sample (same math as heightAt).
          let gx = x / CELL - 0.5;
          let gz = z / CELL - 0.5;
          gx = gx < 0 ? 0 : gx > GRID - 1.001 ? GRID - 1.001 : gx;
          gz = gz < 0 ? 0 : gz > GRID - 1.001 ? GRID - 1.001 : gz;
          const x0 = gx | 0;
          const z0 = gz | 0;
          const fx = gx - x0;
          const fz = gz - z0;
          const i = z0 * GRID + x0;
          const h00 = HEIGHTMAP[i];
          const h10 = HEIGHTMAP[i + 1];
          const h01 = HEIGHTMAP[i + GRID];
          const h11 = HEIGHTMAP[i + GRID + 1];
          h = (h00 + (h10 - h00) * fx) + ((h01 + (h11 - h01) * fx) - (h00 + (h10 - h00) * fx)) * fz;
        }
        const sy = horizonY - ((h - p.y) * FOCAL) / t;
        if (sy < my) {
          const yTop = Math.max(0, Math.floor(sy));
          const yBot = Math.min(BH, Math.ceil(my));
          if (yTop < yBot) {
            const slope = Math.abs(h - prevH) / Math.max(1, t * 0.028);
            const hi = clamp(Math.round(h) + 14, 0, 319);
            let packed = slope > 0.55 ? PAL_STEEP[hi] : PAL_FLAT[hi];
            if (h <= SEA_LEVEL + 0.5) {
              // Water with a slow shimmer.
              const sh = Math.round(8 * Math.sin(t * 0.05 + x * 0.02 + z * 0.013));
              const r = 26 + sh;
              const g = 72 + sh;
              const b = 108 + sh;
              packed = (255 << 24) | (b << 16) | (g << 8) | r;
            } else {
              // Speckle variation so flat bands read as ground.
              // ABGR packing: red is the low byte.
              const v = hash2(Math.floor(x / 7), Math.floor(z / 7));
              if (v > 0.82) {
                const r = Math.min(255, (packed & 255) + 12);
                const g = Math.min(255, ((packed >> 8) & 255) + 10);
                const b = Math.min(255, ((packed >> 16) & 255) + 8);
                packed = (255 << 24) | (b << 16) | (g << 8) | r;
              }
            }
            // Distance haze.
            const f = clamp((t - 380) / 1100, 0, 0.85);
            if (f > 0) {
              const r = Math.round(((packed & 255) * (1 - f)) + haze[0] * f);
              const g = Math.round((((packed >> 8) & 255) * (1 - f)) + haze[1] * f);
              const b = Math.round((((packed >> 16) & 255) * (1 - f)) + haze[2] * f);
              packed = (255 << 24) | (b << 16) | (g << 8) | r;
            }
            for (let y = yTop; y < yBot; y++) pix[y * BW + col] = packed;
          }
          my = sy;
        }
        prevH = h;
        t += Math.max(0.7, t * 0.032);
      }
      maxY[col] = my;
    }
    this.bctx.putImageData(this.img, 0, 0);
  }

  _drawObjects(S, pal) {
    const ctx = this.ctx;
    const p = S.plane;
    const roll = p.roll * 0.9;
    const items = [];
    // Rings (next ring first in the draw order is handled by sorting).
    const rings = S.rings;
    for (let i = 0; i < rings.length; i++) {
      const r = rings[i];
      if (S.ringsHit[i]) continue;
      items.push({ kind: 'ring', x: r.x, y: r.y, z: r.z, r: r.r, next: i === S.nextRing, dist: 0 });
    }
    if (S.mission.kind === 'carrier') {
      items.push({ kind: 'carrier', x: CARRIER.x, y: CARRIER.deckY, z: CARRIER.z, dist: 0 });
    }
    if (S.mission.kind === 'pad') {
      items.push({ kind: 'pad', x: BEACON_PAD.x, y: BEACON_PAD.y, z: BEACON_PAD.z, dist: 0 });
    }
    for (const c of CLOUDS) items.push({ kind: 'cloud', x: c.x, y: c.y, z: c.z, r: c.s, dist: 0 });
    // Project + sort far-to-near.
    const drawn = [];
    for (const it of items) {
      const pr = this.project(p, it.x, it.y, it.z);
      if (!pr) continue;
      it.proj = pr;
      drawn.push(it);
    }
    drawn.sort((a, b) => b.proj.dist - a.proj.dist);
    for (const it of drawn) {
      const q = this.rotatePoint(it.proj.x, it.proj.y, roll);
      if (it.kind === 'ring') this._drawRing(ctx, q, it, it.proj.dist, S);
      else if (it.kind === 'carrier') this._drawCarrier(ctx, q, it.proj.dist, S);
      else if (it.kind === 'pad') this._drawPad(ctx, q, it.proj.dist, S);
      else if (it.kind === 'cloud') this._drawCloud(ctx, q, it, it.proj.dist);
    }
  }

  _drawRing(ctx, q, it, dist, S) {
    if (dist > 2400 || q.x < -200 || q.x > VW + 200 || q.y < -200 || q.y > VH + 200) return;
    const rPx = Math.max(3, (it.r * FOCAL_FULL) / dist);
    const glow = it.next ? 22 : 8;
    ctx.save();
    ctx.shadowColor = it.next ? '#37f2ff' : '#9adfff';
    ctx.shadowBlur = glow;
    ctx.strokeStyle = it.next ? '#37f2ff' : 'rgba(154, 223, 255, 0.75)';
    ctx.lineWidth = it.next ? 6 : 3;
    ctx.beginPath();
    ctx.arc(q.x, q.y, rPx, 0, Math.PI * 2);
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(q.x, q.y, rPx * 0.82, 0, Math.PI * 2);
    ctx.stroke();
    if (it.next && dist < 900) {
      ctx.fillStyle = '#dffaff';
      ctx.font = '600 20px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`${Math.round(dist)} m`, q.x, q.y - rPx - 12);
    }
    ctx.restore();
  }

  _drawCarrier(ctx, q, dist, S) {
    if (dist > 3000) return;
    const p = S.plane;
    const roll = p.roll * 0.9;
    const halfL = CARRIER.length / 2;
    const halfW = CARRIER.width / 2;
    const corners = [
      [CARRIER.x - halfW, CARRIER.deckY, CARRIER.z - halfL],
      [CARRIER.x + halfW, CARRIER.deckY, CARRIER.z - halfL],
      [CARRIER.x + halfW, CARRIER.deckY, CARRIER.z + halfL],
      [CARRIER.x - halfW, CARRIER.deckY, CARRIER.z + halfL],
    ];
    const pts = corners.map(([x, y, z]) => {
      const pr = this.project(p, x, y, z);
      if (!pr) return null;
      return this.rotatePoint(pr.x, pr.y, roll);
    });
    if (pts.some((v) => !v)) return;
    ctx.save();
    ctx.fillStyle = '#5a6068';
    ctx.strokeStyle = '#2c3138';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Centreline dashes.
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 2;
    ctx.setLineDash([14, 12]);
    ctx.beginPath();
    ctx.moveTo((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
    ctx.lineTo((pts[2].x + pts[3].x) / 2, (pts[2].y + pts[3].y) / 2);
    ctx.stroke();
    ctx.setLineDash([]);
    // Island superstructure (starboard box).
    const ix = CARRIER.x + halfW - 4;
    const iz = CARRIER.z + 40;
    const base = this.project(p, ix, CARRIER.deckY, iz);
    if (base) {
      const bq = this.rotatePoint(base.x, base.y, roll);
      const hPx = Math.max(4, (26 * FOCAL_FULL) / dist);
      const wPx = Math.max(4, (18 * FOCAL_FULL) / dist);
      ctx.fillStyle = '#7d838c';
      ctx.fillRect(bq.x - wPx / 2, bq.y - hPx, wPx, hPx);
      ctx.fillStyle = '#2c3138';
      ctx.fillRect(bq.x - wPx / 2, bq.y - hPx, wPx, 3);
    }
    // Hull number near the bow.
    const bow = this.project(p, CARRIER.x, CARRIER.deckY, CARRIER.z - halfL + 26);
    if (bow && dist < 1400) {
      const bq = this.rotatePoint(bow.x, bow.y, roll);
      const fs = Math.max(10, Math.min(42, (30 * FOCAL_FULL) / dist));
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.font = `700 ${fs | 0}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText('07', bq.x, bq.y - 6);
    }
    ctx.restore();
  }

  _drawPad(ctx, q, dist, S) {
    if (dist > 3000) return;
    const p = S.plane;
    const roll = p.roll * 0.9;
    const rPx = Math.max(4, (BEACON_PAD.radius * FOCAL_FULL) / dist);
    const blink = (S.now % 1000) < 500;
    ctx.save();
    // Light beam.
    const top = this.project(p, BEACON_PAD.x, BEACON_PAD.y + 150, BEACON_PAD.z);
    if (top) {
      const tq = this.rotatePoint(top.x, top.y, roll);
      const grad = ctx.createLinearGradient(q.x, q.y, tq.x, tq.y);
      grad.addColorStop(0, 'rgba(255, 90, 60, 0.5)');
      grad.addColorStop(1, 'rgba(255, 90, 60, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(q.x - rPx * 0.25, q.y);
      ctx.lineTo(q.x + rPx * 0.25, q.y);
      ctx.lineTo(tq.x + 2, tq.y);
      ctx.lineTo(tq.x - 2, tq.y);
      ctx.closePath();
      ctx.fill();
    }
    // Platform disc.
    ctx.fillStyle = '#3d3f45';
    ctx.strokeStyle = '#ff5a3c';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.ellipse(q.x, q.y, rPx, Math.max(3, rPx * 0.42), 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#ff5a3c';
    ctx.font = `700 ${Math.max(11, Math.min(30, rPx * 0.5)) | 0}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('H', q.x, q.y + 4);
    if (blink) {
      ctx.fillStyle = '#ff3b30';
      ctx.shadowColor = '#ff3b30';
      ctx.shadowBlur = 18;
      ctx.beginPath();
      ctx.arc(q.x, q.y - rPx * 0.5, Math.max(3, rPx * 0.12), 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    }
    ctx.restore();
  }

  _drawCloud(ctx, q, it, dist) {
    if (dist > 2600 || q.x < -300 || q.x > VW + 300 || q.y < -100 || q.y > VH + 100) return;
    const s = Math.max(4, (it.r * FOCAL_FULL) / dist);
    ctx.save();
    ctx.fillStyle = 'rgba(255,255,255,0.42)';
    ctx.beginPath();
    ctx.ellipse(q.x, q.y, s, s * 0.32, 0, 0, Math.PI * 2);
    ctx.ellipse(q.x - s * 0.5, q.y + s * 0.06, s * 0.6, s * 0.24, 0, 0, Math.PI * 2);
    ctx.ellipse(q.x + s * 0.55, q.y + s * 0.05, s * 0.65, s * 0.26, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  _drawRain(S) {
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = 'rgba(200, 210, 220, 0.28)';
    ctx.lineWidth = 1;
    const t = S.now;
    for (let i = 0; i < 90; i++) {
      const x = ((i * 137.5 + t * 0.35) % (VW + 40)) - 20;
      const y = ((i * 89.3 + t * 1.1) % (VH + 40)) - 20;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - 6, y + 22);
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawCockpit(S) {
    const ctx = this.ctx;
    const p = S.plane;
    // Canopy frame.
    ctx.save();
    ctx.strokeStyle = 'rgba(12, 16, 22, 0.95)';
    ctx.lineWidth = 26;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(VW * 0.16, VH * 0.30);
    ctx.moveTo(VW, 0);
    ctx.lineTo(VW * 0.84, VH * 0.30);
    ctx.moveTo(0, VH * 0.62);
    ctx.lineTo(VW * 0.10, VH * 0.86);
    ctx.moveTo(VW, VH * 0.62);
    ctx.lineTo(VW * 0.90, VH * 0.86);
    ctx.stroke();
    // Nose.
    ctx.fillStyle = '#14181d';
    ctx.beginPath();
    ctx.moveTo(VW / 2 - 150, VH);
    ctx.quadraticCurveTo(VW / 2, VH - 96, VW / 2 + 150, VH);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#232a31';
    ctx.beginPath();
    ctx.moveTo(VW / 2 - 60, VH);
    ctx.quadraticCurveTo(VW / 2, VH - 46, VW / 2 + 60, VH);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    // Instrument panel.
    const px = VW / 2 - 330;
    const py = VH - 128;
    ctx.save();
    ctx.fillStyle = 'rgba(10, 13, 17, 0.88)';
    ctx.strokeStyle = '#39424c';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(px, py, 660, 112, 14);
    ctx.fill();
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillStyle = '#cfe3f2';
    ctx.font = '600 13px system-ui, sans-serif';
    // Airspeed.
    this._gauge(ctx, px + 70, py + 56, 46, 'AIRSPEED', `${Math.round(p.speed * 1.94)}`, 'KT');
    // Altitude.
    this._gauge(ctx, px + 180, py + 56, 46, 'ALTITUDE', `${Math.round(p.y)}`, 'M');
    // Artificial horizon.
    this._horizon(ctx, px + 330, py + 56, 44, p);
    // Heading.
    const hdg = ((Math.round((p.heading * 180) / Math.PI) % 360) + 360) % 360;
    this._gauge(ctx, px + 480, py + 56, 46, 'HEADING', `${String(hdg).padStart(3, '0')}°`, '');
    // Throttle + boost bars.
    ctx.fillStyle = '#cfe3f2';
    ctx.font = '600 13px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('THR', px + 556, py + 34);
    ctx.fillText('BST', px + 556, py + 66);
    ctx.fillStyle = '#1c2733';
    ctx.fillRect(px + 596, py + 22, 52, 10);
    ctx.fillRect(px + 596, py + 54, 52, 10);
    ctx.fillStyle = '#37c8e8';
    ctx.fillRect(px + 596, py + 22, 52 * p.throttle, 10);
    ctx.fillStyle = p.boost > 25 ? '#ffb02e' : '#ff5a3c';
    ctx.fillRect(px + 596, py + 54, 52 * (p.boost / 100), 10);
    // Gear / flaps lights.
    ctx.font = '700 12px system-ui, sans-serif';
    ctx.fillStyle = p.gearDown ? '#37e08a' : '#5a6672';
    ctx.fillText('GEAR', px + 556, py + 96);
    ctx.fillStyle = p.flaps ? '#37e08a' : '#5a6672';
    ctx.fillText('FLAP', px + 606, py + 96);
    ctx.restore();
  }

  _gauge(ctx, cx, cy, r, label, value, unit) {
    ctx.save();
    ctx.fillStyle = '#0d141b';
    ctx.strokeStyle = '#4a5560';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#eaf4fb';
    ctx.font = '700 24px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(value, cx, cy + 2);
    ctx.fillStyle = '#8fa8bc';
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.fillText(label, cx, cy - r + 16);
    if (unit) {
      ctx.fillStyle = '#8fa8bc';
      ctx.fillText(unit, cx, cy + r - 8);
    }
    ctx.restore();
  }

  _horizon(ctx, cx, cy, r, p) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.clip();
    ctx.translate(cx, cy);
    ctx.rotate(-p.roll);
    const dy = clamp(p.pitch * r * 1.6, -r, r);
    ctx.fillStyle = '#3d7ab8';
    ctx.fillRect(-r, -r - dy, r * 2, r + dy);
    ctx.fillStyle = '#6b4a2c';
    ctx.fillRect(-r, -dy, r * 2, r + dy);
    ctx.fillStyle = '#fff';
    ctx.fillRect(-r, -dy - 1, r * 2, 2);
    ctx.rotate(p.roll);
    ctx.fillStyle = '#ffd23e';
    ctx.beginPath();
    ctx.moveTo(-14, 0);
    ctx.lineTo(-2, 0);
    ctx.lineTo(0, 5);
    ctx.lineTo(2, 0);
    ctx.lineTo(14, 0);
    ctx.lineTo(14, -4);
    ctx.lineTo(-14, -4);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.strokeStyle = '#4a5560';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  _drawHUD(S) {
    const ctx = this.ctx;
    const p = S.plane;
    ctx.save();
    ctx.textAlign = 'left';
    // Top-left: mission + timer + score.
    ctx.fillStyle = 'rgba(8, 12, 16, 0.55)';
    ctx.beginPath();
    ctx.roundRect(18, 16, 330, 92, 10);
    ctx.fill();
    ctx.fillStyle = '#eaf4fb';
    ctx.font = '700 22px system-ui, sans-serif';
    ctx.fillText(S.mission.name, 32, 46);
    ctx.font = '600 15px system-ui, sans-serif';
    ctx.fillStyle = '#9fc3d8';
    ctx.fillText(S.mission.tag, 32, 68);
    ctx.fillStyle = '#ffd23e';
    ctx.font = '700 20px system-ui, sans-serif';
    const t = Math.max(0, S.timeLeft);
    const mm = Math.floor(t / 60);
    const ss = Math.floor(t % 60);
    ctx.fillText(`${mm}:${String(ss).padStart(2, '0')}`, 32, 96);
    ctx.fillStyle = '#eaf4fb';
    ctx.textAlign = 'right';
    ctx.fillText(`SCORE ${S.score}`, 334, 96);
    // Compass ribbon.
    ctx.textAlign = 'center';
    const cx = VW / 2;
    const hdgDeg = ((p.heading * 180) / Math.PI % 360 + 360) % 360;
    ctx.fillStyle = 'rgba(8, 12, 16, 0.55)';
    ctx.beginPath();
    ctx.roundRect(cx - 190, 16, 380, 34, 8);
    ctx.fill();
    ctx.fillStyle = '#9fc3d8';
    ctx.font = '600 13px system-ui, sans-serif';
    for (let d = -60; d <= 60; d += 15) {
      const a = Math.round((hdgDeg + d) / 15) * 15;
      const norm = ((a % 360) + 360) % 360;
      const x = cx + ((d / 15) * 34);
      if (x < cx - 180 || x > cx + 180) continue;
      const label = norm === 0 ? 'N' : norm === 90 ? 'E' : norm === 180 ? 'S' : norm === 270 ? 'W' : String(norm);
      ctx.fillText(label, x, 38);
      ctx.fillRect(x - 0.5, 18, 1, 6);
    }
    ctx.fillStyle = '#ffd23e';
    ctx.beginPath();
    ctx.moveTo(cx, 50);
    ctx.lineTo(cx - 6, 42);
    ctx.lineTo(cx + 6, 42);
    ctx.closePath();
    ctx.fill();
    // Centre reticle + next-target arrow.
    if (S.phase === 'flying') {
      ctx.strokeStyle = 'rgba(234, 244, 251, 0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(VW / 2, VH / 2 - 40, 14, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(VW / 2 - 22, VH / 2 - 40);
      ctx.lineTo(VW / 2 - 8, VH / 2 - 40);
      ctx.moveTo(VW / 2 + 8, VH / 2 - 40);
      ctx.lineTo(VW / 2 + 22, VH / 2 - 40);
      ctx.moveTo(VW / 2, VH / 2 - 62);
      ctx.lineTo(VW / 2, VH / 2 - 48);
      ctx.moveTo(VW / 2, VH / 2 - 32);
      ctx.lineTo(VW / 2, VH / 2 - 18);
      ctx.stroke();
      const tgt = S.nextTarget;
      if (tgt) {
        const pr = this.project(p, tgt.x, tgt.y, tgt.z);
        const onScreen = pr && pr.x > 60 && pr.x < VW - 60 && pr.y > 90 && pr.y < VH - 200;
        if (!onScreen) {
          // Edge arrow pointing at the target.
          let ang = 0;
          if (pr) {
            ang = Math.atan2(pr.y - (VH / 2 - 40), pr.x - VW / 2);
          } else {
            const dx = tgt.x - p.x;
            const dz = tgt.z - p.z;
            const yawDiff = wrapAngle(Math.atan2(dx, dz) - p.heading);
            ang = yawDiff > 0 ? Math.PI / 2 : -Math.PI / 2;
            if (Math.cos(yawDiff) < 0) ang = tgt.y > p.y ? -Math.PI / 2 : Math.PI / 2;
          }
          const ax = VW / 2 + Math.cos(ang) * 150;
          const ay = (VH / 2 - 40) + Math.sin(ang) * 110;
          ctx.save();
          ctx.translate(ax, ay);
          ctx.rotate(ang);
          ctx.fillStyle = '#37f2ff';
          ctx.beginPath();
          ctx.moveTo(16, 0);
          ctx.lineTo(-10, -10);
          ctx.lineTo(-4, 0);
          ctx.lineTo(-10, 10);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      }
    }
    // Warnings.
    const warns = [];
    if (S.phase === 'flying') {
      if (p.speed < 30) warns.push(['STALL', '#ff5a3c']);
      if (S.groundBelow !== null && S.groundBelow < 28) warns.push(['TERRAIN', '#ffb02e']);
      if (S.timeLeft < 20) warns.push(['LOW TIME', '#ffb02e']);
    }
    if (warns.length) {
      ctx.textAlign = 'right';
      ctx.font = '700 20px system-ui, sans-serif';
      let wy = 140;
      for (const [txt, col] of warns) {
        if ((S.now % 700) < 450) {
          ctx.fillStyle = col;
          ctx.fillText(`⚠ ${txt}`, VW - 24, wy);
        }
        wy += 28;
      }
    }
    // Banner.
    if (S.banner && S.now < S.banner.until) {
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(8, 12, 16, 0.6)';
      const bw = 560;
      ctx.beginPath();
      ctx.roundRect(VW / 2 - bw / 2, 120, bw, S.banner.sub ? 84 : 56, 12);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = '700 30px system-ui, sans-serif';
      ctx.fillText(S.banner.text, VW / 2, 156);
      if (S.banner.sub) {
        ctx.fillStyle = '#9fc3d8';
        ctx.font = '600 17px system-ui, sans-serif';
        ctx.fillText(S.banner.sub, VW / 2, 186);
      }
    }
    // Objective line (bottom-left, above panel).
    if (S.phase === 'flying' && S.objective) {
      ctx.textAlign = 'left';
      ctx.fillStyle = '#dffaff';
      ctx.font = '600 16px system-ui, sans-serif';
      ctx.fillText(S.objective, 24, VH - 148);
    }
    ctx.restore();
  }
}
