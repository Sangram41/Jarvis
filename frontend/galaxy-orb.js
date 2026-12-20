/* J.A.R.V.I.S v5.0 // 3D INTERACTIVE GALAXY ORB
 * Volumetric multi-shade cosmic sphere (indigo, cyan, violet, magenta, gold starlight)
 * Reacts smoothly in real time when YOU speak (mic) or J.A.R.V.I.S speaks (TTS).
 */
class GalaxyOrbRenderer {
  constructor(container) {
    this.container = container;
    this.canvas = document.createElement('canvas');
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';
    this.container.innerHTML = '';
    this.container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');

    this.mode = 'idle'; // 'idle' | 'listening' | 'thinking' | 'speaking'
    this.targetEnergy = 0;
    this.energy = 0;
    this.rotY = 0;
    this.rotX = 0.32;
    this.rotZ = 0;
    this.lastTs = 0;
    this.ripples = [];

    // Multi-shade galaxy palette
    this.palette = [
      { r: 56,  g: 232, b: 255 }, // electric cyan
      { r: 124, g: 92,  b: 255 }, // cosmic violet
      { r: 236, g: 72,  b: 153 }, // nebula magenta
      { r: 255, g: 196, b: 86  }, // solar gold stardust
      { r: 79,  g: 172, b: 254 }, // deep sky azure
      { r: 186, g: 230, b: 253 }, // starlight white-blue
    ];

    this.particles = this._buildGalaxyParticles(540);
    this._onResize = () => this._resize();
    window.addEventListener('resize', this._onResize);
    this._resize();
    this._raf = requestAnimationFrame((ts) => this._loop(ts));
  }

  _buildGalaxyParticles(count) {
    const pts = [];
    const arms = 4;
    for (let i = 0; i < count; i++) {
      const layer = i < count * 0.58 ? 'spiral' : (i < count * 0.86 ? 'sphere' : 'halo');
      let x, y, z, col, size, speed;

      if (layer === 'spiral') {
        const arm = i % arms;
        const t = Math.pow(Math.random(), 0.72); // denser toward core
        const radius = 0.14 + t * 0.84;
        const spinAngle = (arm / arms) * Math.PI * 2 + t * 3.8 + (Math.random() - 0.5) * 0.55;
        const thickness = (1 - t * 0.65) * 0.28;
        x = Math.cos(spinAngle) * radius;
        z = Math.sin(spinAngle) * radius;
        y = (Math.random() - 0.5) * thickness;
        col = t < 0.25 ? this.palette[3] : (arm % 2 === 0 ? this.palette[0] : (Math.random() > 0.4 ? this.palette[1] : this.palette[2]));
        size = 0.9 + Math.random() * 2.1;
        speed = 0.35 + (1 - t) * 0.65;
      } else if (layer === 'sphere') {
        // 3D volumetric spherical shell around the galaxy core
        const u = Math.random();
        const v = Math.random();
        const theta = u * Math.PI * 2;
        const phi = Math.acos(2 * v - 1);
        const r = 0.68 + Math.random() * 0.30;
        x = r * Math.sin(phi) * Math.cos(theta);
        y = r * Math.cos(phi);
        z = r * Math.sin(phi) * Math.sin(theta);
        col = this.palette[Math.floor(Math.random() * this.palette.length)];
        size = 0.8 + Math.random() * 1.7;
        speed = 0.25 + Math.random() * 0.35;
      } else {
        // Outer cosmic dust halo
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        const r = 0.98 + Math.random() * 0.26;
        x = r * Math.sin(phi) * Math.cos(theta);
        y = r * Math.cos(phi) * 0.75;
        z = r * Math.sin(phi) * Math.sin(theta);
        col = Math.random() > 0.5 ? this.palette[4] : this.palette[5];
        size = 0.6 + Math.random() * 1.3;
        speed = 0.15;
      }

      pts.push({
        x, y, z, col, size, speed, layer,
        phase: Math.random() * Math.PI * 2,
        twinkle: 0.6 + Math.random() * 2.4,
      });
    }
    return pts;
  }

