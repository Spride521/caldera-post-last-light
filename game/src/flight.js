// Caldera Post — flight model, input, scoring. Fixed-step arcade physics.
'use strict';

const Flight = (() => {
  const DEG = Math.PI / 180;
  const MAX_ROLL = 55 * DEG, MAX_PITCH = 25 * DEG;
  const STALL = 24, VMAX = 88, GEAR_H = 2.1;

  const state = {
    mode: 'ready',            // ready | flying | done | crashed
    pos: { x: 0, y: 0, z: 0 },
    heading: 0, pitch: 0, roll: 0,
    speed: 0, throttle: 0, vy: 0,
    onGround: true,
    delivered: 0, score: 0, best: 0,
    elapsed: 0, dusk: 0,
    message: '', messageT: 0,
    landing: null,            // {points, note} once scored
    shake: 0, propAngle: 0,
    prevPos: { x: 0, y: 0, z: 0 }
  };

  const input = {
    mouseX: 0, mouseY: 0, mouseSeen: false,
    keys: {}, brake: false
  };

  function loadBest() {
    try {
      const v = window.localStorage.getItem('caldera-post-best');
      state.best = v ? parseInt(v, 10) || 0 : 0;
    } catch (e) { state.best = 0; }
  }
  function saveBest() {
    if (state.score > state.best) {
      state.best = state.score;
      try { window.localStorage.setItem('caldera-post-best', String(state.best)); }
      catch (e) { /* file:// may deny storage; best still shows for the session */ }
    }
  }

  function reset() {
    const r = World.RUNWAY;
    state.mode = 'ready';
    state.pos = { x: r.x, y: r.elev + GEAR_H, z: r.zNear - 42 };
    state.prevPos = { ...state.pos };
    state.heading = 0; state.pitch = 0; state.roll = 0;
    state.speed = 0; state.throttle = 0; state.vy = 0;
    state.onGround = true;
    state.delivered = 0; state.score = 0;
    state.elapsed = 0; state.dusk = 0;
    state.message = ''; state.messageT = 0;
    state.landing = null; state.shake = 0;
  }

  function say(text) { state.message = text; state.messageT = 3.2; }

  function forward() {
    const cp = Math.cos(state.pitch);
    return {
      x: Math.sin(state.heading) * cp,
      y: Math.sin(state.pitch),
      z: -Math.cos(state.heading) * cp
    };
  }

  function targetRing() {
    return state.delivered < World.RINGS.length ? World.RINGS[state.delivered] : null;
  }
  function objective() {
    const ring = targetRing();
    if (ring) return { name: ring.name, x: ring.x, y: ring.y, z: ring.z };
    return { name: 'Home Runway', x: World.RUNWAY.x, y: World.RUNWAY.elev, z: 905 };
  }
  function objectiveDistance() {
    const o = objective();
    return Math.hypot(o.x - state.pos.x, o.y - state.pos.y, o.z - state.pos.z);
  }

  // segment vs ring plane: catches a fast pass that skips the disc in one step
  function checkRing() {
    const ring = targetRing();
    if (!ring || state.onGround) return;
    const n = { x: ring.dirX, y: 0, z: ring.dirZ };
    const a = state.prevPos, b = state.pos;
    const da = (a.x - ring.x) * n.x + (a.z - ring.z) * n.z;
    const db = (b.x - ring.x) * n.x + (b.z - ring.z) * n.z;
    if (da === 0 || (da < 0) === (db < 0)) return;
    const t = da / (da - db);
    const hx = a.x + (b.x - a.x) * t;
    const hy = a.y + (b.y - a.y) * t;
    const hz = a.z + (b.z - a.z) * t;
    const off = Math.hypot(hx - ring.x, hy - ring.y, hz - ring.z);
    if (off <= ring.r) {
      const bonus = Math.round(100 * (1 - off / ring.r));
      state.score += 200 + bonus;
      state.delivered += 1;
      state.dusk = Math.min(1, state.delivered / 3);
      if (typeof Sound !== 'undefined') Sound.chime(state.delivered);
      if (state.delivered >= World.RINGS.length) {
        say('All mail delivered — bring her home. Land under 38 m/s.');
      } else {
        say(ring.name + ' delivered  +' + (200 + bonus));
      }
    } else if (off <= ring.r * 2.6) {
      say('So close — circle back through the ring.');
    }
  }

  function touchdown(sinkRate) {
    const r = World.RUNWAY;
    const onStrip = World.onRunway(state.pos.x, state.pos.z, 4);
    const aligned = Math.abs(Math.sin(state.heading)) < 0.45;
    if (state.delivered >= World.RINGS.length && !state.landing) {
      if (onStrip && aligned) {
        let points = 400;
        const notes = [];
        if (state.speed >= 38) { points -= Math.min(200, (state.speed - 38) * 14); notes.push('fast'); }
        if (sinkRate >= 3) { points -= Math.min(200, (sinkRate - 3) * 55); notes.push('firm'); }
        points = Math.max(60, Math.round(points));
        state.landing = { points, note: notes.length ? notes.join(' + ') : 'greased it' };
        state.score += points;
        say('Touchdown +' + points + ' — roll to a stop.');
        if (typeof Sound !== 'undefined') Sound.thud();
      } else if (!onStrip) {
        say('That is not the runway — take off and try again.');
      } else {
        say('On the strip but not lined up — align with the runway and try again.');
      }
    } else if (onStrip && state.delivered > 0) {
      say('Mail still aboard — the rings come first.');
    }
  }

  function crash(reason) {
    state.mode = 'crashed';
    state.crashReason = reason;
    state.shake = 1;
    saveBest();
    if (typeof Sound !== 'undefined') {
      Sound.engine(0, 0, 'crashed');
      Sound.crash();
    }
  }

  function step(dt) {
    if (state.mode === 'done' || state.mode === 'crashed') {
      state.propAngle += dt * (state.mode === 'done' ? 2 : 0);
      return;
    }
    if (state.mode === 'flying') state.elapsed += dt;
    if (state.messageT > 0) state.messageT -= dt;
    state.shake = Math.max(0, state.shake - dt * 1.6);

    // --- controls: mouse offset from centre, arrows mirror it --------------
    let wantRoll = 0, wantPitch = 0;
    if (input.mouseSeen) {
      const dead = 0.07;
      const mx = Math.abs(input.mouseX) < dead ? 0 : input.mouseX;
      const my = Math.abs(input.mouseY) < dead ? 0 : input.mouseY;
      wantRoll = mx * MAX_ROLL;
      wantPitch = -my * MAX_PITCH;
    }
    if (input.keys.ArrowLeft) wantRoll = -MAX_ROLL * 0.85;
    if (input.keys.ArrowRight) wantRoll = MAX_ROLL * 0.85;
    if (input.keys.ArrowUp) wantPitch = MAX_PITCH * 0.8;
    if (input.keys.ArrowDown) wantPitch = -MAX_PITCH * 0.8;

    if (input.keys.KeyW) state.throttle = Math.min(1, state.throttle + dt * 0.55);
    if (input.keys.KeyS) state.throttle = Math.max(0, state.throttle - dt * 0.7);
    input.brake = !!input.keys.Space;

    if (state.mode === 'ready' && (state.throttle > 0.05 || state.speed > 0.5)) {
      state.mode = 'flying';
    }

    const groundY = World.heightAt(state.pos.x, state.pos.z);
    const heightAbove = state.pos.y - GEAR_H - groundY;

    if (state.onGround) {
      state.roll += (0 - state.roll) * Math.min(1, dt * 6);
      const canRotate = state.speed > 27 && !state.landing;
      const targetPitch = canRotate ? Math.max(0, wantPitch) : 0;
      state.pitch += (targetPitch - state.pitch) * Math.min(1, dt * 3.2);
      // nose-wheel steering at taxi speed, rudder as she gathers pace
      const steer = (wantRoll / MAX_ROLL) * (state.speed < 12 ? 0.5 : 0.16);
      state.heading += steer * dt * Math.min(1, state.speed / 9);
      if (state.landing) state.throttle = Math.max(0, state.throttle - dt * 0.8);
      const thrust = state.throttle * 8.6;
      const drag = 0.0038 * state.speed * state.speed + (input.brake ? 6.5 : 1.15);
      state.speed = Math.max(0, state.speed + (thrust - drag) * dt);
      const f = forward();
      state.prevPos = { ...state.pos };
      state.pos.x += Math.sin(state.heading) * state.speed * dt;
      state.pos.z += -Math.cos(state.heading) * state.speed * dt;
      const groundHere = World.heightAt(state.pos.x, state.pos.z);
      if (groundHere < World.WATER_Y) {
        // rolled into the lake: the water surface is the contact plane
        state.pos.y = World.WATER_Y + GEAR_H;
        state.vy = 0;
        crash('She ditched in the caldera lake.');
        return;
      }
      state.pos.y = groundHere + GEAR_H;
      state.vy = 0;
      if (canRotate && state.pitch > 0.07 && f.y > 0.05) {
        state.onGround = false;
        if (state.delivered === 0 && state.score === 0) {
          say('Airborne. First ring: ' + World.RINGS[0].name + '.');
        }
      }
      if (state.landing && state.speed < 1.2) {
        state.mode = 'done';
        saveBest();
      }
    } else {
      // --- airborne ---------------------------------------------------------
      const authority = Math.min(1, state.speed / 34);
      state.roll += (wantRoll * authority - state.roll) * Math.min(1, dt * 2.6);
      state.pitch += (wantPitch - state.pitch) * Math.min(1, dt * 2.2);
      if (state.speed < STALL) {
        state.pitch -= dt * 0.55;               // nose drops in the stall
        state.shake = Math.max(state.shake, 0.35);
      }
      state.pitch = Math.max(-0.62, Math.min(0.55, state.pitch));
      const turnRate = 9.81 * Math.tan(state.roll) / Math.max(20, state.speed);
      state.heading += turnRate * dt;

      const thrust = state.throttle * 10.5;
      const drag = 0.0016 * state.speed * state.speed
                 + 1.9 * Math.pow(Math.sin(state.roll), 2);
      const gravityAlongPath = -9.81 * Math.sin(state.pitch) * 0.92;
      state.speed += (thrust - drag + gravityAlongPath) * dt;
      state.speed = Math.max(9, Math.min(VMAX, state.speed));

      const lift = Math.min(1, Math.pow(state.speed / 30, 2));
      const f = forward();
      state.vy = state.speed * f.y * lift - (1 - lift) * 7.5;
      state.prevPos = { ...state.pos };
      state.pos.x += f.x * state.speed * dt;
      state.pos.z += f.z * state.speed * dt;
      state.pos.y += state.vy * dt;
      checkRing();

      const gy = World.heightAt(state.pos.x, state.pos.z);
      // over water the surface itself is the contact plane, not the lake bed
      const surfaceY = gy < World.WATER_Y ? World.WATER_Y : gy;
      if (state.pos.y - GEAR_H <= surfaceY) {
        const sink = -state.vy;
        const slope = World.slopeAt(state.pos.x, state.pos.z);
        const steep = Math.hypot(slope.dx, slope.dz) > 0.55;
        state.pos.y = surfaceY + GEAR_H;
        if (gy < World.WATER_Y) { crash('She ditched in the caldera lake.'); return; }
        if (sink > 7.5) { crash('That arrival bent the undercarriage.'); return; }
        if (steep && state.speed > 26) { crash('The hillside arrived first.'); return; }
        state.onGround = true;
        state.shake = Math.max(state.shake, Math.min(0.7, sink / 9));
        touchdown(sink);
        state.pitch = Math.min(state.pitch, 0.04);
      }
      // soft ceiling so the valley stays the stage
      if (state.pos.y > 640) state.pos.y = 640;
    }

    state.propAngle += dt * (4 + state.throttle * 46 + state.speed * 0.12);
    if (typeof Sound !== 'undefined') Sound.engine(state.throttle, state.speed, state.mode);
  }

  // pose the aircraft for a screenshot / test without touching the course rules
  function pose(p) {
    state.mode = 'flying';
    state.pos = { x: p.x, y: p.y, z: p.z };
    state.prevPos = { ...state.pos };
    state.heading = p.heading || 0;
    state.pitch = p.pitch || 0;
    state.roll = p.roll || 0;
    state.speed = p.speed || 42;
    state.throttle = p.throttle != null ? p.throttle : 0.62;
    state.onGround = false;
    state.delivered = p.delivered || 0;
    state.score = p.score || 0;
    state.dusk = p.dusk != null ? p.dusk : state.delivered / 3;
    state.elapsed = p.elapsed || 0;
    state.landing = null;
    state.message = p.message || '';
    state.messageT = p.message ? 99 : 0;
  }

  return { state, input, reset, step, pose, forward, objective, objectiveDistance, loadBest, DEG, GEAR_H };
})();
