/**
 * bodycam.js — встраиваемая 3D bodycam-сцена на Three.js / WebGL.
 *
 * Использование:
 *   import { mountBodycam } from './bodycam.js';
 *   const bodycam = mountBodycam(document.querySelector('#game'), {
 *     weaponLag: 0.12,   // оружие догоняет курсор быстро (~0.1 c)
 *     cameraLag: 0.04    // камера догоняет курсор заметно медленнее (~0.3 c)
 *   });
 *   // позже: bodycam.destroy();
 *
 * Семантика lag: это коэффициент сглаживания (доля пути до цели за кадр 60 FPS),
 * пересчитываемый frame-rate-независимо. Меньше значение = сильнее отставание.
 * Поэтому cameraLag (0.04) < weaponLag (0.12): камера отстаёт сильнее оружия.
 *
 * Pointer Lock не используется: нативный курсор остаётся виден, DOM-прицел
 * стоит точно под курсором, а мировая камера и оружие лишь догоняют его.
 * Все модели (коридор, руки в перчатках, винтовка) построены процедурно
 * из примитивов Three.js, текстуры рисуются на canvas — внешних ассетов нет.
 */
import * as THREE from 'three';

/**
 * Режимы камеры:
 * - bodycam: камера на груди. Отстаёт от мыши СИЛЬНЕЕ оружия (cameraLag маленький).
 * - headcam: камера на голове/шлеме. Голова поворачивается БЫСТРО (cameraLag большой),
 *   а руки с винтовкой догоняют голову медленнее (weaponLag маленький).
 * Явные значения в options всегда перебивают пресет режима.
 */
const MODE_PRESETS = {
  bodycam: {
    weaponLag: 0.12, cameraLag: 0.04,
    yawRange: 0.62, pitchRange: 0.38, eyeHeight: 1.62, fov: 74, breathScale: 1
  },
  headcam: {
    weaponLag: 0.1, cameraLag: 0.45,
    yawRange: 0.92, pitchRange: 0.52, eyeHeight: 1.66, fov: 70, breathScale: 0.55
  }
};

const DEFAULT_OPTIONS = {
  mode: 'bodycam', // 'bodycam' | 'headcam'
  // Отставание (коэффициент сглаживания за кадр @60fps, см. заголовок файла)
  weaponLag: 0.12,
  cameraLag: 0.04,
  breathScale: 1,
  // Покачивание от дыхания (0 = выкл, 1 = обычное, 2 = усиленное)
  sway: 1,
  // Перемещение
  movementSpeed: 2.6,
  sprintMultiplier: 1.7,
  eyeHeight: 1.62,
  // Насколько курсор отклоняет камеру от базового направления
  yawRange: 0.62,     // ~35°, влево/вправо до края экрана
  pitchRange: 0.38,   // ~22°, вверх/вниз
  // Базовое положение винтовки относительно камеры
  weaponOffset: { x: 0.24, y: -0.3, z: -0.85 },
  weaponMouseShift: { x: 0.17, y: 0.065 },
  // Стрельба
  recoilScale: 1,
  autoFire: true,
  fireInterval: 0.115,
  // Сцена / рендер
  fov: 74,
  fogDensity: 0.042,
  fogColor: 0x0a0c0e,
  pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
  shadows: true,
  exposure: 1.2,
  // Интерфейс
  hud: true,
  crosshair: true,
  cursor: 'crosshair', // CSS-курсор контейнера: 'crosshair' | 'auto' | 'none' ...
  keyboard: true
};

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;

/**
 * Frame-rate-независимый коэффициент сглаживания.
 * lag = доля пути до цели за один кадр при 60 FPS.
 * lag=0.12 -> отставание ~0.1 с, lag=0.04 -> ~0.3 с, lag=1 -> мгновенно.
 */
function dampFactor(lag, dt) {
  const l = clamp(Number(lag) || 0.12, 0.001, 1);
  if (l >= 1) return 1;
  return 1 - Math.pow(1 - l, dt * 60);
}

/* ------------------------------------------------------------------ */
/* CSS (встраивается в документ один раз, префикс bc-)                 */
/* ------------------------------------------------------------------ */
let bcStylesInjected = false;
function injectStyles() {
  if (bcStylesInjected || typeof document === 'undefined') return;
  bcStylesInjected = true;
  const css = `
    bodycam-scene{display:block;width:100%;height:100%;min-height:160px;}
    .bc-root{position:relative;width:100%;height:100%;overflow:hidden;background:#050607;}
    .bc-root>canvas{display:block;width:100%;height:100%;}
    .bc-vignette{position:absolute;inset:0;pointer-events:none;z-index:20;
      background:
        radial-gradient(ellipse at center, transparent 52%, rgba(0,0,0,.62) 100%),
        linear-gradient(to bottom, rgba(0,0,0,.35), transparent 18%, transparent 82%, rgba(0,0,0,.4));}
    .bc-corner{position:absolute;width:26px;height:26px;pointer-events:none;z-index:26;
      border:2px solid rgba(255,255,255,.55);opacity:.75;}
    .bc-corner.tl{top:12px;left:12px;border-right:none;border-bottom:none;}
    .bc-corner.tr{top:12px;right:12px;border-left:none;border-bottom:none;}
    .bc-corner.bl{bottom:12px;left:12px;border-right:none;border-top:none;}
    .bc-corner.br{bottom:12px;right:12px;border-left:none;border-top:none;}
    .bc-hud{position:absolute;z-index:25;pointer-events:none;color:#e8f0f2;
      font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
      font-size:12px;letter-spacing:.12em;text-shadow:0 1px 3px rgba(0,0,0,.9);user-select:none;}
    .bc-hud.tl{top:20px;left:48px;}
    .bc-hud.tr{top:20px;right:48px;text-align:right;opacity:.85;}
    .bc-root[data-mode="headcam"] .bc-vignette{box-shadow:inset 0 38px 34px -20px rgba(0,0,0,.6),inset 0 -34px 38px -18px rgba(0,0,0,.55);}
    .bc-hud .bc-rec{display:inline-block;width:9px;height:9px;border-radius:50%;
      background:#ff3b30;margin-right:7px;vertical-align:0;animation:bcBlink 1.2s steps(1) infinite;}
    @keyframes bcBlink{0%,55%{opacity:1}56%,100%{opacity:.15}}
    .bc-crosshair{--gap:7px;position:absolute;left:0;top:0;width:36px;height:36px;
      margin:-18px 0 0 -18px;pointer-events:none;z-index:30;will-change:transform;}
    .bc-crosshair .bc-arm{position:absolute;background:rgba(255,255,255,.96);
      box-shadow:0 0 3px rgba(0,0,0,.9),0 0 6px rgba(0,0,0,.55);}
    .bc-crosshair .up{left:50%;top:calc(50% - var(--gap) - 11px);width:2px;height:11px;transform:translateX(-50%);}
    .bc-crosshair .down{left:50%;top:calc(50% + var(--gap));width:2px;height:11px;transform:translateX(-50%);}
    .bc-crosshair .left{top:50%;left:calc(50% - var(--gap) - 11px);height:2px;width:11px;transform:translateY(-50%);}
    .bc-crosshair .right{top:50%;left:calc(50% + var(--gap));height:2px;width:11px;transform:translateY(-50%);}
    .bc-crosshair .dot{left:50%;top:50%;width:3px;height:3px;border-radius:50%;transform:translate(-50%,-50%);}
  `;
  const el = document.createElement('style');
  el.id = 'bodycam-styles';
  el.textContent = css;
  document.head.appendChild(el);
}