  _resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.container.clientWidth || 360;
    const h = this.container.clientHeight || 360;
    this.w = w;
    this.h = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  setMode(mode) {
    this.mode = mode || 'idle';
    if (mode === 'listening' || mode === 'speaking') {
      this.ripples.push({ r: 0.42, alpha: 0.65, mode });
    }
  }

  setEnergy(level, mode) {
    if (mode) this.mode = mode;
    this.targetEnergy = Math.max(0, Math.min(1.2, Number(level) || 0));
    if (this.targetEnergy > 0.38 && Math.random() < 0.18 && this.ripples.length < 4) {
      this.ripples.push({ r: 0.38, alpha: 0.55, mode: this.mode });
    }
  }

  _loop(ts) {
    this._raf = requestAnimationFrame((t) => this._loop(t));
    const t = ts * 0.001;
    const dt = this.lastTs ? Math.min(0.05, t - this.lastTs) : 0.016;
    this.lastTs = t;

    // Smooth energy response (fast attack, smooth release)
    let goal = this.targetEnergy;
    if (this.mode === 'speaking' && goal < 0.18) {
      goal = 0.25 + 0.22 * Math.sin(t * 9.5) * Math.cos(t * 4.3) + 0.12 * Math.sin(t * 17);
    } else if (this.mode === 'thinking') {
      goal = 0.24 + 0.12 * Math.sin(t * 5);
    }
    const lerp = goal > this.energy ? Math.min(1, dt * 14) : Math.min(1, dt * 5.5);
    this.energy += (goal - this.energy) * lerp;

    const spinBoost = this.mode === 'thinking' ? 1.45 : (this.mode === 'speaking' ? 0.95 : (this.mode === 'listening' ? 0.75 : 0.24));
    this.rotY += dt * (spinBoost + this.energy * 1.15);
    this.rotX = 0.36 + Math.sin(t * 0.45) * 0.16 + this.energy * 0.12;
    this.rotZ += dt * (0.08 + this.energy * 0.25);

    const ctx = this.ctx;
    const cx = this.w * 0.5;
    const cy = this.h * 0.5;
    const baseR = Math.min(this.w, this.h) * 0.34 * (1 + this.energy * 0.16);

    ctx.clearRect(0, 0, this.w, this.h);
    ctx.globalCompositeOperation = 'lighter';

    // 1. Multi-shade volumetric cosmic nebula clouds behind particles
    const neb1 = ctx.createRadialGradient(
      cx - baseR * 0.18 * Math.cos(t * 0.7),
      cy - baseR * 0.15 * Math.sin(t * 0.6),
      baseR * 0.05,
      cx, cy, baseR * 1.28
    );
    if (this.mode === 'listening') {
      neb1.addColorStop(0, `rgba(255, 206, 96, ${0.34 + this.energy * 0.32})`);
      neb1.addColorStop(0.32, `rgba(56, 232, 255, ${0.30 + this.energy * 0.25})`);
      neb1.addColorStop(0.68, `rgba(124, 92, 255, ${0.18 + this.energy * 0.12})`);
      neb1.addColorStop(1, 'rgba(0, 0, 0, 0)');
    } else if (this.mode === 'speaking') {
      neb1.addColorStop(0, `rgba(180, 248, 255, ${0.40 + this.energy * 0.34})`);
      neb1.addColorStop(0.30, `rgba(56, 232, 255, ${0.32 + this.energy * 0.24})`);
      neb1.addColorStop(0.62, `rgba(216, 70, 239, ${0.20 + this.energy * 0.18})`);
      neb1.addColorStop(1, 'rgba(0, 0, 0, 0)');
    } else {
      neb1.addColorStop(0, `rgba(165, 243, 252, ${0.28 + this.energy * 0.2})`);
      neb1.addColorStop(0.28, `rgba(99, 102, 241, ${0.24 + this.energy * 0.16})`);
      neb1.addColorStop(0.58, `rgba(192, 38, 211, ${0.14 + this.energy * 0.12})`);
      neb1.addColorStop(0.84, `rgba(30, 58, 138, 0.08)`);
      neb1.addColorStop(1, 'rgba(0, 0, 0, 0)');
    }
    ctx.fillStyle = neb1;
    ctx.beginPath();
    ctx.arc(cx, cy, baseR * 1.32, 0, Math.PI * 2);
    ctx.fill();

    // 2. 3D glass-sphere Fresnel rim
    const rim = ctx.createRadialGradient(cx, cy, baseR * 0.72, cx, cy, baseR * 1.06);
    rim.addColorStop(0, 'rgba(0,0,0,0)');
    rim.addColorStop(0.75, this.mode === 'listening' ? `rgba(255, 196, 86, ${0.14 + this.energy * 0.22})` : `rgba(56, 232, 255, ${0.16 + this.energy * 0.24})`);
    rim.addColorStop(0.94, `rgba(168, 85, 247, ${0.20 + this.energy * 0.18})`);
    rim.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = rim;
    ctx.beginPath();
    ctx.arc(cx, cy, baseR * 1.08, 0, Math.PI * 2);
    ctx.fill();

    // 3. Project & depth-sort 3D galaxy particles
    const cosY = Math.cos(this.rotY), sinY = Math.sin(this.rotY);
    const cosX = Math.cos(this.rotX), sinX = Math.sin(this.rotX);
    const cosZ = Math.cos(this.rotZ), sinZ = Math.sin(this.rotZ);
    const fov = 2.85;
    const projected = [];

    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      // Dynamic breathing wave when speaking or listening
      const wave = 1 + this.energy * 0.26 * Math.sin(t * 7.5 + p.phase);
      let x = p.x * wave;
      let y = p.y * wave;
      let z = p.z * wave;

      // Rotate Y
      const x1 = x * cosY - z * sinY;
      const z1 = x * sinY + z * cosY;
      // Rotate X
      const y2 = y * cosX - z1 * sinX;
      const z2 = y * sinX + z1 * cosX;
      // Rotate Z
      const x3 = x1 * cosZ - y2 * sinZ;
      const y3 = x1 * sinZ + y2 * cosZ;

      const scale = fov / (fov + z2 + 1.25);
      const sx = cx + x3 * baseR * scale * 1.48;
      const sy = cy + y3 * baseR * scale * 1.48;
      const depthAlpha = Math.max(0.12, Math.min(1, (1.2 - z2) * 0.58));
      const tw = 0.72 + 0.28 * Math.sin(t * p.twinkle + p.phase);
      projected.push({ sx, sy, z2, r: Math.max(0.5, p.size * scale * (1 + this.energy * 0.55)), alpha: depthAlpha * tw, col: p.col });
    }

