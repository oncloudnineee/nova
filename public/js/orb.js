// A quiet presence: one soft circle that breathes, with a thin arc while working.
// Colours come from CSS (--orb-a, --orb-b, --orb-ring) so it follows light/dark theme.
// Pauses off-screen / in background tabs, and draws a still frame under reduced motion.
const STATE = {
  idle:      { wobble: 0.012, breathe: 0.018, speed: 0.6, arc: 0 },
  loading:   { wobble: 0.02,  breathe: 0.02,  speed: 1.0, arc: 1 },
  thinking:  { wobble: 0.03,  breathe: 0.015, speed: 1.4, arc: 1 },
  writing:   { wobble: 0.028, breathe: 0.02,  speed: 1.2, arc: 0 },
  tool:      { wobble: 0.025, breathe: 0.015, speed: 1.2, arc: 1 },
  speaking:  { wobble: 0.04,  breathe: 0.03,  speed: 1.3, arc: 0 },
  listening: { wobble: 0.02,  breathe: 0.05,  speed: 1.8, arc: 0 },
  error:     { wobble: 0.008, breathe: 0.008, speed: 0.4, arc: 0 },
};
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const darkScheme = matchMedia('(prefers-color-scheme: dark)');
const lerp = (a, b, t) => a + (b - a) * t;

export class Orb {
  static paused = false; // user setting: "Animate the orb"

  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.state = 'idle';
    this.cur = { ...STATE.idle, rot: 0 };
    this.kick = 0;
    this.t = 0;
    this.visible = true;
    this.running = false;
    this.readColors();
    new ResizeObserver(() => this.resize()).observe(canvas);
    new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; this.wake(); }).observe(canvas);
    document.addEventListener('visibilitychange', () => this.wake());
    reduceMotion.addEventListener('change', () => this.wake());
    darkScheme.addEventListener('change', () => { this.readColors(); this.draw(0); });
    this.resize();
  }

  readColors() {
    const cs = getComputedStyle(this.canvas);
    this.colors = {
      a: cs.getPropertyValue('--orb-a').trim() || '#e7a07a',
      b: cs.getPropertyValue('--orb-b').trim() || '#b4532a',
      ring: cs.getPropertyValue('--orb-ring').trim() || 'rgba(180,83,42,.5)',
      err: cs.getPropertyValue('--orb-err').trim() || '#b8443e',
    };
  }

  resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const { width, height } = this.canvas.getBoundingClientRect();
    if (!width || !height) return;
    Object.assign(this, { w: width, h: height });
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw(0);
  }

  set(state) {
    if (!STATE[state] || state === this.state) return;
    this.state = state;
    this.wake();
  }

  pulse(v = 1) { this.kick = Math.max(this.kick, v); this.wake(); }

  wake() {
    if (Orb.paused || reduceMotion.matches || document.hidden || !this.visible) {
      this.running = false;
      Object.assign(this.cur, STATE[this.state]);
      this.draw(0);
      return;
    }
    if (this.running) return;
    this.running = true;
    let last = performance.now();
    const loop = (now) => {
      if (!this.running) return;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      this.draw(dt);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  draw(dt) {
    const { ctx, w, h } = this;
    if (!w || !h) return;
    const c = this.cur;
    const target = STATE[this.state];
    const k = 1 - Math.pow(0.03, dt || 1);
    for (const key of ['wobble', 'breathe', 'speed', 'arc']) c[key] = lerp(c[key], target[key], k);
    this.kick *= Math.pow(0.05, dt || 1);
    this.t += (dt || 0) * c.speed;
    c.rot += (dt || 0) * 2.4;

    const t = this.t;
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w, h) * 0.36 * (1 + Math.sin(t * 1.6) * c.breathe + this.kick * 0.03);
    const wob = c.wobble + this.kick * 0.02;
    const err = this.state === 'error';

    ctx.clearRect(0, 0, w, h);

    // Body: a softly deforming circle with a two-tone gradient.
    ctx.beginPath();
    const pts = 72;
    for (let i = 0; i <= pts; i++) {
      const a = (i / pts) * Math.PI * 2;
      const d = Math.sin(a * 2 + t) * wob + Math.sin(a * 3 - t * 1.3) * wob * 0.6;
      const x = cx + Math.cos(a) * R * (1 + d);
      const y = cy + Math.sin(a) * R * (1 + d);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
    const g = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
    g.addColorStop(0, err ? this.colors.err : this.colors.a);
    g.addColorStop(1, err ? this.colors.err : this.colors.b);
    ctx.fillStyle = g;
    ctx.fill();

    // Working: a thin arc travelling around the circle.
    if (c.arc > 0.02) {
      ctx.save();
      ctx.globalAlpha = c.arc;
      ctx.strokeStyle = this.colors.ring;
      ctx.lineWidth = Math.max(1, R * 0.045);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(cx, cy, R * 1.28, c.rot, c.rot + Math.PI * 0.55);
      ctx.stroke();
      ctx.restore();
    }
  }
}