/* ------------------------------------------------------------------ */
/* Процедурные canvas-текстуры (никаких внешних картинок)              */
/* ------------------------------------------------------------------ */
function canvasTexture(width, height, draw, { repeatX = 1, repeatY = 1 } = {}) {
  const c = document.createElement('canvas');
  c.width = width; c.height = height;
  draw(c.getContext('2d'), width, height);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 4;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function speckle(ctx, w, h, count, alphaMin, alphaMax) {
  for (let i = 0; i < count; i++) {
    const v = Math.random();
    ctx.fillStyle = v < 0.5
      ? `rgba(0,0,0,${alphaMin + Math.random() * (alphaMax - alphaMin)})`
      : `rgba(255,255,255,${(alphaMin + Math.random() * (alphaMax - alphaMin)) * 0.7})`;
    ctx.fillRect(Math.random() * w, Math.random() * h, 1 + Math.random() * 3, 1 + Math.random() * 3);
  }
}

function blotches(ctx, w, h, count, dark = true) {
  for (let i = 0; i < count; i++) {
    const x = Math.random() * w, y = Math.random() * h, r = 20 + Math.random() * 90;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, dark ? 'rgba(0,0,0,0.20)' : 'rgba(255,255,255,0.10)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }
}

function cracks(ctx, w, h, count) {
  ctx.strokeStyle = 'rgba(20,20,20,0.35)';
  ctx.lineWidth = 1;
  for (let i = 0; i < count; i++) {
    let x = Math.random() * w, y = Math.random() * h;
    ctx.beginPath(); ctx.moveTo(x, y);
    const steps = 5 + (Math.random() * 10 | 0);
    for (let s = 0; s < steps; s++) {
      x += (Math.random() - 0.5) * 46; y += (Math.random() - 0.5) * 46;
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function concreteTexture({ base = '#6f726e', size = 512, repeatX = 1, repeatY = 1, tiles = 0, streaks = 10 } = {}) {
  return canvasTexture(size, size, (ctx, w, h) => {
    ctx.fillStyle = base; ctx.fillRect(0, 0, w, h);
    blotches(ctx, w, h, 90);
    blotches(ctx, w, h, 30, false);
    speckle(ctx, w, h, 9000, 0.04, 0.16);
    cracks(ctx, w, h, 16);
    // потёки сверху вниз
    for (let i = 0; i < streaks; i++) {
      const x = Math.random() * w, len = 60 + Math.random() * 220, sw = 4 + Math.random() * 18;
      const g = ctx.createLinearGradient(0, 0, 0, len);
      g.addColorStop(0, 'rgba(0,0,0,0.28)'); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.save(); ctx.translate(x, 0); ctx.fillRect(-sw / 2, 0, sw, len); ctx.restore();
    }
    if (tiles > 0) {
      ctx.strokeStyle = 'rgba(0,0,0,0.45)'; ctx.lineWidth = 3;
      const step = w / tiles;
      for (let i = 0; i <= tiles; i++) {
        ctx.beginPath(); ctx.moveTo(i * step, 0); ctx.lineTo(i * step, h); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(0, i * step); ctx.lineTo(w, i * step); ctx.stroke();
      }
    }
  }, { repeatX, repeatY });
}

function fabricTexture(base = '#262a24') {
  return canvasTexture(256, 256, (ctx, w, h) => {
    ctx.fillStyle = base; ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(0,0,0,0.25)'; ctx.lineWidth = 1;
    for (let y = 0; y < h; y += 4) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    for (let x = 0; x < w; x += 4) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
    speckle(ctx, w, h, 1500, 0.05, 0.18);
  }, { repeatX: 3, repeatY: 3 });
}

function crateTexture(base = '#4a4d3a', label = '7-04') {
  return canvasTexture(256, 256, (ctx, w, h) => {
    ctx.fillStyle = base; ctx.fillRect(0, 0, w, h);
    for (let y = 0; y < h; y += 52) { ctx.fillStyle = 'rgba(0,0,0,0.22)'; ctx.fillRect(0, y, w, 3); }
    ctx.strokeStyle = 'rgba(0,0,0,0.5)'; ctx.lineWidth = 10; ctx.strokeRect(5, 5, w - 10, h - 10);
    speckle(ctx, w, h, 2000, 0.05, 0.2);
    ctx.fillStyle = 'rgba(230,230,210,0.55)';
    ctx.font = 'bold 44px monospace'; ctx.textAlign = 'center';
    ctx.fillText(label, w / 2, h / 2 + 16);
  });
}

function signTexture(text, { bg = '#3d4145', fg = '#cfd4d6', font = 'bold 52px monospace' } = {}) {
  return canvasTexture(512, 128, (ctx, w, h) => {
    ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h);
    speckle(ctx, w, h, 1200, 0.05, 0.2);
    ctx.fillStyle = fg; ctx.font = font; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(text, w / 2, h / 2 + 2);
  });
}

function hazardTexture() {
  return canvasTexture(256, 64, (ctx, w, h) => {
    ctx.fillStyle = '#151515'; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#b7952a';
    for (let x = -h; x < w; x += 42) {
      ctx.beginPath();
      ctx.moveTo(x, h); ctx.lineTo(x + 21, h); ctx.lineTo(x + 21 + h, 0); ctx.lineTo(x + h, 0);
      ctx.closePath(); ctx.fill();
    }
    speckle(ctx, w, h, 900, 0.08, 0.3);
  }, { repeatX: 3, repeatY: 1 });
}

function glowTexture() {
  return canvasTexture(128, 128, (ctx, w, h) => {
    const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.35, 'rgba(255,255,255,0.45)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  });
}

function flameTexture() {
  return canvasTexture(256, 256, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    const cx = 128, cy = 128;
    // шипы пламени
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * Math.PI * 2 + Math.random() * 0.4;
      const len = 70 + Math.random() * 55, wid = 10 + Math.random() * 10;
      const x2 = cx + Math.cos(a) * len, y2 = cy + Math.sin(a) * len;
      const px = Math.cos(a + Math.PI / 2) * wid, py = Math.sin(a + Math.PI / 2) * wid;
      const g = ctx.createLinearGradient(cx, cy, x2, y2);
      g.addColorStop(0, 'rgba(255,230,160,0.95)');
      g.addColorStop(0.5, 'rgba(255,150,40,0.75)');
      g.addColorStop(1, 'rgba(255,80,10,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(cx + px, cy + py); ctx.lineTo(x2, y2); ctx.lineTo(cx - px, cy - py);
      ctx.closePath(); ctx.fill();
    }
    const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, 62);
    core.addColorStop(0, 'rgba(255,255,240,1)');
    core.addColorStop(0.4, 'rgba(255,190,80,0.9)');
    core.addColorStop(1, 'rgba(255,120,20,0)');
    ctx.fillStyle = core;
    ctx.beginPath(); ctx.arc(cx, cy, 62, 0, Math.PI * 2); ctx.fill();
  });
}

/* ------------------------------------------------------------------ */
/* Геометрические помощники                                            */
/* ------------------------------------------------------------------ */
function box(parent, sx, sy, sz, mat, x = 0, y = 0, z = 0, { rx = 0, ry = 0, rz = 0, cast = true, receive = true } = {}) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat);
  m.position.set(x, y, z); m.rotation.set(rx, ry, rz);
  m.castShadow = cast; m.receiveShadow = receive;
  parent.add(m);
  return m;
}

function cylZ(parent, r, len, mat, x, y, z, seg = 16) {
  // цилиндр, ось которого направлена по Z (ствол, трубы вдоль коридора и т.п.)
  const geo = new THREE.CylinderGeometry(r, r, len, seg);
  geo.rotateX(Math.PI / 2);
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = true; m.receiveShadow = true;
  parent.add(m);
  return m;
}

const _dir = new THREE.Vector3(), _mid = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);
function limbBetween(parent, a, b, r1, r2, mat, { capsule = false, seg = 12 } = {}) {
  const va = new THREE.Vector3(...a), vb = new THREE.Vector3(...b);
  const len = va.distanceTo(vb);
  let geo;
  if (capsule) geo = new THREE.CapsuleGeometry(r1, Math.max(0.001, len), 3, seg);
  else geo = new THREE.CylinderGeometry(r2, r1, len, seg);
  const m = new THREE.Mesh(geo, mat);
  _mid.addVectors(va, vb).multiplyScalar(0.5);
  _dir.subVectors(vb, va).normalize();
  m.position.copy(_mid);
  m.quaternion.setFromUnitVectors(_up, _dir);
  m.castShadow = true; m.receiveShadow = true;
  parent.add(m);
  return m;
}

function ball(parent, r, mat, x, y, z, sx = 1, sy = 1, sz = 1, rx = 0) {
  const m = new THREE.Mesh(new THREE.SphereGeometry(r, 20, 14), mat);
  m.position.set(x, y, z); m.scale.set(sx, sy, sz); m.rotation.x = rx;
  m.castShadow = true; m.receiveShadow = true;
  parent.add(m);
  return m;
}

/* ------------------------------------------------------------------ */
/* Окружение: тёмный бетонный коридор                                  */
/* ------------------------------------------------------------------ */
function buildEnvironment(scene, opts) {
  const group = new THREE.Group();
  group.name = 'bodycam-environment';
  scene.add(group);

  const W = 6, H = 3.2, L = 28; // ширина, высота, длина (z: -14..14)

  const wallTex = concreteTexture({ base: '#5d605c', repeatX: 10, repeatY: 1.6 });
  const floorTex = concreteTexture({ base: '#484a48', repeatX: 3, repeatY: 14, tiles: 4 });
  const ceilTex = concreteTexture({ base: '#484a47', repeatX: 4, repeatY: 16, tiles: 2, streaks: 4 });
  const wallMat = new THREE.MeshStandardMaterial({ map: wallTex, roughness: 0.96, metalness: 0.02 });
  const floorMat = new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.9, metalness: 0.05 });
  const ceilMat = new THREE.MeshStandardMaterial({ map: ceilTex, roughness: 1, metalness: 0 });
  const trimMat = new THREE.MeshStandardMaterial({ color: 0x232628, roughness: 0.55, metalness: 0.7 });
  const pipeMat = new THREE.MeshStandardMaterial({ color: 0x5a6064, roughness: 0.42, metalness: 0.85 });
  const rustMat = new THREE.MeshStandardMaterial({ color: 0x6e4a33, roughness: 0.85, metalness: 0.35 });

  function plane(sx, sy, mat, x, y, z, rx = 0, ry = 0) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(sx, sy), mat);
    m.position.set(x, y, z); m.rotation.set(rx, ry, 0);
    m.receiveShadow = true;
    group.add(m);
    return m;
  }

  // Пол, потолок, стены, торцы
  plane(W, L, floorMat, 0, 0, 0, -Math.PI / 2);
  plane(W, L, ceilMat, 0, H, 0, Math.PI / 2);
  plane(L, H, wallMat, -W / 2, H / 2, 0, 0, Math.PI / 2);   // левая
  plane(L, H, wallMat, W / 2, H / 2, 0, 0, -Math.PI / 2);   // правая
  plane(W, H, wallMat, 0, H / 2, -L / 2);                    // дальняя
  plane(W, H, wallMat, 0, H / 2, L / 2, 0, Math.PI);         // за игроком

  // Плинтус, горизонтальный поручень, пилоны и балки — ритм коридора
  box(group, 0.08, 0.2, L, trimMat, -2.96, 0.1, 0, { cast: false });
  box(group, 0.08, 0.2, L, trimMat, 2.96, 0.1, 0, { cast: false });
  box(group, 0.07, 0.09, L, pipeMat, -2.94, 1.08, 0, { cast: false });
  box(group, 0.07, 0.09, L, pipeMat, 2.94, 1.08, 0, { cast: false });
  for (let z = -12; z <= 12; z += 4) {
    box(group, 0.24, H, 0.38, wallMat, -2.88, H / 2, z);
    box(group, 0.24, H, 0.38, wallMat, 2.88, H / 2, z);
    box(group, W, 0.2, 0.32, ceilMat, 0, 3.06, z + 2);
  }

  // Трубы под потолком вдоль коридора
  cylZ(group, 0.06, L, pipeMat, -2.45, 2.92, 0);
  cylZ(group, 0.04, L, rustMat, -2.3, 2.78, 0);
  cylZ(group, 0.05, L, pipeMat, 2.55, 2.86, 0);

  // Провисающий кабель (TubeGeometry по кривой)
  const cableCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-2.7, 3.05, -2.2),
    new THREE.Vector3(-1.2, 2.62, -2.0),
    new THREE.Vector3(0.4, 2.55, -2.1),
    new THREE.Vector3(2.0, 2.8, -2.3),
    new THREE.Vector3(2.75, 3.08, -2.2)
  ]);
  const cable = new THREE.Mesh(
    new THREE.TubeGeometry(cableCurve, 32, 0.016, 6),
    new THREE.MeshStandardMaterial({ color: 0x101112, roughness: 0.8 })
  );
  cable.castShadow = true;
  group.add(cable);

  // Светильники на потолке
  const flickerLights = [];
  const fixtureMats = [];
  const lampZ = [-11, -6, -1, 4, 9];
  lampZ.forEach((z, i) => {
    box(group, 1.5, 0.08, 0.3, trimMat, 0, 3.1, z, { cast: false });
    const cool = i % 2 === 0;
    const lampMat = new THREE.MeshStandardMaterial({
      color: 0x222222,
      emissive: cool ? 0xcfe2f2 : 0xffe0b3,
      emissiveIntensity: 2.4,
      roughness: 0.4
    });
    fixtureMats.push(lampMat);
    box(group, 1.34, 0.03, 0.2, lampMat, 0, 3.05, z, { cast: false, receive: false });

    if (i === 0) {
      // дальний светильник мигает
      const pl = new THREE.PointLight(0xcfe2f2, 9, 11, 1.8);
      pl.position.set(0, 2.85, z);
      group.add(pl);
      flickerLights.push({ light: pl, mat: lampMat, base: 9, seed: Math.random() * 10 });
    } else if (i === 1 || i === 3) {
      const spot = new THREE.SpotLight(cool ? 0xd8e8f5 : 0xffdfae, 60, 15, 1.05, 0.85, 1.6);
      spot.position.set(0, 3.0, z);
      spot.target.position.set(0, 0, z + 0.4);
      spot.castShadow = opts.shadows;
      spot.shadow.mapSize.set(1024, 1024);
      spot.shadow.bias = -0.0006;
      group.add(spot, spot.target);
    } else {
      const pl = new THREE.PointLight(cool ? 0xd8e8f5 : 0xffdfae, 7, 10, 1.8);
      pl.position.set(0, 2.8, z);
      group.add(pl);
    }
  });

  // Дверь в торце + табличка «ВЫХОД»
  const doorMat = new THREE.MeshStandardMaterial({ color: 0x2e3436, roughness: 0.5, metalness: 0.75 });
  box(group, 1.24, 2.34, 0.1, trimMat, 0, 1.17, -13.94);
  box(group, 1.08, 2.2, 0.08, doorMat, 0, 1.1, -13.9);
  const winMat = new THREE.MeshStandardMaterial({ color: 0x0c1410, emissive: 0x2f7a4d, emissiveIntensity: 0.9, roughness: 0.2 });
  box(group, 0.34, 0.5, 0.03, winMat, 0, 1.55, -13.85, { cast: false });
  ball(group, 0.035, pipeMat, 0.42, 1.05, -13.82);
  const exitTex = signTexture('ВЫХОД', { bg: '#0d4d26', fg: '#d8ffe2', font: 'bold 64px monospace' });
  const exitSign = new THREE.Mesh(
    new THREE.PlaneGeometry(0.9, 0.24),
    new THREE.MeshStandardMaterial({ map: exitTex, emissive: 0x2e8f4e, emissiveMap: exitTex, emissiveIntensity: 0.7, roughness: 0.5 })
  );
  exitSign.position.set(0, 2.55, -13.92);
  group.add(exitSign);
  // предупреждающая разметка на полу перед дверью
  const hz = new THREE.Mesh(
    new THREE.PlaneGeometry(2.4, 0.55),
    new THREE.MeshStandardMaterial({ map: hazardTexture(), roughness: 0.9 })
  );
  hz.rotation.x = -Math.PI / 2;
  hz.position.set(0, 0.012, -13.2);
  hz.receiveShadow = true;
  group.add(hz);

  // Боковые двери на стенах
  function sideDoor(sideSign, z) {
    const d = new THREE.Group();
    const x = sideSign * 2.96;
    box(d, 0.07, 2.24, 1.14, trimMat, 0, 1.12, 0);
    box(d, 0.06, 2.1, 1.0, doorMat, -sideSign * 0.015, 1.05, 0);
    ball(d, 0.032, pipeMat, -sideSign * 0.06, 1.02, 0.38);
    box(d, 0.03, 0.34, 0.4, winMat, -sideSign * 0.045, 1.55, 0, { cast: false });
    d.position.set(x, 0, z);
    group.add(d);
  }
  sideDoor(-1, -7.5);
  sideDoor(1, 3.5);
  sideDoor(-1, 8.5);

  // Таблички на стенах
  const sign1Tex = signTexture('СЕКТОР 7');
  const sign1 = new THREE.Mesh(new THREE.PlaneGeometry(1.7, 0.42),
    new THREE.MeshStandardMaterial({ map: sign1Tex, roughness: 0.9 }));
  sign1.position.set(-2.97, 2.45, -4);
  sign1.rotation.y = Math.PI / 2;
  group.add(sign1);
  const sign2Tex = signTexture('УРОВЕНЬ −1', { bg: '#4a4230', fg: '#e6d9a8' });
  const sign2 = new THREE.Mesh(new THREE.PlaneGeometry(1.7, 0.42),
    new THREE.MeshStandardMaterial({ map: sign2Tex, roughness: 0.9 }));
  sign2.position.set(2.97, 2.45, 0.5);
  sign2.rotation.y = -Math.PI / 2;
  group.add(sign2);

  // Ящики и бочки (препятствия с коллайдерами)
  const colliders = [];
  function crate(x, z, y, size, label, base, ry = 0) {
    const tex = crateTexture(base, label);
    const m = new THREE.Mesh(new THREE.BoxGeometry(size, size, size),
      new THREE.MeshStandardMaterial({ map: tex, roughness: 0.92 }));
    m.position.set(x, y + size / 2, z);
    m.rotation.y = ry;
    m.castShadow = m.receiveShadow = true;
    group.add(m);
    if (y === 0) {
      const e = size / 2 + 0.05;
      colliders.push({ minX: x - e, maxX: x + e, minZ: z - e, maxZ: z + e });
    }
    return m;
  }
  crate(-1.95, -3.6, 0, 0.95, '7-04', '#4a4d3a');
  crate(-1.95, -3.6, 0.95, 0.8, '7-05', '#54503a', 0.2);
  crate(-2.05, -2.55, 0, 0.75, 'РП', '#3f4a44', -0.12);
  crate(2.0, 2.6, 0, 0.95, '12', '#4a4d3a', 0.1);
  crate(2.05, 2.55, 0.95, 0.7, '12-Б', '#5b5140', -0.3);
  crate(1.9, -8.6, 0, 0.85, '−1', '#46483e');

  function barrel(x, z, color) {
    const b = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.65 });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.9, 20), mat);
    body.position.y = 0.45; body.castShadow = body.receiveShadow = true;
    b.add(body);
    [0.22, 0.5, 0.78].forEach((y) => {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.303, 0.014, 8, 24), mat);
      ring.rotation.x = Math.PI / 2;
      ring.position.y = y;
      ring.castShadow = true;
      b.add(ring);
    });
    b.position.set(x, 0, z);
    group.add(b);
    colliders.push({ minX: x - 0.36, maxX: x + 0.36, minZ: z - 0.36, maxZ: z + 0.36 });
  }
  barrel(2.25, -4.6, 0x3d4f63);
  barrel(2.45, -5.35, 0x71563a);
  barrel(-2.3, 5.2, 0x4a5240);
  barrel(-1.55, -9.8, 0x3d4f63);

  // Конус и мусор на полу
  const coneMat = new THREE.MeshStandardMaterial({ color: 0xb75a24, roughness: 0.8 });
  const cone = new THREE.Mesh(new THREE.ConeGeometry(0.17, 0.52, 18), coneMat);
  cone.position.set(1.25, 0.27, -1.4);
  cone.castShadow = cone.receiveShadow = true;
  group.add(cone);
  const band = new THREE.Mesh(new THREE.CylinderGeometry(0.115, 0.14, 0.12, 18),
    new THREE.MeshStandardMaterial({ color: 0xd8d8d2, roughness: 0.6 }));
  band.position.set(1.25, 0.3, -1.4);
  group.add(band);
  const debrisMat = new THREE.MeshStandardMaterial({ color: 0x5b5d59, roughness: 1 });
  for (let i = 0; i < 9; i++) {
    const s = 0.06 + Math.random() * 0.14;
    box(group, s, s * 0.6, s * 1.4, debrisMat,
      (Math.random() - 0.5) * 4.6, s * 0.3, -12 + Math.random() * 24,
      { ry: Math.random() * Math.PI, cast: false });
  }

  // Пыль в воздухе
  const dustCount = 320;
  const dustPos = new Float32Array(dustCount * 3);
  for (let i = 0; i < dustCount; i++) {
    dustPos[i * 3] = (Math.random() - 0.5) * 5.4;
    dustPos[i * 3 + 1] = 0.2 + Math.random() * 2.8;
    dustPos[i * 3 + 2] = -13 + Math.random() * 26;
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
  const dust = new THREE.Points(dustGeo, new THREE.PointsMaterial({
    map: glowTexture(), color: 0xbcc8ce, size: 0.03, transparent: true,
    opacity: 0.32, depthWrite: false, sizeAttenuation: true
  }));
  dust.raycast = () => {};
  group.add(dust);

  return { group, colliders, flickerLights, dust };
}

