// Caldera Post — Canvas 2D perspective renderer: terrain, plane, HUD.
'use strict';

const Render = (() => {
  const DEG = Math.PI / 180;

  // palette anchors (dusk caldera)
  const PLUM = [57, 45, 72], TERRA = [200, 107, 74], COBALT = [36, 77, 114];
  const AMBER = [255, 212, 119], CREAM = [243, 229, 195], VERMILION = [217, 72, 47];
  const CHARCOAL = [34, 29, 42], BRASS = [201, 151, 63];

  function mix(a, b, t) {
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  }
  function css(c, alpha) {
    return 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + (alpha == null ? 1 : alpha) + ')';
  }
  function shade(c, f) { return [c[0] * f, c[1] * f, c[2] * f]; }
  const clamp01 = v => Math.max(0, Math.min(1, v));

  // --- precomputed terrain cells ---------------------------------------------
  const N = Math.floor(World.EXTENT * 2 / World.CELL) + 1;
  const ORIGIN = -World.EXTENT;
  const heights = new Float32Array(N * N);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      heights[j * N + i] = World.heightAt(ORIGIN + i * World.CELL, ORIGIN + j * World.CELL);
    }
  }
  const cells = [];
  for (let j = 0; j < N - 1; j++) {
    for (let i = 0; i < N - 1; i++) {
      const x0 = ORIGIN + i * World.CELL, z0 = ORIGIN + j * World.CELL;
      const cx = x0 + World.CELL / 2, cz = z0 + World.CELL / 2;
      const h00 = heights[j * N + i], h10 = heights[j * N + i + 1];
      const h01 = heights[(j + 1) * N + i], h11 = heights[(j + 1) * N + i + 1];
      const avg = (h00 + h10 + h01 + h11) / 4;
      // surface normal from the height gradient
      const gx = (h10 + h11 - h00 - h01) / (2 * World.CELL);
      const gz = (h01 + h11 - h00 - h10) / (2 * World.CELL);
      const inv = 1 / Math.hypot(gx, 1, gz);
      const lakeD = Math.hypot(cx - World.LAKE.x, cz - World.LAKE.z);
      const coneD = Math.hypot(cx - World.CONE.x, cz - World.CONE.z);
      const ridgeD = World.distToSegment(cx, cz, World.RIDGE.ax, World.RIDGE.az, World.RIDGE.bx, World.RIDGE.bz).d;
      const water = lakeD < World.LAKE.r + 6 && avg < 1.2;
      cells.push({
        i, j, cx, cz, avg, water,
        nx: -gx * inv, ny: inv, nz: -gz * inv,
        slope: Math.hypot(gx, gz), lakeD, coneD, ridgeD,
        jitter: ((i * 73856093) ^ (j * 19349663)) % 100 / 100
      });
    }
  }

  function cellBaseColor(cell) {
    const h = cell.avg, s = cell.slope;
    let c;
    if (cell.ridgeD < 185 && h > 42) {
      c = mix([58, 50, 70], [112, 98, 118], clamp01((h - 42) / 130));      // basalt
      const strata = 0.9 + 0.16 * Math.sin(h * 0.55 + cell.jitter * 2);
      c = shade(c, strata);                                                 // column bands
    } else if (cell.coneD < World.CONE.r + 40 && h > 26) {
      c = mix([176, 80, 54], [116, 54, 42], clamp01(h / 260));             // rust cone
      c = shade(c, 0.88 + cell.jitter * 0.26);                              // gully speckle
      if (h > 215) c = mix(c, [203, 185, 166], clamp01((h - 215) / 70));   // ash cap
    } else if (h < 3.2 && cell.lakeD < World.LAKE.r + 150) {
      c = [217, 185, 138];                                                  // shore sand
    } else {
      c = mix([96, 110, 62], [158, 132, 82], clamp01(h / 130));            // olive grass
      c = mix(c, [122, 96, 66], cell.jitter * 0.38);                       // dry patches
      if (h > 150) c = mix(c, [128, 104, 96], clamp01((h - 150) / 160));
    }
    // steep faces fall into plum shadow; sun-facing slopes warm to terracotta
    c = mix(c, PLUM, clamp01((s - 0.55) / 1.1) * 0.55);
    c = mix(c, TERRA, clamp01((s - 0.3) / 1.2) * 0.28);
    const j = 0.94 + cell.jitter * 0.12;
    return shade(c, j);
  }
  for (const cell of cells) cell.base = cell.water ? null : cellBaseColor(cell);

  // road ribbons draped on the terrain
  const roadQuads = [];
  for (const line of World.roads) {
    for (let k = 0; k < line.length - 1; k++) {
      const [ax, az] = line[k], [bx, bz] = line[k + 1];
      const dx = bx - ax, dz = bz - az, m = Math.hypot(dx, dz) || 1;
      const px = -dz / m * 3.4, pz = dx / m * 3.4;
      const quad = [[ax + px, az + pz], [ax - px, az - pz], [bx - px, bz - pz], [bx + px, bz + pz]]
        .map(([x, z]) => ({ x, y: World.heightAt(x, z) + 0.4, z }));
      roadQuads.push({ quad, cx: (ax + bx) / 2, cz: (az + bz) / 2 });
    }
  }

  // --- camera ------------------------------------------------------------------
  const cam = { x: 0, y: 0, z: 0, right: [1, 0, 0], up: [0, 1, 0], fwd: [0, 0, -1], f: 600, cx: 0, cy: 0 };
  let viewW = 1280, viewH = 720;

  function updateCamera(state, time) {
    const back = 19.5, lift = 7.4;
    const flat = { x: Math.sin(state.heading), z: -Math.cos(state.heading) };
    const pitchCam = state.pitch * 0.55;
    cam.x = state.pos.x - flat.x * Math.cos(pitchCam) * back;
    cam.z = state.pos.z - flat.z * Math.cos(pitchCam) * back;
    cam.y = state.pos.y - Math.sin(pitchCam) * back + lift;
    if (state.shake > 0) {
      cam.x += Math.sin(time * 61) * state.shake * 0.35;
      cam.y += Math.cos(time * 53) * state.shake * 0.3;
    }
    const look = {
      x: state.pos.x + flat.x * 58,
      y: state.pos.y + Math.sin(state.pitch) * 30 + 1.5,
      z: state.pos.z + flat.z * 58
    };
    let fx = look.x - cam.x, fy = look.y - cam.y, fz = look.z - cam.z;
    const fm = Math.hypot(fx, fy, fz); fx /= fm; fy /= fm; fz /= fm;
    // right = fwd x worldUp ; up = right x fwd
    let rx = -fz, rz = fx;
    const rm = Math.hypot(rx, rz) || 1; rx /= rm; rz /= rm;
    let ux = -rz * fy, uy = rz * fx - rx * fz, uz = rx * fy;
    // inherit a fifth of the bank so the horizon leans but never spins
    const a = -state.roll * 0.2, ca = Math.cos(a), sa = Math.sin(a);
    cam.right = [rx * ca + ux * sa, uy * sa, rz * ca + uz * sa];
    cam.up = [ux * ca - rx * sa, uy * ca, uz * ca - rz * sa];
    cam.fwd = [fx, fy, fz];
    cam.f = (viewH / 2) / Math.tan(31 * DEG);
    cam.cx = viewW / 2; cam.cy = viewH / 2;
  }

  function toCam(p) {
    const dx = p.x - cam.x, dy = p.y - cam.y, dz = p.z - cam.z;
    return {
      x: dx * cam.right[0] + dy * cam.right[1] + dz * cam.right[2],
      y: dx * cam.up[0] + dy * cam.up[1] + dz * cam.up[2],
      z: dx * cam.fwd[0] + dy * cam.fwd[1] + dz * cam.fwd[2]
    };
  }
  function project(c) {
    return { x: cam.cx + (c.x / c.z) * cam.f, y: cam.cy - (c.y / c.z) * cam.f, z: c.z };
  }

  // clip a camera-space polygon against the near plane, then fill it
  function fillPoly(ctx, pts, style) {
    const NEAR = 1.7;
    let poly = pts;
    if (poly.some(p => p.z < NEAR)) {
      const out = [];
      for (let i = 0; i < poly.length; i++) {
        const cur = poly[i], nxt = poly[(i + 1) % poly.length];
        if (cur.z >= NEAR) out.push(cur);
        if ((cur.z >= NEAR) !== (nxt.z >= NEAR)) {
          const t = (NEAR - cur.z) / (nxt.z - cur.z);
          out.push({ x: cur.x + (nxt.x - cur.x) * t, y: cur.y + (nxt.y - cur.y) * t, z: NEAR });
        }
      }
      poly = out;
      if (poly.length < 3) return;
    }
    ctx.beginPath();
    for (let i = 0; i < poly.length; i++) {
      const s = project(poly[i]);
      if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
    }
    ctx.closePath();
    ctx.fillStyle = style;
    ctx.fill();
  }
  const polyWorld = (ctx, verts, style) => fillPoly(ctx, verts.map(toCam), style);

  function sunDir(dusk) {
    const az = 288 * DEG, el = (15 - dusk * 8) * DEG;
    return [Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)];
  }

  // --- sky ---------------------------------------------------------------------
  function drawSky(ctx, state) {
    const d = state.dusk;
    const top = mix([46, 58, 103], [26, 30, 66], d);
    const mid = mix([126, 90, 120], [94, 58, 92], d);
    const hor = mix([242, 166, 90], [226, 112, 58], d);
    const g = ctx.createLinearGradient(0, 0, 0, viewH);
    g.addColorStop(0, css(top));
    g.addColorStop(0.52, css(mid));
    g.addColorStop(0.78, css(hor));
    g.addColorStop(1, css(mix(hor, PLUM, 0.45)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, viewW, viewH);

    const sun = sunDir(d);
    const sp = toCam({ x: cam.x + sun[0] * 3000, y: cam.y + sun[1] * 3000, z: cam.z + sun[2] * 3000 });
    if (sp.z > 0) {
      const s = project(sp);
      const glow = ctx.createRadialGradient(s.x, s.y, 4, s.x, s.y, viewH * 0.55);
      glow.addColorStop(0, 'rgba(255,224,160,0.95)');
      glow.addColorStop(0.12, 'rgba(255,190,110,0.55)');
      glow.addColorStop(1, 'rgba(255,160,90,0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, viewW, viewH);
      ctx.beginPath();
      ctx.arc(s.x, s.y, viewH * 0.035, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,238,200,0.98)';
      ctx.fill();
    }
    // early stars as dusk deepens
    if (d > 0.25) {
      ctx.fillStyle = 'rgba(255,246,225,' + ((d - 0.25) * 0.75) + ')';
      for (let i = 0; i < 110; i++) {
        const hx = Math.sin(i * 127.1) * 43758.5453, hy = Math.sin(i * 311.7) * 12543.123;
        const sx = (hx - Math.floor(hx)) * viewW;
        const sy = (hy - Math.floor(hy)) * viewH * 0.42;
        ctx.fillRect(sx, sy, 1.5, 1.5);
      }
    }
    // clouds: soft radial puffs, lit warm underneath
    for (const cloud of World.clouds) {
      const c = toCam(cloud);
      if (c.z < 60) continue;
      const s = project(c);
      const w = (cloud.w / c.z) * cam.f;
      if (s.x < -w || s.x > viewW + w || s.y < -80 || s.y > viewH) continue;
      const warm = mix([252, 210, 175], [236, 155, 132], cloud.tone);
      const body = mix(warm, [100, 78, 110], 0.4 + d * 0.3);
      for (let k = 0; k < 5; k++) {
        const ox = (k - 2) * w * 0.20, oy = Math.sin(k * 2.1 + cloud.tone * 9) * w * 0.04;
        const rx = w * (0.30 - Math.abs(k - 2) * 0.045), ry = rx * 0.34;
        ctx.save();
        ctx.translate(s.x + ox, s.y + oy);
        ctx.scale(1, ry / rx);
        const puff = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
        const col = k % 2 ? body : warm;
        puff.addColorStop(0, css(col, 0.30));
        puff.addColorStop(0.65, css(col, 0.16));
        puff.addColorStop(1, css(col, 0));
        ctx.fillStyle = puff;
        ctx.beginPath(); ctx.arc(0, 0, rx, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }
    }
  }

  // --- world geometry ------------------------------------------------------------
  function drawWorld(ctx, state, time) {
    const sun = sunDir(state.dusk);
    const fog = mix([238, 164, 104], [214, 110, 72], state.dusk);
    const items = [];
    const range2 = 1850 * 1850;

    for (const cell of cells) {
      const dx = cell.cx - cam.x, dz = cell.cz - cam.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > range2) continue;
      if (dx * cam.fwd[0] + dz * cam.fwd[2] < -260) continue;
      items.push({ d: d2, kind: 0, cell });
    }
    for (const rq of roadQuads) {
      const dx = rq.cx - cam.x, dz = rq.cz - cam.z, d2 = dx * dx + dz * dz;
      if (d2 < 1250 * 1250) items.push({ d: d2, kind: 1, rq });
    }
    for (const b of World.buildings) {
      const dx = b.x - cam.x, dz = b.z - cam.z, d2 = dx * dx + dz * dz;
      if (d2 < 1500 * 1500) items.push({ d: d2, kind: 2, b });
    }
    for (const t of World.trees) {
      const dx = t.x - cam.x, dz = t.z - cam.z, d2 = dx * dx + dz * dz;
      if (d2 < 1150 * 1150) items.push({ d: d2, kind: 3, t });
    }
    items.push({ d: Math.pow(World.RUNWAY.x - cam.x, 2) + Math.pow(805 - cam.z, 2), kind: 4 });
    World.RINGS.forEach((ring, idx) => {
      const px = -ring.dirZ, pz = ring.dirX;
      for (const side of [-1, 1]) {
        const x = ring.x + px * side * (ring.r + 7), z = ring.z + pz * side * (ring.r + 7);
        items.push({ d: Math.pow(x - cam.x, 2) + Math.pow(z - cam.z, 2), kind: 5, ring, idx, x, z });
      }
    });
    items.sort((a, b) => b.d - a.d);

    const fogMix = d2 => 1 - Math.exp(-Math.sqrt(d2) / 1180);

    for (const item of items) {
      if (item.kind === 0) {
        const cell = item.cell, i = cell.i, j = cell.j;
        const x0 = ORIGIN + i * World.CELL, z0 = ORIGIN + j * World.CELL;
        const x1 = x0 + World.CELL, z1 = z0 + World.CELL;
        if (cell.water) {
          const sparkle = 0.5 + 0.5 * Math.sin(time * 1.7 + cell.jitter * 40);
          const depth = clamp01(1 - cell.lakeD / World.LAKE.r);
          let c = mix([52, 96, 128], [24, 52, 88], depth);       // cobalt, darker mid-lake
          c = mix(c, [70, 116, 150], cell.jitter * 0.16);
          c = mix(c, [255, 190, 120], sparkle * 0.07 * (1 - state.dusk * 0.4));
          if (cell.lakeD > World.LAKE.r - 42) c = mix(c, [240, 220, 190], 0.30);
          c = mix(c, fog, fogMix(item.d) * 0.85);
          polyWorld(ctx, [
            { x: x0, y: 0, z: z0 }, { x: x1, y: 0, z: z0 },
            { x: x1, y: 0, z: z1 }, { x: x0, y: 0, z: z1 }
          ], css(c));
        } else {
          const diff = Math.max(0, cell.nx * sun[0] + cell.ny * sun[1] + cell.nz * sun[2]);
          const lit = 0.52 + diff * 0.92;
          let c = shade(cell.base, lit * (1 - state.dusk * 0.16));
          c = mix(c, fog, fogMix(item.d) * 0.8);
          const v00 = { x: x0, y: heights[j * N + i], z: z0 };
          const v10 = { x: x1, y: heights[j * N + i + 1], z: z0 };
          const v01 = { x: x0, y: heights[(j + 1) * N + i], z: z1 };
          const v11 = { x: x1, y: heights[(j + 1) * N + i + 1], z: z1 };
          polyWorld(ctx, [v00, v10, v11], css(c));
          polyWorld(ctx, [v00, v11, v01], css(shade(c, 0.965)));
        }
      } else if (item.kind === 1) {
        let c = mix([216, 196, 154], fog, fogMix(item.d) * 0.8);
        polyWorld(ctx, item.rq.quad, css(c, 0.9));
      } else if (item.kind === 2) {
        drawBuilding(ctx, item.b, sun, fog, fogMix(item.d));
      } else if (item.kind === 3) {
        drawTree(ctx, item.t, fog, fogMix(item.d));
      } else if (item.kind === 4) {
        drawRunway(ctx, state, time, fog, fogMix(item.d));
      } else if (item.kind === 5) {
        drawPylon(ctx, item, state, time, fog, fogMix(item.d));
      }
    }
    drawRings(ctx, state, time);
  }

  function boxFaces(cx, cy, cz, w, h, d, rot) {
    const cs = Math.cos(rot), sn = Math.sin(rot);
    const corner = (lx, ly, lz) => ({
      x: cx + lx * cs + lz * sn, y: cy + ly, z: cz - lx * sn + lz * cs
    });
    const hw = w / 2, hd = d / 2;
    return [
      { pts: [corner(-hw, h, -hd), corner(hw, h, -hd), corner(hw, h, hd), corner(-hw, h, hd)], n: [0, 1, 0] },
      { pts: [corner(-hw, 0, -hd), corner(hw, 0, -hd), corner(hw, h, -hd), corner(-hw, h, -hd)], n: [sn, 0, -cs] },
      { pts: [corner(hw, 0, -hd), corner(hw, 0, hd), corner(hw, h, hd), corner(hw, h, -hd)], n: [cs, 0, sn] },
      { pts: [corner(hw, 0, hd), corner(-hw, 0, hd), corner(-hw, h, hd), corner(hw, h, hd)], n: [-sn, 0, cs] },
      { pts: [corner(-hw, 0, hd), corner(-hw, 0, -hd), corner(-hw, h, -hd), corner(-hw, h, hd)], n: [-cs, 0, -sn] }
    ];
  }

  function drawBuilding(ctx, b, sun, fog, fogT) {
    const gy = World.heightAt(b.x, b.z);
    const wall = [238, 222, 192], roofC = [166, 72, 52];
    for (const face of boxFaces(b.x, gy - 0.5, b.z, b.w, b.h, b.d, b.rot)) {
      const diff = Math.max(0, face.n[0] * sun[0] + face.n[1] * sun[1] + face.n[2] * sun[2]);
      let c = shade(face.n[1] > 0.5 && !b.roof ? roofC : wall, 0.45 + diff * 0.85);
      c = mix(c, fog, fogT * 0.8);
      polyWorld(ctx, face.pts, css(c));
    }
    if (b.roof) {
      const cs = Math.cos(b.rot), sn = Math.sin(b.rot);
      const corner = (lx, ly, lz) => ({
        x: b.x + lx * cs + lz * sn, y: gy - 0.5 + ly, z: b.z - lx * sn + lz * cs
      });
      const hw = b.w / 2 + 0.8, hd = b.d / 2 + 0.8, top = b.h + b.w * 0.30;
      const ridgeL = corner(0, top, -hd), ridgeR = corner(0, top, hd);
      for (const [pts, f] of [
        [[corner(-hw, b.h, -hd), ridgeL, ridgeR, corner(-hw, b.h, hd)], 0.75],
        [[corner(hw, b.h, hd), ridgeR, ridgeL, corner(hw, b.h, -hd)], 1.05],
        [[corner(-hw, b.h, -hd), corner(hw, b.h, -hd), ridgeL], 0.9],
        [[corner(hw, b.h, hd), corner(-hw, b.h, hd), ridgeR], 0.85]
      ]) {
        polyWorld(ctx, pts, css(mix(shade(roofC, f), fog, fogT * 0.8)));
      }
    }
    // one lit window keeps the station awake
    const win = toCam({ x: b.x, y: gy + b.h * 0.55, z: b.z });
    if (win.z > 4) {
      const s = project(win);
      const r = Math.max(1.2, 90 / win.z);
      ctx.beginPath(); ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,212,119,0.9)'; ctx.fill();
    }
  }

  function drawTree(ctx, t, fog, fogT) {
    const h = 11 * t.s, w = 3.4 * t.s;
    const base = mix([44, 66, 48], [70, 84, 52], t.tone);
    const c = mix(shade(base, 0.8), fog, fogT * 0.8);
    const c2 = mix(shade(base, 1.05), fog, fogT * 0.8);
    polyWorld(ctx, [
      { x: t.x - w, y: t.y, z: t.z }, { x: t.x + w, y: t.y, z: t.z },
      { x: t.x, y: t.y + h, z: t.z }
    ], css(c));
    polyWorld(ctx, [
      { x: t.x, y: t.y, z: t.z - w }, { x: t.x, y: t.y, z: t.z + w },
      { x: t.x, y: t.y + h, z: t.z }
    ], css(c2));
  }

  function drawRunway(ctx, state, time, fog, fogT) {
    const r = World.RUNWAY, y = r.elev + 0.22;
    const hw = r.width / 2;
    const strip = [
      { x: r.x - hw, y, z: r.zFar }, { x: r.x + hw, y, z: r.zFar },
      { x: r.x + hw, y, z: r.zNear }, { x: r.x - hw, y, z: r.zNear }
    ];
    polyWorld(ctx, strip, css(mix([96, 88, 102], fog, fogT * 0.7)));
    // pale shoulders so the strip reads against dark ground
    for (const side of [-1, 1]) {
      polyWorld(ctx, [
        { x: r.x + side * hw, y: y - 0.04, z: r.zFar }, { x: r.x + side * (hw + 3.5), y: y - 0.04, z: r.zFar },
        { x: r.x + side * (hw + 3.5), y: y - 0.04, z: r.zNear }, { x: r.x + side * hw, y: y - 0.04, z: r.zNear }
      ], css(mix([196, 172, 138], fog, fogT * 0.7), 0.85));
    }
    // threshold bars at both ends
    for (const zEnd of [r.zFar + 14, r.zNear - 14]) {
      for (let k = -2; k <= 2; k++) {
        const bx = r.x + k * 6.4;
        polyWorld(ctx, [
          { x: bx - 1.5, y: y + 0.05, z: zEnd - 7 }, { x: bx + 1.5, y: y + 0.05, z: zEnd - 7 },
          { x: bx + 1.5, y: y + 0.05, z: zEnd + 7 }, { x: bx - 1.5, y: y + 0.05, z: zEnd + 7 }
        ], 'rgba(243,229,195,0.92)');
      }
    }
    // centreline dashes
    for (let z = r.zFar + 34; z < r.zNear - 30; z += 30) {
      polyWorld(ctx, [
        { x: r.x - 0.7, y: y + 0.05, z }, { x: r.x + 0.7, y: y + 0.05, z },
        { x: r.x + 0.7, y: y + 0.05, z: z + 15 }, { x: r.x - 0.7, y: y + 0.05, z: z + 15 }
      ], 'rgba(243,229,195,0.75)');
    }
    // amber edge lights, brighter once the mail is aboard for home
    const home = state.delivered >= World.RINGS.length;
    const pulse = 0.78 + 0.22 * Math.sin(time * 3);
    const lamp = (lx, ly, lz, strength, rgb) => {
      const c = toCam({ x: lx, y: ly, z: lz });
      if (c.z < 3) return;
      const s = project(c);
      const rad = Math.max(1.6, strength / c.z);
      const glow = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, rad * 3.4);
      glow.addColorStop(0, 'rgba(' + rgb + ',' + (0.97 * pulse) + ')');
      glow.addColorStop(0.35, 'rgba(' + rgb + ',0.45)');
      glow.addColorStop(1, 'rgba(' + rgb + ',0)');
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(s.x, s.y, rad * 3.4, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(s.x, s.y, Math.max(1, rad * 0.42), 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,246,225,0.98)'; ctx.fill();
    };
    for (let z = r.zFar; z <= r.zNear; z += 32) {
      for (const side of [-1, 1]) {
        lamp(r.x + side * (hw + 2.5), y + 0.9, z, home ? 330 : 210, '255,212,119');
      }
    }
    // sequenced approach lights reaching south from the threshold
    for (let k = 1; k <= 6; k++) {
      const z = r.zNear + k * 34;
      const flash = Math.pow(Math.max(0, Math.sin(time * 2.6 - k * 0.9)), 6);
      lamp(r.x, World.heightAt(r.x, z) + 1.2, z, 240 + flash * 420, '255,240,205');
      lamp(r.x - 7, World.heightAt(r.x - 7, z) + 1.2, z, 150, '255,212,119');
      lamp(r.x + 7, World.heightAt(r.x + 7, z) + 1.2, z, 150, '255,212,119');
    }
    // green threshold bar at the landing end
    for (let k = -3; k <= 3; k++) {
      lamp(r.x + k * 5.2, y + 0.7, r.zNear - 2, 230, '110,255,170');
    }
  }

  function drawPylon(ctx, item, state, time, fog, fogT) {
    const ring = item.ring;
    const gy = Math.min(World.heightAt(item.x, item.z), ring.y - ring.r - 6);
    const top = ring.y + 3;
    const stone = mix([116, 102, 104], fog, fogT * 0.8);
    const rot = Math.atan2(ring.dirX, ring.dirZ);
    for (const face of boxFaces(item.x, gy - 2, item.z, 8, top - gy + 2, 8, rot)) {
      polyWorld(ctx, face.pts, css(shade(stone, face.n[1] > 0.5 ? 1.12 : 0.7 + Math.abs(face.n[0]) * 0.34)));
    }
    // capital slab + brass collar where the ring is slung
    for (const face of boxFaces(item.x, top - 1, item.z, 10.5, 2.6, 10.5, rot)) {
      polyWorld(ctx, face.pts, css(shade(stone, face.n[1] > 0.5 ? 1.2 : 0.82)));
    }
    for (const face of boxFaces(item.x, ring.y - 2.2, item.z, 8.8, 3.4, 8.8, rot)) {
      polyWorld(ctx, face.pts, css(mix(BRASS, fog, fogT * 0.6)));
    }
    const lamp = toCam({ x: item.x, y: top + 1.6, z: item.z });
    if (lamp.z > 3) {
      const s = project(lamp);
      const active = item.idx === state.delivered;
      const rad = Math.max(1.4, (active ? 210 : 110) / lamp.z);
      const glow = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, rad * 3);
      glow.addColorStop(0, 'rgba(255,212,119,0.95)');
      glow.addColorStop(1, 'rgba(255,180,90,0)');
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(s.x, s.y, rad * 3, 0, Math.PI * 2); ctx.fill();
    }
  }

  function drawRings(ctx, state, time) {
    World.RINGS.forEach((ring, idx) => {
      const done = idx < state.delivered;
      const active = idx === state.delivered;
      const px = -ring.dirZ, pz = ring.dirX;
      const pts = [];
      const SEG = 42;
      for (let k = 0; k <= SEG; k++) {
        const a = (k / SEG) * Math.PI * 2;
        pts.push({
          x: ring.x + px * Math.cos(a) * ring.r,
          y: ring.y + Math.sin(a) * ring.r,
          z: ring.z + pz * Math.cos(a) * ring.r
        });
      }
      const centre = toCam(ring);
      if (centre.z < -ring.r) return;
      const pulse = active ? 0.85 + 0.15 * Math.sin(time * 4) : 1;
      const tube = Math.max(3, (cam.f * 2.5) / Math.max(12, centre.z));
      const stroke = (width, style) => {
        ctx.beginPath();
        let started = false;
        for (const p of pts) {
          const c = toCam(p);
          if (c.z < 2) { started = false; continue; }
          const s = project(c);
          if (!started) { ctx.moveTo(s.x, s.y); started = true; }
          else ctx.lineTo(s.x, s.y);
        }
        ctx.lineWidth = width;
        ctx.strokeStyle = style;
        ctx.stroke();
      };
      if (active) {
        // faint disc of light inside the hoop so the target reads at range
        ctx.beginPath();
        let started = false;
        for (const p of pts) {
          const c = toCam(p);
          if (c.z < 2) { started = false; continue; }
          const s = project(c);
          if (!started) { ctx.moveTo(s.x, s.y); started = true; }
          else ctx.lineTo(s.x, s.y);
        }
        ctx.closePath();
        ctx.fillStyle = 'rgba(255,205,110,' + (0.10 * pulse) + ')';
        ctx.fill();
        stroke(tube * 3.6, 'rgba(255,190,100,' + (0.22 * pulse) + ')');
      }
      stroke(tube, done ? 'rgba(110,205,180,0.9)'
        : active ? 'rgba(255,196,84,' + pulse + ')'
        : 'rgba(212,162,72,0.85)');
      stroke(Math.max(1.4, tube * 0.45), done ? 'rgba(220,255,244,0.85)' : 'rgba(255,242,210,0.95)');
      if (active && centre.z > 6) {
        const s = project(centre);
        ctx.beginPath(); ctx.arc(s.x, s.y, 3, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,240,205,0.9)'; ctx.fill();
      }
    });
  }

  // --- the mail plane --------------------------------------------------------------
  function drawPlane(ctx, state, time) {
    const f = Flight.forward();
    const right0 = [Math.cos(state.heading), 0, Math.sin(state.heading)];
    const up0 = [
      right0[1] * f.z - right0[2] * f.y,
      right0[2] * f.x - right0[0] * f.z,
      right0[0] * f.y - right0[1] * f.x
    ];
    const cr = Math.cos(state.roll), sr = Math.sin(state.roll);
    const right = [right0[0] * cr - up0[0] * sr, right0[1] * cr - up0[1] * sr, right0[2] * cr - up0[2] * sr];
    const up = [right0[0] * sr + up0[0] * cr, right0[1] * sr + up0[1] * cr, right0[2] * sr + up0[2] * cr];
    const P = (lx, ly, lz) => ({
      x: state.pos.x + right[0] * lx + up[0] * ly + f.x * lz,
      y: state.pos.y + right[1] * lx + up[1] * ly + f.y * lz,
      z: state.pos.z + right[2] * lx + up[2] * ly + f.z * lz
    });
    const sun = sunDir(state.dusk);
    const faces = [];
    const add = (pts, color, flat) => {
      // face normal from the first three points, for sun shading
      const a = pts[0], b = pts[1], c = pts[2];
      const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
      const vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const m = Math.hypot(nx, ny, nz) || 1; nx /= m; ny /= m; nz /= m;
      const diff = Math.abs(nx * sun[0] + ny * sun[1] + nz * sun[2]);
      const lit = flat != null ? flat : 0.52 + diff * 0.72;
      const camPts = pts.map(toCam);
      const depth = camPts.reduce((s, p) => s + p.z, 0) / camPts.length;
      faces.push({ camPts, style: css(shade(color, lit)), depth });
    };
    const quad = (a, b, c, d, color, flat) => add([P(...a), P(...b), P(...c), P(...d)], color, flat);

    // fuselage: six-sided loft, vermilion mail band amidships
    const stations = [
      [3.65, 0.30], [3.1, 0.52], [1.9, 0.63], [0.55, 0.66],
      [-0.35, 0.62], [-1.7, 0.48], [-3.0, 0.30], [-3.85, 0.13]
    ];
    const SIDES = 8;
    const ringPt = (st, k) => {
      const a = (k / SIDES) * Math.PI * 2 + Math.PI / SIDES;
      return [Math.cos(a) * st[1], Math.sin(a) * st[1] * 0.92 + 0.05, st[0]];
    };
    for (let s = 0; s < stations.length - 1; s++) {
      for (let k = 0; k < SIDES; k++) {
        const band = s === 3;
        const belly = Math.sin((k / SIDES) * Math.PI * 2 + Math.PI / SIDES) < -0.4;
        const color = band ? VERMILION : belly ? shade(CREAM, 0.82) : CREAM;
        quad(ringPt(stations[s], k), ringPt(stations[s], k + 1),
             ringPt(stations[s + 1], k + 1), ringPt(stations[s + 1], k), color);
      }
    }
    // cowling front + brass spinner
    quad([-0.34, 0.36, 3.66], [0.34, 0.36, 3.66], [0.34, -0.3, 3.66], [-0.34, -0.3, 3.66], CHARCOAL);
    // canopy
    quad([-0.42, 0.52, 2.0], [0.42, 0.52, 2.0], [0.36, 1.02, 1.15], [-0.36, 1.02, 1.15], [38, 64, 78]);
    quad([-0.42, 0.52, 2.0], [-0.36, 1.02, 1.15], [-0.36, 0.98, 0.55], [-0.44, 0.5, 0.55], [30, 52, 66]);
    quad([0.42, 0.52, 2.0], [0.44, 0.5, 0.55], [0.36, 0.98, 0.55], [0.36, 1.02, 1.15], [30, 52, 66]);
    quad([-0.36, 1.02, 1.15], [0.36, 1.02, 1.15], [0.36, 0.98, 0.55], [-0.36, 0.98, 0.55], [52, 88, 104]);

    // high wing with vermilion tips, slight dihedral
    const wingPanel = (x0, x1, color) => {
      const y0 = 0.78 + Math.abs(x0) * 0.045, y1 = 0.78 + Math.abs(x1) * 0.045;
      quad([x0, y0, 1.05], [x1, y1, 1.05], [x1, y1, -0.62], [x0, y0, -0.62], color);          // top
      quad([x0, y0 - 0.15, -0.62], [x1, y1 - 0.15, -0.62], [x1, y1 - 0.15, 1.05], [x0, y0 - 0.15, 1.05], shade(color, 0.78)); // underside
      quad([x0, y0 - 0.15, 1.05], [x1, y1 - 0.15, 1.05], [x1, y1, 1.05], [x0, y0, 1.05], shade(color, 0.9)); // leading edge
    };
    wingPanel(-4.35, 4.35, CREAM);
    wingPanel(4.35, 5.65, VERMILION);
    wingPanel(-5.65, -4.35, VERMILION);
    // cabane + lift struts
    for (const side of [-1, 1]) {
      quad([side * 0.4, 0.45, 0.9], [side * 0.48, 0.45, 0.9], [side * 2.5, 0.82, 0.75], [side * 2.42, 0.82, 0.75], CHARCOAL);
      quad([side * 0.45, -0.35, 0.8], [side * 0.53, -0.35, 0.8], [side * 2.6, 0.8, 0.55], [side * 2.52, 0.8, 0.55], CHARCOAL);
    }
    // tail: vermilion fin, cream stabiliser
    quad([-0.07, 0.25, -3.95], [0.07, 0.25, -3.95], [0.07, 1.75, -3.55], [-0.07, 1.75, -3.55], VERMILION);
    quad([-0.07, 0.3, -2.75], [0.07, 0.3, -2.75], [0.07, 1.75, -3.55], [-0.07, 1.75, -3.55], shade(VERMILION, 0.92));
    quad([-2.05, 0.32, -3.15], [2.05, 0.32, -3.15], [2.05, 0.32, -3.95], [-2.05, 0.32, -3.95], CREAM);
    quad([-2.05, 0.2, -3.95], [2.05, 0.2, -3.95], [2.05, 0.2, -3.15], [-2.05, 0.2, -3.15], shade(CREAM, 0.8));
    // landing gear
    for (const side of [-1, 1]) {
      quad([side * 0.5, -0.45, 1.25], [side * 0.58, -0.45, 1.25], [side * 1.02, -1.5, 1.3], [side * 0.94, -1.5, 1.3], CHARCOAL);
      quad([side * 0.5, -0.45, 0.55], [side * 0.58, -0.45, 0.55], [side * 1.02, -1.5, 1.3], [side * 0.94, -1.5, 1.3], CHARCOAL);
      const wheel = [];
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * Math.PI * 2;
        wheel.push(P(side * 1.02, -1.62 + Math.sin(a) * 0.44, 1.3 + Math.cos(a) * 0.44));
      }
      add(wheel, [30, 27, 34], 0.9);
      const hub = [];
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        hub.push(P(side * 1.06, -1.62 + Math.sin(a) * 0.18, 1.3 + Math.cos(a) * 0.18));
      }
      add(hub, BRASS, 1.0);
    }
    // navigation lights: port red, starboard green, tail white
    const navLight = (lx, ly, lz, color) => {
      const c = toCam(P(lx, ly, lz));
      if (c.z < 1) return;
      const s = project(c);
      const r = Math.max(1.6, 46 / c.z);
      const glow = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, r * 3);
      glow.addColorStop(0, color);
      glow.addColorStop(1, 'rgba(0,0,0,0)');
      faces.push({ glow: { x: s.x, y: s.y, r: r * 3, style: glow }, depth: c.z - 0.5 });
    };
    navLight(-5.65, 1.0, 0.2, 'rgba(255,70,50,0.95)');
    navLight(5.65, 1.0, 0.2, 'rgba(80,255,150,0.95)');
    navLight(0, 0.35, -3.95, 'rgba(255,246,225,0.95)');

    faces.sort((a, b) => b.depth - a.depth);
    for (const face of faces) {
      if (face.glow) {
        ctx.fillStyle = face.glow.style;
        ctx.beginPath(); ctx.arc(face.glow.x, face.glow.y, face.glow.r, 0, Math.PI * 2); ctx.fill();
      } else {
        fillPoly(ctx, face.camPts, face.style);
      }
    }

    // propeller: blurred disc + two blades + spinner, drawn last (nearest)
    const hubC = toCam(P(0, 0.05, 3.78));
    if (hubC.z > 1) {
      const s = project(hubC);
      const r = (1.32 / hubC.z) * cam.f;
      ctx.beginPath(); ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(40,34,48,0.20)'; ctx.fill();
      ctx.strokeStyle = 'rgba(60,50,66,0.35)'; ctx.lineWidth = 2; ctx.stroke();
      const a = state.propAngle;
      ctx.strokeStyle = 'rgba(46,38,52,0.85)';
      ctx.lineWidth = Math.max(2, r * 0.10);
      ctx.beginPath();
      ctx.moveTo(s.x - Math.cos(a) * r * 0.96, s.y - Math.sin(a) * r * 0.96);
      ctx.lineTo(s.x + Math.cos(a) * r * 0.96, s.y + Math.sin(a) * r * 0.96);
      ctx.stroke();
      ctx.beginPath(); ctx.arc(s.x, s.y, Math.max(2.5, r * 0.16), 0, Math.PI * 2);
      ctx.fillStyle = css(BRASS); ctx.fill();
    }
  }

  // --- HUD -------------------------------------------------------------------------
  function gauge(ctx, x, y, r, value, max, label, unit, dangerFrom) {
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = '#241e30'; ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = css(BRASS); ctx.stroke();
    const start = Math.PI * 0.75, sweep = Math.PI * 1.5;
    for (let k = 0; k <= 10; k++) {
      const a = start + (k / 10) * sweep;
      const inner = k % 5 === 0 ? r * 0.72 : r * 0.82;
      ctx.beginPath();
      ctx.moveTo(x + Math.cos(a) * inner, y + Math.sin(a) * inner);
      ctx.lineTo(x + Math.cos(a) * r * 0.92, y + Math.sin(a) * r * 0.92);
      ctx.lineWidth = k % 5 === 0 ? 2.4 : 1.2;
      ctx.strokeStyle = dangerFrom != null && (k / 10) * max >= dangerFrom
        ? 'rgba(255,110,80,0.95)' : 'rgba(243,229,195,0.85)';
      ctx.stroke();
    }
    const va = start + clamp01(value / max) * sweep;
    ctx.beginPath();
    ctx.moveTo(x - Math.cos(va) * r * 0.18, y - Math.sin(va) * r * 0.18);
    ctx.lineTo(x + Math.cos(va) * r * 0.8, y + Math.sin(va) * r * 0.8);
    ctx.lineWidth = 3.4; ctx.strokeStyle = css(AMBER); ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fillStyle = css(BRASS); ctx.fill();
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(243,229,195,0.78)';
    ctx.font = '700 9.5px "Avenir Next", system-ui, sans-serif';
    ctx.fillText(label, x, y - r * 0.42);
    ctx.fillStyle = '#fff3d6';
    ctx.font = '700 19px "Avenir Next", system-ui, sans-serif';
    ctx.fillText(Math.round(value) + '', x, y + r * 0.62);
    ctx.fillStyle = 'rgba(243,229,195,0.62)';
    ctx.font = '600 9px "Avenir Next", system-ui, sans-serif';
    ctx.fillText(unit, x, y + r * 0.62 + 12);
  }

  function drawHUD(ctx, state, time) {
    const obj = Flight.objective();
    const dist = Flight.objectiveDistance();

    // compass tape
    const tapeW = Math.min(460, viewW * 0.42), tapeX = viewW / 2 - tapeW / 2, tapeY = 16;
    ctx.fillStyle = 'rgba(26,21,38,0.62)';
    roundRect(ctx, tapeX, tapeY, tapeW, 40, 9); ctx.fill();
    ctx.strokeStyle = 'rgba(201,151,63,0.55)'; ctx.lineWidth = 1; ctx.stroke();
    const headingDeg = ((state.heading / DEG) % 360 + 360) % 360;
    const pxPerDeg = tapeW / 110;
    ctx.save();
    ctx.beginPath(); ctx.rect(tapeX + 4, tapeY, tapeW - 8, 40); ctx.clip();
    ctx.textAlign = 'center';
    for (let d = -75; d <= 75; d += 5) {
      const world = Math.round((headingDeg + d) / 5) * 5;
      const off = ((world - headingDeg + 540) % 360) - 180;
      const x = viewW / 2 + off * pxPerDeg;
      const norm = ((world % 360) + 360) % 360;
      const major = norm % 30 === 0;
      ctx.beginPath();
      ctx.moveTo(x, tapeY + 30); ctx.lineTo(x, tapeY + (major ? 18 : 24));
      ctx.strokeStyle = 'rgba(243,229,195,0.8)'; ctx.lineWidth = major ? 2 : 1; ctx.stroke();
      if (major) {
        const label = norm === 0 ? 'N' : norm === 90 ? 'E' : norm === 180 ? 'S' : norm === 270 ? 'W' : String(norm / 10);
        ctx.fillStyle = norm % 90 === 0 ? css(AMBER) : 'rgba(243,229,195,0.9)';
        ctx.font = '700 13px "Avenir Next", system-ui, sans-serif';
        ctx.fillText(label, x, tapeY + 15);
      }
    }
    // objective bearing marker on the tape
    const bearing = Math.atan2(obj.x - state.pos.x, -(obj.z - state.pos.z)) / DEG;
    const boff = ((bearing - headingDeg + 540) % 360) - 180;
    const bx = viewW / 2 + Math.max(-tapeW / 2 + 12, Math.min(tapeW / 2 - 12, boff * pxPerDeg));
    ctx.beginPath();
    ctx.moveTo(bx, tapeY + 27); ctx.lineTo(bx - 6, tapeY + 36); ctx.lineTo(bx + 6, tapeY + 36);
    ctx.closePath(); ctx.fillStyle = css(AMBER); ctx.fill();
    ctx.restore();
    ctx.beginPath();
    ctx.moveTo(viewW / 2 - 7, tapeY + 40); ctx.lineTo(viewW / 2 + 7, tapeY + 40); ctx.lineTo(viewW / 2, tapeY + 49);
    ctx.closePath(); ctx.fillStyle = '#fff3d6'; ctx.fill();
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,243,214,0.95)';
    ctx.font = '700 12px "Avenir Next", system-ui, sans-serif';
    ctx.fillText(String(Math.round(headingDeg)).padStart(3, '0') + '°', viewW / 2, tapeY + 64);

    // objective card, top-left
    const cardW = 252;
    ctx.fillStyle = 'rgba(26,21,38,0.62)';
    roundRect(ctx, 16, 16, cardW, 104, 12); ctx.fill();
    ctx.strokeStyle = 'rgba(201,151,63,0.55)'; ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillStyle = css(AMBER);
    ctx.font = '700 11px "Avenir Next", system-ui, sans-serif';
    ctx.fillText('C A L D E R A   P O S T', 32, 40);
    ctx.fillStyle = '#fff3d6';
    ctx.font = '600 18px Georgia, serif';
    ctx.fillText(obj.name, 32, 66);
    ctx.font = '700 15px "Avenir Next", system-ui, sans-serif';
    ctx.fillStyle = 'rgba(243,229,195,0.9)';
    ctx.fillText(Math.round(dist) + ' m', 32, 94);
    for (let k = 0; k < 3; k++) {
      ctx.beginPath();
      ctx.arc(140 + k * 27, 88, 8.5, 0, Math.PI * 2);
      if (k < state.delivered) { ctx.fillStyle = css(AMBER); ctx.fill(); }
      else { ctx.strokeStyle = 'rgba(243,229,195,0.7)'; ctx.lineWidth = 2; ctx.stroke(); }
    }
    ctx.fillStyle = 'rgba(243,229,195,0.75)';
    ctx.font = '600 10.5px "Avenir Next", system-ui, sans-serif';
    ctx.fillText(state.delivered + ' / 3 delivered', 140, 108);

    // objective marker in the world, clamped to the screen edge
    const oc = toCam(obj);
    let mx, my, onScreen = false;
    if (oc.z > 4) {
      const s = project(oc);
      mx = s.x; my = s.y;
      onScreen = mx > 30 && mx < viewW - 30 && my > 70 && my < viewH - 130;
    } else {
      mx = viewW / 2 + (oc.x >= 0 ? 1 : -1) * viewW * 0.4;
      my = viewH * 0.42;
    }
    mx = Math.max(34, Math.min(viewW - 34, mx));
    my = Math.max(84, Math.min(viewH - 140, my));
    const pulse = 1 + 0.16 * Math.sin(time * 4);
    ctx.save();
    ctx.translate(mx, my); ctx.rotate(Math.PI / 4);
    ctx.strokeStyle = css(AMBER, 0.95); ctx.lineWidth = 2.4;
    ctx.strokeRect(-8 * pulse, -8 * pulse, 16 * pulse, 16 * pulse);
    ctx.restore();
    if (!onScreen) {
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(255,243,214,0.92)';
      ctx.font = '700 12px "Avenir Next", system-ui, sans-serif';
      ctx.fillText(Math.round(dist) + ' m', mx, my + 28);
    }

    // centre reticle + mouse marker
    ctx.beginPath(); ctx.arc(viewW / 2, viewH / 2, 13, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,243,214,0.4)'; ctx.lineWidth = 1.4; ctx.stroke();
    ctx.beginPath(); ctx.arc(viewW / 2, viewH / 2, 1.8, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,243,214,0.7)'; ctx.fill();
    if (Flight.input.mouseSeen && state.mode === 'flying') {
      const px = viewW / 2 + Flight.input.mouseX * viewW * 0.32;
      const py = viewH / 2 + Flight.input.mouseY * viewH * 0.32;
      ctx.beginPath(); ctx.arc(px, py, 7, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,212,119,0.85)'; ctx.lineWidth = 1.8; ctx.stroke();
    }

    // message banner
    if (state.messageT > 0 && state.message) {
      const alpha = Math.min(1, state.messageT / 0.6);
      ctx.textAlign = 'center';
      ctx.font = '600 21px Georgia, serif';
      const w = ctx.measureText(state.message).width + 44;
      ctx.fillStyle = 'rgba(26,21,38,' + (0.66 * alpha) + ')';
      roundRect(ctx, viewW / 2 - w / 2, viewH * 0.16, w, 42, 21); ctx.fill();
      ctx.fillStyle = 'rgba(255,243,214,' + alpha + ')';
      ctx.fillText(state.message, viewW / 2, viewH * 0.16 + 28);
    }

    // bottom instrument bar
    const barH = 104, barY = viewH - barH;
    const grad = ctx.createLinearGradient(0, barY, 0, viewH);
    grad.addColorStop(0, 'rgba(30,24,42,0.88)');
    grad.addColorStop(1, 'rgba(18,14,28,0.96)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, barY, viewW, barH);
    ctx.fillStyle = css(BRASS, 0.8);
    ctx.fillRect(0, barY, viewW, 2);

    const agl = Math.max(0, state.pos.y - World.heightAt(state.pos.x, state.pos.z));
    gauge(ctx, 86, barY + 52, 42, state.speed, 90, 'AIRSPEED', 'm/s', 76);
    gauge(ctx, 206, barY + 52, 42, state.pos.y, 400, 'ALTITUDE', 'm', null);

    // throttle + vertical speed, centre-left
    const tx = 286, tw = Math.min(210, viewW * 0.18);
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(243,229,195,0.75)';
    ctx.font = '700 10px "Avenir Next", system-ui, sans-serif';
    ctx.fillText('THROTTLE  W / S', tx, barY + 30);
    ctx.fillStyle = 'rgba(243,229,195,0.18)';
    roundRect(ctx, tx, barY + 38, tw, 12, 6); ctx.fill();
    ctx.fillStyle = css(AMBER);
    if (state.throttle > 0.01) { roundRect(ctx, tx, barY + 38, tw * state.throttle, 12, 6); ctx.fill(); }
    ctx.fillStyle = 'rgba(243,229,195,0.75)';
    ctx.fillText('VERTICAL  ' + (state.vy >= 0 ? '+' : '') + state.vy.toFixed(1) + ' m/s', tx, barY + 72);
    ctx.fillText('GROUND  ' + Math.round(agl) + ' m below', tx, barY + 90);
    if (!state.onGround && state.speed < 27) {
      ctx.fillStyle = 'rgba(255,110,80,' + (0.65 + 0.35 * Math.sin(time * 9)) + ')';
      ctx.font = '800 15px "Avenir Next", system-ui, sans-serif';
      ctx.fillText('STALL', tx + tw + 22, barY + 50);
    }

    // score block, right
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(243,229,195,0.75)';
    ctx.font = '700 10px "Avenir Next", system-ui, sans-serif';
    ctx.fillText('SCORE', viewW - 28, barY + 30);
    ctx.fillStyle = '#fff3d6';
    ctx.font = '700 34px Georgia, serif';
    ctx.fillText(String(state.score), viewW - 28, barY + 66);
    ctx.fillStyle = 'rgba(243,229,195,0.7)';
    ctx.font = '600 12px "Avenir Next", system-ui, sans-serif';
    const mins = Math.floor(state.elapsed / 60), secs = Math.floor(state.elapsed % 60);
    ctx.fillText('best ' + Math.max(state.best, state.score) + '   ·   ' + mins + ':' + String(secs).padStart(2, '0'),
      viewW - 28, barY + 88);

    // controls hint
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,243,214,0.55)';
    ctx.font = '600 11.5px "Avenir Next", system-ui, sans-serif';
    ctx.fillText('mouse / arrows steer · W S throttle · space brake · R restart · M sound',
      viewW / 2, barY - 12);
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawOverlay(ctx, state) {
    if (state.mode === 'flying') return;
    ctx.fillStyle = 'rgba(20,15,32,0.42)';
    ctx.fillRect(0, 0, viewW, viewH);
    const w = Math.min(620, viewW * 0.86), h = state.mode === 'ready' ? 330 : 300;
    const x = viewW / 2 - w / 2, y = viewH / 2 - h / 2 - 30;
    ctx.fillStyle = 'rgba(28,22,40,0.92)';
    roundRect(ctx, x, y, w, h, 18); ctx.fill();
    ctx.strokeStyle = css(BRASS, 0.85); ctx.lineWidth = 1.6; ctx.stroke();
    ctx.textAlign = 'center';

    if (state.mode === 'ready') {
      ctx.fillStyle = css(AMBER);
      ctx.font = '700 12px "Avenir Next", system-ui, sans-serif';
      ctx.fillText('T H E   L A S T   L I G H T   E X P R E S S', viewW / 2, y + 46);
      ctx.fillStyle = '#fff3d6';
      ctx.font = '700 44px Georgia, serif';
      ctx.fillText('Caldera Post', viewW / 2, y + 96);
      ctx.font = 'italic 16px Georgia, serif';
      ctx.fillStyle = 'rgba(243,229,195,0.88)';
      ctx.fillText('Three mail rings before dark, then home to the lit strip.', viewW / 2, y + 128);
      ctx.font = '600 14.5px "Avenir Next", system-ui, sans-serif';
      ctx.fillStyle = 'rgba(243,229,195,0.92)';
      const lines = [
        'W / S — throttle        mouse or arrow keys — bank and climb',
        'Thread each brass ring: 200 pts, plus up to 100 for the centre.',
        'Land home under 38 m/s, gently, for the final 400.  Best possible 1300.'
      ];
      lines.forEach((line, i) => ctx.fillText(line, viewW / 2, y + 172 + i * 30));
      ctx.fillStyle = css(AMBER);
      ctx.font = '700 16px "Avenir Next", system-ui, sans-serif';
      ctx.fillText('Hold W to roll — she lifts off past 28 m/s', viewW / 2, y + h - 34);
    } else if (state.mode === 'done') {
      ctx.fillStyle = css(AMBER);
      ctx.font = '700 12px "Avenir Next", system-ui, sans-serif';
      ctx.fillText('R O U T E   C O M P L E T E', viewW / 2, y + 48);
      ctx.fillStyle = '#fff3d6';
      ctx.font = '700 40px Georgia, serif';
      ctx.fillText('The mail is home', viewW / 2, y + 98);
      ctx.font = '600 16px "Avenir Next", system-ui, sans-serif';
      ctx.fillStyle = 'rgba(243,229,195,0.92)';
      const land = state.landing ? state.landing.points : 0;
      ctx.fillText('Rings ' + (state.score - land) + '   ·   Landing ' + land +
        (state.landing ? ' (' + state.landing.note + ')' : ''), viewW / 2, y + 142);
      ctx.font = '700 30px Georgia, serif';
      ctx.fillStyle = css(AMBER);
      ctx.fillText(state.score + ' / 1300', viewW / 2, y + 192);
      ctx.font = '600 14px "Avenir Next", system-ui, sans-serif';
      ctx.fillStyle = 'rgba(243,229,195,0.85)';
      ctx.fillText('Best ' + state.best + ' — press R to fly the route again', viewW / 2, y + h - 40);
    } else if (state.mode === 'crashed') {
      ctx.fillStyle = 'rgba(255,140,105,0.95)';
      ctx.font = '700 12px "Avenir Next", system-ui, sans-serif';
      ctx.fillText('R O U T E   I N T E R R U P T E D', viewW / 2, y + 48);
      ctx.fillStyle = '#fff3d6';
      ctx.font = '700 36px Georgia, serif';
      ctx.fillText('Down in the caldera', viewW / 2, y + 98);
      ctx.font = 'italic 16px Georgia, serif';
      ctx.fillStyle = 'rgba(243,229,195,0.9)';
      ctx.fillText(state.crashReason || '', viewW / 2, y + 136);
      ctx.font = '600 15px "Avenir Next", system-ui, sans-serif';
      ctx.fillText('Delivered ' + state.delivered + ' / 3 · Score ' + state.score + ' · Best ' + state.best,
        viewW / 2, y + 180);
      ctx.fillStyle = css(AMBER);
      ctx.font = '700 16px "Avenir Next", system-ui, sans-serif';
      ctx.fillText('Press R — the post waits for no one', viewW / 2, y + h - 40);
    }
  }

  function draw(ctx, state, time) {
    updateCamera(state, time);
    drawSky(ctx, state);
    drawWorld(ctx, state, time);
    drawPlane(ctx, state, time);
    // soft vignette
    const v = ctx.createRadialGradient(viewW / 2, viewH / 2, viewH * 0.42, viewW / 2, viewH / 2, viewH * 0.95);
    v.addColorStop(0, 'rgba(20,14,30,0)');
    v.addColorStop(1, 'rgba(20,14,30,0.34)');
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, viewW, viewH);
    drawHUD(ctx, state, time);
    drawOverlay(ctx, state);
  }

  function resize(w, h) { viewW = w; viewH = h; }

  return { draw, resize };
})();
