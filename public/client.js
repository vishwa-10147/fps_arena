/* ============================================================================
 * ARENA FPS — client (three.js)
 * Rendering, pointer-lock FPS controls, local movement prediction,
 * snapshot interpolation for remote players, hitscan visuals, synth audio.
 * ==========================================================================*/
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/* ---------------------------------------------------------------- settings */
// Player settings (settings menu), saved per browser. Loaded first: antialias is fixed when the renderer is made.
const SETTINGS_KEY = 'arenaFpsSettings';
const DEFAULT_BINDS = {
  forward: 'KeyW', back: 'KeyS', left: 'KeyA', right: 'KeyD', jump: 'Space', sprint: 'ShiftLeft',
  crouch: 'KeyC', prone: 'KeyZ', leanL: 'KeyQ', leanR: 'KeyE', reload: 'KeyR', slot1: 'Digit1', slot2: 'Digit2',
  buy: 'KeyB', scores: 'Tab', chat: 'Enter', mute: 'KeyM', interact: 'KeyF', heal: 'KeyH', frag: 'KeyG', smoke: 'KeyT',
};
const DEFAULTS = {
  sens: 1, adsSens: 1, scopeSens: 1, invertY: false, crouchToggle: true, aimToggle: false,
  binds: DEFAULT_BINDS,
  ch: { color: '#ffffff', len: 7, thick: 2, gap: 4, outline: true, dot: false, opacity: 1, dynamic: true },
  // medium by default: light enough for laptops (MacBook Air included)
  quality: 'medium', scale: 1, aa: true, fov: 78, showFps: false, showPing: false,
  vol: { master: 0.8, guns: 1, ui: 1, steps: 1 }, hitSound: true,
};
const S = (() => {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch {}
  const old = Number(localStorage.getItem('arenaFpsSens')); // before the settings menu existed
  if (old && saved.sens === undefined) saved.sens = old;
  const binds = { ...DEFAULT_BINDS, ...saved.binds };
  // an action added in an update starts unbound if the player already uses its default key for something else
  if (saved.binds) for (const a in DEFAULT_BINDS) if (!(a in saved.binds) && Object.values(saved.binds).includes(DEFAULT_BINDS[a])) binds[a] = '';
  return { ...DEFAULTS, ...saved, binds, ch: { ...DEFAULTS.ch, ...saved.ch }, vol: { ...DEFAULTS.vol, ...saved.vol } };
})();
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(S));