/* ------------------------------------------------------------------ */
/* Винтовка + руки в перчатках (процедурно, вид от первого лица)       */
/* ------------------------------------------------------------------ */
function buildWeapon(mount) {
  const kick = new THREE.Group(); // сюда вешается отдача
  mount.add(kick);

  const gunmetal = new THREE.MeshStandardMaterial({ color: 0x2e3234, metalness: 0.6, roughness: 0.48 });
  const darkMetal = new THREE.MeshStandardMaterial({ color: 0x202226, metalness: 0.55, roughness: 0.55 });
  const polymer = new THREE.MeshStandardMaterial({ color: 0x282a2c, metalness: 0.12, roughness: 0.82 });
  const polymer2 = new THREE.MeshStandardMaterial({ color: 0x35372f, metalness: 0.08, roughness: 0.9 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x111212, metalness: 0, roughness: 0.95 });
  const brass = new THREE.MeshStandardMaterial({ color: 0x8a6f3c, metalness: 0.9, roughness: 0.35 });

  const rifle = new THREE.Group();
  rifle.name = 'rifle';
  kick.add(rifle);

  // --- Ствольная коробка ---
  box(rifle, 0.064, 0.092, 0.46, gunmetal, 0, 0, 0.02);                 // ресивер
  box(rifle, 0.052, 0.045, 0.5, darkMetal, 0, 0.055, 0);                // верхняя часть
  box(rifle, 0.056, 0.11, 0.12, polymer, 0, -0.085, -0.07, { rx: 0.16 }); // шахта магазина
  // окно выброса гильз + затвор
  box(rifle, 0.005, 0.034, 0.12, rubber, 0.033, 0.018, -0.02, { cast: false });
  box(rifle, 0.006, 0.024, 0.05, brass, 0.034, 0.018, -0.045, { cast: false });
  // рукоятка взведения, кнопка, винты
  box(rifle, 0.07, 0.018, 0.03, darkMetal, 0, 0.045, 0.27);
  cylZ(rifle, 0.011, 0.006, darkMetal, 0.034, -0.01, 0.09, 10).rotation.z = Math.PI / 2;
  box(rifle, 0.01, 0.03, 0.05, polymer2, -0.036, -0.02, 0.12);

  // Планка сверху + рёбра
  box(rifle, 0.036, 0.015, 0.62, darkMetal, 0, 0.088, -0.06);
  for (let i = 0; i < 10; i++) box(rifle, 0.04, 0.005, 0.016, gunmetal, 0, 0.097, -0.32 + i * 0.06, { cast: false });

  // --- Цевьё (восьмигранное) + рёбра + нижняя планка ---
  const hgGeo = new THREE.CylinderGeometry(0.038, 0.038, 0.34, 8);
  hgGeo.rotateX(Math.PI / 2);
  const handguard = new THREE.Mesh(hgGeo, polymer2);
  handguard.position.set(0, 0.005, -0.40);
  handguard.rotation.z = Math.PI / 8;
  handguard.castShadow = handguard.receiveShadow = true;
  rifle.add(handguard);
  for (let i = 0; i < 5; i++) {
    const ribGeo = new THREE.CylinderGeometry(0.042, 0.042, 0.014, 8);
    ribGeo.rotateX(Math.PI / 2);
    const rib = new THREE.Mesh(ribGeo, polymer);
    rib.position.set(0, 0.005, -0.28 - i * 0.06);
    rib.rotation.z = Math.PI / 8;
    rib.castShadow = true;
    rifle.add(rib);
  }
  box(rifle, 0.03, 0.014, 0.26, darkMetal, 0, -0.045, -0.42);
  box(rifle, 0.035, 0.025, 0.05, polymer, 0, -0.055, -0.28, { rx: 0.3 }); // упор под руку

  // --- Ствол, газовый блок, трубка, дульный тормоз ---
  cylZ(rifle, 0.011, 0.32, darkMetal, 0, 0.008, -0.69);
  cylZ(rifle, 0.006, 0.3, gunmetal, 0, 0.038, -0.45, 10);
  box(rifle, 0.03, 0.055, 0.05, gunmetal, 0, 0.028, -0.58);
  const muzzleBrake = cylZ(rifle, 0.019, 0.075, gunmetal, 0, 0.008, -0.87, 12);
  muzzleBrake.rotation.z = Math.PI / 6;
  for (let i = 0; i < 3; i++) {
    box(rifle, 0.006, 0.02, 0.03, rubber, 0.017, 0.008, -0.845 - i * 0.022, { cast: false });
    box(rifle, 0.006, 0.02, 0.03, rubber, -0.017, 0.008, -0.845 - i * 0.022, { cast: false });
  }
  const muzzleTip = new THREE.Object3D();
  muzzleTip.position.set(0, 0.008, -0.92);
  rifle.add(muzzleTip);

  // --- Магазин (сегменты по дуге) ---
  const magGroup = new THREE.Group();
  magGroup.position.set(0, -0.12, -0.07);
  magGroup.rotation.x = 0.14;
  rifle.add(magGroup);
  for (let i = 0; i < 4; i++) {
    const seg = box(magGroup, 0.046, 0.085, 0.072, polymer, 0, -0.035 - i * 0.072, -0.006 * i * i, { rx: -0.06 - i * 0.09 });
    seg.castShadow = true;
    box(magGroup, 0.05, 0.012, 0.076, darkMetal, 0, -0.072 - i * 0.072, -0.006 * i * i, { rx: -0.06 - i * 0.09, cast: false });
  }
  box(magGroup, 0.05, 0.02, 0.08, polymer2, 0, -0.32, -0.075, { rx: -0.4 });

  // --- Пистолетная рукоять + спусковая скоба + спусковой крючок ---
  const gripGroup = new THREE.Group();
  gripGroup.position.set(0, -0.07, 0.16);
  gripGroup.rotation.x = -0.38;
  rifle.add(gripGroup);
  box(gripGroup, 0.046, 0.14, 0.062, polymer, 0, -0.055, 0);
  for (let i = 0; i < 4; i++) box(gripGroup, 0.05, 0.012, 0.02, rubber, 0, -0.03 - i * 0.03, -0.032, { cast: false });
  box(gripGroup, 0.05, 0.018, 0.065, polymer2, 0, 0.012, 0.002);
  const guard = new THREE.Mesh(new THREE.TorusGeometry(0.03, 0.0045, 8, 20), darkMetal);
  guard.position.set(0, -0.085, 0.075);
  guard.rotation.y = Math.PI / 2;
  guard.scale.set(1, 0.78, 1);
  guard.castShadow = true;
  rifle.add(guard);
  box(rifle, 0.008, 0.035, 0.012, gunmetal, 0, -0.07, 0.105, { rx: 0.35 });

  // --- Приклад (укорочен: затыльник не должен упираться в камеру) ---
  cylZ(rifle, 0.021, 0.14, darkMetal, 0, 0.012, 0.28, 12);
  box(rifle, 0.055, 0.11, 0.19, polymer, 0, -0.008, 0.39, { rx: 0.05 });
  box(rifle, 0.055, 0.03, 0.15, polymer, 0, 0.055, 0.39);                    // щёка
  box(rifle, 0.062, 0.145, 0.03, rubber, 0, -0.012, 0.495);                 // затыльник
  box(rifle, 0.02, 0.03, 0.06, darkMetal, 0.035, -0.045, 0.34);             // рычаг регулировки

  // --- Прицел: голографический + мушка ---
  const sight = new THREE.Group();
  sight.position.set(0, 0.105, -0.04);
  rifle.add(sight);
  box(sight, 0.05, 0.025, 0.07, darkMetal, 0, 0.006, 0);
  box(sight, 0.007, 0.06, 0.02, gunmetal, -0.029, 0.045, 0);
  box(sight, 0.007, 0.06, 0.02, gunmetal, 0.029, 0.045, 0);
  box(sight, 0.065, 0.008, 0.02, gunmetal, 0, 0.075, 0);
  const glassMat = new THREE.MeshStandardMaterial({
    color: 0x9fd0e8, transparent: true, opacity: 0.28, roughness: 0.08,
    metalness: 0.1, side: THREE.DoubleSide, emissive: 0x14303e, emissiveIntensity: 0.6
  });
  const glass = new THREE.Mesh(new THREE.PlaneGeometry(0.052, 0.05), glassMat);
  glass.position.set(0, 0.045, 0.002);
  sight.add(glass);
  const dot = new THREE.Mesh(new THREE.CircleGeometry(0.0032, 12),
    new THREE.MeshBasicMaterial({ color: 0xff3524 }));
  dot.position.set(0, 0.047, 0.004);
  sight.add(dot);
  // мушка спереди
  box(rifle, 0.008, 0.04, 0.012, darkMetal, 0, 0.105, -0.56);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.014, 0.0035, 8, 18), darkMetal);
  ring.position.set(0, 0.125, -0.56);
  rifle.add(ring);

  // Ремень (TubeGeometry)
  const strapCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.04, -0.02, -0.5),
    new THREE.Vector3(-0.11, -0.17, -0.28),
    new THREE.Vector3(-0.1, -0.19, -0.05),
    new THREE.Vector3(-0.045, -0.03, 0.24)
  ]);
  const strap = new THREE.Mesh(new THREE.TubeGeometry(strapCurve, 24, 0.007, 6), rubber);
  strap.scale.z = 1;
  rifle.add(strap);

  /* ---------------- Дульная вспышка ---------------- */
  const flash = new THREE.Group();
  flash.position.copy(muzzleTip.position);
  flash.visible = false;
  flash.renderOrder = 20;
  rifle.add(flash);
  const flameTex = flameTexture();
  const coneGeoOuter = new THREE.ConeGeometry(0.065, 0.34, 10);
  coneGeoOuter.rotateX(-Math.PI / 2); // кончик — вперёд (-Z)
  const coneOuter = new THREE.Mesh(coneGeoOuter, new THREE.MeshBasicMaterial({
    color: 0xff9a2e, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
  }));
  coneOuter.position.z = -0.17;
  coneOuter.scale.set(1, 0.62, 1);
  flash.add(coneOuter);
  const coneGeoInner = new THREE.ConeGeometry(0.038, 0.24, 10);
  coneGeoInner.rotateX(-Math.PI / 2);
  const coneInner = new THREE.Mesh(coneGeoInner, new THREE.MeshBasicMaterial({
    color: 0xffe9a8, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
  }));
  coneInner.position.z = -0.12;
  coneInner.scale.set(1, 0.6, 1);
  flash.add(coneInner);
  const starMat = new THREE.MeshBasicMaterial({
    map: flameTex, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
  });
  const star1 = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), starMat);
  star1.position.z = -0.12;
  flash.add(star1);
  const star2 = new THREE.Mesh(new THREE.PlaneGeometry(0.55, 0.4), starMat);
  star2.rotation.y = Math.PI / 2;
  star2.position.z = -0.2;
  flash.add(star2);
  const flashLight = new THREE.PointLight(0xff9a33, 0, 8, 2);
  flashLight.position.set(0, 0.03, -0.18);
  flash.add(flashLight);

  /* ---------------- Руки в перчатках и предплечья ---------------- */
  const gloveTex = fabricTexture('#4a5042');
  const sleeveTex = fabricTexture('#3f463c');
  const gloveMat = new THREE.MeshStandardMaterial({ map: gloveTex, roughness: 0.97, metalness: 0 });
  const gloveHardMat = new THREE.MeshStandardMaterial({ color: 0x17181a, roughness: 0.55, metalness: 0.25 });
  const sleeveMat = new THREE.MeshStandardMaterial({ map: sleeveTex, roughness: 1, metalness: 0 });

  const hands = new THREE.Group();
  kick.add(hands);

  // Правая рука на рукояти: пальцы спереди, большой палец слева сверху
  for (let i = 0; i < 4; i++) {
    const y = -0.098 - i * 0.021;
    const z = 0.152 + i * 0.009;
    limbBetween(hands, [-0.027, y, z], [0.027, y, z], 0.0105, 0.0105, gloveMat, { capsule: true });
  }
  ball(hands, 1, gloveMat, 0.036, -0.128, 0.204, 0.05, 0.062, 0.058, 0.35); // ладонь/тыл кисти (чуть правее — видна сбоку)
  limbBetween(hands, [0.032, -0.078, 0.196], [-0.018, -0.056, 0.132], 0.0115, 0.0115, gloveMat, { capsule: true }); // большой палец
  // жёсткие накладки на костяшках
  for (let i = 0; i < 3; i++) {
    ball(hands, 1, gloveHardMat, 0.052, -0.1 - i * 0.004, 0.175 + i * 0.028, 0.016, 0.014, 0.013);
  }
  box(hands, 0.02, 0.05, 0.07, gloveHardMat, 0.055, -0.125, 0.215, { rz: -0.3, rx: 0.3 }); // защита тыльной стороны
  // запястье + манжет/ремень + предплечье в рукаве (уходит вниз за экран)
  ball(hands, 1, gloveMat, 0.045, -0.135, 0.225, 0.042, 0.045, 0.05, 0.3);
  limbBetween(hands, [0.05, -0.145, 0.235], [0.115, -0.235, 0.29], 0.046, 0.046, gloveHardMat);
  limbBetween(hands, [0.115, -0.235, 0.29], [0.34, -0.52, 0.42], 0.047, 0.056, sleeveMat);

  // Левая рука на цевье: пальцы обхватывают цевьё снизу-слева, большой — справа сверху
  ball(hands, 1, gloveMat, 0, -0.06, -0.42, 0.053, 0.03, 0.082); // ладонь под цевьём
  for (let i = 0; i < 4; i++) {
    const z = -0.345 - i * 0.036;
    limbBetween(hands, [-0.042, -0.048, z], [-0.041, 0.016, z], 0.0105, 0.0105, gloveMat, { capsule: true });
    limbBetween(hands, [-0.041, 0.03, z], [0.026, 0.036, z], 0.0102, 0.0102, gloveMat, { capsule: true });
    ball(hands, 0.0105, gloveMat, 0.028, 0.036, z);
  }
  limbBetween(hands, [0.044, -0.038, -0.355], [0.038, 0.022, -0.38], 0.0115, 0.0115, gloveMat, { capsule: true }); // большой палец
  limbBetween(hands, [0.038, 0.028, -0.385], [0.008, 0.042, -0.39], 0.011, 0.011, gloveMat, { capsule: true });
  ball(hands, 1, gloveMat, -0.015, -0.068, -0.375, 0.045, 0.04, 0.055, 0.2); // запястье
  limbBetween(hands, [-0.02, -0.075, -0.365], [-0.2, -0.28, -0.16], 0.042, 0.042, gloveHardMat); // манжет
  limbBetween(hands, [-0.2, -0.28, -0.16], [-0.62, -0.56, -0.02], 0.043, 0.052, sleeveMat); // предплечье уходит в левый нижний угол

  return { kick, rifle, flash, flashLight, muzzleTip, star1, star2, coneOuter, coneInner };
}

