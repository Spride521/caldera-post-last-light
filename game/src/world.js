// Caldera Post — world definition: seeded heightfield, landmarks, course.
// Coordinates: metres. x east, y up, z south (north is -z).
'use strict';

const World = (() => {
  const EXTENT = 2050;          // heightfield half-size
  const CELL = 46;              // grid spacing for rendering
  const WATER_Y = 0;

  // --- deterministic value noise -------------------------------------------
  function hash2(ix, iz) {
    let h = (ix * 374761393 + iz * 668265263) | 0;
    h = (h ^ (h >> 13)) | 0;
    h = Math.imul(h, 1274126177);
    return ((h ^ (h >> 16)) >>> 0) / 4294967295;
  }
  function smooth(t) { return t * t * (3 - 2 * t); }
  function noise(x, z) {
    const ix = Math.floor(x), iz = Math.floor(z);
    const fx = x - ix, fz = z - iz;
    const a = hash2(ix, iz), b = hash2(ix + 1, iz);
    const c = hash2(ix, iz + 1), d = hash2(ix + 1, iz + 1);
    const u = smooth(fx), v = smooth(fz);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }
  function fbm(x, z) {
    return noise(x, z) * 0.55 + noise(x * 2.13 + 7.3, z * 2.13 + 3.1) * 0.3
         + noise(x * 4.7 + 13.7, z * 4.7 + 9.2) * 0.15;
  }

  // --- landmarks ------------------------------------------------------------
  const LAKE = { x: -380, z: -220, r: 600 };
  const CONE = { x: 980, z: 620, r: 640, h: 295 };
  const RIDGE = { ax: 330, az: -980, bx: 1180, bz: -120, h: 165, notchT: 0.54 };
  const RUNWAY = {
    x: -120, zNear: 985, zFar: 625, width: 38, elev: 10,
    heading: 0 // northbound landing
  };

  function distToSegment(px, pz, ax, az, bx, bz) {
    const dx = bx - ax, dz = bz - az;
    const len2 = dx * dx + dz * dz;
    let t = ((px - ax) * dx + (pz - az) * dz) / len2;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + dx * t, cz = az + dz * t;
    return { d: Math.hypot(px - cx, pz - cz), t };
  }

  function ridgeHeight(x, z) {
    const s = distToSegment(x, z, RIDGE.ax, RIDGE.az, RIDGE.bx, RIDGE.bz);
    const along = Math.sin(Math.min(1, Math.max(0, s.t)) * Math.PI);
    const notch = 1 - 0.72 * Math.exp(-Math.pow((s.t - RIDGE.notchT) / 0.075, 2));
    const crest = RIDGE.h * Math.pow(along, 0.6) * notch;
    const fall = Math.exp(-Math.pow(s.d / 150, 2));
    const jag = 0.82 + 0.36 * noise(x * 0.02 + 40, z * 0.02 + 40);
    return crest * fall * jag;
  }

  function coneHeight(x, z) {
    const r = Math.hypot(x - CONE.x, z - CONE.z);
    if (r > CONE.r) return 0;
    let h = CONE.h * Math.pow(1 - r / CONE.r, 1.32);
    // crater bowl at the summit
    h -= 34 * Math.exp(-Math.pow(r / 95, 2));
    // gullies running down the flanks
    const ang = Math.atan2(z - CONE.z, x - CONE.x);
    h *= 1 - 0.10 * Math.pow(Math.abs(Math.sin(ang * 9 + r * 0.004)), 3) * (r / CONE.r);
    return h;
  }

  function lakeHeight(x, z) {
    const r = Math.hypot(x - LAKE.x, z - LAKE.z);
    // depressed bed inside, raised caldera rim just outside the shore
    const bed = -9;
    const rim = 58 * Math.exp(-Math.pow((r - LAKE.r - 130) / 150, 2));
    const inside = 1 / (1 + Math.exp((r - LAKE.r + 26) / 30));
    return { h: bed * inside + rim * (1 - inside * 0.85), inside, r };
  }

  function rawHeight(x, z) {
    const edge = Math.max(Math.abs(x), Math.abs(z)) / EXTENT;
    let h = 14 + fbm(x * 0.0016 + 3, z * 0.0016 + 8) * 46;
    h += Math.pow(Math.max(0, edge - 0.62) / 0.38, 2) * 190; // enclosing hills
    h += ridgeHeight(x, z);
    h += coneHeight(x, z);
    const lake = lakeHeight(x, z);
    h = h * (1 - lake.inside) + lake.h * lake.inside + (lake.inside < 1 ? lake.h * 0 : 0);
    if (lake.inside < 0.98) h += 58 * Math.exp(-Math.pow((lake.r - LAKE.r - 130) / 150, 2)) * (1 - lake.inside);
    return h;
  }

  // runway + apron flattening: the strip footprint is exactly at RUNWAY.elev
  // (matching the drawn strip), blending to the plain only outside it
  function heightAt(x, z) {
    const rx = Math.abs(x - RUNWAY.x);
    if (rx <= RUNWAY.width / 2 && z >= RUNWAY.zFar && z <= RUNWAY.zNear) {
      return RUNWAY.elev;
    }
    let h = rawHeight(x, z);
    const rz = z < RUNWAY.zFar ? RUNWAY.zFar - z : (z > RUNWAY.zNear ? z - RUNWAY.zNear : 0);
    const rd = Math.hypot(Math.max(0, rx - RUNWAY.width / 2), rz);
    const blend = rd >= 110 ? 0 : 1 - smooth(rd / 110);
    h = h * (1 - blend) + RUNWAY.elev * blend;
    // station apron east of the strip
    const ad = Math.hypot(x - (RUNWAY.x + 95), z - 830);
    const ab = 1 / (1 + Math.exp((ad - 60) / 30));
    h = h * (1 - ab * 0.9) + (RUNWAY.elev + 1.5) * ab * 0.9;
    return h;
  }

  function slopeAt(x, z) {
    const e = 14;
    const dx = heightAt(x + e, z) - heightAt(x - e, z);
    const dz = heightAt(x, z + e) - heightAt(x, z - e);
    return { dx: dx / (2 * e), dz: dz / (2 * e) };
  }

  function onRunway(x, z, pad) {
    const p = pad || 0;
    return Math.abs(x - RUNWAY.x) <= RUNWAY.width / 2 + p
        && z >= RUNWAY.zFar - p && z <= RUNWAY.zNear + p;
  }

  // --- the delivery course ----------------------------------------------------
  // Each ring hangs between two stone pylons; fly through in order.
  const RINGS = [
    { name: 'Lakeshore Station', x: -380, y: 78, z: -270, dirX: -0.18, dirZ: -0.98, r: 17 },
    { name: 'Basalt Gap Post',   x: 790,  y: 128, z: -515, dirX: 0.97, dirZ: -0.24, r: 17 },
    { name: 'Ember Cone Depot',  x: 515,  y: 158, z: 385,  dirX: -0.42, dirZ: 0.91, r: 17 }
  ];
  for (const ring of RINGS) {
    const m = Math.hypot(ring.dirX, ring.dirZ);
    ring.dirX /= m; ring.dirZ /= m;
    ring.groundY = heightAt(ring.x, ring.z);
  }

  // --- props ------------------------------------------------------------------
  const buildings = [];
  {
    const spots = [
      [-18, 790, 0.2], [6, 845, -0.15], [-30, 900, 0.1], [22, 760, 0.4],
      [-8, 700, -0.3], [40, 880, 0.05]
    ];
    for (const [bx, bz, rot] of spots) {
      buildings.push({
        x: RUNWAY.x + 78 + bx, z: bz, rot,
        w: 16 + hash2(bx, bz) * 10, d: 12 + hash2(bz, bx) * 8,
        h: 7 + hash2(bx * 3, bz) * 5, roof: hash2(bx, bz * 7) > 0.45
      });
    }
    // lakeside hamlet on the south shore
    for (let i = 0; i < 7; i++) {
      const a = 0.5 + i * 0.16;
      const bx = LAKE.x + Math.sin(a) * (LAKE.r + 95);
      const bz = LAKE.z + Math.cos(a) * (LAKE.r + 95);
      buildings.push({ x: bx, z: bz, rot: a, w: 13, d: 10, h: 6.5, roof: i % 2 === 0 });
    }
  }

  const trees = [];
  {
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let i = 0; i < 2600 && trees.length < 900; i++) {
      const x = (rnd() * 2 - 1) * 1850, z = (rnd() * 2 - 1) * 1850;
      const h = heightAt(x, z);
      if (h < 4 || h > 150) continue;
      if (onRunway(x, z, 60)) continue;
      const s = slopeAt(x, z);
      if (Math.hypot(s.dx, s.dz) > 0.85) continue;
      const ridgeD = distToSegment(x, z, RIDGE.ax, RIDGE.az, RIDGE.bx, RIDGE.bz).d;
      if (ridgeD < 120) continue;
      trees.push({ x, z, y: h, s: 0.8 + rnd() * 0.9, tone: rnd() });
    }
  }

  const clouds = [];
  {
    let seed = 987;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let i = 0; i < 26; i++) {
      clouds.push({
        x: (rnd() * 2 - 1) * 2600, z: (rnd() * 2 - 1) * 2600,
        y: 340 + rnd() * 190, w: 260 + rnd() * 420, tone: rnd()
      });
    }
  }

  // shore road + switchback up the cone, as polylines draped on the terrain
  const roads = [];
  {
    const shore = [];
    for (let i = 0; i <= 40; i++) {
      const a = -0.4 + (i / 40) * 2.5;
      shore.push([LAKE.x + Math.sin(a) * (LAKE.r + 78), LAKE.z + Math.cos(a) * (LAKE.r + 78)]);
    }
    roads.push(shore);
    const climb = [];
    for (let i = 0; i <= 46; i++) {
      const t = i / 46;
      const a = 3.6 + t * 4.4;
      const r = CONE.r * (1 - t * 0.72);
      climb.push([CONE.x + Math.cos(a) * r, CONE.z + Math.sin(a) * r]);
    }
    roads.push(climb);
    roads.push([[RUNWAY.x + 55, 1010], [RUNWAY.x + 70, 830], [RUNWAY.x + 40, 640],
                [LAKE.x + 330, LAKE.z + LAKE.r + 70]]);
  }

  return {
    EXTENT, CELL, WATER_Y, LAKE, CONE, RIDGE, RUNWAY, RINGS,
    heightAt, slopeAt, onRunway, distToSegment, buildings, trees, clouds, roads
  };
})();
