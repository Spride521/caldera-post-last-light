// Caldera Post — boot, input, fixed-step loop, sound, screenshot poses.
'use strict';

// --- tiny WebAudio: engine hum, ring chime, touchdown thud -------------------
const Sound = (() => {
  let ctx = null, engineOsc = null, engineGain = null, muted = false;
  function ensure() {
    if (ctx || muted) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      ctx = new AC();
      engineOsc = ctx.createOscillator();
      engineOsc.type = 'sawtooth';
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass'; filter.frequency.value = 420;
      engineGain = ctx.createGain(); engineGain.gain.value = 0;
      engineOsc.connect(filter); filter.connect(engineGain); engineGain.connect(ctx.destination);
      engineOsc.start();
    } catch (e) { ctx = null; }
  }
  function tone(freq, dur, gain, type) {
    if (!ctx || muted) return;
    const osc = ctx.createOscillator(), g = ctx.createGain();
    osc.type = type || 'sine'; osc.frequency.value = freq;
    g.gain.setValueAtTime(gain, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + dur);
    osc.connect(g); g.connect(ctx.destination);
    osc.start(); osc.stop(ctx.currentTime + dur);
  }
  return {
    unlock() { ensure(); if (ctx && ctx.state === 'suspended') ctx.resume(); },
    toggle() {
      muted = !muted;
      if (engineGain) engineGain.gain.value = 0;
      return muted;
    },
    engine(throttle, speed, mode) {
      if (!ctx || muted || !engineOsc) return;
      const on = mode === 'flying' || mode === 'ready';
      engineOsc.frequency.value = 52 + throttle * 74 + speed * 0.35;
      engineGain.gain.value = on ? 0.012 + throttle * 0.05 : 0;
    },
    chime(n) { tone(660 + n * 110, 0.5, 0.12); tone(990 + n * 110, 0.7, 0.07); },
    thud() { tone(72, 0.35, 0.22, 'triangle'); },
    crash() { tone(48, 0.8, 0.28, 'triangle'); tone(96, 0.5, 0.14, 'sawtooth'); }
  };
})();

// --- boot ----------------------------------------------------------------------
const canvas = document.getElementById('view');
const ctx2d = canvas.getContext('2d');

function fitCanvas() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(window.innerWidth * dpr);
  canvas.height = Math.round(window.innerHeight * dpr);
  Render.resize(canvas.width, canvas.height);
}
window.addEventListener('resize', fitCanvas);
fitCanvas();

Flight.loadBest();
Flight.reset();

// screenshot / test poses: real rendered frames with the aircraft placed
// on the route (used for screenshots/*.jpg and automated checks).
const params = new URLSearchParams(window.location.search);
const SHOTS = {
  // over the lake at 45 m, first ring ahead against dark water
  lake: { x: -318, y: 52, z: 105, heading: -0.16, pitch: 0.03, roll: -0.08,
          speed: 44, throttle: 0.66, delivered: 0, score: 0, dusk: 0.08, elapsed: 24 },
  // banked into the basalt gap, second ring in the notch
  gap: { x: 505, y: 134, z: -448, heading: 1.34, pitch: 0.01, roll: 0.52,
         speed: 52, throttle: 0.7, delivered: 1, score: 287, dusk: 0.38, elapsed: 96 },
  // along the ember cone's flank toward the third ring
  cone: { x: 715, y: 182, z: 45, heading: -2.62, pitch: -0.02, roll: -0.3,
          speed: 49, throttle: 0.6, delivered: 2, score: 562, dusk: 0.68, elapsed: 168 },
  // final approach: lit strip converging, 35 m at 34 m/s
  home: { x: -120, y: 40, z: 1092, heading: 0, pitch: -0.07, roll: 0.02,
          speed: 34, throttle: 0.34, delivered: 3, score: 845, dusk: 1, elapsed: 238 }
};
const shotName = params.get('shot');
const shotPose = shotName ? SHOTS[shotName] : null;
if (shotPose) Flight.pose(shotPose);

// --- input -----------------------------------------------------------------------
window.addEventListener('mousemove', e => {
  Flight.input.mouseSeen = true;
  Flight.input.mouseX = Math.max(-1, Math.min(1, (e.clientX / window.innerWidth - 0.5) * 2.4));
  Flight.input.mouseY = Math.max(-1, Math.min(1, (e.clientY / window.innerHeight - 0.5) * 2.4));
});
window.addEventListener('mousedown', () => Sound.unlock());
window.addEventListener('keydown', e => {
  if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Space'].includes(e.code)) e.preventDefault();
  Sound.unlock();
  if (e.code === 'KeyR') { Flight.reset(); return; }
  if (e.code === 'KeyM') { Sound.toggle(); return; }
  Flight.input.keys[e.code] = true;
});
window.addEventListener('keyup', e => { Flight.input.keys[e.code] = false; });
window.addEventListener('blur', () => { Flight.input.keys = {}; });

// --- fixed-step loop ----------------------------------------------------------------
let last = performance.now();
let accumulator = 0;
const STEP = 1 / 120;
function frame(now) {
  requestAnimationFrame(frame);
  let dt = (now - last) / 1000;
  last = now;
  if (dt > 0.25) dt = 0.25;
  if (!shotPose) {
    accumulator += dt;
    while (accumulator >= STEP) {
      Flight.step(STEP);
      accumulator -= STEP;
    }
  } else {
    Flight.state.propAngle += dt * 30;   // keep the prop alive in stills
  }
  Render.draw(ctx2d, Flight.state, now / 1000);
}
requestAnimationFrame(frame);

// hooks for automated verification (read-only state + pose/reset)
window.__caldera = {
  state: Flight.state,
  pose: p => Flight.pose(p),
  reset: () => Flight.reset(),
  objectiveDistance: () => Flight.objectiveDistance()
};