/* ------------------------------------------------------------------ */
/* Главный API: mountBodycam(container, options)                       */
/* ------------------------------------------------------------------ */
export function mountBodycam(container, userOptions = {}) {
  if (!container || typeof container.appendChild !== 'function') {
    throw new TypeError('mountBodycam: container должен быть DOM-элементом');
  }
  if (container._bodycamInstance) container._bodycamInstance.destroy();

  const preset = MODE_PRESETS[userOptions.mode] || MODE_PRESETS.bodycam;
  const opts = { ...DEFAULT_OPTIONS, ...preset, ...userOptions };
  opts.weaponOffset = { ...DEFAULT_OPTIONS.weaponOffset, ...(userOptions.weaponOffset || {}) };
  opts.weaponMouseShift = { ...DEFAULT_OPTIONS.weaponMouseShift, ...(userOptions.weaponMouseShift || {}) };

  injectStyles();

  const root = document.createElement('div');
  root.className = 'bc-root';
  root.dataset.mode = MODE_PRESETS[opts.mode] ? opts.mode : 'bodycam';
  root.style.cursor = opts.cursor;
  container.appendChild(root);

  // Рендерер
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(opts.pixelRatio);
  renderer.shadowMap.enabled = !!opts.shadows;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = opts.exposure;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  root.appendChild(renderer.domElement);

  // Сцена и камера. Камера живёт в группе игрока: позиция — игрок, вращение — отстающий взгляд.
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(opts.fogColor);
  scene.fog = new THREE.FogExp2(opts.fogColor, opts.fogDensity);

  const player = new THREE.Group();
  player.position.set(0, opts.eyeHeight, 9);
  scene.add(player);

  const camera = new THREE.PerspectiveCamera(opts.fov, 1, 0.05, 60);
  camera.rotation.order = 'YXZ';
  player.add(camera);

  // Слабый свет у камеры, чтобы руки и винтовка не были силуэтами
  const fill = new THREE.PointLight(0xbfd2e2, 1.1, 4, 1.4);
  fill.position.set(-0.14, 0.2, 0.1);
  camera.add(fill);

  scene.add(new THREE.HemisphereLight(0x5d707c, 0x3a342b, 0.72));

  const env = buildEnvironment(scene, opts);

  // Оружие: mount (отставание от курсора) -> kick (отдача) -> rifle + hands
  const weaponMount = new THREE.Group();
  weaponMount.rotation.order = 'YXZ';
  camera.add(weaponMount);
  const weapon = buildWeapon(weaponMount);

  /* ---------------- DOM: виньетка, HUD, прицел ---------------- */
  const vignette = document.createElement('div');
  vignette.className = 'bc-vignette';
  root.appendChild(vignette);

  const hud = document.createElement('div');
  hud.innerHTML = `
    <div class="bc-corner tl"></div><div class="bc-corner tr"></div>
    <div class="bc-corner bl"></div><div class="bc-corner br"></div>
    <div class="bc-hud tl"><span class="bc-rec"></span><span data-hud="tc">REC 00:00:00:00</span></div>
    <div class="bc-hud tr"><span data-hud="camlabel">BODY CAM 01</span><br><span data-hud="date"></span></div>`;
  hud.style.display = opts.hud ? 'block' : 'none';
  root.appendChild(hud);
  const hudTc = hud.querySelector('[data-hud="tc"]');
  const hudDate = hud.querySelector('[data-hud="date"]');
  const hudCamLabel = hud.querySelector('[data-hud="camlabel"]');

  // Переключение bodycam <-> headcam. reset=true ставит значения пресета,
  // reset=false (старт) только синхронизирует подпись и dataset, не трогая явные options.
  function applyMode(mode, reset = true) {
    const valid = MODE_PRESETS[mode] ? mode : 'bodycam';
    const p = MODE_PRESETS[valid];
    opts.mode = valid;
    if (reset) {
      opts.weaponLag = p.weaponLag;
      opts.cameraLag = p.cameraLag;
      opts.yawRange = p.yawRange;
      opts.pitchRange = p.pitchRange;
      opts.eyeHeight = p.eyeHeight;
      opts.fov = p.fov;
      opts.breathScale = p.breathScale;
    }
    root.dataset.mode = valid;
    if (hudCamLabel) hudCamLabel.textContent = valid === 'headcam' ? 'HEAD CAM 01' : 'BODY CAM 01';
    camera.fov = opts.fov;
    camera.updateProjectionMatrix();
    return valid;
  }
  applyMode(opts.mode, false);

  const crosshair = document.createElement('div');
  crosshair.className = 'bc-crosshair';
  crosshair.innerHTML = '<span class="bc-arm up"></span><span class="bc-arm down"></span><span class="bc-arm left"></span><span class="bc-arm right"></span><span class="bc-arm dot"></span>';
  crosshair.style.display = opts.crosshair ? 'block' : 'none';
  root.appendChild(crosshair);

  /* ---------------- Состояние ---------------- */
  const state = {
    destroyed: false,
    time: 0,
    mousePx: { x: 0, y: 0 },
    hasMouse: false,
    target: { x: 0, y: 0 },         // целевые NDC (-1..1), y вниз положительный
    weaponSm: { x: 0, y: 0 },        // сглаженные NDC оружия
    cameraSm: { x: 0, y: 0 },        // сглаженные NDC камеры (медленнее)
    velSm: { x: 0, y: 0 },           // сглаженная скорость мыши (для наклона)
    keys: new Set(),
    walkPhase: 0,
    moveSpeedNow: 0,
    recoilPos: 0, recoilVel: 0,      // пружина отдачи
    flashTimer: 0,
    firing: false,
    lastShot: -Infinity,
    hudTimer: 0
  };

  /* ---------------- Вспомогательные эффекты выстрела ---------------- */
  const glowTex = glowTexture();
  const smokePool = [];
  for (let i = 0; i < 10; i++) {
    const mat = new THREE.SpriteMaterial({ map: glowTexture(), color: 0x9aa0a3, transparent: true, opacity: 0, depthWrite: false });
    const s = new THREE.Sprite(mat);
    s.visible = false;
    scene.add(s);
    smokePool.push({ sprite: s, life: 0, maxLife: 0.8, vel: new THREE.Vector3() });
  }
  const impactPool = [];
  for (let i = 0; i < 12; i++) {
    const mat = new THREE.MeshBasicMaterial({ color: 0xffc06a, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false });
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.028, 10, 8), mat);
    m.visible = false;
    scene.add(m);
    impactPool.push({ mesh: m, life: 0, maxLife: 0.18 });
  }
  const tracerPool = [];
  for (let i = 0; i < 6; i++) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
    const mat = new THREE.LineBasicMaterial({ color: 0xffd9a0, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false });
    const line = new THREE.Line(geo, mat);
    line.visible = false;
    line.frustumCulled = false;
    scene.add(line);
    tracerPool.push({ line, life: 0, maxLife: 0.07 });
  }

  const raycaster = new THREE.Raycaster();
  const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3();

  function shoot() {
    if (state.destroyed) return false;
    // отдача: импульс в пружину
    state.recoilVel += 7.5 * opts.recoilScale;
    state.flashTimer = 0.06;
    state.lastShot = state.time;

    weapon.flash.visible = true;
    weapon.flash.rotation.z = Math.random() * Math.PI * 2;
    const fs = 0.85 + Math.random() * 0.45;
    weapon.flash.scale.set(fs, fs, fs);
    weapon.flashLight.intensity = 26;
    crosshair.style.setProperty('--gap', '13px');

    // трассер + попадание из центра кадра (куда смотрит отстающая камера)
    camera.getWorldPosition(_v1);
    camera.getWorldDirection(_v2);
    weapon.muzzleTip.getWorldPosition(_v3);
    raycaster.set(_v1, _v2);
    raycaster.far = 40;
    const hits = raycaster.intersectObject(env.group, true);
    const end = hits.length
      ? hits[0].point
      : _v2.clone().multiplyScalar(18).add(_v1);

    const tracer = tracerPool.find((t) => t.life <= 0) || tracerPool[0];
    const posAttr = tracer.line.geometry.getAttribute('position');
    posAttr.setXYZ(0, _v3.x, _v3.y, _v3.z);
    posAttr.setXYZ(1, end.x, end.y, end.z);
    posAttr.needsUpdate = true;
    tracer.life = tracer.maxLife;
    tracer.line.visible = true;
    tracer.line.material.opacity = 0.85;

    if (hits.length) {
      const impact = impactPool.find((p) => p.life <= 0) || impactPool[0];
      impact.mesh.position.copy(end);
      impact.mesh.visible = true;
      impact.life = impact.maxLife;
    }

    // дымок из ствола
    const smoke = smokePool.find((s) => s.life <= 0) || smokePool[0];
    smoke.sprite.position.copy(_v3).addScaledVector(_v2, 0.18);
    smoke.vel.copy(_v2).multiplyScalar(0.35 + Math.random() * 0.2);
    smoke.vel.y += 0.12;
    smoke.vel.x += (Math.random() - 0.5) * 0.08;
    smoke.life = smoke.maxLife = 0.7 + Math.random() * 0.3;
    smoke.sprite.visible = true;
    smoke.sprite.scale.set(0.07, 0.07, 1);
    return true;
  }

  /* ---------------- События (все через AbortController — чистый destroy) ---------------- */
  const abort = new AbortController();
  const signal = { signal: abort.signal };

  function updateMouseFromEvent(e) {
    const rect = root.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    state.mousePx.x = px; state.mousePx.y = py;
    state.hasMouse = true;
    state.target.x = clamp((px / rect.width) * 2 - 1, -1, 1);
    state.target.y = clamp((py / rect.height) * 2 - 1, -1, 1);
    crosshair.style.opacity = '1';
    crosshair.style.transform = `translate(${px}px,${py}px)`;
  }

  root.addEventListener('pointermove', updateMouseFromEvent, signal);

  root.addEventListener('pointerdown', (e) => {
    updateMouseFromEvent(e);
    if (e.button !== 0) return;
    if (e.target.closest && e.target.closest('button,input,select,textarea,a')) return;
    state.firing = true;
    shoot();
  }, signal);

  const stopFire = () => { state.firing = false; };
  window.addEventListener('pointerup', stopFire, signal);
  window.addEventListener('pointercancel', stopFire, signal);

  root.addEventListener('pointerleave', () => {
    state.hasMouse = false;
    state.target.x = 0; state.target.y = 0;
    crosshair.style.opacity = '0';
  }, signal);

  root.addEventListener('contextmenu', (e) => e.preventDefault(), signal);

  if (opts.keyboard) {
    const isTyping = (e) => {
      const t = e.target;
      return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
    };
    window.addEventListener('keydown', (e) => {
      if (isTyping(e)) return;
      if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
        state.keys.add(e.code);
        if (e.code.startsWith('Arrow')) e.preventDefault();
      }
    }, signal);
    window.addEventListener('keyup', (e) => state.keys.delete(e.code), signal);
    window.addEventListener('blur', () => state.keys.clear(), signal);
  }

  /* ---------------- Адаптивный размер ---------------- */
  function resize() {
    const w = root.clientWidth, h = root.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (!state.hasMouse) {
      state.mousePx.x = w / 2; state.mousePx.y = h / 2;
      crosshair.style.transform = `translate(${w / 2}px,${h / 2}px)`;
    }
  }
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
  if (ro) ro.observe(container);
  window.addEventListener('resize', resize, signal);
  resize();

  /* ---------------- Коллизии с препятствиями ---------------- */
  function resolveCollisions(pos, radius = 0.34) {
    pos.x = clamp(pos.x, -2.5, 2.5);
    pos.z = clamp(pos.z, -12.7, 12.7);
    for (const c of env.colliders) {
      if (pos.x > c.minX - radius && pos.x < c.maxX + radius &&
          pos.z > c.minZ - radius && pos.z < c.maxZ + radius) {
        const pushL = (pos.x - (c.minX - radius));
        const pushR = ((c.maxX + radius) - pos.x);
        const pushB = (pos.z - (c.minZ - radius));
        const pushF = ((c.maxZ + radius) - pos.z);
        const m = Math.min(pushL, pushR, pushB, pushF);
        if (m === pushL) pos.x = c.minX - radius;
        else if (m === pushR) pos.x = c.maxX + radius;
        else if (m === pushB) pos.z = c.minZ - radius;
        else pos.z = c.maxZ + radius;
      }
    }
  }

  /* ---------------- Главный цикл ---------------- */
  let rafId = 0;
  let lastNow = performance.now();
  const startWall = Date.now();

  function animate(now) {
    if (state.destroyed) return;
    rafId = requestAnimationFrame(animate);
    const dt = clamp((now - lastNow) / 1000, 0.0005, 0.05);
    lastNow = now;
    state.time += dt;
    const t = state.time;

    // --- WASD: направление по сглаженному yaw камеры ---
    const k = state.keys;
    const fwdIn = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0);
    const strIn = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0);
    const yawNow = camera.rotation.y;
    _v1.set(-Math.sin(yawNow), 0, -Math.cos(yawNow));       // вперёд
    _v2.set(Math.cos(yawNow), 0, -Math.sin(yawNow));        // вправо
    _v3.set(0, 0, 0).addScaledVector(_v1, fwdIn).addScaledVector(_v2, strIn);
    const moving = _v3.lengthSq() > 0;
    if (moving) {
      _v3.normalize();
      const sprint = (k.has('ShiftLeft') || k.has('ShiftRight')) ? opts.sprintMultiplier : 1;
      const speed = opts.movementSpeed * sprint;
      player.position.addScaledVector(_v3, speed * dt);
      resolveCollisions(player.position);
      state.moveSpeedNow = lerp(state.moveSpeedNow, speed, 1 - Math.exp(-dt * 8));
      state.walkPhase += dt * speed * 2.4;
    } else {
      state.moveSpeedNow = lerp(state.moveSpeedNow, 0, 1 - Math.exp(-dt * 8));
    }

    // --- Догоняющие сглаживания: оружие быстрее, камера медленнее ---
    const prevWeapon = { x: state.weaponSm.x, y: state.weaponSm.y };
    const kw = dampFactor(opts.weaponLag, dt);
    const kc = dampFactor(opts.cameraLag, dt);
    state.weaponSm.x = lerp(state.weaponSm.x, state.target.x, kw);
    state.weaponSm.y = lerp(state.weaponSm.y, state.target.y, kw);
    state.cameraSm.x = lerp(state.cameraSm.x, state.target.x, kc);
    state.cameraSm.y = lerp(state.cameraSm.y, state.target.y, kc);

    // скорость мыши (NDC/c) — для наклона оружия при резких движениях
    const ivx = dt > 0 ? (state.weaponSm.x - prevWeapon.x) / dt : 0;
    const ivy = dt > 0 ? (state.weaponSm.y - prevWeapon.y) / dt : 0;
    state.velSm.x = lerp(state.velSm.x, ivx, 1 - Math.exp(-dt * 10));
    state.velSm.y = lerp(state.velSm.y, ivy, 1 - Math.exp(-dt * 10));

    // --- Дыхание и походка ---
    // В headcam голова держит картинку ровнее (breathScale=0.55), в bodycam тело дышит сильнее.
    const sway = (Number(opts.sway) || 0) * (opts.breathScale ?? 1);
    const isHeadcam = opts.mode === 'headcam';
    const breath = Math.sin(t * 1.55);
    const breath2 = Math.sin(t * 1.55 + 0.4);
    const walkAmp = clamp(state.moveSpeedNow / 2.6, 0, 1.6);
    const bobY = Math.sin(state.walkPhase) * 0.02 * walkAmp;
    const bobX = Math.sin(state.walkPhase * 0.5) * 0.012 * walkAmp;

    // --- Камера: позиция игрока + дыхание/походка, вращение — отстающий взгляд bodycam ---
    player.position.y = opts.eyeHeight + breath * 0.006 * sway + bobY;
    camera.position.set(bobX * 0.6, 0, 0);
    const camYaw = -state.cameraSm.x * opts.yawRange;
    const camPitch = -state.cameraSm.y * opts.pitchRange;
    camera.rotation.y = camYaw;
    camera.rotation.x = camPitch + state.recoilPos * 0.012 + breath2 * 0.0016 * sway;
    // Голова в headcam чуть наклоняется в поворот сразу; грудь в bodycam — мягче и с опозданием.
    camera.rotation.z = Math.sin(t * 0.63) * 0.0022 * sway + bobX * 0.25 - state.velSm.x * (isHeadcam ? 0.011 : 0.004);

    // --- Оружие: своя (меньшая) задержка + дыхание + отдача ---
    const wo = opts.weaponOffset;
    weaponMount.position.set(
      wo.x + state.weaponSm.x * opts.weaponMouseShift.x + bobX * 0.7,
      wo.y - state.weaponSm.y * opts.weaponMouseShift.y + breath2 * 0.0075 * sway + bobY * 0.55,
      wo.z
    );
    weaponMount.rotation.y = 0.1 - state.weaponSm.x * 0.16 - clamp(state.velSm.x * 0.02, -0.14, 0.14);
    weaponMount.rotation.x = -state.weaponSm.y * 0.09 - clamp(state.velSm.y * 0.012, -0.08, 0.08) + breath * 0.004 * sway;
    weaponMount.rotation.z = -state.weaponSm.x * 0.05 - clamp(state.velSm.x * 0.035, -0.2, 0.2) + Math.sin(t * 0.9) * 0.003 * sway;

    // пружина отдачи (полуподставленный интегратор с подшагами)
    const sub = 3, sdt = dt / sub;
    for (let i = 0; i < sub; i++) {
      const accel = -170 * state.recoilPos - 17 * state.recoilVel;
      state.recoilVel += accel * sdt;
      state.recoilPos += state.recoilVel * sdt;
    }
    state.recoilPos = clamp(state.recoilPos, -0.08, 0.85);
    weapon.kick.position.set(0, state.recoilPos * 0.008, state.recoilPos * 0.045);
    weapon.kick.rotation.x = state.recoilPos * 0.055;
    weapon.kick.rotation.z = state.recoilPos * 0.012;

    // --- Дульная вспышка ---
    if (state.flashTimer > 0) {
      state.flashTimer -= dt;
      const f = clamp(state.flashTimer / 0.06, 0, 1);
      weapon.flashLight.intensity = 26 * f;
      weapon.star1.material.opacity = 0.95 * f;
      weapon.coneOuter.material.opacity = 0.85 * f;
      weapon.coneInner.material.opacity = 0.95 * f;
      if (state.flashTimer <= 0) {
        weapon.flash.visible = false;
        weapon.flashLight.intensity = 0;
        crosshair.style.setProperty('--gap', '7px');
      }
    }
    // автоматический огонь при зажатой ЛКМ
    if (state.firing && opts.autoFire && t - state.lastShot >= opts.fireInterval) shoot();

    // --- Эффекты: дым, попадания, трассеры ---
    for (const s of smokePool) {
      if (s.life <= 0) continue;
      s.life -= dt;
      if (s.life <= 0) { s.sprite.visible = false; continue; }
      const p = 1 - s.life / s.maxLife;
      s.sprite.position.addScaledVector(s.vel, dt);
      s.vel.multiplyScalar(1 - dt * 1.6);
      s.vel.y += dt * 0.06;
      const sc = 0.07 + p * 0.3;
      s.sprite.scale.set(sc, sc, 1);
      s.sprite.material.opacity = 0.32 * (1 - p);
    }
    for (const im of impactPool) {
      if (im.life <= 0) continue;
      im.life -= dt;
      if (im.life <= 0) { im.mesh.visible = false; continue; }
      const p = 1 - im.life / im.maxLife;
      const sc = 0.6 + p * 1.3;
      im.mesh.scale.set(sc, sc, sc);
      im.mesh.material.opacity = 0.95 * (1 - p);
    }
    for (const tr of tracerPool) {
      if (tr.life <= 0) continue;
      tr.life -= dt;
      if (tr.life <= 0) { tr.line.visible = false; continue; }
      tr.line.material.opacity = 0.85 * (tr.life / tr.maxLife);
    }

    // --- Мигающий свет и пыль ---
    for (const fl of env.flickerLights) {
      const n = Math.sin(t * 27 + fl.seed * 7) * Math.sin(t * 3.1 + fl.seed);
      const drop = Math.random() < 0.012 ? 0.25 : 1;
      const inten = fl.base * (0.78 + 0.22 * n) * drop;
      fl.light.intensity = inten;
      fl.mat.emissiveIntensity = 2.4 * (inten / fl.base);
    }
    env.dust.position.y = Math.sin(t * 0.14) * 0.05;
    env.dust.position.x = Math.sin(t * 0.09) * 0.06;

    // --- HUD: таймкод ~4 раза в секунду ---
    state.hudTimer += dt;
    if (opts.hud && state.hudTimer > 0.25) {
      state.hudTimer = 0;
      const elapsed = (Date.now() - startWall) / 1000;
      const ff = Math.floor((elapsed % 1) * 25);
      const d = new Date(startWall + elapsed * 1000);
      const pad = (n) => String(n).padStart(2, '0');
      if (hudTc) hudTc.textContent = `REC ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}:${pad(ff)}`;
      if (hudDate) hudDate.textContent = d.toLocaleDateString('ru-RU');
    }

    renderer.render(scene, camera);
  }
  rafId = requestAnimationFrame(animate);

  /* ---------------- Публичный API инстанса ---------------- */
  const instance = {
    root,
    canvas: renderer.domElement,
    scene,
    camera,
    opts,

    shoot,

    setMode(mode) {
      applyMode(mode, true);
      return instance;
    },

    setOptions(partial = {}) {
      if (partial.mode !== undefined) {
        applyMode(partial.mode, true);
        const rest = { ...partial };
        delete rest.mode;
        Object.assign(opts, rest);
      } else {
        Object.assign(opts, partial);
      }
      if (partial.weaponOffset) opts.weaponOffset = { ...opts.weaponOffset, ...partial.weaponOffset };
      if (partial.weaponMouseShift) opts.weaponMouseShift = { ...opts.weaponMouseShift, ...partial.weaponMouseShift };
      if (partial.fov !== undefined) { camera.fov = partial.fov; camera.updateProjectionMatrix(); }
      if (partial.fogDensity !== undefined && scene.fog) scene.fog.density = partial.fogDensity;
      if (partial.exposure !== undefined) renderer.toneMappingExposure = partial.exposure;
      if (partial.hud !== undefined) hud.style.display = partial.hud ? 'block' : 'none';
      if (partial.crosshair !== undefined) crosshair.style.display = partial.crosshair ? 'block' : 'none';
      if (partial.cursor !== undefined) root.style.cursor = partial.cursor;
      if (partial.pixelRatio !== undefined) { renderer.setPixelRatio(partial.pixelRatio); resize(); }
      return instance;
    },

    setLag(weaponLag, cameraLag) {
      if (weaponLag !== undefined) opts.weaponLag = weaponLag;
      if (cameraLag !== undefined) opts.cameraLag = cameraLag;
      return instance;
    },

    setPosition(x, z) {
      player.position.x = x; player.position.z = z;
      resolveCollisions(player.position);
      return instance;
    },

    getState() {
      return {
        position: { x: player.position.x, y: player.position.y, z: player.position.z },
        target: { ...state.target },
        weapon: { ...state.weaponSm },
        cameraLook: { ...state.cameraSm },
        recoil: state.recoilPos,
        destroyed: state.destroyed
      };
    },

    resize,

    destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      cancelAnimationFrame(rafId);
      abort.abort();
      if (ro) ro.disconnect();
      scene.traverse((obj) => {
        if (obj.geometry) obj.geometry.dispose();
        const mats = Array.isArray(obj.material) ? obj.material : (obj.material ? [obj.material] : []);
        for (const m of mats) {
          for (const k in m) {
            const v = m[k];
            if (v && v.isTexture) v.dispose();
          }
          m.dispose();
        }
      });
      renderer.dispose();
      if (renderer.domElement.parentNode === root) root.removeChild(renderer.domElement);
      root.remove();
      if (container._bodycamInstance === instance) delete container._bodycamInstance;
    }
  };

  container._bodycamInstance = instance;
  return instance;
}