/* ------------------------------------------------------------ renderer/scene */
const canvas = document.getElementById('game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: S.aa });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.9;

const scene = new THREE.Scene();
const HAZE = 0xb9cde0;     // fog colour, close to the sky's horizon so the walls fade into it
scene.fog = new THREE.Fog(HAZE, 90, 260);

// soft studio reflections for the metal/rough materials
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.35;

const SUN_DIR = new THREE.Vector3(40, 60, 25).normalize();
// gradient sky dome (kept below the bloom threshold, unlike the physical Sky addon)
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(350, 32, 16), // must stay inside camera.far (400)
  new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { top: { value: new THREE.Color(0x3f7fc4) }, horizon: { value: new THREE.Color(HAZE) }, sun: { value: SUN_DIR } },
    vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: `uniform vec3 top; uniform vec3 horizon; uniform vec3 sun; varying vec3 vDir;
      void main(){
        float h = clamp(vDir.y, 0.0, 1.0);
        vec3 c = mix(horizon, top, pow(h, 0.55));
        c += vec3(1.0, 0.85, 0.6) * pow(max(dot(vDir, sun), 0.0), 220.0) * 0.9; // sun disc glow
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  })
);
sky.onBeforeRender = () => sky.position.copy(camera.position);
scene.add(sky);

const camera = new THREE.PerspectiveCamera(78, window.innerWidth / window.innerHeight, 0.08, 400);
camera.rotation.order = 'YXZ';
scene.add(camera);

// post: bloom only catches the brightest pixels (muzzle flashes, tracers, sparks)
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.45, 0.5, 0.92);
composer.addPass(bloom);
composer.addPass(new OutputPass()); // applies tone mapping + sRGB; must be last

// graphics presets. low: no shadows, no glow. medium: simple shadows. high: soft shadows + glow.
// Retina screens report 2+ pixels per point; drawing that many is the biggest cost, so low/medium draw 1.
const QUALITY = {
  low:    { shadows: false, soft: false, map: 512,  bloom: false, maxRatio: 1 },
  medium: { shadows: true,  soft: false, map: 1024, bloom: false, maxRatio: 1 },
  high:   { shadows: true,  soft: true,  map: 2048, bloom: true,  maxRatio: 1.5 },
};
let useBloom = false;
function applyGraphics() {
  const q = QUALITY[S.quality] || QUALITY.medium;
  const ratio = Math.min(window.devicePixelRatio, q.maxRatio) * S.scale;
  renderer.setPixelRatio(ratio);
  composer.setPixelRatio(ratio);
  useBloom = q.bloom;
  const type = q.soft ? THREE.PCFSoftShadowMap : THREE.PCFShadowMap;
  if (renderer.shadowMap.enabled !== q.shadows || renderer.shadowMap.type !== type || sun.shadow.mapSize.x !== q.map) {
    renderer.shadowMap.enabled = q.shadows;
    renderer.shadowMap.type = type;
    sun.castShadow = q.shadows;
    sun.shadow.mapSize.set(q.map, q.map);
    if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    scene.traverse((o) => { if (o.material) [].concat(o.material).forEach((m) => { m.needsUpdate = true; }); }); // recompile for the new shadow setup
  }
}

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  composer.setSize(window.innerWidth, window.innerHeight);
});

scene.add(new THREE.HemisphereLight(0xd6e9ff, 0x59503f, 0.8));
const sun = new THREE.DirectionalLight(0xfff1d6, 2.6);
sun.position.copy(SUN_DIR).multiplyScalar(80);
Object.assign(sun.shadow.camera, { left: -45, right: 45, top: 45, bottom: -45, near: 10, far: 160 });
scene.add(sun);
scene.add(sun.target); // moved around on big maps (followSun)
applyGraphics();

/* ------------------------------------------------------- constants (server) */
const EYE = 1.6;
const MOVE_SPEED = 7.5;
const JUMP = 8.2;
const GRAVITY = 22;
const INTERP_DELAY = 120;   // ms behind latest snapshot
const START_HP = 100;      // must match server.js START_HP
let BASE_FOV = S.fov; // settings: field of view
// movement feel: speed multipliers per stance, sprint, acceleration (higher = snappier)
const STANCE_SPEED = { stand: 1, crouch: 0.55, prone: 0.3 };
const SPRINT = 1.35;
const LEAN_OFFSET = 0.45; // must match server.js
const ACCEL_GROUND = 14, ACCEL_AIR = 3;

/* ---------------------------------------------------------------- DOM / HUD */
const $ = (id) => document.getElementById(id);
const ui = {
  hud: $('hud'), menu: $('menu'), create: $('createBtn'), join: $('joinBtn'), codeInput: $('codeInput'), nameInput: $('nameInput'), menuStatus: $('menuStatus'),
  lobby: $('lobby'), chat: $('chat'), chatInput: $('chatInput'),
  healthBar: $('healthBar'), healthNum: $('healthNum'), ammoNum: $('ammoNum'), ammoMax: $('ammoMax'), reloadTip: $('reloadTip'),
  killfeed: $('killfeed'), scoreboard: $('scoreboard'), scoreTable: $('scoreTable'),
  hitmarker: $('hitmarker'), vignette: $('vignette'), dmgFlash: $('dmgFlash'),
  death: $('death'), killerLine: $('killerLine'), respawnTimer: $('respawnTimer'),
  banner: $('banner'), resume: $('resume'), scope: $('scope'),
};

/* ------------------------------------------------------------------- state */
let ws = null;
let myId = null;
let playing = false;      // joined a match
let alive = false;
let locked = false;

let yaw = 0, pitch = 0;
let px = 0, py = 0, pz = 0, vy = 0, onGround = true;
let vx = 0, vz = 0;            // horizontal velocity (smoothed)
let stance = 'stand', eyeH = 1.6;
let sprinting = false, aiming = false, fov = BASE_FOV;
let hp = 100;
let reloading = false, reloadEnd = 0, lastShot = 0;
let firing = false;

// weapons/inventory: table + stances come from the server's welcome message
let WEAPONS = {}, STANCES = { stand: { eye: 1.6 }, crouch: { eye: 1.05 }, prone: { eye: 0.45 } };
let slots = ['pistol', null], cur = 0, money = 0;
let ammoBySlot = [0, 0], reserveBySlot = [0, 0], refills = 0;
let armor = 0, helmet = false;
let GEAR = {};
let buyOpen = false;
// battle royale: attachments per gun, spare items, med kits (server's inv); table from the welcome
let ATTACH = {}, att = [{}, {}], bag = [], bagOpen = false;
// heal items you carry, the boost bar (heals as it drains; the server sends it on change, it drains here in between), helmet points
let HEALS = {}, heals = {}, boost = 0, boostAt = 0, BOOST_RATE = 2, helm = 0;
const boostNow = () => Math.max(0, boost - BOOST_RATE * (performance.now() - boostAt) / 1000);
const menuOpen = () => buyOpen || bagOpen;
// magazine size with an extended mag; zoom with a scope; a 4x scope gets the full scope overlay
const magOf = (i) => { const W = WEAPONS[slots[i]]; return W ? Math.round(W.mag * (att[i].mag ? ATTACH[att[i].mag].mag : 1)) : 0; };
const aimZoom = () => { const W = wp(), sc = att[cur].scope; return sc && !W.scope ? Math.max(W.zoom || 1, ATTACH[sc].zoom) : W.zoom || 1; };
const scopeOn = () => !!(wp().scope || att[cur].scope === 'scope4');
// spray: shots in the current burst + view kick that recovers back to where you aimed
let sprayN = 0, recoilP = 0, recoilY = 0;
// lean (-1 left … 1 right) and slide
let lean = 0, slideUntil = 0, slideReadyAt = 0;
const wp = () => WEAPONS[slots[cur]] || { name: '—', mag: 1, fireMs: 200, reloadMs: 1000, spread: 0, auto: false, recoil: [0, 0], zoom: 1 };

let keys = {};
let boxes = [];           // obstacle list from server
let arena = { half: 30, wallH: 6 };
let players = new Map();  // id -> remote record
let colliders = [];       // static meshes for raycasting
let rayTargets = [];      // statics + remote player groups
let muted = false;
let deathUntil = 0;
let matchEndsAt = 0; // time limit (performance.now clock); 0 = none
let lastStateSent = 0;
let shake = 0;
let vmKick = 0;
let scoreboardThrottle = 0;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function lerpAngle(a, b, t) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

/* --------------------------------------------------------------- textures */
// All textures are drawn on a canvas at startup (no asset files).
function canvasTex(size, draw, repeat = 1) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return tex;
}
function speckle(g, s, n, alpha) {
  for (let i = 0; i < n; i++) {
    const v = Math.random() < 0.5 ? 0 : 255;
    g.fillStyle = `rgba(${v},${v},${v},${Math.random() * alpha})`;
    g.fillRect(Math.random() * s, Math.random() * s, 1 + Math.random() * 2, 1 + Math.random() * 2);
  }
}
// floor: 2×2 worn concrete tiles per texture repeat
function floorTexture([c1, c2], repeat) {
  return canvasTex(512, (g, s) => {
    const h = s / 2;
    [[c1, 0, 0], [c2, h, 0], [c2, 0, h], [c1, h, h]].forEach(([c, x, y]) => {
      g.fillStyle = c; g.fillRect(x, y, h, h);
    });
    speckle(g, s, 9000, 0.10);
    for (let i = 0; i < 6; i++) { // grime blotches
      const x = Math.random() * s, y = Math.random() * s, r = 30 + Math.random() * 70;
      const gr = g.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, 'rgba(30,30,20,0.16)'); gr.addColorStop(1, 'rgba(30,30,20,0)');
      g.fillStyle = gr; g.fillRect(0, 0, s, s);
    }
    g.strokeStyle = 'rgba(0,0,0,0.28)'; g.lineWidth = 3;
    g.strokeRect(1.5, 1.5, h - 3, h - 3); g.strokeRect(h + 1.5, 1.5, h - 3, h - 3);
    g.strokeRect(1.5, h + 1.5, h - 3, h - 3); g.strokeRect(h + 1.5, h + 1.5, h - 3, h - 3);
  }, repeat);
}
// concrete panel, near-white so material.color tints it
function concreteTexture() {
  return canvasTex(256, (g, s) => {
    g.fillStyle = '#e4e4e4'; g.fillRect(0, 0, s, s);
    speckle(g, s, 6000, 0.12);
    const gr = g.createLinearGradient(0, 0, 0, s); // darker toward the ground
    gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(0,0,0,0.12)');
    g.fillStyle = gr; g.fillRect(0, 0, s, s);
    g.strokeStyle = 'rgba(0,0,0,0.22)'; g.lineWidth = 2; g.strokeRect(1, 1, s - 2, s - 2);
    g.fillStyle = 'rgba(0,0,0,0.25)'; // form-tie holes
    for (const [x, y] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
      g.beginPath(); g.arc(x * s, y * s, 3, 0, Math.PI * 2); g.fill();
    }
  });
}
// wooden crate: planks + frame + diagonal brace
function crateTexture() {
  return canvasTex(256, (g, s) => {
    g.fillStyle = '#b98a55'; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 4; i++) {
      g.fillStyle = i % 2 ? 'rgba(90,50,20,0.10)' : 'rgba(255,220,170,0.06)';
      g.fillRect(0, i * s / 4, s, s / 4);
      g.fillStyle = 'rgba(60,30,10,0.4)'; g.fillRect(0, i * s / 4, s, 2);
    }
    g.strokeStyle = 'rgba(80,45,15,0.18)'; g.lineWidth = 1; // grain
    for (let i = 0; i < 60; i++) { const y = Math.random() * s; g.beginPath(); g.moveTo(0, y); g.bezierCurveTo(s / 3, y + 3, s * 2 / 3, y - 3, s, y); g.stroke(); }
    const f = 26;
    g.fillStyle = '#8a5f33';
    g.fillRect(0, 0, s, f); g.fillRect(0, s - f, s, f); g.fillRect(0, 0, f, s); g.fillRect(s - f, 0, f, s);
    g.save(); g.translate(s / 2, s / 2); g.rotate(Math.PI / 4); g.fillRect(-s * 0.7, -f / 2, s * 1.4, f); g.restore();
    g.strokeStyle = 'rgba(40,20,5,0.55)'; g.lineWidth = 2; g.strokeRect(f, f, s - 2 * f, s - 2 * f); g.strokeRect(1, 1, s - 2, s - 2);
  });
}
// rewrite BoxGeometry UVs into world units / tile, so textures don't stretch on long walls
function worldUV(geo, w, h, d, tile) {
  const uv = geo.attributes.uv;
  const faces = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]]; // px nx py ny pz nz
  for (let f = 0; f < 6; f++) {
    for (let v = 0; v < 4; v++) {
      const i = f * 4 + v;
      uv.setXY(i, uv.getX(i) * faces[f][0] / tile, uv.getY(i) * faces[f][1] / tile);
    }
  }
  return geo;
}
function glowSprite(color, size) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 2, 32, 32, 30);
  grad.addColorStop(0, color);
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const m = new THREE.SpriteMaterial({ map: tex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true });
  m.opacity = 0;
  const s = new THREE.Sprite(m);
  s.scale.setScalar(size);
  return s;
}

/* ------------------------------------------------------------------- world */
const world = new THREE.Group(); // everything map-specific; cleared when the map changes
scene.add(world);
const concrete = concreteTexture();
const crate = crateTexture();

function clearWorld() {
  world.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) { if (o.material.map && o.material.map !== concrete && o.material.map !== crate) o.material.map.dispose(); o.material.dispose(); }
  });
  world.clear();
  colliders = [];
}

/* ---------------------------------------------- houses and trees (looks only) */
// Collision stays the server's boxes; this only dresses them up. Each part is one merged mesh or one
// instanced mesh, so the whole map stays a handful of draw calls (fine on laptops).
const HOUSE_WALLS = [0xd9cbb0, 0xb9c4c9, 0xc98f6b, 0xa9b89a, 0xe0d6c8];
const HOUSE_ROOFS = [0x8a3b2e, 0x4a4f57, 0x6d4c3d, 0x7a5a2f];
const tint = (geo, hex) => { // paint every vertex one colour (for merged meshes with vertexColors)
  const c = new THREE.Color(hex), n = geo.attributes.position.count, a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { a[i * 3] = c.r; a[i * 3 + 1] = c.g; a[i * 3 + 2] = c.b; }
  geo.setAttribute('color', new THREE.BufferAttribute(a, 3));
  return geo;
};
// which wall belongs to which house (walls inside a roof's footprint), and that house's index
function houseWalls(roofs) {
  const of = new Map();
  roofs.forEach((r, i) => {
    for (const b of boxes) if (b.k === 'wall' && Math.abs(b.x - r.x) <= r.w / 2 + 0.01 && Math.abs(b.z - r.z) <= r.d / 2 + 0.01) of.set(b, i);
  });
  return of;
}
function drawHouses(roofs, wallsOf) {
  const roofGeos = [], trim = [], glass = [];
  roofs.forEach((r, i) => {
    // sloped (gable) roof: a triangle pushed along the long side; the end triangles are wall-coloured
    const along = r.w >= r.d, L = (along ? r.w : r.d) + 0.8, S = (along ? r.d : r.w) + 0.8, rise = Math.min(2.4, S * 0.3);
    const shape = new THREE.Shape([new THREE.Vector2(-S / 2, 0), new THREE.Vector2(S / 2, 0), new THREE.Vector2(0, rise)]);
    let g = new THREE.ExtrudeGeometry(shape, { depth: L, bevelEnabled: false }).translate(0, 0, -L / 2);
    if (along) g.rotateY(Math.PI / 2);
    g.translate(r.x, r.h, r.z);
    g = g.index ? g.toNonIndexed() : g;
    const col = new Float32Array(g.attributes.position.count * 3), roofC = new THREE.Color(HOUSE_ROOFS[i % HOUSE_ROOFS.length]), wallC = new THREE.Color(HOUSE_WALLS[i % HOUSE_WALLS.length]);
    for (const grp of g.groups) for (let v = grp.start; v < grp.start + grp.count; v++) (grp.materialIndex === 0 ? wallC : roofC).toArray(col, v * 3);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.clearGroups();
    roofGeos.push(g);
    // a chimney on one slope
    const cx = along ? r.w * 0.25 : S * 0.18, cz = along ? S * 0.18 : r.d * 0.25;
    roofGeos.push(tint(new THREE.BoxGeometry(0.6, 1.8, 0.6).translate(r.x + cx, r.h + rise * 0.5 + 0.5, r.z + cz).toNonIndexed(), 0x6e5a4e));
  });
  // windows on the house walls, and a lintel over each doorway (two wall pieces in line with a gap)
  const walls = [...wallsOf.keys()];
  for (const b of walls) {
    const alongX = b.w > b.d, len = alongX ? b.w : b.d, t = alongX ? b.d : b.w;
    const n = len < 2.4 ? 0 : Math.max(1, Math.floor(len / 3.4));
    for (let k = 0; k < n; k++) {
      const off = -len / 2 + len * (k + 0.5) / n, x = b.x + (alongX ? off : 0), z = b.z + (alongX ? 0 : off);
      trim.push(new THREE.BoxGeometry(alongX ? 1.3 : t + 0.06, 1.1, alongX ? t + 0.06 : 1.3).translate(x, 1.75, z));
      glass.push(new THREE.BoxGeometry(alongX ? 1.05 : t + 0.1, 0.85, alongX ? t + 0.1 : 1.05).translate(x, 1.75, z));
    }
  }
  for (const a of walls) for (const b of walls) {
    if (a === b || wallsOf.get(a) !== wallsOf.get(b)) continue;
    const ax = a.w > a.d;
    if (ax !== (b.w > b.d)) continue;
    const [pa, pb, qa, qb] = ax ? [a.x, b.x, a.z, b.z] : [a.z, b.z, a.x, b.x];
    if (Math.abs(qa - qb) > 0.01 || pa >= pb) continue; // same line, a before b
    const gapFrom = pa + (ax ? a.w : a.d) / 2, gapTo = pb - (ax ? b.w : b.d) / 2, gap = gapTo - gapFrom;
    if (gap < 2 || gap > 4) continue;
    const mid = (gapFrom + gapTo) / 2, t = ax ? a.d : a.w, top = a.h;
    trim.push(new THREE.BoxGeometry(ax ? gap : t + 0.04, top - 2.7, ax ? t + 0.04 : gap).translate(ax ? mid : qa, (top + 2.7) / 2, ax ? qa : mid));
  }
  const add = (geos, mat, shadow) => {
    if (!geos.length) return;
    const m = new THREE.Mesh(mergeGeometries(geos), mat);
    geos.forEach((g) => g.dispose());
    m.castShadow = shadow; m.receiveShadow = true;
    world.add(m);
  };
  add(roofGeos, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }), true);
  add(trim, new THREE.MeshStandardMaterial({ color: 0xe8e4da, roughness: 0.7 }), false);
  add(glass, new THREE.MeshStandardMaterial({ color: 0x2b3a4a, roughness: 0.25, metalness: 0.3 }), false);
}
// trees: a round trunk, then either a pine (three stacked cones) or a leafy tree (three blobs).
// Leaves start above head height so they never hide anyone. Kind and size come from the position, so everyone sees the same.
function drawTrees(trees) {
  const hash = (b) => Math.abs(Math.sin(b.x * 12.9898 + b.z * 78.233) * 43758.5453) % 1;
  const pines = trees.filter((b) => hash(b) < 0.5), leafy = trees.filter((b) => hash(b) >= 0.5);
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), v = new THREE.Vector3(), s = new THREE.Vector3(), c = new THREE.Color();
  const inst = (geo, mat, count, fill) => {
    if (!count) return null;
    const im = new THREE.InstancedMesh(geo, mat, count);
    let i = 0;
    fill((x, y, z, sc, hex, jitter) => {
      q.setFromAxisAngle(v.set(0, 1, 0), (x * 7 + z * 3) % 6.28);
      im.setMatrixAt(i, m4.compose(v.set(x, y, z), q, s.set(sc, sc, sc)));
      im.setColorAt(i, c.set(hex).offsetHSL(0, 0, jitter));
      i++;
    });
    im.castShadow = true; im.receiveShadow = true;
    world.add(im);
    return im;
  };
  const trunk = inst(new THREE.CylinderGeometry(0.22, 0.34, 1, 7).translate(0, 0.5, 0), new THREE.MeshStandardMaterial({ roughness: 0.95 }), trees.length,
    (put) => trees.forEach((b) => { put(b.x, 0, b.z, 1, 0x6b4a2e, (hash(b) - 0.5) * 0.08); }));
  if (trunk) { // trunks are as tall as the server's (7 m): stretch only in y
    trees.forEach((b, i) => { trunk.getMatrixAt(i, m4); m4.decompose(v, q, s); trunk.setMatrixAt(i, m4.compose(v, q, s.set(1, b.h, 1))); });
    colliders.push(trunk); // tracers stop on trunks
  }
  inst(new THREE.ConeGeometry(1, 1.6, 8), new THREE.MeshStandardMaterial({ roughness: 0.9 }), pines.length * 3,
    (put) => pines.forEach((b) => { const k = 0.85 + hash(b) * 0.4, g = (hash(b) - 0.5) * 0.1;
      put(b.x, 3.6 * k, b.z, 2.5 * k, 0x2f5a2e, g); put(b.x, 5.0 * k, b.z, 2.0 * k, 0x356534, g); put(b.x, 6.3 * k, b.z, 1.4 * k, 0x3b6e39, g); }));
  inst(new THREE.IcosahedronGeometry(1, 1), new THREE.MeshStandardMaterial({ roughness: 0.9, flatShading: true }), leafy.length * 3,
    (put) => leafy.forEach((b) => { const k = 0.85 + hash(b) * 0.35, g = (hash(b) - 0.5) * 0.12;
      put(b.x, 5.2 * k, b.z, 2.2 * k, 0x4f8a3a, g); put(b.x + 0.9 * k, 6.2 * k, b.z + 0.4 * k, 1.6 * k, 0x5a9842, g); put(b.x - 0.8 * k, 6.0 * k, b.z - 0.6 * k, 1.5 * k, 0x4a8236, g); }));
}

function buildWorld(cfg) {
  clearWorld();
  boxes = cfg.boxes;
  arena = cfg.arena;
  const theme = cfg.theme || { ground: ['#76836a', '#6c7961'], wall: 0x7a8592, skyTop: 0x3f7fc4, haze: HAZE };

  // sky, fog and shadow area follow the map
  sky.material.uniforms.top.value.set(theme.skyTop);
  sky.material.uniforms.horizon.value.set(theme.haze);
  scene.fog.color.set(theme.haze);
  [scene.fog.near, scene.fog.far] = theme.fog || [90, 260]; // big maps fade out sooner (and draw less)
  // shadows: small maps fit in one fixed shadow box; big ones get a box that follows the player (see followSun)
  const sh = Math.min(arena.half + 15, SHADOW_FOLLOW);
  Object.assign(sun.shadow.camera, { left: -sh, right: sh, top: sh, bottom: -sh });
  sun.shadow.camera.updateProjectionMatrix();
  sun.position.copy(SUN_DIR).multiplyScalar(80); sun.target.position.set(0, 0, 0);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(arena.half * 2, arena.half * 2),
    new THREE.MeshStandardMaterial({ map: floorTexture(theme.ground, arena.half / 2), roughness: 0.92 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  world.add(floor);
  colliders.push(floor);

  const CRATE_COLOR = 0xa4713d; // server marks crates by this colour

  const wallMat = new THREE.MeshStandardMaterial({ color: theme.wall, map: concrete, roughness: 0.9 });
  const H = arena.wallH, half = arena.half;
  const wallDefs = [
    [0, -half - 0.5, half * 2 + 2, 1], [0, half + 0.5, half * 2 + 2, 1],
    [-half - 0.5, 0, 1, half * 2 + 2], [half + 0.5, 0, 1, half * 2 + 2],
  ];
  for (const [x, z, w, d] of wallDefs) {
    const m = new THREE.Mesh(worldUV(new THREE.BoxGeometry(w, H, d), w, H, d, 3), wallMat);
    m.position.set(x, H / 2, z);
    m.castShadow = m.receiveShadow = true;
    m.userData.static = true;
    world.add(m); colliders.push(m);
  }

  // obstacles: one merged mesh per colour, so a big map is a handful of draw calls instead of hundreds
  const byColor = new Map();
  const roofs = cfg.roofs || [], wallsOf = houseWalls(roofs);
  for (const b of boxes) {
    if (b.k === 'tree') continue; // drawn as round trunks with the trees below
    const isCrate = b.c === CRATE_COLOR, colour = wallsOf.has(b) ? HOUSE_WALLS[wallsOf.get(b) % HOUSE_WALLS.length] : b.c;
    const geo = new THREE.BoxGeometry(b.w, b.h, b.d);
    // crates show one full crate face per side; everything else tiles concrete by world size
    if (!isCrate) worldUV(geo, b.w, b.h, b.d, 3);
    geo.translate(b.x, b.h / 2, b.z);
    if (!byColor.has(colour)) byColor.set(colour, []);
    byColor.get(colour).push(geo);
  }
  for (const [c, geos] of byColor) {
    const mat = c === CRATE_COLOR
      ? new THREE.MeshStandardMaterial({ map: crate, roughness: 0.8 })
      : new THREE.MeshStandardMaterial({ color: c, map: concrete, roughness: 0.85 });
    const m = new THREE.Mesh(mergeGeometries(geos), mat);
    geos.forEach((g) => g.dispose());
    m.castShadow = m.receiveShadow = true;
    m.userData.static = true;
    world.add(m); colliders.push(m);
  }

  // decoration: sloped roofs, windows, door lintels, trees
  const trees = boxes.filter((b) => b.k === 'tree');
  if (trees.length) drawTrees(trees);
  if (roofs.length) drawHouses(roofs, wallsOf);
  isBrMap = !!cfg.br;
  if (isBrMap) drawMinimapBase();
  rebuildRayTargets();
}

// big maps: keep a sharp shadow box around the player instead of stretching one over the whole map
const SHADOW_FOLLOW = 60;
function followSun() {
  if (arena.half + 15 <= SHADOW_FOLLOW) return;
  const sx = Math.round(px / 4) * 4, sz = Math.round(pz / 4) * 4; // snap, so shadows don't shimmer as you walk
  sun.target.position.set(sx, 0, sz);
  sun.position.set(sx + SUN_DIR.x * 80, SUN_DIR.y * 80, sz + SUN_DIR.z * 80);
}
function rebuildRayTargets() {
  rayTargets = [...colliders];
  for (const [id, r] of players) if (id !== myId) rayTargets.push(r.mesh);
}

/* same circle-vs-boxes collision as the server (boxes list shared) */
function collide(x, z, r) {
  for (const b of boxes) {
    const minX = b.x - b.w / 2, maxX = b.x + b.w / 2;
    const minZ = b.z - b.d / 2, maxZ = b.z + b.d / 2;
    const cx = clamp(x, minX, maxX);
    const cz = clamp(z, minZ, maxZ);
    const dx = x - cx, dz = z - cz;
    const d2 = dx * dx + dz * dz;
    if (d2 >= r * r) continue;
    if (d2 > 1e-9) {
      const d = Math.sqrt(d2);
      x = cx + (dx / d) * r;
      z = cz + (dz / d) * r;
    } else {
      const dl = x - minX, dr = maxX - x, dn = z - minZ, df = maxZ - z;
      const m = Math.min(dl, dr, dn, df);
      if (m === dl) x = minX - r; else if (m === dr) x = maxX + r;
      else if (m === dn) z = minZ - r; else z = maxZ + r;
    }
  }
  return [clamp(x, -arena.half + r, arena.half - r), clamp(z, -arena.half + r, arena.half - r)];
}

/* --------------------------------------------------------- remote players */
function nameSprite(name, colorHex) {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 64;
  const g = c.getContext('2d');
  g.font = 'bold 30px "Segoe UI", sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.strokeStyle = 'rgba(0,0,0,0.85)'; g.lineWidth = 5;
  g.strokeText(name, 128, 32);
  g.fillStyle = '#' + colorHex.toString(16).padStart(6, '0');
  g.fillText(name, 128, 32);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthWrite: false }));
  s.scale.set(2.4, 0.6, 1);
  return s;
}

// animated soldier model for other players (public/models/Soldier.glb). Until it loads (or if it fails) players are capsules.
const SOLDIER_HEIGHT = 1.8; // matches the server's standing hit zones
let soldier = null;
const soldierReady = new GLTFLoader().loadAsync('/models/Soldier.glb').then((g) => {
  const box = new THREE.Box3().setFromObject(g.scene);
  soldier = { scene: g.scene, clips: g.animations, scale: SOLDIER_HEIGHT / (box.max.y - box.min.y) };
}).catch((e) => console.warn('soldier model not loaded, using simple players', e));

// one soldier per player: its own skeleton (SkeletonUtils), materials (tint/transparency) and animation mixer
// teamCol: red/blue uniform tint in team mode; null keeps the uniform's own colours (name tags tell players apart)
function makeSoldier(teamCol) {
  const model = SkeletonUtils.clone(soldier.scene);
  model.scale.setScalar(soldier.scale);
  const tint = teamCol === null ? null : new THREE.Color(0xffffff).lerp(new THREE.Color(teamCol), 0.45);
  model.traverse((o) => {
    if (!o.isMesh) return;
    o.material = o.material.clone();
    if (tint && o.material.name === 'VanguardBodyMat') o.material.color.copy(tint);
    o.castShadow = true;
    o.frustumCulled = false; // animated limbs can leave the bind-pose bounds
    o.raycast = () => {}; // tracers hit the invisible capsule + head instead: cheap, and they carry playerHit
  });
  const mixer = new THREE.AnimationMixer(model);
  const act = {};
  for (const name of ['Idle', 'Walk', 'Run']) {
    const clip = soldier.clips.find((c) => c.name === name);
    if (clip) { act[name] = mixer.clipAction(clip); act[name].play(); act[name].setEffectiveWeight(name === 'Idle' ? 1 : 0); }
  }
  return { model, mixer, act };
}

const GUN_LEN = { pistol: 0.3, deagle: 0.4, smg: 0.5, shotgun: 0.8, rifle: 0.72, lmg: 0.9, sniper: 1.0 };

function createRemote(s) {
  const group = new THREE.Group();
  const pose = new THREE.Group(); // rotated/lowered for crouch + prone
  group.add(pose);
  const col = s.c;

  const body = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.42, 0.72, 4, 12),
    new THREE.MeshStandardMaterial({ color: col, roughness: 0.7 })
  );
  body.position.y = 0.92;
  body.castShadow = true;
  body.userData.playerHit = true;
  pose.add(body);

  const head = new THREE.Mesh(
    new THREE.SphereGeometry(0.3, 16, 12),
    new THREE.MeshStandardMaterial({ color: 0xe8c9a8, roughness: 0.65 })
  );
  head.position.y = 1.55;
  head.castShadow = true;
  head.userData.playerHit = true;
  pose.add(head);

  const helmet = new THREE.Mesh(
    new THREE.SphereGeometry(0.32, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: col, roughness: 0.6, metalness: 0.25 })
  );
  helmet.position.y = 1.56;
  pose.add(helmet);

  const gun = new THREE.Mesh(
    new THREE.BoxGeometry(0.1, 0.12, 1),
    new THREE.MeshStandardMaterial({ color: 0x22262b, roughness: 0.55, metalness: 0.4 })
  );
  gun.position.set(0.28, 1.22, -0.32);
  pose.add(gun);

  // the soldier replaces the capsule look; the capsule + head stay as invisible hit targets for local tracers
  let anim = null;
  if (soldier) {
    anim = makeSoldier(s.tm != null ? col : null);
    pose.add(anim.model);
    body.material.visible = false; head.material.visible = false; helmet.visible = false;
  }

  const tag = nameSprite(s.n, mySquad !== null && s.sq === mySquad && s.i !== myId ? 0x5be37a : col);
  if (mySquad !== null && s.sq === mySquad) { tag.material.depthTest = false; tag.renderOrder = 5; } // squadmates' names show through walls
  tag.position.y = 2.25;
  group.add(tag);

  const flash = glowSprite('rgba(255,200,90,1)', 0.9);
  flash.position.set(0.28, 1.28, -0.75);
  pose.add(flash);

  scene.add(group);
  const isMe = s.i === myId;
  if (isMe) group.visible = false; // never draw yourself (it trailed behind the camera as a "ghost")
  else rayTargets.push(group);

  const r = {
    id: s.i, name: s.n, color: col, mesh: group, pose, head, gun, tag, flash, isMe, anim, lastX: null, lastZ: null, lastT: 0, speed: 0,
    buf: [], alive: !!s.a, kills: s.k, deaths: s.d, hp: s.hp, bot: !!s.b, stance: 'stand', weapon: null,
  };
  setRemoteLook(r, s.s || 'stand', s.g || 'pistol');
  return r;
}

// pose for stance + gun length for the held weapon
const MUZZLE_Y = { stand: 1.28, crouch: 0.85, prone: 0.35 };
function setRemoteLook(r, st, w) {
  if (r.stance !== st) {
    r.stance = st;
    r.pose.rotation.x = 0; r.pose.position.set(0, 0, 0); r.pose.scale.set(1, 1, 1);
    if (st === 'crouch') r.pose.scale.y = 0.65;
    if (st === 'prone') { r.pose.rotation.x = -Math.PI / 2; r.pose.position.set(0, 0.32, 0.8); }
    r.tag.position.y = st === 'stand' ? 2.25 : st === 'crouch' ? 1.6 : 0.95;
  }
  if (r.weapon !== w) {
    r.weapon = w;
    const L = GUN_LEN[w] || 0.6;
    r.gun.scale.z = L;
    r.gun.position.z = 0.02 - L / 2;
    r.flash.position.z = -0.05 - L;
  }
}

function remoteMuzzle(r, yawv) {
  const fx = -Math.sin(yawv), fz = -Math.cos(yawv);
  const rx = -fz, rz = fx;
  const p = r.mesh.position;
  return new THREE.Vector3(p.x + fx * 0.7 + rx * 0.28, p.y + MUZZLE_Y[r.stance], p.z + fz * 0.7 + rz * 0.28);
}

function onSnapshot(msg) {
  if (msg.cars) syncCars(msg);
  if (msg.ps && msg.t === 'snap') syncNades(msg.nades);
  const seen = new Set();
  for (const s of msg.ps) {
    seen.add(s.i);
    let r = players.get(s.i);
    if (!r) { r = createRemote(s); players.set(s.i, r); }
    r.name = s.n; r.kills = s.k; r.deaths = s.d; r.hp = s.hp; r.bot = !!s.b; r.team = s.tm; r.sq = s.sq ?? null; r.car = s.v || null; r.seat = s.st; r.downed = !!s.dn; r.rv = s.rv;
    if (r.isMe) ui.hud.classList.toggle('protected', !!s.sp);
    else if (r.prot !== !!s.sp) { r.prot = !!s.sp; setProtectedLook(r, r.prot); }
    if (r.isMe) {
      // the server is the source of truth for our hp (damage + regen)
      if (alive && s.a && s.hp !== hp) { hp = s.hp; updateHealthUI(); }
      if (alive && !!s.dn !== downed) setDowned(!!s.dn);
      continue;
    }
    setRemoteLook(r, s.s || 'stand', s.g || 'pistol');
    r.pose.rotation.z = -(s.l || 0) * 0.29; // lean: tilt about the feet so the head moves ~LEAN_OFFSET sideways
    r.buf.push({ t: performance.now(), x: s.x, y: s.y, z: s.z, yaw: s.w, pitch: s.h });
    if (r.buf.length > 30) r.buf.shift();
    const wasAlive = r.alive;
    r.alive = !!s.a;
    r.mesh.visible = r.alive;
    if (wasAlive && !r.alive) deathPuff(new THREE.Vector3(s.x, s.y + 1.1, s.z));
  }
  for (const [id, r] of players) {
    if (!seen.has(id)) { removeRemote(id); }
  }
}

// spawn-protected players look see-through until they can be hurt
function setProtectedLook(r, on) {
  r.mesh.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    for (const m of [].concat(o.material)) { if (m.visible) { m.transparent = on; m.opacity = on ? 0.45 : 1; } }
  });
}

function removeRemote(id) {
  const r = players.get(id);
  if (!r) return;
  scene.remove(r.mesh);
  const i = rayTargets.indexOf(r.mesh);
  if (i >= 0) rayTargets.splice(i, 1);
  players.delete(id);
}

function updateRemotes(nowT) {
  const rt = nowT - INTERP_DELAY;
  for (const r of players.values()) {
    const buf = r.buf;
    if (buf.length === 0) continue;
    let a = buf[0], b = buf[buf.length - 1];
    for (let i = 0; i < buf.length - 1; i++) {
      if (buf[i].t <= rt && buf[i + 1].t >= rt) { a = buf[i]; b = buf[i + 1]; break; }
    }
    const span = b.t - a.t;
    const f = span > 1 ? clamp((rt - a.t) / span, 0, 1) : 1;
    const m = r.mesh;
    m.position.set(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f, a.z + (b.z - a.z) * f);
    m.rotation.y = lerpAngle(a.yaw, b.yaw, f);
    r.head.rotation.x = a.pitch + (b.pitch - a.pitch) * f;
    const car = r.car && cars.get(r.car);
    if (car) { // seated: ride along in the seat, facing the way the car faces
      const [sx, sz] = seatPos(car, r.seat);
      m.position.set(sx, CARCFG.seatY, sz);
      m.rotation.y = car.yaw;
      continue;
    }
    if (r.anim && r.mesh.visible) animateSoldier(r, nowT);
  }
}

// blend idle / walk / run from how fast the player is actually moving
function animateSoldier(r, nowT) {
  const p = r.mesh.position, dt = r.lastT ? Math.min(0.1, (nowT - r.lastT) / 1000) : 0;
  if (dt > 0 && r.lastX !== null) {
    const v = Math.hypot(p.x - r.lastX, p.z - r.lastZ) / dt;
    r.speed += (v - r.speed) * Math.min(1, dt * 8); // smooth out snapshot jitter
  }
  r.lastX = p.x; r.lastZ = p.z; r.lastT = nowT;
  const sp = r.stance === 'prone' ? 0 : r.speed, { Idle, Walk, Run } = r.anim.act;
  const run = clamp((sp - 4) / 2.5, 0, 1), walk = clamp(sp / 2, 0, 1) - run;
  Idle?.setEffectiveWeight(1 - walk - run);
  Walk?.setEffectiveWeight(walk);
  Run?.setEffectiveWeight(run);
  if (Walk) Walk.timeScale = clamp(sp / 2.6, 0.6, 1.5);
  if (Run) Run.timeScale = clamp(sp / 6, 0.8, 1.4);
  r.anim.mixer.update(dt);
  remoteStep(r, sp, dt);
}

/* ------------------------------------------------------------- view model */
const vm = new THREE.Group();
// one first-person model per weapon, built from boxes; muzzle = z of the barrel tip
const vmGuns = {};
{
  const dark = new THREE.MeshStandardMaterial({ color: 0x22262b, roughness: 0.55, metalness: 0.45 });
  const accent = new THREE.MeshStandardMaterial({ color: 0x3a4148, roughness: 0.5, metalness: 0.5 });
  const wood = new THREE.MeshStandardMaterial({ color: 0x6b4a2e, roughness: 0.7 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x1a2a3a, roughness: 0.1, metalness: 0.8 });
  const B = (w, h, d) => new THREE.BoxGeometry(w, h, d);
  const C = (r, l) => new THREE.CylinderGeometry(r, r, l, 14).rotateX(Math.PI / 2);
  const gun = (id, muzzle, parts) => {
    const g = new THREE.Group();
    for (const [geo, mat, x, y, z, rx = 0] of parts) {
      const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.rotation.x = rx; g.add(m);
    }
    g.userData.muzzle = muzzle; g.visible = false; vm.add(g); vmGuns[id] = g;
  };
  gun('pistol', -0.36, [
    [B(0.07, 0.1, 0.3), dark, 0, 0.02, -0.17], [B(0.06, 0.16, 0.08), accent, 0, -0.1, -0.06, 0.2], [B(0.02, 0.03, 0.03), accent, 0, 0.085, -0.3],
  ]);
  gun('smg', -0.62, [
    [B(0.09, 0.12, 0.42), dark, 0, 0, -0.12], [C(0.022, 0.2), accent, 0, 0.02, -0.42], [B(0.06, 0.24, 0.06), dark, 0, -0.17, -0.18],
    [B(0.07, 0.16, 0.08), dark, 0, -0.12, 0.05, 0.25], [B(0.04, 0.06, 0.22), accent, 0, 0.03, 0.18], [B(0.02, 0.04, 0.08), accent, 0, 0.08, -0.15],
  ]);
  gun('rifle', -0.78, [
    [B(0.09, 0.13, 0.55), dark, 0, 0, -0.1], [C(0.025, 0.36), accent, 0, 0.02, -0.55], [B(0.07, 0.17, 0.09), dark, 0, -0.13, 0.06, 0.25],
    [B(0.06, 0.22, 0.08), dark, 0, -0.07, -0.3, -0.2], [B(0.08, 0.1, 0.26), accent, 0, -0.01, 0.28], [B(0.03, 0.05, 0.14), accent, 0, 0.1, -0.15],
    [B(0.1, 0.08, 0.2), accent, 0, -0.04, -0.42],
  ]);
  gun('deagle', -0.42, [
    [B(0.08, 0.12, 0.36), accent, 0, 0.02, -0.2], [B(0.07, 0.17, 0.09), wood, 0, -0.11, -0.04, 0.2], [B(0.02, 0.03, 0.03), dark, 0, 0.095, -0.36],
    [B(0.085, 0.03, 0.3), dark, 0, 0.085, -0.2],
  ]);
  gun('shotgun', -0.86, [
    [B(0.09, 0.12, 0.4), dark, 0, 0, -0.05], [C(0.03, 0.62), dark, 0, 0.03, -0.55], [C(0.026, 0.5), accent, 0, -0.035, -0.5],
    [B(0.08, 0.09, 0.2), wood, 0, -0.04, -0.5], [B(0.07, 0.12, 0.3), wood, 0, -0.04, 0.28], [B(0.06, 0.15, 0.08), dark, 0, -0.12, 0.08, 0.25],
  ]);
  gun('lmg', -0.95, [
    [B(0.11, 0.15, 0.6), dark, 0, 0, -0.1], [C(0.03, 0.48), accent, 0, 0.02, -0.62], [B(0.14, 0.16, 0.16), accent, -0.02, -0.12, -0.18],
    [B(0.08, 0.17, 0.09), dark, 0, -0.14, 0.08, 0.25], [B(0.08, 0.11, 0.28), accent, 0, -0.01, 0.32], [B(0.12, 0.04, 0.22), dark, 0, 0.09, -0.12],
    [B(0.02, 0.14, 0.02), accent, 0.04, -0.1, -0.78, 0.4], [B(0.02, 0.14, 0.02), accent, -0.04, -0.1, -0.78, 0.4],
  ]);
  gun('sniper', -1.05, [
    [B(0.08, 0.12, 0.6), wood, 0, -0.02, -0.05], [C(0.022, 0.62), dark, 0, 0.02, -0.72], [B(0.07, 0.14, 0.32), wood, 0, -0.04, 0.32],
    [C(0.045, 0.34), dark, 0, 0.13, -0.15], [C(0.05, 0.02), glass, 0, 0.13, 0.02], [C(0.055, 0.03), dark, 0, 0.13, -0.33],
    [B(0.06, 0.15, 0.08), dark, 0, -0.14, 0.08, 0.25], [B(0.05, 0.08, 0.1), dark, 0, -0.1, -0.2],
  ]);
}
vm.position.set(0.28, -0.27, -0.46);
camera.add(vm);

const vmFlash = glowSprite('rgba(255,205,100,1)', 0.55);
vm.add(vmFlash);
let vmShown = null;
function showViewModel(id) {
  if (vmShown === id) return;
  vmShown = id;
  for (const [k, g] of Object.entries(vmGuns)) g.visible = k === id;
  vmFlash.position.set(0, 0.02, (vmGuns[id] || vmGuns.rifle).userData.muzzle);
}
showViewModel('pistol');
const flashLight = new THREE.PointLight(0xffc66a, 0, 7);
flashLight.position.set(0, 0.05, -0.8);
camera.add(flashLight);

let flashUntil = 0;
function muzzleFlashSelf(nowT) {
  flashUntil = nowT + 45;
  vmFlash.material.opacity = 1;
  flashLight.intensity = 26;
}

/* -------------------------------------------------------------- effects FX */
const effects = []; // { update(nowT) -> false when done }
function spawnTracer(from, to, color = 0xffe9a3) {
  const geo = new THREE.BufferGeometry().setFromPoints([from.clone(), to.clone()]);
  const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }));
  scene.add(line);
  const born = performance.now();
  effects.push({
    update(t) {
      const k = (t - born) / 90;
      if (k >= 1) { scene.remove(line); geo.dispose(); return false; }
      line.material.opacity = 0.9 * (1 - k);
      return true;
    },
  });
}
function spawnSpark(pos, color = 0xffd27a, count = 8, speed = 3) {
  const geo = new THREE.BufferGeometry();
  const pts = new Float32Array(count * 3);
  const vels = [];
  for (let i = 0; i < count; i++) {
    pts[i * 3] = pos.x; pts[i * 3 + 1] = pos.y; pts[i * 3 + 2] = pos.z;
    vels.push(new THREE.Vector3((Math.random() - 0.5), Math.random() * 0.8, (Math.random() - 0.5)).normalize().multiplyScalar(speed * (0.4 + Math.random() * 0.6)));
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pts, 3));
  const cloud = new THREE.Points(geo, new THREE.PointsMaterial({ color, size: 0.09, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false }));
  scene.add(cloud);
  const born = performance.now();
  effects.push({
    update(t) {
      const dt = Math.min(0.05, (t - born) / 1000);
      const k = (t - born) / 350;
      if (k >= 1) { scene.remove(cloud); geo.dispose(); return false; }
      const arr = geo.attributes.position.array;
      for (let i = 0; i < count; i++) {
        arr[i * 3] += vels[i].x * dt; arr[i * 3 + 1] += vels[i].y * dt; arr[i * 3 + 2] += vels[i].z * dt;
        vels[i].y -= 6 * dt;
      }
      geo.attributes.position.needsUpdate = true;
      cloud.material.opacity = 1 - k;
      return true;
    },
  });
}
function deathPuff(pos) { spawnSpark(pos, 0xff5040, 16, 2.2); }
function updateEffects(nowT) {
  for (let i = effects.length - 1; i >= 0; i--) if (!effects[i].update(nowT)) effects.splice(i, 1);
  if (nowT > flashUntil) { vmFlash.material.opacity = 0; flashLight.intensity = 0; }
}

/* ------------------------------------------------------------------- audio */
let AC = null, noiseBuf = null, masterGain = null;
function audio() {
  if (!AC) {
    AC = new (window.AudioContext || window.webkitAudioContext)();
    masterGain = AC.createGain();
    masterGain.gain.value = S.vol.master;
    masterGain.connect(AC.destination);
    noiseBuf = AC.createBuffer(1, AC.sampleRate * 0.5, AC.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  if (AC.state === 'suspended') AC.resume();
  return AC;
}
function envGain(t0, vol, dur) {
  const g = AC.createGain();
  g.gain.setValueAtTime(vol, t0);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  g.connect(masterGain);
  return g;
}
// each gun gets its own tone: [noise centre Hz, length s, thump Hz]
const SHOT_TONE = { pistol: [1300, 0.09, 190], deagle: [700, 0.2, 110], smg: [1600, 0.07, 170], shotgun: [500, 0.3, 80], rifle: [900, 0.13, 150], lmg: [750, 0.14, 120], sniper: [450, 0.35, 90] };
function sfxShot(vol = 0.5, w = 'rifle') {
  vol *= S.vol.guns;
  if (muted || vol <= 0) return; const ctx = audio(); const t = ctx.currentTime;
  const [hz, len, thump] = SHOT_TONE[w] || SHOT_TONE.rifle;
  const src = ctx.createBufferSource(); src.buffer = noiseBuf;
  const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = hz; bp.Q.value = 0.8;
  src.connect(bp); bp.connect(envGain(t, vol, len)); src.start(t); src.stop(t + len + 0.02);
  const o = ctx.createOscillator(); o.type = 'triangle';
  o.frequency.setValueAtTime(thump, t); o.frequency.exponentialRampToValueAtTime(45, t + len * 0.7);
  o.connect(envGain(t, vol * 0.9, len * 0.8)); o.start(t); o.stop(t + len);
}
function sfxBlip(freq, dur, vol, type = 'square') {
  vol *= S.vol.ui;
  if (muted || vol <= 0) return; const ctx = audio(); const t = ctx.currentTime;
  const o = ctx.createOscillator(); o.type = type; o.frequency.value = freq;
  o.connect(envGain(t, vol, dur)); o.start(t); o.stop(t + dur);
}
// footstep: a short low thud of noise, panned left/right toward where it came from
function sfxStep(vol, pan) {
  vol *= S.vol.steps;
  if (muted || vol <= 0.01) return; const ctx = audio(); const t = ctx.currentTime;
  const src = ctx.createBufferSource(); src.buffer = noiseBuf;
  const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 380 + Math.random() * 160;
  const pn = ctx.createStereoPanner(); pn.pan.value = clamp(pan, -1, 1);
  const g = envGain(t, vol, 0.09); g.disconnect(); g.connect(pn); pn.connect(masterGain);
  src.connect(lp); lp.connect(g); src.start(t, Math.random() * 0.3); src.stop(t + 0.1);
}
// steps for other players: by distance and side, quieter crouched, silent prone
function remoteStep(r, sp, dt) {
  if (!playing || r.stance === 'prone' || sp < 0.8) { r.stepAcc = 0; return; }
  r.stepAcc = (r.stepAcc || 0) + sp * dt;
  const stride = sp > 4.5 ? 1.7 : 1.15;
  if (r.stepAcc < stride) return;
  r.stepAcc -= stride;
  const dx = r.mesh.position.x - px, dz = r.mesh.position.z - pz, d = Math.hypot(dx, dz) || 1;
  const vol = Math.max(0, 1 - d / 32) * (r.stance === 'crouch' ? 0.25 : sp > 4.5 ? 0.9 : 0.55);
  sfxStep(vol, (dx * Math.cos(yaw) - dz * Math.sin(yaw)) / d); // dot with the camera's right vector
}
const sfxHit = () => sfxBlip(1500, 0.06, 0.25);
const sfxHead = () => { sfxBlip(1900, 0.06, 0.28); setTimeout(() => sfxBlip(2400, 0.05, 0.22), 45); };
function sfxKill() { sfxBlip(880, 0.09, 0.3, 'sine'); setTimeout(() => sfxBlip(1320, 0.12, 0.3, 'sine'), 90); }
function sfxHurt() { sfxBlip(190, 0.16, 0.4, 'sawtooth'); }
function sfxDeath() { sfxBlip(300, 0.3, 0.4, 'sawtooth'); setTimeout(() => sfxBlip(150, 0.45, 0.35, 'sawtooth'), 140); }
function sfxReload() { sfxBlip(700, 0.03, 0.2); setTimeout(() => sfxBlip(500, 0.03, 0.2), 300); setTimeout(() => sfxBlip(900, 0.04, 0.22), 1300); }

/* ------------------------------------------------------------------- input */
let scoreboardOpen = false;
let killsToWin = 15;
// shown while Tab is held, and automatically while dead
function syncScoreboard() {
  const show = scoreboardOpen || (playing && !alive);
  ui.scoreboard.classList.toggle('hidden', !show);
  if (show) updateScoreboard();
}

// key bindings: actions -> key codes (settings menu); arrows always look, mouse buttons shoot/aim
const held = (a) => !!keys[S.binds[a]];
const actionOf = (code) => Object.keys(S.binds).find((a) => S.binds[a] === code) || (code === 'NumpadEnter' ? 'chat' : null);

window.addEventListener('keydown', (e) => {
  if (settingsOpen) { if (e.code === 'Escape') closeSettings(); return; } // the menu has its own keys
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return; // typing (chat, name, code)
  const act = actionOf(e.code);
  if (playing && act === 'chat' && !menuOpen() && !isPaused()) { e.preventDefault(); openChat(); return; }
  if (act === 'scores') {
    e.preventDefault();
    if (playing && matchMode === 'br' && !outOfMatch) { if (!e.repeat && !isPaused()) toggleBag(); return; } // battle royale: Tab is the bag
    scoreboardOpen = true; syncScoreboard();
  }
  if (playing) {
    if (e.code === 'Space' || e.code === 'Tab' || e.code.startsWith('Arrow')) e.preventDefault();
    if (e.code === 'Escape' && !menuOpen() && !e.repeat) { isPaused() ? resumeGame() : showPause(); return; }
    if (isPaused()) return;
    if (act === 'buy' && !e.repeat) { if (matchMode !== 'br') toggleBuy(); }
    else if (buyOpen) {
      const i = e.code.startsWith('Digit') ? Number(e.code.slice(5)) - 1 : -1;
      if (i >= 0 && BUY_LIST[i]) buy(BUY_LIST[i]);
      if (e.code === 'Escape') toggleBuy(false);
    } else if (bagOpen) {
      if (e.code === 'Escape') toggleBag(false);
      if (act === 'heal' && !e.repeat) heal();
    } else if (alive && !e.repeat) {
      if (downed) return void (keys[e.code] = true); // down: crawl only
      if (act === 'interact') {
        if (nearMate) { reviving = nearMate.id; send({ t: 'revive', id: nearMate.id }); } // hold to revive
        else if (myCar) send({ t: 'car' }); // get out
        else if (nearCar) send({ t: 'car', id: nearCar.id });
        else if (nearLoot) send({ t: 'pickup', id: nearLoot.id });
      }
      if (act === 'heal') heal();
      if (act === 'frag' || act === 'smoke') throwIt(act);
      if (act === 'reload') startReload();
      if (act === 'slot1') switchSlot(0);
      if (act === 'slot2') switchSlot(1);
      if (myCar && (act === 'crouch' || act === 'prone')) return void (keys[e.code] = true); // seated
      if (act === 'crouch') {
        if (sprinting && performance.now() >= slideReadyAt) startSlide();
        else setStance(S.crouchToggle && stance === 'crouch' ? 'stand' : 'crouch');
      }
      if (act === 'prone') setStance(stance === 'prone' ? 'stand' : 'prone');
    }
    if (act === 'mute') { muted = !muted; banner(muted ? 'MUTED' : 'SOUND ON', 900); }
    if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
      setSetting('sens', Math.round(clamp(S.sens + (e.code === 'BracketRight' ? 0.1 : -0.1), 0.1, 5) * 100) / 100);
      banner('SENSITIVITY ' + S.sens.toFixed(2), 900);
    }
  }
  keys[e.code] = true;
});
window.addEventListener('keyup', (e) => {
  const act = actionOf(e.code);
  if (act === 'scores') { scoreboardOpen = false; syncScoreboard(); }
  if (act === 'interact' && reviving) { reviving = null; send({ t: 'revive' }); } // let go: the revive stops
  if (act === 'crouch' && !S.crouchToggle && playing && stance === 'crouch') setStance('stand'); // hold-to-crouch
  keys[e.code] = false;
});
window.addEventListener('blur', () => {
  keys = {}; firing = false; aiming = false;
  if (!S.crouchToggle && playing && stance === 'crouch') setStance('stand');
});
let noLock = false;
function lockPointer() { canvas.requestPointerLock()?.catch?.(() => {}); }

window.addEventListener('mousemove', (e) => {
  if (!(locked || noLock) || !playing || !alive || menuOpen() || isPaused()) return;
  // slower turning while zoomed in, times the player's own aim / scope multiplier
  const mult = aiming ? (scopeOn() ? S.scopeSens : S.adsSens) : 1;
  const k = 0.0022 * S.sens * mult * (fov / BASE_FOV);
  yaw -= e.movementX * k;
  pitch = clamp(pitch - e.movementY * k * (S.invertY ? -1 : 1), -1.52, 1.52);
});
window.addEventListener('contextmenu', (e) => { if (playing) e.preventDefault(); });
window.addEventListener('mousedown', (e) => {
  if (!playing || !alive || menuOpen() || isPaused() || chatOpen) return;
  if (!locked) { lockPointer(); if (!noLock) return; }
  if ((myCar && mySeat === 0) || downed) return; // hands on the wheel / down: can't shoot
  if (e.button === 2) { aiming = S.aimToggle ? !aiming : true; return; }
  if (e.button !== 0) return;
  firing = true;
  tryShoot(performance.now()); // so a quick tap still fires before mouseup
});
window.addEventListener('mouseup', (e) => {
  if (e.button === 0) firing = false;
  if (e.button === 2 && !S.aimToggle) aiming = false;
});
window.addEventListener('wheel', (e) => { if (playing && alive && !menuOpen() && !isPaused() && !chatOpen && Math.abs(e.deltaY) > 0) switchSlot(1 - cur); });

document.addEventListener('pointerlockchange', () => {
  locked = document.pointerLockElement === canvas;
  if (locked) noLock = false;
  if (!locked) { firing = false; aiming = false; }
  if (playing && !locked && !noLock && !menuOpen()) ui.resume.classList.remove('hidden');
  else ui.resume.classList.add('hidden');
});
document.addEventListener('pointerlockerror', () => {
  noLock = true;
  ui.resume.classList.add('hidden');
});
// pause menu (Esc): resume, invite friends, exit to the main menu
const isPaused = () => !ui.resume.classList.contains('hidden');
function showPause() {
  if (!playing) return;
  firing = false; aiming = false; keys = {};
  ui.resume.classList.remove('hidden');
  if (locked) document.exitPointerLock();
}
function resumeGame() {
  ui.resume.classList.add('hidden');
  if (!locked && !noLock) lockPointer();
}
let leaving = false;
$('resumeBtn').addEventListener('click', resumeGame);
$('exitBtn').addEventListener('click', () => {
  leaving = true;
  ui.resume.classList.add('hidden');
  ws?.close();
});

/* ------------------------------------------------------- weapons + buying */
const BUY_LIST = ['deagle', 'smg', 'shotgun', 'rifle', 'lmg', 'sniper', 'kevlar', 'helmet', 'ammo'];
const buyEl = $('buy');
const itemOf = (w) => WEAPONS[w] || GEAR[w];

// server sends {money, slots, cur, armor, helmet, refills} whenever they change;
// a newly owned gun starts with a full magazine and full reserve
function applyInv(m) {
  for (let i = 0; i < 2; i++) {
    if (m.slots[i] !== slots[i]) {
      ammoBySlot[i] = m.slots[i] ? WEAPONS[m.slots[i]].mag : 0;
      reserveBySlot[i] = m.slots[i] ? WEAPONS[m.slots[i]].reserve : 0;
    }
  }
  if (m.refills !== undefined && m.refills !== refills) {
    refills = m.refills;
    for (let i = 0; i < 2; i++) if (m.slots[i]) reserveBySlot[i] = WEAPONS[m.slots[i]].reserve;
    banner('AMMO REFILLED', 900);
  }
  if (m.ammo) { ammoBySlot = [...m.ammo]; reserveBySlot = [...m.reserve]; } // the server's count is the one that counts
  if (m.att) { att = m.att; bag = m.bag; heals = m.heals; throws = m.throws || {}; boost = m.boost; boostAt = performance.now(); helm = m.helm || 0; }
  const changedGun = m.slots[m.cur] !== slots[cur] || m.cur !== cur;
  slots = m.slots; cur = m.cur; money = m.money;
  if (m.armor !== undefined) { armor = m.armor; helmet = m.helmet; updateHealthUI(); }
  if (changedGun) { reloading = false; ui.reloadTip.classList.remove('on'); lastShot = performance.now() - wp().fireMs + 250; sprayN = 0; }
  showViewModel(slots[cur]);
  updateWeaponUI();
  if (buyOpen) renderBuy();
  if (bagOpen) renderBag();
}

function switchSlot(i) {
  if (!slots[i] || i === cur) return;
  applyInv({ slots, cur: i, money }); // instant locally; server confirms with its own inv
  aiming = false;
  send({ t: 'switch', slot: i });
}

function buy(w) {
  const W = itemOf(w);
  if (!W) return;
  if (!slots.includes(w) && money < W.price) { banner('NOT ENOUGH MONEY', 900); return; }
  send({ t: 'buy', w });
  toggleBuy(false);
}

function toggleBuy(open = !buyOpen) {
  if (!playing || (open && !alive)) open = false;
  buyOpen = open;
  buyEl.classList.toggle('hidden', !open);
  firing = false; aiming = false;
  if (open) { renderBuy(); if (locked) document.exitPointerLock(); }
  else if (playing && !locked && !noLock) lockPointer();
}

const GEAR_INFO = {
  kevlar: 'Body armor: cuts chest/stomach damage until it wears out',
  helmet: 'Body armor + helmet: also protects your head',
  ammo: 'Refill spare ammo for both your guns',
};
function renderBuy() {
  $('buyMoney').textContent = '$' + money;
  $('buyList').innerHTML = BUY_LIST.map((w, i) => {
    const W = itemOf(w);
    if (!W) return '';
    const owned = slots.includes(w);
    const cant = !owned && money < W.price;
    const stats = WEAPONS[w]
      ? 'DMG ' + W.body + ' · HS ' + W.head + (W.pellets ? ' ×' + W.pellets + ' pellets' : '') + ' · ' + Math.round(60000 / W.fireMs) + ' RPM · ' + W.mag + '/' + W.reserve + (W.pen ? ' · wallbang' : '')
      : GEAR_INFO[w];
    return '<button class="buyItem ' + (cant ? 'cant' : '') + (WEAPONS[w] ? '' : ' gear') + '" data-w="' + w + '">' +
      '<span class="key">' + (i + 1) + '</span><span class="nm">' + W.name + '</span>' +
      '<span class="st">' + stats + '</span>' +
      '<span class="pr">' + (owned ? 'OWNED' : '$' + W.price) + '</span></button>';
  }).join('');
}
$('buyList').addEventListener('click', (e) => {
  const b = e.target.closest('.buyItem');
  if (b) buy(b.dataset.w);
});
$('buyClose').addEventListener('click', () => toggleBuy(false));

function setStance(st) {
  if (downed && st !== 'prone') return; // down: only a crawl
  stance = st;
  if (st !== 'stand') sprinting = false;
  if (st === 'prone') lean = 0;
}
// sprint + C: a quick low slide that keeps your sprint speed, then settles into a crouch
function startSlide() {
  const nowT = performance.now();
  const sp = Math.hypot(vx, vz) || 1;
  const boost = 11.5; // stays under the server's speed check
  vx = vx / sp * boost; vz = vz / sp * boost;
  slideUntil = nowT + 650;
  slideReadyAt = nowT + 1100;
  stance = 'crouch'; sprinting = false;
  sfxBlip(140, 0.25, 0.15, 'sawtooth');
}

/* --------------------------------------------------------------- shooting */
// Deterministic per-gun spray: climbs for the first shots, then sways side to side.
// Learnable: pull the mouse against it. Recovers back to your aim when you stop firing.
function sprayKick(W, name, n) {
  const [up, side] = W.recoil || [0.01, 0.005];
  const seed = name.length * 1.7;
  const climb = n < 8 ? 1 + n * 0.08 : 0.35;
  const sway = Math.sin(n * 0.45 + seed) * Math.min(1, n / 5) * 2.2;
  return [up * climb, side * sway + (Math.random() - 0.5) * side * 0.3];
}

const _dir = new THREE.Vector3(), _d2 = new THREE.Vector3();
function tryShoot(nowT) {
  const W = wp();
  if (reloading || !slots[cur]) return; // sprinting may shoot; moving already widens the spread
  if (nowT - lastShot < W.fireMs) return;
  if (ammoBySlot[cur] <= 0) { startReload(); return; }
  if (nowT - lastShot > W.fireMs * 1.8 + 150) sprayN = 0; // a new burst starts the pattern over
  ammoBySlot[cur]--; lastShot = nowT;
  if (!W.auto) firing = false; // semi-auto: one shot per click

  // spread: first shot of a burst is exact when still (except shotgun); tighter aiming/crouched/prone,
  // wider moving / in the air; the sniper is only accurate while scoped
  const moving = Math.hypot(vx, vz) > 1;
  let spread = W.spread * (aiming ? (W.scope ? 0 : 0.35) : 1) * (stance === 'crouch' ? 0.7 : stance === 'prone' ? 0.5 : 1)
    * (moving ? 1.6 : 1) * (onGround ? 1 : 2.5);
  if (W.scope && !aiming) spread = Math.max(spread, W.spread);
  if (sprayN === 0 && !moving && onGround && !W.pellets && !(W.scope && !aiming)) spread = 0;
  else if (!W.pellets) spread *= Math.min(1.6, 0.5 + sprayN * 0.12); // bloom while holding the trigger

  camera.getWorldDirection(_dir); // includes current recoil kick
  const dirs = [];
  for (let i = 0; i < (W.pellets || 1); i++) {
    _d2.copy(_dir);
    _d2.x += (Math.random() - 0.5) * 2 * spread;
    _d2.y += (Math.random() - 0.5) * 2 * spread;
    _d2.z += (Math.random() - 0.5) * 2 * spread;
    _d2.normalize();
    dirs.push([_d2.x, _d2.y, _d2.z]);
  }
  send({ t: 'shoot', dirs });

  // recoil follows the gun's spray pattern; less while aiming or low
  const [kp, ky] = sprayKick(W, slots[cur], sprayN++);
  const steady = (aiming ? 0.6 : 1) * (stance === 'stand' ? 1 : 0.7) * (att[cur].grip ? ATTACH.grip.recoil : 1);
  recoilP = clamp(recoilP + kp * steady, 0, 0.6);
  recoilY += ky * steady;
  vmKick = Math.min(0.16, vmKick + 0.02 + kp * 1.5);
  shake = Math.min(0.5, shake + kp * 3);
  muzzleFlashSelf(nowT);
  sfxShot(slots[cur] === 'sniper' || slots[cur] === 'deagle' ? 0.7 : 0.45, slots[cur]);

  // local visual raycast per pellet for tracer endpoints + sparks
  const origin = camera.getWorldPosition(new THREE.Vector3());
  const from = aiming && (W.scope || att[cur].scope) ? null : muzzleWorldPos(); // gun model hidden behind a scope: tracer from the eye
  for (const [x, y, z] of dirs) {
    const d = new THREE.Vector3(x, y, z);
    const rc = new THREE.Raycaster(origin, d, 0.1, 200);
    rc.camera = camera; // required when the targets contain sprites (name tags, flashes)
    const hits = rc.intersectObjects(rayTargets, true).filter((h) => !h.object.isSprite);
    const end = hits.length ? hits[0].point : origin.clone().addScaledVector(d, 200);
    spawnTracer(from || origin.clone().addScaledVector(d, 1), end);
    if (hits.length) {
      const onPlayer = !!hits[0].object.userData.playerHit;
      spawnSpark(end, onPlayer ? 0xff5040 : 0xffd27a, onPlayer ? 10 : W.pellets ? 3 : 7, onPlayer ? 2.4 : 3);
    }
  }
  updateWeaponUI();
}

function muzzleWorldPos() {
  return vmFlash.getWorldPosition(new THREE.Vector3());
}

function startReload() {
  const W = wp();
  if (reloading || !slots[cur] || ammoBySlot[cur] >= magOf(cur)) return;
  if (reserveBySlot[cur] <= 0) { banner(matchMode === 'br' ? 'NO SPARE AMMO — find an ammo box' : 'NO SPARE AMMO — B to buy', 1000); return; }
  reloading = true;
  aiming = false;
  reloadEnd = performance.now() + W.reloadMs;
  send({ t: 'reload' }); // the server keeps its own ammo count
  ui.reloadTip.textContent = 'RELOADING…';
  ui.reloadTip.classList.add('on');
  sfxReload();
}
function finishReload() {
  const W = wp();
  const take = Math.min(magOf(cur) - ammoBySlot[cur], reserveBySlot[cur]);
  ammoBySlot[cur] += take; reserveBySlot[cur] -= take;
  reloading = false;
  ui.reloadTip.classList.remove('on');
  updateWeaponUI();
}

/* ------------------------------------------------------- HUD manipulation */
function updateHealthUI() {
  ui.healthBar.style.width = clamp(hp, 0, 100) + '%';
  ui.healthBar.style.background = hp > 50
    ? 'linear-gradient(90deg,#58e07c,#2fbf5f)'
    : hp > 25 ? 'linear-gradient(90deg,#ffc75a,#f0a028)' : 'linear-gradient(90deg,#ff6b5a,#e0342f)';
  ui.healthNum.textContent = Math.max(0, Math.round(hp));
  $('armorWrap').classList.toggle('hidden', armor <= 0 && helm <= 0);
  $('armorBar').style.width = clamp(armor, 0, 100) + '%';
  $('armorNum').textContent = matchMode === 'br' ? Math.round(armor) + (helm > 0 ? ' · ⛑ ' + Math.round(helm) : '') : (helmet ? '⛑ ' : '') + Math.round(armor);
}
function updateWeaponUI() {
  const W = wp(), a = ammoBySlot[cur];
  ui.ammoNum.textContent = a;
  ui.ammoMax.textContent = '/ ' + (reserveBySlot[cur] ?? 0);
  ui.ammoNum.style.color = a === 0 ? '#ff6b5a' : a <= Math.ceil(magOf(cur) / 5) ? '#ffb340' : '#e8edf2';
  $('money').textContent = '$' + money;
  $('slots').innerHTML = slots.map((w, i) =>
    `<div class="slot ${i === cur ? 'on' : ''} ${w ? '' : 'empty'}"><b>${i + 1}</b> ${w ? WEAPONS[w].name : 'empty'}${Object.keys(att[i]).length ? ' <i>+' + Object.keys(att[i]).length + '</i>' : ''}</div>`).join('');
  if (matchMode === 'br') $('brMeds').textContent = Object.keys(HEALS).map((k) => HEALS[k].icon + ' ' + (heals[k] || 0)).join('  ') + ' · ' + keyName(S.binds.heal) +
    Object.keys(THROWS).map((k) => '   ' + THROWS[k].icon + ' ' + (throws[k] || 0) + ' · ' + keyName(S.binds[k])).join('');
}
// red arc around the crosshair pointing toward whoever hit you
let hurtDirTimer = null;
function showHurtDir([ax, az]) {
  const el = $('hurtDir');
  const toA = Math.atan2(-(ax - px), -(az - pz)); // same yaw convention as the camera
  el.style.transform = 'translate(-50%, -50%) rotate(' + (-(toA - yaw)) + 'rad)';
  el.classList.add('on');
  clearTimeout(hurtDirTimer);
  hurtDirTimer = setTimeout(() => el.classList.remove('on'), 900);
}
function showHitmarker(part) {
  ui.hitmarker.classList.remove('show', 'head');
  void ui.hitmarker.offsetWidth; // restart animation
  if (part === 'head') ui.hitmarker.classList.add('head');
  ui.hitmarker.classList.add('show');
  setTimeout(() => ui.hitmarker.classList.remove('show'), 140);
  if (S.hitSound) part === 'head' ? sfxHead() : sfxHit();
}
let bannerTimer = null;
function banner(text, ms = 2600) {
  ui.banner.textContent = text;
  ui.banner.classList.add('show');
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => ui.banner.classList.remove('show'), ms);
}
function killfeedAdd(killer, victim, head, killerIsMe, victimIsMe, gun) {
  const div = document.createElement('div');
  div.className = 'kf';
  div.innerHTML =
    `<span class="k">${killerIsMe ? 'You' : escapeHtml(killer)}</span>` +
    `<span> ${gun ? '<span class="gun">[' + escapeHtml(gun) + ']</span> ' : ''}${head ? '<span class="hs">✚HS</span> ☠ ' : '☠ '} </span>` +
    `<span class="v">${victimIsMe ? 'You' : escapeHtml(victim)}</span>`;
  ui.killfeed.prepend(div);
  while (ui.killfeed.children.length > 5) ui.killfeed.lastChild.remove();
  setTimeout(() => div.remove(), 5000);
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function updateScoreboard() {
  const rows = [];
  if (myId !== null) {
    const me = players.get(myId);
    if (me) rows.push({ n: me.name, k: me.kills, d: me.deaths, me: true, bot: me.bot });
  }
  for (const [id, r] of players) if (id !== myId) rows.push({ n: r.name, k: r.kills, d: r.deaths, me: false, bot: r.bot, team: r.team });
  if (rows[0] && rows[0].me) rows[0].team = players.get(myId).team;
  rows.sort((a, b) => b.k - a.k || a.d - b.d);
  ui.scoreTable.innerHTML = rows.map((r, i) =>
    `<tr class="${r.me ? 'me' : ''} ${r.bot ? 'bot' : ''}"><td class="l ${r.team != null ? 'team' + r.team : ''}">${i + 1}. ${escapeHtml(r.n)}${r.me ? ' (you)' : ''}</td>` +
    `<td>${r.k}</td><td>${r.d}</td><td>${(r.k / Math.max(1, r.d)).toFixed(2)}</td></tr>`
  ).join('');
  if (matchMode === 'br') $('scoreGoal').textContent = 'Battle royale — last one standing wins';
  else if (matchMode === 'tdm') {
    const t = [0, 0];
    for (const r of rows) if (r.team != null) t[r.team] += r.k;
    $('scoreGoal').textContent = `RED ${t[0]} — BLUE ${t[1]} · first team to ${killsToWin} kills wins`;
  } else $('scoreGoal').textContent = `First to ${killsToWin} kills wins`;
}

/* ------------------------------------------------------------------- network */
function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

// first = { t: 'create' } or { t: 'join', room }
let closeReason = '';
function connect(name, first) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  closeReason = '';

  ws.onopen = () => send({ ...first, name });
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    onMessage(m);
  };
  ws.onclose = () => {
    leaveGame();
    ui.lobby.classList.add('hidden');
    ui.menu.classList.remove('hidden');
    ui.menuStatus.textContent = closeReason || (leaving ? '' : 'Connection lost — create or join a room again');
    leaving = false;
    roomCode = '';
    ws = null;
  };
  ws.onerror = () => {};
}

// stop showing the match (back to the lobby, or disconnected)
function leaveGame() {
  setBrHud(false); outOfMatch = false; zoneState = null;
  matchEndsAt = 0;
  toggleBuy(false); toggleBag(false);
  closeChat();
  playing = false; alive = false; firing = false; aiming = false;
  ui.scope.classList.add('hidden');
  ui.death.classList.add('hidden');
  ui.resume.classList.add('hidden');
  ui.hud.classList.add('hidden');
  document.body.classList.remove('playing');
  if (document.pointerLockElement) document.exitPointerLock();
  syncScoreboard();
  [...players.keys()].forEach(removeRemote);
}

function onMessage(m) {
  switch (m.t) {
    case 'welcome': {
      myId = m.id;
      roomCode = m.code; matchMode = m.mode; mySquad = m.squad ?? null; showInvite();
      matchEndsAt = m.timeLeft ? performance.now() + m.timeLeft : 0;
      $('matchTimer').classList.toggle('hidden', !matchEndsAt);
      ui.lobby.classList.add('hidden');
      WEAPONS = m.weapons; GEAR = m.gear || {}; STANCES = m.stances || STANCES;
      armor = 0; helmet = false; refills = 0;
      ATTACH = m.attach || {}; PICKUP_RANGE = m.pickupRange || 2.6; BAG_SLOTS = m.bagSlots || 8; HEALS = m.heals || {}; BOOST_RATE = m.boostRate || 2; att = [{}, {}]; bag = []; heals = {}; boost = 0; helm = 0;
      resetLoot(m.loot);
      if (m.car) CARCFG = m.car;
      resetCars(m.cars);
      THROWS = m.throws || {}; throws = {}; resetThrows(m.smokes);
      buildWorld(m);
      const me = m.players.find((p) => p.i === myId);
      if (me) { px = me.x; py = me.y; pz = me.z; yaw = me.w; pitch = me.h; }
      hp = START_HP; reloading = false; alive = !m.spectate; playing = true;
      outOfMatch = !!m.spectate;
      setBrHud(!!m.br);
      slots = [null, null]; // so the inv that follows fills every magazine
      resetMotion();
      document.body.classList.add('playing'); // hides the cursor (also when pointer lock is unavailable)
      // seed remote list from welcome snapshot
      onSnapshot({ ps: m.players });
      ui.menu.classList.add('hidden');
      ui.hud.classList.remove('hidden');
      updateHealthUI(); updateWeaponUI(); updateScoreboard();
      // the match may have been started by someone else (no click here), so locking now would be refused:
      // show "click to play" and lock on that click
      if (!locked && !noLock) ui.resume.classList.remove('hidden');
      audio();
      killsToWin = m.ktw;
      const side = m.team === 0 ? ' · you are RED' : m.team === 1 ? ' · you are BLUE' : '';
      if (m.br) banner(m.spectate ? 'BATTLE ROYALE IN PROGRESS — YOU JOIN NEXT ROUND' : (mySquad !== null ? 'SQUAD ' + (mySquad + 1) + ' — STICK TOGETHER, ' : 'BATTLE ROYALE — ') + 'STAY INSIDE THE BLUE ZONE', 4200);
      else banner(m.mapName.toUpperCase() + (m.mode === 'tdm' ? ' — TEAM DEATHMATCH' : ' — FREE-FOR-ALL') + side + ' · first to ' + m.ktw + ' · B to buy', 3200);
      if (m.spectate) showOut('Match in progress', 'You join the next round. Watching from above.');
      break;
    }
    case 'inv': if (WEAPONS.pistol) applyInv(m); break; // the join-time copy can arrive before welcome; welcome is followed by another
    case 'buyfail': banner(m.why.toUpperCase(), 1200); break;
    case 'seat': onSeat(m); break;
    case 'boom': onBoom(m); break;
    case 'knocked': {
      const name = m.victim === myId ? 'You' : (players.get(m.victim)?.name || '?');
      killfeedAdd(m.killer, name, m.head, m.killer === (players.get(myId)?.name || ''), m.victim === myId, 'knocked');
      if (m.victim === myId) sfxHurt();
      break;
    }
    case 'revived':
      if (m.id === myId) banner('REVIVED BY ' + m.by.toUpperCase(), 1500);
      else if (reviving === m.id) { reviving = null; banner('REVIVED ' + (players.get(m.id)?.name || '').toUpperCase(), 1500); }
      break;
    case 'lootAdd': m.items.forEach(addLootItem); lootAt = 0; break;
    case 'lootDel': removeLootItem(m.id); lootAt = 0; break;
    case 'full':
      closeReason = 'That room is full — try another';
      ws.close();
      break;
    case 'error':
      closeReason = m.why;
      ws.close();
      break;
    case 'lobby':
      if (playing) leaveGame();
      roomCode = m.code;
      ui.menu.classList.add('hidden');
      ui.lobby.classList.remove('hidden');
      renderLobby(m);
      break;
    case 'chat': addChat(m); break;
    case 'pong': pingMs = Math.round(performance.now() - m.c); break;
    case 'snap': if (playing) { onSnapshot(m); if (m.zone) { zoneState = m.zone; zoneAt = performance.now(); updateZoneMesh(); } } break;

    case 'shot': {
      if (m.id === myId || !playing) break; // already shown locally
      const r = players.get(m.id);
      if (!r) break;
      const from = remoteMuzzle(r, r.mesh.rotation.y);
      for (const p of m.ps || [m.p]) { // shotgun sends one end point per pellet
        const to = new THREE.Vector3(p[0], p[1], p[2]);
        spawnTracer(from, to, 0xffd27a);
        spawnSpark(to, m.k ? 0xff5040 : 0xffd27a, m.ps ? 3 : 6, 2.4);
      }
      r.flash.material.opacity = 1;
      const f = r.flash; setTimeout(() => { f.material.opacity = 0; }, 50);
      const d = from.distanceTo(camera.position);
      sfxShot(clamp(1 - d / 70, 0, 1) * (m.w === 'sniper' ? 0.6 : 0.4), m.w);
      break;
    }
    case 'hitc': showHitmarker(m.part); break;
    case 'placed': if (m.squadUp) showOut('You are out', 'Your squad is still fighting. Watching from above.');
      else showOut((mySquad !== null ? 'Your squad placed #' : 'You placed #') + m.place + ' of ' + m.of, 'Watching from above until the round ends.'); break;
    case 'banner': banner(m.text, 3800); sfxBlip(660, 0.15, 0.3, 'sine'); break;
    case 'ammo': // the server rejected a shot: take its count (it's the one that counts)
      if (m.slot === cur && !reloading) { ammoBySlot[cur] = m.mag; reserveBySlot[cur] = m.reserve; updateWeaponUI(); }
      break;

    case 'hurt': {
      hp = m.hp;
      if (m.armor !== undefined) { armor = m.armor; helmet = m.helmet; helm = m.helm || 0; }
      updateHealthUI();
      if (m.from) showHurtDir(m.from);
      sfxHurt();
      shake = Math.min(0.4, shake + 0.15);
      ui.dmgFlash.style.transition = 'none';
      ui.dmgFlash.style.opacity = String(clamp(m.dmg / 60, 0.25, 0.85));
      requestAnimationFrame(() => {
        ui.dmgFlash.style.transition = 'opacity 0.45s ease-out';
        ui.dmgFlash.style.opacity = '0';
      });
      break;
    }
    case 'killed': {
      const victimName = m.victim === myId ? 'You' : (players.get(m.victim)?.name || '?');
      const victimIsMe = m.victim === myId;
      const killerIsMe = false; // killer is a name; shown as-is unless it matches me
      killfeedAdd(m.killer, victimName, m.head, m.killer === (players.get(myId)?.name || ''), victimIsMe, WEAPONS[m.w]?.name);
      if (victimIsMe) {
        alive = false; firing = false; aiming = false; myCar = null; mySeat = -1;
        toggleBuy(false); toggleBag(false);
        deathUntil = m.rs ? performance.now() + m.rs : 0; // 0: no respawn (battle royale elimination; 'placed' follows)
        ui.killerLine.textContent = 'Killed by ' + m.killer + (m.head ? ' (headshot)' : '');
        $('respawnLine').classList.toggle('hidden', !m.rs);
        $('placeLine').classList.add('hidden');
        ui.death.classList.remove('hidden');
        syncScoreboard();
        sfxDeath();
      } else if (m.killer === (players.get(myId)?.name || '')) {
        sfxKill();
      }
      updateScoreboard();
      break;
    }
    case 'respawn': {
      if (!playing) break; // the bots' spawns at match start can arrive before our welcome
      const r = players.get(m.id);
      if (m.id === myId) {
        px = m.x; py = m.y; pz = m.z;
        yaw = Math.atan2(m.x, m.z); pitch = 0; // face the map centre, same as the server
        hp = m.hp; reloading = false;
        alive = true; outOfMatch = false; myCar = null; mySeat = -1;
        slots = [null, null]; // fresh loadout: the inv that follows refills every magazine
        resetMotion();
        ui.reloadTip.classList.remove('on');
        ui.death.classList.add('hidden');
        syncScoreboard();
        updateHealthUI(); updateWeaponUI();
      } else if (r) {
        r.buf.push({ t: performance.now(), x: m.x, y: m.y, z: m.z, yaw: 0, pitch: 0 });
      }
      break;
    }
    case 'leave': removeRemote(m.id); break;
    case 'winner': banner('🏆 ' + m.name + ' WINS — back to the lobby' + (m.vote ? ' · vote for the next map' : ' · next map: ' + m.next), 4800); sfxKill(); break;
  }
}

/* --------------------------------------------------------------- main loop */
let prevT = performance.now();
let bobPhase = 0, lastStepN = 0;

function resetMotion() {
  vx = vz = vy = 0; onGround = true;
  stance = 'stand'; eyeH = STANCES.stand.eye; aiming = false; sprinting = false;
  lean = 0; slideUntil = 0; recoilP = recoilY = 0; sprayN = 0;
}

function updateSelf(dt, nowT) {
  if (myCar) return updateInCar(dt, nowT);
  // input → wished direction
  const f = (held('forward') ? 1 : 0) - (held('back') ? 1 : 0);
  const s = (held('right') ? 1 : 0) - (held('left') ? 1 : 0);
  const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
  const rx = -fz, rz = fx;
  let mx = f * fx + s * rx;
  let mz = f * fz + s * rz;
  const ml = Math.hypot(mx, mz);
  if (ml > 0.01) { mx /= ml; mz /= ml; }

  // sprint: Shift while moving forward and standing, not aiming/reloading
  const sliding = nowT < slideUntil;
  sprinting = !sliding && held('sprint') && f > 0 && stance === 'stand' && !aiming && onGround && !reloading;
  const speed = MOVE_SPEED * STANCE_SPEED[stance] * (sprinting ? SPRINT : 1) * (aiming ? 0.7 : 1) * (downed ? 0.65 : 1);

  // smooth acceleration toward the wished velocity (less control in the air; almost none mid-slide)
  const k = Math.min(1, dt * (sliding ? 1.2 : onGround ? ACCEL_GROUND : ACCEL_AIR));
  vx += (mx * speed - vx) * k;
  vz += (mz * speed - vz) * k;
  px += vx * dt; pz += vz * dt;
  const [cx, cz] = collide(px, pz, 0.5);
  if (cx !== px) vx = 0; // stop sliding into walls
  if (cz !== pz) vz = 0;
  px = cx; pz = cz;
  const moving = Math.hypot(vx, vz) > 0.5;

  // arrow-key look
  yaw += ((keys.ArrowLeft ? 1 : 0) - (keys.ArrowRight ? 1 : 0)) * 2.4 * S.sens * dt;
  pitch = clamp(pitch + ((keys.ArrowUp ? 1 : 0) - (keys.ArrowDown ? 1 : 0)) * 1.8 * S.sens * dt, -1.52, 1.52);

  // jump (from crouch/prone, Space stands you up first)
  if (held('jump')) {
    if (stance !== 'stand') { setStance('stand'); keys[S.binds.jump] = false; }
    else if (onGround) { vy = JUMP; onGround = false; }
  }
  vy -= GRAVITY * dt;
  py += vy * dt;
  if (py <= 0) { py = 0; vy = 0; onGround = true; }

  // eye height glides between stances
  eyeH += (STANCES[stance].eye - eyeH) * Math.min(1, dt * 10);

  // view bob (faster when sprinting, slower when low)
  bobPhase += dt * (moving && onGround ? 10.5 * (sprinting ? 1.35 : 1) * (stance === 'stand' ? 1 : 0.6) : 0);
  // own footsteps, one per view-bob dip (quiet: mostly so moving feels grounded)
  const stepN = Math.floor(bobPhase / Math.PI);
  if (stepN !== lastStepN) { lastStepN = stepN; if (moving && onGround && stance !== 'prone') sfxStep(stance === 'crouch' ? 0.1 : sprinting ? 0.35 : 0.25, 0); }

  // lean: hold Q / E (not prone, not sprinting); pulled back if the head would go into a wall
  let leanTarget = stance === 'prone' || sprinting ? 0 : (held('leanR') ? 1 : 0) - (held('leanL') ? 1 : 0);
  if (leanTarget) {
    const lx = Math.cos(yaw) * leanTarget * LEAN_OFFSET, lz = -Math.sin(yaw) * leanTarget * LEAN_OFFSET;
    const [hx, hz] = collide(px + lx, pz + lz, 0.2);
    if (Math.abs(hx - px - lx) + Math.abs(hz - pz - lz) > 0.01) leanTarget = 0;
  }
  lean += (leanTarget - lean) * Math.min(1, dt * 9);

  // recoil recovers back to your aim once you stop shooting
  if (nowT - lastShot > wp().fireMs * 1.2) {
    const rk = Math.exp(-dt * 7);
    recoilP *= rk; recoilY *= rk;
  }

  // reload completes
  if (reloading && nowT >= reloadEnd) finishReload();

  // firing
  if (firing) tryShoot(nowT);

  // send state @20Hz
  if (nowT - lastStateSent >= 50) {
    lastStateSent = nowT;
    send({
      t: 'state',
      x: Math.round(px * 100) / 100, y: Math.round(py * 100) / 100, z: Math.round(pz * 100) / 100,
      yaw: Math.round((yaw + recoilY) * 1000) / 1000, pitch: Math.round((pitch + recoilP) * 1000) / 1000, stance,
      lean: Math.round(lean * 100) / 100,
    });
  }
}

function updateCamera(nowT, dt) {
  // shake decay
  shake *= Math.exp(-dt * 8);
  const shx = (Math.random() - 0.5) * shake * 0.05;
  const shy = (Math.random() - 0.5) * shake * 0.05;

  const bobAmt = aiming ? 0.2 : 1;
  const bobY = alive ? Math.sin(bobPhase * 2) * 0.035 * bobAmt : 0;
  // lean moves the eye sideways and tilts the view
  const lx = Math.cos(yaw) * lean * LEAN_OFFSET, lz = -Math.sin(yaw) * lean * LEAN_OFFSET;
  camera.position.set(px + lx, py + eyeH + bobY, pz + lz);

  if (alive) {
    const slideTilt = nowT < slideUntil ? 0.06 : 0;
    camera.rotation.set(clamp(pitch + recoilP, -1.55, 1.55) + shy, yaw + recoilY,
      shx - lean * 0.12 + slideTilt + (sprinting ? Math.sin(bobPhase) * 0.01 : 0));
  } else if (outOfMatch && zoneState) {
    // out of the battle royale (or joined late): look down on the zone from above
    camera.position.set(zoneState.x, Math.max(60, zoneState.r * 0.9), zoneState.z + Math.max(40, zoneState.r * 0.6));
    camera.lookAt(zoneState.x, 0, zoneState.z);
  } else {
    // death cam: slump + tilt
    camera.rotation.z += (0.45 - camera.rotation.z) * Math.min(1, dt * 4);
    camera.position.y = py + EYE * 0.55;
  }

  // zoom: aim-down-sights per weapon, slight FOV boost while sprinting
  const W = wp();
  const target = aiming && alive ? BASE_FOV / aimZoom() : BASE_FOV + (sprinting ? 6 : 0);
  fov += (target - fov) * Math.min(1, dt * 14);
  if (Math.abs(camera.fov - fov) > 0.01) { camera.fov = fov; camera.updateProjectionMatrix(); }
  const scoped = aiming && alive && scopeOn() && fov < BASE_FOV / 2;
  ui.scope.classList.toggle('hidden', !scoped);
  // 2x scope: a red-dot sight picture instead of the gun model
  const dot = aiming && alive && att[cur].scope === 'scope2' && !W.scope && fov < BASE_FOV / 1.6;
  scopeDot.classList.toggle('hidden', !dot);
  ui.hud.classList.toggle('aiming', aiming && alive);
  // dynamic crosshair: opens up while moving, in the air and spraying
  const spread = S.ch.dynamic ? Math.round(Math.min(14, Math.hypot(vx, vz) * 0.9 + (onGround ? 0 : 6) + sprayN * 1.2)) : 0;
  if (spread !== shownSpread) { shownSpread = spread; crosshairEl.style.setProperty('--spread', spread + 'px'); }
  vm.visible = !scoped && !dot;

  // viewmodel: kick + bob; moves to the centre while aiming, lowers while sprinting
  vmKick *= Math.exp(-dt * 11);
  aimBlend += ((aiming ? 1 : 0) - aimBlend) * Math.min(1, dt * 14);
  sprintBlend += ((sprinting ? 1 : 0) - sprintBlend) * Math.min(1, dt * 8);
  vm.position.set(
    0.28 * (1 - aimBlend) + Math.sin(bobPhase) * 0.008 * bobAmt - sprintBlend * 0.08,
    -0.27 + aimBlend * 0.1 + Math.abs(Math.sin(bobPhase * 2)) * 0.012 * bobAmt - vmKick * 0.25 - sprintBlend * 0.06,
    -0.46 - aimBlend * 0.22 + vmKick
  );
  vm.rotation.set(vmKick * 0.9 - sprintBlend * 0.3, sprintBlend * 0.6, 0);
  const driving = alive && !!myCar && mySeat === 0;
  ui.hud.classList.toggle('driving', driving);
  if (driving) { updateChaseCam(dt); vm.visible = false; }
}
let aimBlend = 0, sprintBlend = 0, shownSpread = -1;
const crosshairEl = document.getElementById('crosshair'), scopeDot = document.getElementById('scopeDot');

function frame() {
  requestAnimationFrame(frame);
  const nowT = performance.now();
  const dt = Math.min(0.05, (nowT - prevT) / 1000);
  prevT = nowT;

  if (playing && alive) updateSelf(dt, nowT);
  if (playing) {
    if (cars.size) updateCarMeshes(nowT);
    if (nadeMeshes.size) updateNadeMeshes(dt);
    updateCamera(nowT, dt);
    updateRemotes(nowT);
    updateEffects(nowT);
    followSun();
    if (isBrMap) { updateBrHud(nowT); updateLoot(nowT); }

    if (matchEndsAt) {
      const left = Math.max(0, Math.ceil((matchEndsAt - nowT) / 1000));
      const txt = Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
      if ($('matchTimer').textContent !== txt) { $('matchTimer').textContent = txt; $('matchTimer').classList.toggle('low', left <= 30); }
    }
    if (!alive && ui.death && deathUntil) {
      const left = Math.max(0, Math.ceil((deathUntil - nowT) / 1000));
      ui.respawnTimer.textContent = String(left);
    }
    if ((scoreboardOpen || !alive) && nowT - scoreboardThrottle > 200) {
      scoreboardThrottle = nowT;
      updateScoreboard();
    }
  }
  if (useBloom) composer.render();
  else renderer.render(scene, camera); // applies tone mapping + sRGB itself
  updateStats(nowT);
}

/* ----------------------------------------------------------- battle royale */
let isBrMap = false, outOfMatch = false, zoneState = null, zoneAt = 0, brHudAt = 0;
let mySquad = null; // battle royale duos/squads: my squad number, null when solo
let downed = false, reviving = null, nearMate = null; // knocked down; whose revive I'm holding; a downed squadmate in reach
const isMate = (r) => mySquad !== null && r.sq === mySquad && !r.isMe;
function setDowned(on) {
  downed = on;
  $('downTag').classList.toggle('hidden', !on);
  ui.hud.classList.toggle('downed', on);
  if (on) { setStance('prone'); firing = false; aiming = false; reloading = false; ui.reloadTip.classList.remove('on'); toggleBag(false); banner('YOU ARE DOWN', 1500); }
  else setStance('stand');
}
// the zone: a see-through blue wall where the safe circle ends, and a white ring where it's heading
const zoneWall = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 96, 1, true),
  new THREE.MeshBasicMaterial({ color: 0x3f8cff, transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false, fog: false }));
const ringPts = Array.from({ length: 128 }, (_, i) => new THREE.Vector3(Math.cos(i / 128 * Math.PI * 2), 0, Math.sin(i / 128 * Math.PI * 2)));
const zoneNext = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(ringPts), new THREE.LineBasicMaterial({ color: 0xffffff, fog: false }));
zoneWall.visible = zoneNext.visible = false;
scene.add(zoneWall, zoneNext);
function updateZoneMesh() {
  const z = zoneState;
  zoneWall.visible = zoneNext.visible = !!z;
  if (!z) return;
  zoneWall.scale.set(Math.max(0.1, z.r), 80, Math.max(0.1, z.r)); zoneWall.position.set(z.x, 40, z.z);
  zoneNext.scale.set(Math.max(0.1, z.nr), 1, Math.max(0.1, z.nr)); zoneNext.position.set(z.nx, 0.3, z.nz);
  zoneNext.visible = z.st !== 'final' && z.nr < z.r - 0.5;
}
function setBrHud(on) {
  for (const id of ['brBar', 'minimap']) $(id).classList.toggle('hidden', !on);
  $('moneyWrap').classList.toggle('hidden', on);
  if (!on) $('squadHud').classList.add('hidden');
  if (!on) { $('zoneWarn').classList.add('hidden'); ui.hud.classList.remove('outside'); zoneWall.visible = zoneNext.visible = false; }
}
/* ------------------------------------------------------------ battle royale cars */
// open-top buggies built from boxes. The driver's car moves here (the server checks it); others follow snapshots.
let CARCFG = { max: 24, r: 1.3, seats: 4, enter: 3.2, seatY: 0.35 };
let myCar = null, mySeat = -1, carSpeed = 0, carYaw = 0, nearCar = null;
const cars = new Map(); // id -> { id, mesh, buf, x, z, yaw, occ: [player ids by seat] }
const carGroup = new THREE.Group();
scene.add(carGroup);
const SEAT_OFF = [[-0.45, -0.2], [0.45, -0.2], [-0.45, 0.9], [0.45, 0.9]]; // x, z in the car; the front is -z
const CAR_LOOK = (() => {
  const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
  const dark = new THREE.MeshStandardMaterial({ color: 0x1d2126, roughness: 0.8 });
  const paint = [0xc0392b, 0x2e86c1, 0xd4ac0d, 0x239b56, 0xe67e22, 0x7d3c98].map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.5, metalness: 0.2 }));
  const body = mergeGeometries([box(2, 0.55, 3.9, 0, 0.65, 0), box(1.9, 0.3, 1.1, 0, 1.05, -1.35), box(1.9, 0.35, 0.5, 0, 1.05, 1.75)]);
  const frame = mergeGeometries([
    box(0.1, 1, 0.1, -0.85, 1.4, 0.35), box(0.1, 1, 0.1, 0.85, 1.4, 0.35), box(1.8, 0.1, 0.1, 0, 1.9, 0.35),
    ...SEAT_OFF.map(([x, z]) => box(0.6, 0.5, 0.6, x, 1.05, z + 0.1)), box(1.6, 0.25, 0.08, 0, 1.08, -0.85), // seats, a low dashboard so the driver shows from the front
  ]);
  const wheel = new THREE.CylinderGeometry(0.45, 0.45, 0.35, 14).rotateZ(Math.PI / 2);
  return { body, frame, wheel, dark, paint };
})();
function makeCar(c) {
  const g = new THREE.Group();
  const body = new THREE.Mesh(CAR_LOOK.body, CAR_LOOK.paint[c.i % CAR_LOOK.paint.length]);
  body.castShadow = body.receiveShadow = true;
  g.add(body, new THREE.Mesh(CAR_LOOK.frame, CAR_LOOK.dark));
  for (const [x, z] of [[-1.05, -1.3], [1.05, -1.3], [-1.05, 1.3], [1.05, 1.3]]) {
    const w = new THREE.Mesh(CAR_LOOK.wheel, CAR_LOOK.dark);
    w.position.set(x, 0.45, z);
    g.add(w);
  }
  g.position.set(c.x, 0, c.z);
  g.rotation.y = c.y;
  carGroup.add(g);
  return { id: c.i, mesh: g, buf: [], x: c.x, z: c.z, yaw: c.y, occ: [] };
}
function resetCars(list) {
  carGroup.clear(); cars.clear();
  myCar = null; mySeat = -1; nearCar = null;
  for (const c of list || []) cars.set(c.i, makeCar(c));
}
function syncCars(msg) {
  const t = performance.now();
  for (const c of msg.cars) {
    const car = cars.get(c.i) || (cars.set(c.i, makeCar(c)), cars.get(c.i));
    car.buf.push({ t, x: c.x, z: c.z, yaw: c.y });
    if (car.buf.length > 30) car.buf.shift();
    car.occ = [];
  }
  for (const s of msg.ps) if (s.v && cars.get(s.v)) cars.get(s.v).occ[s.st] = s.i;
}
// a seat's spot in the world
const seatPos = (car, seat) => {
  const [lx, lz] = (CARCFG.seatOff || SEAT_OFF)[seat] || [0, 0], c = Math.cos(car.yaw), s = Math.sin(car.yaw);
  return [car.x + lx * c + lz * s, car.z - lx * s + lz * c];
};
function updateCarMeshes(nowT) {
  const rt = nowT - INTERP_DELAY;
  for (const car of cars.values()) {
    if (car.id === myCar && mySeat === 0) { car.x = px; car.z = pz; car.yaw = carYaw; }
    else if (car.buf.length) {
      const buf = car.buf;
      let a = buf[0], b = buf[buf.length - 1];
      for (let i = 0; i < buf.length - 1; i++) if (buf[i].t <= rt && buf[i + 1].t >= rt) { a = buf[i]; b = buf[i + 1]; break; }
      const f = b.t - a.t > 1 ? clamp((rt - a.t) / (b.t - a.t), 0, 1) : 1;
      car.x = a.x + (b.x - a.x) * f; car.z = a.z + (b.z - a.z) * f; car.yaw = lerpAngle(a.yaw, b.yaw, f);
    }
    car.mesh.position.set(car.x, 0, car.z);
    car.mesh.rotation.y = car.yaw;
    if (car.id === myCar && mySeat > 0) [px, pz] = seatPos(car, mySeat); // riding: you go where the car goes
  }
}
// arcade handling: W/S throttle and brake/reverse, A/D steer (more at speed), Space handbrake, bounce off walls
function driveCar(dt) {
  const f = (held('forward') ? 1 : 0) - (held('back') ? 1 : 0), s = (held('right') ? 1 : 0) - (held('left') ? 1 : 0);
  const max = CARCFG.max;
  if (f > 0) carSpeed = Math.min(max, carSpeed + (carSpeed < 0 ? 20 : 9) * dt);
  else if (f < 0) carSpeed = Math.max(-max * 0.35, carSpeed - (carSpeed > 0 ? 20 : 6) * dt);
  else carSpeed -= Math.sign(carSpeed) * Math.min(Math.abs(carSpeed), (3 + Math.abs(carSpeed) * 0.15) * dt);
  if (held('jump')) carSpeed -= Math.sign(carSpeed) * Math.min(Math.abs(carSpeed), 25 * dt);
  carYaw -= s * dt * 1.9 * clamp(carSpeed / 7, -1, 1);
  const nx = px - Math.sin(carYaw) * carSpeed * dt, nz = pz - Math.cos(carYaw) * carSpeed * dt;
  const [cx, cz] = collide(nx, nz, CARCFG.r);
  if (Math.abs(cx - nx) + Math.abs(cz - nz) > 0.01) { if (Math.abs(carSpeed) > 6) shake = Math.min(0.5, shake + 0.3); carSpeed *= -0.3; }
  px = cx; pz = cz;
}
// in a seat: drive (seat 0) or ride; passengers can still aim and shoot
function updateInCar(dt, nowT) {
  if (mySeat === 0) driveCar(dt);
  py = CARCFG.seatY;
  eyeH += (STANCES.crouch.eye - eyeH) * Math.min(1, dt * 10);
  lean = 0; sprinting = false;
  yaw += ((keys.ArrowLeft ? 1 : 0) - (keys.ArrowRight ? 1 : 0)) * 2.4 * S.sens * dt;
  pitch = clamp(pitch + ((keys.ArrowUp ? 1 : 0) - (keys.ArrowDown ? 1 : 0)) * 1.8 * S.sens * dt, -1.52, 1.52);
  if (nowT - lastShot > wp().fireMs * 1.2) { const rk = Math.exp(-dt * 7); recoilP *= rk; recoilY *= rk; }
  if (reloading && nowT >= reloadEnd) finishReload();
  if (firing && mySeat !== 0) tryShoot(nowT);
  if (nowT - lastStateSent >= 50) {
    lastStateSent = nowT;
    send({ t: 'state', x: Math.round(px * 100) / 100, y: CARCFG.seatY, z: Math.round(pz * 100) / 100,
      yaw: Math.round((yaw + recoilY) * 1000) / 1000, pitch: Math.round((pitch + recoilP) * 1000) / 1000, stance: 'crouch', lean: 0,
      cy: Math.round(carYaw * 1000) / 1000 });
  }
}
function onSeat(m) {
  vx = vz = vy = 0;
  if (m.car) {
    myCar = m.car; mySeat = m.seat;
    px = m.x; pz = m.z; py = CARCFG.seatY;
    carYaw = m.yaw; carSpeed = 0;
    stance = 'crouch'; aiming = false; firing = false;
    if (reloading) { reloading = false; ui.reloadTip.classList.remove('on'); } // the server cancels it too
    if (mySeat === 0) { yaw = m.yaw; pitch = -0.1; }
    sfxBlip(180, 0.2, 0.2, 'sawtooth');
  } else {
    myCar = null; mySeat = -1;
    px = m.x; pz = m.z; py = 0; onGround = true;
    stance = 'stand';
  }
  lootAt = 0;
}
// driver: a camera that follows behind the car
const chaseCam = new THREE.Vector3(), chaseWant = new THREE.Vector3();
function updateChaseCam(dt) {
  const bx = Math.sin(carYaw), bz = Math.cos(carYaw);
  const want = chaseWant.set(px + bx * 7, 3.4, pz + bz * 7);
  if (chaseCam.distanceTo(want) > 20) chaseCam.copy(want);
  chaseCam.lerp(want, Math.min(1, dt * 6));
  camera.position.copy(chaseCam);
  camera.lookAt(px - bx * 4, 1.2, pz - bz * 4);
}

/* ------------------------------------------------------------- throwables */
// G throws a grenade, T a smoke, a little above where you look. The server flies them; we draw what it sends.
let THROWS = {}, throws = {};
const nadeMeshes = new Map(); // id -> mesh, eased toward the latest snapshot position
const throwGroup = new THREE.Group(); // grenades in flight and smoke clouds; cleared with the match
scene.add(throwGroup);
const NADE_GEO = new THREE.SphereGeometry(0.09, 8, 6);
const NADE_MAT = { frag: new THREE.MeshLambertMaterial({ color: 0x3f5f2a }), smoke: new THREE.MeshLambertMaterial({ color: 0x9aa3ab }) };
const smokeTex = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d'), gr = g.createRadialGradient(32, 32, 4, 32, 32, 31);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.6, 'rgba(255,255,255,0.75)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
})();
function resetThrows(smokes) {
  throwGroup.clear(); nadeMeshes.clear();
  for (const sm of smokes || []) if (sm.left > 0) smokeCloud(sm.x, 0.5, sm.z, sm.left, true);
}
function throwIt(k) {
  if (!THROWS[k]) return;
  if (!(throws[k] > 0)) return banner(k === 'frag' ? 'NO GRENADES' : 'NO SMOKES', 900);
  if (myCar && mySeat === 0) return banner('CAN\'T THROW WHILE DRIVING', 900);
  camera.getWorldDirection(_dir);
  _dir.y += 0.18; _dir.normalize(); // a slight lob
  send({ t: 'throw', k, dir: [_dir.x, _dir.y, _dir.z].map((v) => Math.round(v * 1000) / 1000) });
  throws[k]--; updateWeaponUI(); // the server's inv confirms
  sfxBlip(420, 0.06, 0.2, 'triangle');
}
function syncNades(list) {
  const seen = new Set();
  for (const n of list || []) {
    seen.add(n.i);
    let m = nadeMeshes.get(n.i);
    if (!m) { m = new THREE.Mesh(NADE_GEO, NADE_MAT[n.k] || NADE_MAT.frag); m.position.set(n.x, n.y, n.z); throwGroup.add(m); nadeMeshes.set(n.i, m); }
    m.userData.to = [n.x, n.y, n.z];
  }
  for (const [id, m] of nadeMeshes) if (!seen.has(id)) { throwGroup.remove(m); nadeMeshes.delete(id); }
}
function updateNadeMeshes(dt) {
  const k = Math.min(1, dt * 15);
  for (const m of nadeMeshes.values()) {
    const [x, y, z] = m.userData.to;
    m.position.x += (x - m.position.x) * k; m.position.y += (y - m.position.y) * k; m.position.z += (z - m.position.z) * k;
    m.rotation.x += dt * 8;
  }
}
function onBoom(m) {
  const mesh = nadeMeshes.get(m.id);
  if (mesh) { throwGroup.remove(mesh); nadeMeshes.delete(m.id); }
  const d = Math.hypot(m.x - px, m.z - pz);
  if (m.k === 'smoke') { smokeCloud(m.x, m.y, m.z, m.lasts); sfxBlip(260, 0.4, 0.15 * Math.max(0.15, 1 - d / 60), 'sine'); return; }
  const pos = new THREE.Vector3(m.x, m.y + 0.3, m.z);
  spawnSpark(pos, 0xffb040, 40, 9);
  spawnSpark(pos, 0x6b6b6b, 24, 4);
  const ball = new THREE.Mesh(new THREE.SphereGeometry(1, 14, 10), new THREE.MeshBasicMaterial({ color: 0xffa040, transparent: true, depthWrite: false }));
  ball.position.copy(pos);
  scene.add(ball);
  const born = performance.now();
  effects.push({ update(t) {
    const k = (t - born) / 320;
    if (k >= 1) { scene.remove(ball); ball.geometry.dispose(); ball.material.dispose(); return false; }
    ball.scale.setScalar(0.5 + k * 3.5); ball.material.opacity = 0.85 * (1 - k);
    return true;
  } });
  const near = Math.max(0, 1 - d / 30);
  shake = Math.min(0.9, shake + near * 0.8);
  sfxShot(Math.max(0.12, near) * 1.4, 'sniper');
}
// a smoke cloud: soft grey puffs that swell, hang for `lasts` ms, then thin out
function smokeCloud(x, y, z, lasts, instant = false) {
  const puffs = [];
  for (let i = 0; i < 16; i++) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: smokeTex, color: 0xc9cdd1, transparent: true, depthWrite: false, opacity: 0 }));
    const a = Math.random() * Math.PI * 2, r = Math.random() * 3.2;
    s.position.set(x + Math.cos(a) * r, Math.max(0.6, y) + Math.random() * 2.6, z + Math.sin(a) * r);
    s.userData.size = 3.5 + Math.random() * 2.5;
    throwGroup.add(s); puffs.push(s);
  }
  const born = performance.now() - (instant ? 1500 : 0), end = performance.now() + lasts;
  effects.push({ update(t) {
    if (!puffs[0].parent) return false; // cleared with the match
    const grow = Math.min(1, (t - born) / 1500), fade = clamp((end - t) / 2000, 0, 1);
    if (fade <= 0) { puffs.forEach((p) => { throwGroup.remove(p); p.material.dispose(); }); return false; }
    for (const p of puffs) { p.scale.setScalar(p.userData.size * (0.3 + 0.7 * grow)); p.material.opacity = 0.92 * Math.min(grow * 2, 1) * fade; }
    return true;
  } });
}

/* ------------------------------------------------------ battle royale loot */
// what's on the ground (the server's list): drawn as small coloured boxes, F picks up the nearest
let PICKUP_RANGE = 2.6, BAG_SLOTS = 8, nearLoot = null, lootAt = 0, bagSig = '';
const loot = new Map(); // id -> { id, k, x, z, mesh }
const lootGroup = new THREE.Group();
scene.add(lootGroup);
const LOOT_DRAW = 70; // further than this isn't drawn
const LOOT_LOOK = (() => {
  const mat = (c) => new THREE.MeshLambertMaterial({ color: c, emissive: c, emissiveIntensity: 0.4 });
  const gun = new THREE.BoxGeometry(0.95, 0.16, 0.24), small = new THREE.BoxGeometry(0.34, 0.22, 0.34), box = new THREE.BoxGeometry(0.5, 0.3, 0.4);
  return { gun: [gun, mat(0xe07b2a)], attach: [small, mat(0x4fd1c5)], medkit: [box, mat(0xf2f4f6)], drink: [small, mat(0x5fd35a)], pills: [small, mat(0xff8a8a)], frag: [small, mat(0x3f5f2a)], smoke: [small, mat(0x9aa3ab)], ammo: [small, mat(0xd9b12f)], kevlar: [box, mat(0x3b74c9)], helmet: [small, mat(0x3b74c9)] };
})();
const lootName = (k) => (WEAPONS[k] || ATTACH[k] || HEALS[k] || THROWS[k] || { ammo: { name: 'Ammo box' }, kevlar: { name: 'Vest (+100 armor)' }, helmet: { name: 'Helmet (+100 head armor)' } }[k] || { name: k }).name;
function addLootItem(it) {
  const [g, m] = LOOT_LOOK[WEAPONS[it.k] ? 'gun' : ATTACH[it.k] ? 'attach' : it.k] || LOOT_LOOK.ammo;
  const mesh = new THREE.Mesh(g, m);
  mesh.position.set(it.x, 0.2, it.z);
  mesh.rotation.y = it.id * 2.4;
  lootGroup.add(mesh);
  loot.set(it.id, { ...it, mesh });
}
function removeLootItem(id) {
  const it = loot.get(id);
  if (it) { lootGroup.remove(it.mesh); loot.delete(id); }
}
function resetLoot(items) { lootGroup.clear(); loot.clear(); nearLoot = null; (items || []).forEach(addLootItem); }
const lootNear = () => [...loot.values()].map((it) => [Math.hypot(it.x - px, it.z - pz), it])
  .filter(([d]) => d < PICKUP_RANGE).sort((a, b) => a[0] - b[0]).map(([, it]) => it);
function updateLoot(nowT) {
  if (nowT - lootAt < 150) return; // a few times a second is plenty
  lootAt = nowT;
  for (const it of loot.values()) it.mesh.visible = Math.abs(it.x - px) < LOOT_DRAW && Math.abs(it.z - pz) < LOOT_DRAW;
  const near = alive && !myCar ? lootNear() : [];
  nearLoot = near[0] || null;
  nearCar = null;
  if (alive && !myCar) for (const c of cars.values()) {
    const d = Math.hypot(c.x - px, c.z - pz);
    if (d < CARCFG.enter + CARCFG.r - 0.5 && (!nearCar || d < Math.hypot(nearCar.x - px, nearCar.z - pz))) nearCar = c;
  }
  nearMate = null;
  if (alive && !downed && mySquad !== null) for (const r of players.values()) {
    if (!isMate(r) || !r.alive || !r.downed) continue;
    if (Math.hypot(r.mesh.position.x - px, r.mesh.position.z - pz) < 2.2) { nearMate = r; break; }
  }
  if (reviving && !nearMate) { reviving = null; send({ t: 'revive' }); } // walked off
  const tip = $('pickupTip'), F = '<b>' + keyName(S.binds.interact) + '</b> ';
  tip.classList.toggle('hidden', !(nearMate || nearLoot || nearCar || (myCar && alive)) || bagOpen);
  if (nearMate) tip.innerHTML = reviving ? 'Reviving ' + escapeHtml(nearMate.name) + '… ' + (nearMate.rv != null ? (nearMate.rv / 1000).toFixed(1) + ' s' : '') + ' <span class="dim">keep holding</span>' : F + 'Hold to revive ' + escapeHtml(nearMate.name);
  else if (myCar) tip.innerHTML = F + 'Get out' + (mySeat === 0 ? ' <span class="dim">· ' + Math.round(Math.abs(carSpeed) * 3.6) + ' km/h · W/S drive · A/D steer · Space brake</span>' : ' <span class="dim">· riding: you can shoot</span>');
  else if (nearCar) {
    const free = [0, 1, 2, 3].filter((i) => !nearCar.occ[i]);
    tip.innerHTML = free.length ? F + (free[0] === 0 ? 'Drive' : 'Get in') : '<span class="dim">Car is full</span>';
  } else if (nearLoot) tip.innerHTML = '<b>' + keyName(S.binds.interact) + '</b> ' + lootName(nearLoot.k) + (near.length > 1 ? ' <span class="dim">· ' + keyName(S.binds.scores) + ' bag (' + near.length + ' here)</span>' : '');
  const sig = near.map((it) => it.id).join();
  if (bagOpen && sig !== bagSig) renderBag();
}
// k = which item; none (the H key): what helps most right now
function heal(k) {
  const useful = (h) => heals[h] > 0 && (HEALS[h].hp ? hp < START_HP : boostNow() < 100);
  if (!k) k = (hp < 75 ? ['medkit', 'pills', 'drink'] : ['drink', 'pills', 'medkit']).find(useful);
  if (!k) return banner(Object.values(heals).some((n) => n > 0) ? 'HEALTH IS FULL' : 'NOTHING TO HEAL WITH', 900);
  if (!useful(k)) return banner(HEALS[k].hp ? 'HEALTH IS FULL' : 'BOOST IS FULL', 900);
  send({ t: 'heal', k });
  sfxReload();
}

// the bag (Tab in battle royale): what's in reach, your two guns with their attachments, and your backpack
function toggleBag(open = !bagOpen) {
  if (!playing || (open && !alive)) open = false;
  if (open === bagOpen) return;
  bagOpen = open;
  $('bag').classList.toggle('hidden', !open);
  firing = false; aiming = false;
  if (open) { renderBag(); if (locked) document.exitPointerLock(); }
  else if (playing && !locked && !noLock) lockPointer();
}
const PARTS = [['scope', 'Scope'], ['grip', 'Grip'], ['mag', 'Magazine']];
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function renderBag() {
  const near = lootNear();
  bagSig = near.map((it) => it.id).join();
  const btn = (label, data, cls = '') => '<button class="bagBtn ' + cls + '" ' + Object.entries(data).map(([k, v]) => 'data-' + k + '="' + v + '"').join(' ') + '>' + label + '</button>';
  $('bagNear').innerHTML = near.length
    ? near.map((it) => '<div class="bagRow"><span>' + esc(lootName(it.k)) + '</span>' + btn('Pick up', { a: 'pick', id: it.id }, 'go') + '</div>').join('')
    : '<p class="dim">Nothing in reach. Walk up to an item.</p>';
  $('bagGuns').innerHTML = [0, 1].map((i) => {
    const w = slots[i];
    if (!w) return '<div class="gunCard empty"><b>' + (i + 1) + '</b> empty</div>';
    return '<div class="gunCard' + (i === cur ? ' on' : '') + '"><div class="bagRow"><span><b>' + (i + 1) + '</b> ' + esc(WEAPONS[w].name) +
      ' <span class="dim">' + ammoBySlot[i] + ' / ' + reserveBySlot[i] + '</span></span>' + btn('Drop', { a: 'dropgun', slot: i }) + '</div>' +
      '<div class="parts">' + PARTS.map(([p, label]) => p === 'scope' && WEAPONS[w].scope ? '<span class="part">Built-in scope</span>' : att[i][p]
        ? btn(esc(ATTACH[att[i][p]].name) + ' ✕', { a: 'unequip', slot: i, part: p }, 'part on')
        : '<span class="part">' + label + ' —</span>').join('') + '</div></div>';
  }).join('');
  $('bagCount').textContent = bag.length + ' / ' + BAG_SLOTS;
  $('bagPack').innerHTML =
    Object.keys(HEALS).map((k) => '<div class="bagRow"><span>' + HEALS[k].icon + ' ' + HEALS[k].name + ' ×' + (heals[k] || 0) +
      ' <span class="dim">(' + (HEALS[k].hp ? '+' + HEALS[k].hp + ' HP' : '+' + HEALS[k].boost + ' boost') + ')</span></span>' +
      (heals[k] ? btn('Use', { a: 'heal', k }, 'go') + btn('Drop', { a: 'dropheal', k }) : '') + '</div>').join('') +
    Object.keys(THROWS).map((k) => '<div class="bagRow"><span>' + THROWS[k].icon + ' ' + THROWS[k].name + ' ×' + (throws[k] || 0) +
      ' <span class="dim">(' + keyName(S.binds[k]) + ')</span></span>' + (throws[k] ? btn('Drop', { a: 'dropthrow', k }) : '') + '</div>').join('') +
    '<div class="bagRow"><span>Vest ' + Math.round(armor) + ' · Helmet ' + Math.round(helm) + '</span></div>' +
    bag.map((k, j) => '<div class="bagRow"><span>' + esc(ATTACH[k]?.name || k) + '</span>' +
      [0, 1].filter((i) => slots[i] && !(ATTACH[k]?.part === 'scope' && WEAPONS[slots[i]].scope)).map((i) => btn('On gun ' + (i + 1), { a: 'equip', bag: j, slot: i }, 'go')).join('') +
      btn('Drop', { a: 'dropbag', bag: j }) + '</div>').join('');
}
$('bag').addEventListener('click', (e) => {
  const b = e.target.closest('.bagBtn');
  if (!b) { if (e.target.id === 'bagClose') toggleBag(false); return; }
  const d = b.dataset, n = (v) => Number(v);
  if (d.a === 'pick') send({ t: 'pickup', id: n(d.id) });
  else if (d.a === 'unequip') send({ t: 'unequip', slot: n(d.slot), part: d.part });
  else if (d.a === 'equip') send({ t: 'equip', bag: n(d.bag), slot: n(d.slot) });
  else if (d.a === 'dropgun') send({ t: 'drop', slot: n(d.slot) });
  else if (d.a === 'dropbag') send({ t: 'drop', bag: n(d.bag) });
  else if (d.a === 'dropheal') send({ t: 'drop', heal: d.k });
  else if (d.a === 'dropthrow') send({ t: 'drop', throw: d.k });
  else if (d.a === 'heal') heal(d.k);
});

// eliminated / joined late: a death card without the respawn countdown, and the overhead camera
function showOut(title, line) {
  outOfMatch = true; alive = false; firing = false; aiming = false;
  ui.killerLine.textContent = title;
  $('respawnLine').classList.add('hidden');
  $('placeLine').textContent = line;
  $('placeLine').classList.remove('hidden');
  ui.death.classList.remove('hidden');
}
const mmss = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
function updateBrHud(nowT) {
  if (nowT - brHudAt < 200 || !zoneState) return; // 5x a second is plenty for text and the minimap
  brHudAt = nowT;
  const z = zoneState, left = z.left - (nowT - zoneAt);
  $('brAlive').textContent = z.alive + ' ALIVE';
  const mates = [...players.values()].filter(isMate);
  $('squadHud').classList.toggle('hidden', !mates.length);
  if (mates.length) $('squadHud').innerHTML = mates.map((r) => '<div class="mate' + (r.alive ? (r.downed ? ' down' : '') : ' out') + '"><span>' + escapeHtml(r.name) + (r.downed ? ' · DOWN' : '') + '</span><i><b style="width:' + (r.alive ? clamp(r.hp, 0, 100) : 0) + '%"></b></i></div>').join('');
  const b = boostNow();
  $('boostTrack').classList.toggle('hidden', b <= 0);
  $('boostBar').style.width = b + '%';
  $('brZone').textContent = z.st === 'final' ? 'FINAL ZONE' : z.st === 'shrink' ? 'ZONE SHRINKING ' + mmss(left) : 'ZONE SHRINKS IN ' + mmss(left);
  $('brZone').classList.toggle('shrink', z.st === 'shrink');
  const out = alive && Math.hypot(px - z.x, pz - z.z) > z.r;
  $('zoneWarn').classList.toggle('hidden', !out);
  ui.hud.classList.toggle('outside', out);
  drawMinimap();
}

// minimap: the map drawn once (drawMinimapBase), then zone, other players you can see and you on top
let mmBase = null;
const MM = 180;
function drawMinimapBase() {
  mmBase = document.createElement('canvas');
  mmBase.width = mmBase.height = MM;
  const g = mmBase.getContext('2d'), k = MM / (arena.half * 2);
  g.fillStyle = '#56653d'; g.fillRect(0, 0, MM, MM);
  for (const b of boxes) {
    g.fillStyle = b.k === 'tree' ? '#2f4a28' : b.k === 'rock' ? '#7b7f82' : b.k === 'wall' ? '#d8d2c0' : '#a0896a';
    g.fillRect((b.x - b.w / 2 + arena.half) * k, (b.z - b.d / 2 + arena.half) * k, Math.max(1, b.w * k), Math.max(1, b.d * k));
  }
}
function drawMinimap() {
  const c = $('minimap'), g = c.getContext('2d'), k = MM / (arena.half * 2), H = arena.half;
  if (mmBase) g.drawImage(mmBase, 0, 0);
  const z = zoneState;
  if (z) {
    g.lineWidth = 2;
    g.strokeStyle = '#4fa3ff'; g.beginPath(); g.arc((z.x + H) * k, (z.z + H) * k, z.r * k, 0, Math.PI * 2); g.stroke();
    if (z.st !== 'final') { g.strokeStyle = '#ffffff'; g.beginPath(); g.arc((z.nx + H) * k, (z.nz + H) * k, z.nr * k, 0, Math.PI * 2); g.stroke(); }
  }
  // squadmates: green dots (they're the only other players you always see)
  g.fillStyle = '#5be37a';
  for (const r of players.values()) if (isMate(r) && r.alive) { g.fillStyle = r.downed ? '#ff5a4a' : '#5be37a'; g.beginPath(); g.arc((r.mesh.position.x + H) * k, (r.mesh.position.z + H) * k, 3.5, 0, Math.PI * 2); g.fill(); }
  // cars: small light-blue blocks turned the way they face
  g.fillStyle = '#9fd8ff';
  for (const car of cars.values()) {
    g.save(); g.translate((car.x + H) * k, (car.z + H) * k); g.rotate(-car.yaw); g.fillRect(-2, -3.5, 4, 7); g.restore();
  }
  // you: an arrow pointing where you look
  const mx = (px + H) * k, mz = (pz + H) * k;
  g.save(); g.translate(mx, mz); g.rotate(-yaw);
  g.fillStyle = '#ffd23d'; g.beginPath(); g.moveTo(0, -7); g.lineTo(5, 5); g.lineTo(0, 2); g.lineTo(-5, 5); g.closePath(); g.fill();
  g.restore();
}

/* ------------------------------------------------------------ fps + ping */
let frames = 0, statsAt = 0, fpsNow = 0, pingMs = 0, pingAt = 0;
function updateStats(nowT) {
  frames++;
  if (playing && S.showPing && nowT - pingAt > 2000) { pingAt = nowT; send({ t: 'ping', c: nowT }); }
  if (nowT - statsAt < 500) return; // text changes twice a second, not every frame
  fpsNow = Math.round(frames * 1000 / (nowT - statsAt)); frames = 0; statsAt = nowT;
  const parts = [];
  if (S.showFps) parts.push(fpsNow + ' FPS');
  if (S.showPing && playing) parts.push(pingMs + ' ms');
  $('stats').textContent = parts.join('  ·  ');
}

/* ---------------------------------------------------------- settings menu */
// rows: [path, type, label, ...]. range: min, max, step, format. select: [[value, label]]. note: shown under the row
const SETTINGS_TABS = {
  controls: [
    ['sens', 'range', 'Mouse sensitivity', 0.1, 5, 0.01],
    ['adsSens', 'range', 'Aim-down-sights sensitivity (×)', 0.2, 2, 0.05],
    ['scopeSens', 'range', 'Sniper scope sensitivity (×)', 0.2, 2, 0.05],
    ['invertY', 'check', 'Invert mouse up/down'],
    ['crouchToggle', 'check', 'Crouch: toggle (off = hold the key)'],
    ['aimToggle', 'check', 'Aim: toggle (off = hold right mouse)'],
  ],
  crosshair: [
    ['ch.color', 'color', 'Color'],
    ['ch.len', 'range', 'Line length', 0, 20, 1],
    ['ch.thick', 'range', 'Line thickness', 1, 6, 1],
    ['ch.gap', 'range', 'Center gap', 0, 20, 1],
    ['ch.opacity', 'range', 'Opacity', 0.2, 1, 0.05],
    ['ch.outline', 'check', 'Black outline'],
    ['ch.dot', 'check', 'Center dot'],
    ['ch.dynamic', 'check', 'Opens up while moving and firing'],
  ],
  video: [
    ['quality', 'select', 'Graphics quality', [['low', 'Low (fastest)'], ['medium', 'Medium (laptops)'], ['high', 'High']], 'Low: no shadows. Medium: simple shadows, good on a MacBook. High: soft shadows and glow.'],
    ['scale', 'range', 'Render resolution', 0.5, 1, 0.05, (v) => Math.round(v * 100) + '%'],
    ['fov', 'range', 'Field of view', 70, 110, 1, (v) => v + '°'],
    ['aa', 'check', 'Anti-aliasing (smooth edges)', 'Applies after reloading the game.'],
    ['showFps', 'check', 'Show FPS counter'],
    ['showPing', 'check', 'Show ping'],
  ],
  audio: [
    ['vol.master', 'range', 'Master volume', 0, 1, 0.05, (v) => Math.round(v * 100) + '%'],
    ['vol.guns', 'range', 'Gunshots', 0, 1, 0.05, (v) => Math.round(v * 100) + '%'],
    ['vol.ui', 'range', 'Hit, kill and alert sounds', 0, 1, 0.05, (v) => Math.round(v * 100) + '%'],
    ['vol.steps', 'range', 'Footsteps', 0, 1, 0.05, (v) => Math.round(v * 100) + '%'],
    ['hitSound', 'check', 'Play a sound when you hit someone'],
  ],
};
const BIND_LABELS = {
  forward: 'Move forward', back: 'Move back', left: 'Move left', right: 'Move right', jump: 'Jump', sprint: 'Sprint',
  crouch: 'Crouch / slide', prone: 'Prone', leanL: 'Lean left', leanR: 'Lean right', reload: 'Reload',
  slot1: 'Primary gun', slot2: 'Secondary gun', buy: 'Buy menu', scores: 'Scoreboard / bag (battle royale)', chat: 'Chat', mute: 'Mute',
  interact: 'Pick up / car (battle royale)', heal: 'Heal (best item for now)', frag: 'Throw grenade', smoke: 'Throw smoke',
};
const getPath = (path) => path.split('.').reduce((o, k) => o[k], S);
function setSetting(path, v) {
  const keysOf = path.split('.'), last = keysOf.pop();
  keysOf.reduce((o, k) => o[k], S)[last] = v;
  saveSettings();
  applySettings();
}
function applySettings() {
  applyGraphics();
  BASE_FOV = S.fov;
  if (masterGain) masterGain.gain.value = S.vol.master;
  for (const el of [crosshairEl, $('crosshairPreview')]) {
    if (!el) continue;
    const c = S.ch;
    el.style.setProperty('--len', c.len + 'px');
    el.style.setProperty('--thick', c.thick + 'px');
    el.style.setProperty('--gap', c.gap + 'px');
    el.style.setProperty('--c', c.color);
    el.style.setProperty('--op', c.opacity);
    el.style.setProperty('--ol', c.outline ? '0 0 0 1px rgba(0,0,0,0.85)' : 'none');
    el.style.setProperty('--dot', c.dot ? 'block' : 'none');
  }
  if (!S.showFps && !(S.showPing && playing)) $('stats').textContent = '';
}

const keyName = (code) => !code ? 'Unbound' : code.replace(/^Key/, '').replace(/^Digit/, '').replace(/Left$|Right$/, (m) => ' ' + m[0]).replace('Space', 'Space');
let settingsOpen = false, settingsTab = 'controls', binding = null;
function renderSettings() {
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === settingsTab));
  const body = $('setBody');
  body.innerHTML = '';
  if (settingsTab === 'crosshair') {
    body.insertAdjacentHTML('beforeend', '<div id="chPreview"><div id="crosshairPreview" class="crossPrev"><i></i><i></i><i></i><i></i><b></b></div></div>');
  }
  for (const [path, type, label, ...rest] of SETTINGS_TABS[settingsTab]) {
    const row = document.createElement('label');
    row.className = 'setRow';
    const name = document.createElement('span'); name.textContent = label;
    const out = document.createElement('output');
    let input;
    const v = getPath(path);
    if (type === 'range') {
      const [min, max, step, fmt = (x) => x.toFixed(step < 1 ? 2 : 0)] = rest;
      input = Object.assign(document.createElement('input'), { type: 'range', min, max, step, value: v });
      out.textContent = fmt(v);
      input.addEventListener('input', () => { const n = Number(input.value); out.textContent = fmt(n); setSetting(path, n); });
    } else if (type === 'check') {
      input = Object.assign(document.createElement('input'), { type: 'checkbox', checked: v });
      input.addEventListener('change', () => setSetting(path, input.checked));
    } else if (type === 'color') {
      input = Object.assign(document.createElement('input'), { type: 'color', value: v });
      input.addEventListener('input', () => setSetting(path, input.value));
    } else {
      input = document.createElement('select');
      for (const [val, l] of rest[0]) input.append(new Option(l, val, false, val === v));
      input.addEventListener('change', () => setSetting(path, input.value));
    }
    row.append(name, input, out);
    const note = type === 'check' ? rest[0] : type === 'select' ? rest[1] : null;
    if (note) { const n = document.createElement('div'); n.className = 'note'; n.textContent = note; row.append(n); }
    body.append(row);
  }
  if (settingsTab === 'controls') {
    body.insertAdjacentHTML('beforeend', '<div class="setHead">KEY BINDINGS — click, then press a key (Esc cancels)</div>');
    for (const act of Object.keys(BIND_LABELS)) {
      const row = document.createElement('div');
      row.className = 'setRow';
      const name = document.createElement('span'); name.textContent = BIND_LABELS[act];
      const btn = document.createElement('button');
      btn.className = 'bindBtn' + (binding === act ? ' wait' : '');
      btn.textContent = binding === act ? 'Press a key…' : keyName(S.binds[act]);
      btn.addEventListener('click', () => { binding = act; renderSettings(); });
      row.append(name, btn, document.createElement('output'));
      body.append(row);
    }
  }
  applySettings();
}
// a key pressed while binding goes to the bind, never to the game (capture phase, stopped here)
window.addEventListener('keydown', (e) => {
  if (!binding) return;
  e.preventDefault(); e.stopImmediatePropagation();
  if (e.code !== 'Escape') {
    const other = actionOf(e.code);
    if (other && other !== binding) S.binds[other] = S.binds[binding]; // swap: no key does two things
    S.binds[binding] = e.code;
    saveSettings();
  }
  binding = null;
  renderSettings();
}, true);
function openSettings() {
  settingsOpen = true; binding = null;
  keys = {}; firing = false;
  $('settings').classList.remove('hidden');
  if (locked) document.exitPointerLock();
  renderSettings();
}
function closeSettings() {
  settingsOpen = false; binding = null;
  document.activeElement?.blur(); // a focused slider/checkbox would swallow the next Esc
  $('settings').classList.add('hidden');
}
document.querySelectorAll('.settingsBtn').forEach((b) => b.addEventListener('click', openSettings));
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => { settingsTab = b.dataset.tab; binding = null; renderSettings(); }));
$('setClose').addEventListener('click', closeSettings);
$('setReset').addEventListener('click', () => {
  if (settingsTab === 'controls') { Object.assign(S, { sens: 1, adsSens: 1, scopeSens: 1, invertY: false, crouchToggle: true, aimToggle: false }); S.binds = { ...DEFAULT_BINDS }; }
  if (settingsTab === 'crosshair') S.ch = { ...DEFAULTS.ch };
  if (settingsTab === 'video') Object.assign(S, { quality: DEFAULTS.quality, scale: 1, aa: true, fov: DEFAULTS.fov, showFps: false, showPing: false });
  if (settingsTab === 'audio') { S.vol = { ...DEFAULTS.vol }; S.hitSound = true; }
  saveSettings();
  renderSettings();
});
applySettings();

/* ------------------------------------------------------------------- menu */
// invite link: the server reports its public tunnel URL (npm run online) or its Wi-Fi address; ?room= adds the code
let inviteUrl = '', inviteOnline = false, inviteLan = [], roomCode = '', matchMode = 'ffa';
const roomLink = () => (inviteUrl || location.origin) + '/?room=' + roomCode;
function showInvite() {
  const note = roomLink() + (inviteOnline ? '' : ' (only friends on this home network — start with "npm run online" for friends anywhere)');
  document.querySelectorAll('.inviteText').forEach((el) => { el.textContent = note; });
  // a PC on two networks (cable and Wi-Fi): let the host pick the one their friends are on
  const many = !inviteOnline && inviteLan.length > 1;
  document.querySelectorAll('.inviteNet').forEach((sel) => {
    sel.classList.toggle('hidden', !many);
    if (!many) return;
    const opts = inviteLan.map((a) => `<option value="${escapeHtml(a.url)}">Friends on your ${escapeHtml(a.name)} network (${escapeHtml(a.ip)})</option>`).join('');
    if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; }
    sel.value = inviteUrl;
  });
  $('inviteUrl').textContent = inviteOnline ? roomLink() : 'room ' + roomCode;
}
// asked again whenever a room is shown, so the link picks up the online address once the tunnel is up
function refreshInvite() {
  fetch('/api/invite').then((r) => r.json()).then((d) => {
    inviteOnline = !!d.online;
    inviteLan = d.lan || [];
    if (inviteOnline || !inviteLan.some((a) => a.url === inviteUrl)) inviteUrl = d.url || location.origin; // keep the host's pick
    if (roomCode) showInvite();
  }).catch(() => { inviteUrl = location.origin; });
}
refreshInvite();
document.querySelectorAll('.inviteNet').forEach((sel) => sel.addEventListener('change', () => { inviteUrl = sel.value; showInvite(); }));
document.querySelectorAll('.inviteCopy').forEach((btn) => btn.addEventListener('click', async () => {
  const url = roomLink();
  try { await navigator.clipboard.writeText(url); btn.textContent = '✓ Link copied — paste it to your friends'; }
  catch { window.prompt('Copy this invite link:', url); } // clipboard API needs https/localhost
}));

/* ------------------------------------------------------------------ lobby */
let lobbyState = null;
function fillSelect(sel, items) { // items: [value, label]; rebuilt only when they change so an open dropdown survives
  const key = JSON.stringify(items);
  if (sel.dataset.key === key) return;
  sel.dataset.key = key;
  sel.innerHTML = items.map(([v, l]) => `<option value="${escapeHtml(v)}">${escapeHtml(l)}</option>`).join('');
}
// top-down picture of a map (walls + obstacles), drawn once per map
const mapPics = [];
function mapPicture(m, i) {
  if (mapPics[i]) return mapPics[i];
  const c = document.createElement('canvas');
  c.width = c.height = 120;
  const g = c.getContext('2d'), k = 120 / (m.half * 2);
  g.fillStyle = m.ground; g.fillRect(0, 0, 120, 120);
  for (const b of m.boxes) {
    g.fillStyle = b.h >= 4 ? '#2a2f36' : '#4a525c';
    g.fillRect((b.x - b.w / 2 + m.half) * k, (b.z - b.d / 2 + m.half) * k, Math.max(1, b.w * k), Math.max(1, b.d * k));
  }
  g.strokeStyle = '#1b1f24'; g.lineWidth = 3; g.strokeRect(0, 0, 120, 120);
  return (mapPics[i] = c.toDataURL());
}
const OPT_LABEL = {
  setMax: (v) => v + ' players', setTime: (v) => (v ? v + ' min' : 'No limit'),
  setMoney: (v) => '$' + v, setRespawn: (v) => v + ' s',
};
const SQUAD_WORD = { 1: 'Solo', 2: 'Duos', 4: 'Squads' };
function renderLobby(m) {
  lobbyState = m;
  const st = m.settings, isHost = m.host === m.you, tdm = st.mode === 'tdm';
  const me = m.players.find((p) => p.i === m.you);
  $('roomCode').textContent = m.code;
  showInvite(); refreshInvite();
  fillSelect($('setKtw'), m.ktws.map((k) => [k, k]));
  fillSelect($('setBots'), Array.from({ length: st.maxPlayers }, (_, i) => [i, i]));
  fillSelect($('setSkill'), m.skills.map((k) => [k, k[0].toUpperCase() + k.slice(1)]));
  const opts = { setMax: 'maxPlayers', setTime: 'time', setMoney: 'money', setRespawn: 'respawn' };
  for (const [id, key] of Object.entries(opts)) {
    // a default that isn't in the list (test env override) still shows
    const list = m.options[key].includes(st[key]) ? m.options[key] : [st[key], ...m.options[key]];
    fillSelect($(id), list.map((v) => [v, OPT_LABEL[id](v)]));
    $(id).value = st[key];
  }
  $('setMode').value = st.mode; $('setKtw').value = st.ktw;
  $('setBots').value = st.bots; $('setSkill').value = st.skill;
  if ($('setKtw').value !== String(st.ktw)) { fillSelect($('setKtw'), [[st.ktw, st.ktw], ...m.ktws.map((k) => [k, k])]); $('setKtw').value = st.ktw; }
  $('setFF').checked = st.ff; $('setPrivate').checked = st.private; $('setVote').checked = st.vote; $('setBrRespawn').checked = st.brRespawn;
  const squads = st.mode === 'br' && st.squad > 1;
  $('setFF').closest('label').classList.toggle('hidden', !tdm && !squads);
  $('setSquad').value = String(st.squad);
  $('setSquad').closest('label').classList.toggle('hidden', st.mode !== 'br');
  // squad picker: everyone picks a squad (or leaves it to the server)
  $('squadPick').classList.toggle('hidden', !squads);
  if (squads) {
    const n = Math.ceil(st.maxPlayers / st.squad);
    const btn = (i, label, members, full) => `<button class="squadBtn${me && (i === 'auto' ? me.squad === null : me.squad === i) ? ' on' : ''}" data-sq="${i}"${full && !(me && me.squad === i) ? ' disabled' : ''}>${label}<span class="dim">${members}</span></button>`;
    $('squadPick').innerHTML = '<div class="dim">Pick a squad to play with your friends:</div>' +
      btn('auto', 'Any squad', ' (the server picks)', false) +
      Array.from({ length: n }, (_, i) => { const ps = m.players.filter((p) => p.squad === i); return btn(i, 'Squad ' + (i + 1), ps.length ? ' · ' + ps.map((p) => escapeHtml(p.n)).join(', ') : ' · empty', ps.length >= st.squad); }).join('');
  }
  // battle royale has its own map and rules: hide what it doesn't use
  const br = st.mode === 'br';
  for (const id of ['setKtw', 'setTime', 'setMoney', 'setVote']) $(id).closest('label').classList.toggle('hidden', br);
  $('setBrRespawn').closest('label').classList.toggle('hidden', !br);
  $('mapCards').classList.toggle('hidden', br);
  $('brNote').classList.toggle('hidden', !br);
  document.querySelectorAll('#lobbySettings select, #lobbySettings input').forEach((s) => { s.disabled = !isHost; });
  $('hostNote').textContent = isHost ? '(you are host)' : '(host decides)';

  // map cards: vote (everyone) or pick (host only)
  const votes = m.maps.map((_, i) => m.players.filter((p) => p.vote === i).length);
  $('mapNote').textContent = br ? '' : st.vote ? '— click to vote; most votes wins, a tie keeps the highlighted map' : isHost ? '— click to choose' : '— the host chooses';
  $('mapCards').innerHTML = '';
  m.maps.forEach((mp, i) => {
    const card = document.createElement('button');
    card.className = 'mapCard' + (i === st.map ? ' picked' : '') + (me && me.vote === i && st.vote ? ' mine' : '');
    card.disabled = !st.vote && !isHost;
    const img = new Image(); img.src = mapPicture(mp, i); img.alt = mp.name + ' layout from above';
    const name = document.createElement('div'); name.textContent = mp.name + ' ';
    const size = document.createElement('span'); size.className = 'dim'; size.textContent = mp.half * 2 + ' × ' + mp.half * 2 + ' m';
    name.append(size);
    card.append(img, name);
    if (st.vote && votes[i]) { const v = document.createElement('span'); v.className = 'votes'; v.textContent = votes[i] + (votes[i] > 1 ? ' votes' : ' vote'); card.append(v); }
    card.addEventListener('click', () => send(st.vote ? { t: 'vote', map: i } : { t: 'settings', map: i }));
    $('mapCards').append(card);
  });

  $('lobbyPlayers').innerHTML = m.players.map((p) =>
    `<li><span class="${p.ready ? 'ok' : 'wait'}">${p.ready ? '✔' : '…'}</span> ` +
    `<span class="${tdm ? 'team' + p.side : ''}">${escapeHtml(p.n)}</span>` +
    `${p.i === m.host ? ' ★' : ''}${p.i === m.you ? ' <span class="dim">(you)</span>' : ''}` +
    `${tdm ? ` <span class="dim">· ${p.side ? 'BLUE' : 'RED'}</span>` : ''}${squads && p.squad !== null ? ` <span class="dim">· squad ${p.squad + 1}</span>` : ''}</li>`
  ).join('');
  $('sideBtn').classList.toggle('hidden', !tdm);
  $('sideBtn').textContent = '⇄ Switch to ' + (me && me.side ? 'RED' : 'BLUE');
  $('readyBtn').textContent = me && me.ready ? '✔ READY — click to cancel' : 'READY';
  $('startBtn').classList.toggle('hidden', !isHost);
}
const sendSettings = () => send({
  t: 'settings', mode: $('setMode').value,
  ktw: Number($('setKtw').value), bots: Number($('setBots').value), skill: $('setSkill').value,
  maxPlayers: Number($('setMax').value), time: Number($('setTime').value), money: Number($('setMoney').value),
  respawn: Number($('setRespawn').value), ff: $('setFF').checked, private: $('setPrivate').checked, vote: $('setVote').checked,
  brRespawn: $('setBrRespawn').checked, squad: Number($('setSquad').value),
});
document.querySelectorAll('#lobbySettings select, #lobbySettings input').forEach((s) => s.addEventListener('change', sendSettings));

/* ------------------------------------------------------------ room browser */
// public rooms on this server, refreshed every 3 s while the main menu is on screen
async function refreshRooms() {
  if (ui.menu.classList.contains('hidden')) return;
  let list;
  try { list = await (await fetch('/api/rooms', { cache: 'no-store' })).json(); } catch { return; }
  const box = $('roomList');
  box.innerHTML = '';
  if (!list.length) { box.textContent = 'No open rooms yet — create one!'; return; }
  for (const r of list) {
    const row = document.createElement('div'); row.className = 'roomRow';
    const info = document.createElement('span');
    info.textContent = `${r.host}'s room · ${r.map} · ${{ tdm: 'Teams', br: 'Battle royale' }[r.mode] || 'FFA'} · ${r.players}/${r.max}${r.phase === 'playing' ? ' · in match' : ''}`;
    const btn = document.createElement('button');
    btn.textContent = r.players >= r.max ? 'Full' : 'Join';
    btn.disabled = r.players >= r.max;
    btn.addEventListener('click', () => { ui.codeInput.value = r.code; ui.join.click(); });
    row.append(info, btn);
    box.append(row);
  }
}
setInterval(refreshRooms, 3000);
refreshRooms();