    projected.sort((a, b) => b.z2 - a.z2);

    for (let i = 0; i < projected.length; i++) {
      const q = projected[i];
      const { r, g, b } = q.col;
      ctx.fillStyle = `rgba(${r},${g},${b},${(q.alpha * 0.92).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(q.sx, q.sy, q.r, 0, Math.PI * 2);
      ctx.fill();
      if (q.r > 1.75) {
        ctx.fillStyle = `rgba(${r},${g},${b},${(q.alpha * 0.22).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(q.sx, q.sy, q.r * 2.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 4. Luminous galactic core
    const coreR = baseR * (0.28 + this.energy * 0.14);
    const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR);
    core.addColorStop(0, `rgba(255, 255, 255, ${0.72 + this.energy * 0.25})`);
    core.addColorStop(0.35, this.mode === 'listening' ? 'rgba(255, 200, 90, 0.52)' : 'rgba(56, 232, 255, 0.55)');
    core.addColorStop(0.75, 'rgba(139, 92, 246, 0.22)');
    core.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
    ctx.fill();

    // 5. Expanding voice shockwave ripples
    for (let i = this.ripples.length - 1; i >= 0; i--) {
      const rp = this.ripples[i];
      rp.r += dt * 0.85;
      rp.alpha -= dt * 0.72;
      if (rp.alpha <= 0) {
        this.ripples.splice(i, 1);
        continue;
      }
      ctx.strokeStyle = rp.mode === 'listening'
        ? `rgba(255, 196, 86, ${rp.alpha.toFixed(3)})`
        : `rgba(56, 232, 255, ${rp.alpha.toFixed(3)})`;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(cx, cy, baseR * rp.r, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.globalCompositeOperation = 'source-over';
  }
}