/* ------------------------------------------------------------------ */
/* Кастомный элемент <bodycam-scene>                                   */
/* ------------------------------------------------------------------ */
function attrFloat(el, name, fallback) {
  const v = parseFloat(el.getAttribute(name));
  return Number.isFinite(v) ? v : fallback;
}

export class BodycamSceneElement extends HTMLElement {
  static get observedAttributes() {
    return ['mode', 'weapon-lag', 'camera-lag', 'movement-speed', 'sway', 'fov', 'hud', 'crosshair'];
  }

  connectedCallback() {
    if (this._instance) return;
    injectStyles();
    // Числовые атрибуты передаём только если они реально стоят на элементе,
    // иначе сработает пресет режима (mode="headcam" и т.п.), а не значения по умолчанию.
    const elOpts = {
      mode: this.getAttribute('mode') || undefined,
      hud: this.getAttribute('hud') !== 'false',
      crosshair: this.getAttribute('crosshair') !== 'false'
    };
    const numAttrs = {
      'weapon-lag': 'weaponLag',
      'camera-lag': 'cameraLag',
      'movement-speed': 'movementSpeed',
      'sway': 'sway',
      'fov': 'fov'
    };
    for (const [attr, key] of Object.entries(numAttrs)) {
      if (this.hasAttribute(attr)) elOpts[key] = attrFloat(this, attr, NaN);
    }
    this._instance = mountBodycam(this, elOpts);
  }

  disconnectedCallback() {
    if (this._instance) { this._instance.destroy(); this._instance = null; }
  }

  attributeChangedCallback(name, _old, value) {
    if (!this._instance || value === null) return;
    const map = {
      'weapon-lag': 'weaponLag',
      'camera-lag': 'cameraLag',
      'movement-speed': 'movementSpeed',
      'sway': 'sway',
      'fov': 'fov'
    };
    if (name === 'mode') this._instance.setMode(value);
    else if (map[name]) this._instance.setOptions({ [map[name]]: parseFloat(value) });
    else if (name === 'hud') this._instance.setOptions({ hud: value !== 'false' });
    else if (name === 'crosshair') this._instance.setOptions({ crosshair: value !== 'false' });
  }

  get instance() { return this._instance || null; }
}

export function registerBodycamElement(tagName = 'bodycam-scene') {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, BodycamSceneElement);
  }
  return tagName;
}

// Автоматически регистрируем <bodycam-scene>, если окружение это поддерживает
try { registerBodycamElement(); } catch (_) { /* не критично: mountBodycam работает и без него */ }

export default mountBodycam;