$('readyBtn').addEventListener('click', () => {
  const me = lobbyState && lobbyState.players.find((p) => p.i === lobbyState.you);
  send({ t: 'ready', on: !(me && me.ready) });
});
$('startBtn').addEventListener('click', () => send({ t: 'start' }));
$('sideBtn').addEventListener('click', () => {
  const me = lobbyState && lobbyState.players.find((p) => p.i === lobbyState.you);
  send({ t: 'side', side: me && me.side ? 0 : 1 });
});
$('squadPick').addEventListener('click', (e) => {
  const b = e.target.closest('.squadBtn');
  if (b) send({ t: 'squad', squad: b.dataset.sq === 'auto' ? null : Number(b.dataset.sq) });
});
$('leaveBtn').addEventListener('click', () => { leaving = true; ws?.close(); });

/* ------------------------------------------------------------------- chat */
// same log in the lobby and in game; Enter opens it in game
let chatOpen = false;
function addChat(m) {
  for (const log of [$('chatLog'), $('lobbyChatLog')]) {
    const div = document.createElement('div');
    if (!m.n) { div.className = 'sys'; div.textContent = m.text; }
    else {
      const who = document.createElement('b');
      who.textContent = m.n + ': ';
      if (m.tm != null) who.className = 'team' + m.tm;
      div.append(who, document.createTextNode(m.text));
    }
    log.append(div);
    while (log.children.length > 40) log.firstChild.remove();
    log.scrollTop = log.scrollHeight;
  }
}
function openChat() {
  chatOpen = true; keys = {}; firing = false; aiming = false;
  ui.chat.classList.add('open');
  ui.chatInput.classList.remove('hidden');
  ui.chatInput.focus();
}
function closeChat() {
  chatOpen = false;
  ui.chat.classList.remove('open');
  ui.chatInput.classList.add('hidden');
  ui.chatInput.value = '';
  ui.chatInput.blur();
}
function chatKeys(input, after) {
  input.addEventListener('keydown', (e) => {
    if (e.code === 'Enter' || e.code === 'NumpadEnter') {
      const text = input.value.trim();
      if (text) send({ t: 'chat', text });
      input.value = '';
      after();
    } else if (e.code === 'Escape') after();
  });
}
chatKeys(ui.chatInput, closeChat);
chatKeys($('lobbyChatInput'), () => {});

/* ------------------------------------------------------------------- menu */
ui.nameInput.value = localStorage.getItem('arenaFpsName') || '';
ui.codeInput.value = (new URLSearchParams(location.search).get('room') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
if (ui.codeInput.value) ui.join.classList.add('primary'); // came from an invite link
async function enterRoom(first) {
  if (ws) return;
  ui.menuStatus.textContent = 'Loading…';
  await soldierReady; // players look right from the first frame
  const name = ui.nameInput.value.trim() || 'Player';
  localStorage.setItem('arenaFpsName', name);
  ui.menuStatus.textContent = 'Connecting…';
  try { connect(name, first); }
  catch (err) { ui.menuStatus.textContent = 'Could not connect: ' + err.message; }
}
ui.create.addEventListener('click', () => enterRoom({ t: 'create' }));
ui.join.addEventListener('click', () => {
  const room = ui.codeInput.value.trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(room)) { ui.menuStatus.textContent = 'Enter the 4-letter room code'; return; }
  enterRoom({ t: 'join', room });
});
ui.codeInput.addEventListener('keydown', (e) => { if (e.code === 'Enter') ui.join.click(); });

// start drawing once every part of the file has loaded
requestAnimationFrame(frame);
