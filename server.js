/* ============================================================================
 * ARENA FPS — game server
 * Serves the static client (public/) + three.js (node_modules) over HTTP,
 * and runs the multiplayer game over WebSocket (ws).
 *
 * Model: clients own their movement (validated/clamped here), the server owns
 * hit detection, damage, kills, respawns and bots. 20 Hz snapshots.
 * ==========================================================================*/
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { generateBrMap } = require('./br-map');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const THREE_BUILD = path.join(__dirname, 'node_modules', 'three', 'build');
const THREE_ADDONS = path.join(__dirname, 'node_modules', 'three', 'examples', 'jsm');

/* ---------------------------------------------------------------- constants */
const TICK_MS = 50;               // snapshot rate (20 Hz)
const CEIL = 20;                  // rays stop at this height
const P_RADIUS = 0.5;             // player capsule radius (XZ)
const EYE = 1.6;                  // eye height above feet
const MOVE_SPEED = 7.5;           // units/s (used for validation + bots)
const START_HP = 100;
const KILLS_TO_WIN = Number(process.env.KILLS_TO_WIN) || 15; // default for new rooms; env override is for quick testing
const KTW_OPTIONS = [5, 10, 15, 20, 30, 50];
const MAX_PLAYERS = 16;           // per room, bots included (hard cap; hosts can pick lower)
// host-pickable match options (lobby). Anything a client sends must be in these lists.
const OPTIONS = {
  maxPlayers: [2, 4, 6, 8, 10, 12, 16],
  time: [0, 5, 10, 15, 20],          // minutes; 0 = no time limit
  money: [800, 1600, 3000, 5000, 9000],
  respawn: [1, 3, 5, 10],            // seconds
  squad: [1, 2, 4],                  // battle royale: solo, duos, squads
};
const TIME_UNIT_MS = Number(process.env.TIME_UNIT_MS) || 60000; // env override is for quick testing
// a fresh spawn can't be hurt for this long, or until it fires (env override: tests set 0)
const SPAWN_PROTECT_MS = process.env.SPAWN_PROTECT_MS !== undefined ? Number(process.env.SPAWN_PROTECT_MS) : 3000;
// anti-cheat
const AIM_TOLERANCE = 0.7;   // rad between a shot and the last reported view; covers turning between 20 Hz state updates
const RELOAD_SLACK_MS = 200; // the server starts its reload timer a network trip after the client did
const MAX_MSGS_PER_SEC = 200;
const TEAM_COLORS = [0xff5a5a, 0x5ab6ff]; // team deathmatch: red, blue

const COLORS = [0xff5a5a, 0x5ab6ff, 0xffd25a, 0x7dff8a, 0xd28aff, 0x5affd2, 0xff8a5a, 0xffffff, 0x8a9bff, 0xff5ad2];
const BOT_NAMES = ['REX', 'IVY', 'MAV', 'NOVA', 'JINX', 'KOBALT', 'ONYX', 'PIKA'];

/* ----------------------------------------------------------------- weapons */
// Sent to clients in the welcome message.
//  body/head   damage to chest / head (stomach ×1.25, legs ×0.75 — see ZONE_MULT)
//  fireMs      time between shots        mag/reserve  rounds in a magazine / spare rounds
//  spread      random aim cone (rad)     recoil       [upward kick, sideways wobble] per shot (client spray pattern)
//  zoom        aim-down-sights zoom      range        [full damage until, min damage from, min multiplier]
//  armorPen    share of damage that still reaches hp through armor
//  pen         thickest wall (m) a bullet can go through; penMult = damage kept per wall
//  pellets     shotgun: rays per shot
const WEAPONS = {
  pistol:  { name: 'Pistol',        price: 0,    body: 20, head: 50,  fireMs: 200,  mag: 12,  reserve: 48,  reloadMs: 1200, spread: 0.010, auto: false, recoil: [0.022, 0.008], zoom: 1.25, range: [15, 45, 0.6],  armorPen: 0.5,  pen: 0 },
  deagle:  { name: 'Heavy Pistol',  price: 700,  body: 45, head: 120, fireMs: 420,  mag: 7,   reserve: 35,  reloadMs: 1800, spread: 0.012, auto: false, recoil: [0.06, 0.015],  zoom: 1.35, range: [25, 60, 0.75], armorPen: 0.9,  pen: 1.0, penMult: 0.5 },
  smg:     { name: 'SMG',           price: 600,  body: 15, head: 34,  fireMs: 70,   mag: 32,  reserve: 96,  reloadMs: 1500, spread: 0.022, auto: true,  recoil: [0.007, 0.009], zoom: 1.3,  range: [10, 35, 0.55], armorPen: 0.55, pen: 0 },
  shotgun: { name: 'Shotgun',       price: 900,  body: 13, head: 26,  fireMs: 850,  mag: 7,   reserve: 28,  reloadMs: 2400, spread: 0.065, auto: false, recoil: [0.05, 0.01],   zoom: 1.15, range: [5, 18, 0.15],  armorPen: 0.6,  pen: 0, pellets: 8 },
  rifle:   { name: 'Assault Rifle', price: 1000, body: 24, head: 60,  fireMs: 105,  mag: 30,  reserve: 90,  reloadMs: 1800, spread: 0.012, auto: true,  recoil: [0.013, 0.005], zoom: 1.6,  range: [30, 80, 0.8],  armorPen: 0.75, pen: 1.2, penMult: 0.55 },
  lmg:     { name: 'LMG',           price: 1800, body: 26, head: 55,  fireMs: 90,   mag: 100, reserve: 200, reloadMs: 4200, spread: 0.020, auto: true,  recoil: [0.011, 0.009], zoom: 1.4,  range: [25, 70, 0.75], armorPen: 0.8,  pen: 1.4, penMult: 0.6 },
  sniper:  { name: 'Sniper',        price: 1500, body: 90, head: 200, fireMs: 1250, mag: 5,   reserve: 20,  reloadMs: 2600, spread: 0.060, auto: false, recoil: [0.07, 0.012],  zoom: 4.5,  range: [0, 0, 1],      armorPen: 0.95, pen: 2.6, penMult: 0.7, scope: true },
};
// equipment in the buy menu (not guns)
const GEAR = {
  kevlar: { name: 'Kevlar Vest',     price: 400 },
  helmet: { name: 'Kevlar + Helmet', price: 650 },
  ammo:   { name: 'Ammo refill',     price: 100 },
};
// battle royale attachments: one per part per gun. grip = recoil multiplier (client), zoom = aim zoom, mag = magazine size multiplier
const ATTACH = {
  grip:   { name: 'Vertical grip', part: 'grip', recoil: 0.6 },
  scope2: { name: '2x scope',      part: 'scope', zoom: 2 },
  scope4: { name: '4x scope',      part: 'scope', zoom: 4 },
  extmag: { name: 'Extended mag',  part: 'mag', mag: 1.5 },
};
// what lies on the ground in battle royale, and how often (weights)
const LOOT_WEIGHTS = {
  smg: 10, shotgun: 8, rifle: 9, lmg: 3, sniper: 3, deagle: 6,
  ammo: 14, kevlar: 7, helmet: 6, medkit: 9, drink: 10, pills: 6, frag: 6, smoke: 5, grip: 6, scope2: 6, scope4: 3, extmag: 5,
};
const PICKUP_RANGE = 2.6; // m from the player's feet
const BAG_SLOTS = 8;      // spare attachments you can carry
// healing: a med kit heals at once; drinks and painkillers fill the boost bar, which heals BOOST_RATE hp a second as it drains
const HEALS = {
  medkit: { name: 'Med kit',      icon: '✚', max: 5, hp: 50 },
  drink:  { name: 'Energy drink', icon: '⚡', max: 5, boost: 40 },
  pills:  { name: 'Painkillers',  icon: '💊', max: 3, boost: 60 },
};
const BOOST_RATE = 2;
// cars (battle royale): open-top buggies. Driver steers; passengers ride along and can shoot.
// shortcut: cars aren't solid to players or bullets (only to the map), fine for open-tops; add car boxes to traceBullet/collide for closed cars
// seated players use the crouch hitboxes lifted by seatY, so head and chest stand clear of the car; seatOff = seat x, z in the car (front is -z)
const CAR = { max: 24, r: 1.3, seats: 4, enter: 3.2, runOver: 7, runOverMult: 5, seatY: 0.6,
  seatOff: [[-0.45, -0.2], [0.45, -0.2], [-0.45, 0.9], [0.45, 0.9]] };
// where a seat is in the world: hitboxes sit exactly where other players see the rider
function seatAt(car, seat) {
  const [lx, lz] = CAR.seatOff[seat], c = Math.cos(car.yaw), s = Math.sin(car.yaw);
  return [car.x + lx * c + lz * s, car.z - lx * s + lz * c];
}
const noHeals = () => ({ medkit: 0, drink: 0, pills: 0 });
// throwables: thrown in an arc, bounce off walls and the ground, go off after the fuse
//   frag: damage falls off to 0 at radius, walls in between block it; smoke: a cloud that blocks sight for `lasts` ms
const THROWS = {
  frag:  { name: 'Grenade', icon: '💣', max: 3, fuse: 2600, dmg: 120, radius: 7 },
  smoke: { name: 'Smoke',   icon: '☁', max: 3, fuse: 1800, radius: 6, lasts: 16000 },
};
const THROW_SPEED = 17, THROW_GRAVITY = 18;
const START_THROWS = Number(process.env.START_THROWS) || 0; // env override is for quick testing: each player spawns with this many of each
const noThrows = () => ({ frag: START_THROWS, smoke: START_THROWS });
const ZONE_MULT = { chest: 1, stomach: 1.25, legs: 0.75 }; // head uses the weapon's own head damage
const MAX_PEN_WALLS = 2;

// eye height and hit zones per stance: [part, height, radius, forward offset]. Prone zones lie along the facing.
// Client mirrors eye height and poses the model to match.
const STANCES = {
  stand:  { eye: 1.6,  zones: [['head', 1.55, 0.3, 0], ['chest', 1.15, 0.34, 0], ['stomach', 0.8, 0.32, 0], ['legs', 0.38, 0.3, 0]] },
  crouch: { eye: 1.05, zones: [['head', 1.0, 0.3, 0], ['chest', 0.75, 0.32, 0], ['stomach', 0.52, 0.3, 0], ['legs', 0.25, 0.3, 0]] },
  prone:  { eye: 0.45, zones: [['head', 0.32, 0.3, 0.75], ['chest', 0.32, 0.38, 0.2], ['stomach', 0.32, 0.35, -0.2], ['legs', 0.3, 0.3, -0.6]] },
};
const LEAN_OFFSET = 0.45; // how far Q/E lean moves the head sideways (m)
const REGEN_DELAY_MS = 10000;     // no damage for this long → start healing
const REGEN_EVERY_MS = 2000;      // +REGEN_HP each interval, up to START_HP
const REGEN_HP = 10;
const START_MONEY = Number(process.env.START_MONEY) || 800; // env override is for quick testing
const KILL_REWARD = 300;
const HEAD_BONUS = 100;
const MAX_MONEY = 9000;

/* -------------------------------------------------------------------- maps */
// Obstacles: x/z center, w/d footprint, h height, c color. Crates are c = CRATE (client textures them).
// Maps rotate each match. Spawns are checked against the boxes at startup.
const CRATE = 0xa4713d, COVER = 0x7d8a99, PILLAR = 0x6e7b8a;
const crate = (x, z, s = 2.4) => ({ x, z, w: s, d: s, h: s, c: CRATE });
const MAPS = [
  {
    name: 'Arena', half: 30, wallH: 6,
    theme: { ground: ['#76836a', '#6c7961'], wall: 0x7a8592, skyTop: 0x3f7fc4, haze: 0xb9cde0 },
    spawns: [[24, 0], [-24, 0], [0, 24], [0, -24], [24, 24], [-24, 24], [24, -24], [-24, -24]],
    boxes: [
      { x: 0, z: 0, w: 6, d: 6, h: 3.2, c: 0x8a5a44 },   // central structure
      { x: 0, z: 0, w: 2, d: 2, h: 6, c: 0x6e4636 },
      { x: -18, z: -18, w: 10, d: 2, h: 3, c: COVER },   // corner Ls
      { x: -18, z: -14, w: 2, d: 6, h: 3, c: COVER },
      { x: 18, z: 18, w: 10, d: 2, h: 3, c: COVER },
      { x: 18, z: 14, w: 2, d: 6, h: 3, c: COVER },
      { x: 18, z: -18, w: 2, d: 10, h: 3, c: COVER },
      { x: 14, z: -18, w: 6, d: 2, h: 3, c: COVER },
      { x: -18, z: 18, w: 2, d: 10, h: 3, c: COVER },
      { x: -14, z: 18, w: 6, d: 2, h: 3, c: COVER },
      { x: 14, z: 0, w: 1, d: 8, h: 3, c: COVER },       // mid walls
      { x: -14, z: 0, w: 1, d: 8, h: 3, c: COVER },
      { x: 0, z: 12, w: 8, d: 1, h: 3, c: COVER },
      { x: 0, z: -12, w: 8, d: 1, h: 3, c: COVER },
      crate(-10, 4), crate(10, -4), crate(8, 12), crate(-8, -12),
      { x: -22, z: 0, w: 2, d: 2, h: 5, c: PILLAR },
      { x: 22, z: 0, w: 2, d: 2, h: 5, c: PILLAR },
      { x: 0, z: -22, w: 2, d: 2, h: 5, c: PILLAR },
      { x: 0, z: 22, w: 2, d: 2, h: 5, c: PILLAR },
    ],
  },
  {
    name: 'Warehouse', half: 24, wallH: 8,
    theme: { ground: ['#6b6660', '#625d57'], wall: 0x6d665e, skyTop: 0x2d3c55, haze: 0x8d8f9a },
    spawns: [[21, 21], [-21, -21], [21, -21], [-21, 21], [21, 0], [-21, 0], [0, 21], [0, -21]],
    boxes: [
      { x: -12, z: -4, w: 2, d: 14, h: 4.5, c: 0x5d6670 }, // shelving rows
      { x: 12, z: 4, w: 2, d: 14, h: 4.5, c: 0x5d6670 },
      { x: -4, z: 12, w: 14, d: 2, h: 4.5, c: 0x5d6670 },
      { x: 4, z: -12, w: 14, d: 2, h: 4.5, c: 0x5d6670 },
      crate(0, 0, 3), crate(-5, -5), crate(5, 5), crate(-18, 10), crate(18, -10),
      crate(-6, 18), crate(6, -18), crate(17, 17, 3), crate(-17, -17, 3),
      { x: 8, z: 0, w: 1.5, d: 1.5, h: 8, c: PILLAR },
      { x: -8, z: 0, w: 1.5, d: 1.5, h: 8, c: PILLAR },
      { x: 0, z: 8, w: 1.5, d: 1.5, h: 8, c: PILLAR },
      { x: 0, z: -8, w: 1.5, d: 1.5, h: 8, c: PILLAR },
    ],
  },
  {
    name: 'Long Yard', half: 40, wallH: 6,
    theme: { ground: ['#a39a7a', '#968e70'], wall: 0x9a8f7a, skyTop: 0x4a8fd6, haze: 0xd8d2bf },
    spawns: [[37, 37], [-37, -37], [37, -37], [-37, 37], [38, 0], [-38, 0], [0, 37], [0, -37]],
    boxes: [
      { x: 0, z: -12, w: 40, d: 1.2, h: 4, c: COVER },   // long lane walls
      { x: 0, z: 12, w: 40, d: 1.2, h: 4, c: COVER },
      { x: -10, z: 0, w: 2, d: 6, h: 2.2, c: COVER },
      { x: 10, z: 0, w: 2, d: 6, h: 2.2, c: COVER },
      { x: -26, z: 0, w: 1, d: 10, h: 3, c: COVER },     // sniper nests
      { x: 26, z: 0, w: 1, d: 10, h: 3, c: COVER },
      { x: 0, z: -26, w: 6, d: 2, h: 2.5, c: COVER },
      { x: 0, z: 26, w: 6, d: 2, h: 2.5, c: COVER },
      { x: -34, z: 0, w: 3, d: 3, h: 6, c: PILLAR },
      { x: 34, z: 0, w: 3, d: 3, h: 6, c: PILLAR },
      crate(0, 0, 3), crate(-28, -24), crate(28, 24), crate(-28, 24), crate(28, -24),
    ],
  },
];
// battle royale: its own big map, used only in that mode (not in the MAPS rotation or vote)
const BR_MAP = generateBrMap();
// zone phases: [wait s, shrink s, radius after, damage per second while in this phase]
const ZONE_PHASES = [[60, 60, 140, 1], [45, 45, 90, 2], [40, 40, 55, 3], [35, 35, 30, 5], [30, 30, 12, 8], [25, 25, 0, 10]];
const ZONE_SEC = TIME_UNIT_MS / 60; // ms per zone second (tests speed this up with TIME_UNIT_MS)
const isBr = (room) => room.settings.mode === 'br';
const RESPAWN_LAST_PHASE = 3; // battle royale respawns (if on) stop when this zone shrink starts (the 4th)
// still before the respawn cutoff?
const brRespawnOpen = (room, t = now()) => room.settings.brRespawn && !!room.zone &&
  (room.zone.phase < RESPAWN_LAST_PHASE || (room.zone.phase === RESPAWN_LAST_PHASE && t < room.zone.waitUntil));

const mapPayload = (room) => ({
  mapName: room.map.name, boxes: room.map.boxes, theme: room.map.theme, roofs: room.map.roofs || [], br: !!room.map.br,
  arena: { half: room.map.half, wallH: room.map.wallH, ceil: CEIL },
});

/* ------------------------------------------------------------------- rooms */
// Each room is its own lobby + match. Everything game-related lives on the room; a player knows its room.
const rooms = new Map(); // code -> room
let nextId = 1;

function makeRoom() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do { code = Array.from({ length: 4 }, () => A[Math.floor(Math.random() * A.length)]).join(''); } while (rooms.has(code));
  const room = {
    code, players: new Map(), hostId: null, phase: 'lobby',
    settings: { map: 0, mode: 'ffa', skill: 'normal', ktw: KILLS_TO_WIN, bots: 3,
      maxPlayers: 12, time: 0, money: START_MONEY, respawn: 3, ff: false, private: false, vote: true, brRespawn: true, squad: 1 },
    map: MAPS[0], matchEnded: false, teamKills: [0, 0], nextColor: 0, endTimer: null, endsAt: 0,
  };
  rooms.set(code, room);
  return room;
}
const humansOf = (room) => [...room.players.values()].filter((p) => !p.isBot);
// friendly fire is off in team mode: teammates are not targets (bullets pass through them)
const foes = (a, b) => a !== b && (a.team === null || a.team !== b.team);
const smallerTeam = (room) => {
  const n = [0, 0];
  for (const p of room.players.values()) n[p.side]++;
  return n[0] <= n[1] ? 0 : 1;
};

const now = () => Date.now();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

function lerpAngle(a, b, t) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}
const angleDiff = (a, b) => {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
};

/* ------------------------------------------------------------- collision  */
/* Circle (player) vs axis-aligned boxes in XZ. Mirrored in public/client.js */
function collide(x, z, r, m) {
  for (const b of m.boxes) {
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
      // center inside the box: push out through the nearest face
      const dl = x - minX, dr = maxX - x, dn = z - minZ, df = maxZ - z;
      const mn = Math.min(dl, dr, dn, df);
      if (mn === dl) x = minX - r;
      else if (mn === dr) x = maxX + r;
      else if (mn === dn) z = minZ - r;
      else z = maxZ + r;
    }
  }
  return [clamp(x, -m.half + r, m.half - r), clamp(z, -m.half + r, m.half - r)];
}

/* 2D ray vs arena + boxes; returns distance to first hit (or maxD) */
function rayBoxes2D(map, ox, oz, dx, dz, maxD) {
  let best = maxD;
  if (dx > 1e-9) best = Math.min(best, (map.half - ox) / dx);
  else if (dx < -1e-9) best = Math.min(best, (-map.half - ox) / dx);
  if (dz > 1e-9) best = Math.min(best, (map.half - oz) / dz);
  else if (dz < -1e-9) best = Math.min(best, (-map.half - oz) / dz);
  for (const b of map.boxes) {
    const t = rayAABB2D(ox, oz, dx, dz, b.x - b.w / 2, b.x + b.w / 2, b.z - b.d / 2, b.z + b.d / 2);
    if (t !== null && t < best) best = t;
  }
  return Math.max(0, best);
}

function rayAABB2D(ox, oz, dx, dz, minX, maxX, minZ, maxZ) {
  let tmin = 0, tmax = Infinity;
  if (Math.abs(dx) < 1e-9) { if (ox < minX || ox > maxX) return null; }
  else {
    let t1 = (minX - ox) / dx, t2 = (maxX - ox) / dx;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
  }
  if (Math.abs(dz) < 1e-9) { if (oz < minZ || oz > maxZ) return null; }
  else {
    let t1 = (minZ - oz) / dz, t2 = (maxZ - oz) / dz;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
  }
  if (tmax < tmin || tmax < 0) return null;
  return tmin >= 0 ? tmin : null;
}

/* 3D ray vs sphere; returns hit distance or null */
function raySphere(ox, oy, oz, dx, dy, dz, cx, cy, cz, r) {
  const lx = cx - ox, ly = cy - oy, lz = cz - oz;
  const tca = lx * dx + ly * dy + lz * dz;
  if (tca < 0) return null;
  const d2 = lx * lx + ly * ly + lz * lz - tca * tca;
  if (d2 > r * r) return null;
  const t = tca - Math.sqrt(r * r - d2);
  return t >= 0 ? t : 0;
}

/* ---------------------------------------------------------------- players */
function makePlayer(room, name, color, ws, isBot) {
  return {
    id: (isBot ? 'b' : 'p') + (nextId++),
    name, color, ws, isBot, room,
    team: null, side: 0, squad: null, ready: false, vote: null, // vote = map index this player voted for // side = team picked in the lobby; team = side in team mode, else null
    lastChatAt: 0,
    x: 0, y: 0, z: 0, yaw: 0, pitch: 0,
    hp: START_HP, alive: true,
    kills: 0, deaths: 0,
    lastShot: 0, lastStateAt: 0, respawnAt: 0, spawnedAt: 0, protectedUntil: 0,
    ammo: [0, 0], reserve: [0, 0], reloadUntil: 0, // server-side magazine + spare rounds per slot
    att: [{}, {}], bag: [], heals: noHeals(), throws: noThrows(), lastThrowAt: 0, boost: 0, helmetHp: 0, lastHealAt: 0, car: null, seat: -1, downed: false, downedBy: null, reviveBy: null, reviveUntil: 0, // battle royale: attachments per gun slot, spare attachments, heal items, boost, helmet points
    money: START_MONEY, slots: ['pistol', null], cur: 0, // two weapon slots; cur = held slot
    armor: 0, helmet: false, ammoRefills: 0,
    stance: 'stand', lean: 0, lastHurtAt: 0, nextRegenAt: 0,
    ai: isBot ? { target: null, nextThink: 0, wpX: 0, wpZ: 0, wpUntil: 0, strafe: 1, strafeUntil: 0, nextShot: 0,
      errYaw: 0, errPitch: 0, ammo: 0, reloadUntil: 0, burst: 0, retreat: false, seenAt: 0 } : null,
  };
}

function spawnPointFor(self) {
  const { map, players, zone } = self.room;
  let spawns = map.spawns;
  if (zone && zone.r < 280) { // battle royale respawn: only inside the safe zone
    spawns = spawns.filter(([x, z]) => Math.hypot(x - zone.x, z - zone.z) < zone.r - 3);
    if (!spawns.length) { // no spawn point left in a small circle: anywhere clear in it
      const a = Math.random() * Math.PI * 2, d = Math.random() * zone.r * 0.6;
      return collide(zone.x + Math.cos(a) * d, zone.z + Math.sin(a) * d, P_RADIUS, map);
    }
  }
  let best = spawns[0], bestScore = -1;
  for (const [sx, sz] of spawns) {
    let score = Infinity;
    for (const p of players.values()) {
      if (!foes(self, p) || !p.alive) continue; // spawn away from enemies
      score = Math.min(score, Math.hypot(p.x - sx, p.z - sz));
    }
    if (score === Infinity) score = Math.random() * 10; // empty arena: randomize
    if (score > bestScore) { bestScore = score; best = [sx, sz]; }
  }
  return best;
}

function respawn(pl) {
  const mate = squadMates(pl).find((q) => q.alive);
  let [x, z] = spawnPointFor(pl);
  if (mate) { // squads land together: a few metres from a squadmate who's up
    const a = Math.random() * Math.PI * 2;
    [x, z] = collide(mate.x + Math.cos(a) * 2.5, mate.z + Math.sin(a) * 2.5, P_RADIUS, pl.room.map);
  }
  pl.x = x; pl.y = 0; pl.z = z;
  pl.yaw = Math.atan2(x, z); // face the center (forward = -sin, -cos)
  pl.pitch = 0;
  pl.hp = START_HP;
  pl.alive = true;
  pl.respawnAt = 0;
  pl.spawnedAt = now();
  pl.stance = 'stand'; pl.lean = 0;
  pl.downed = false; pl.downedBy = null; pl.reviveBy = null;
  // bought guns and armor are lost on death
  pl.slots = ['pistol', null];
  pl.cur = 0;
  leaveCar(pl, false);
  pl.armor = 0; pl.helmet = false; pl.helmetHp = 0;
  pl.att = [{}, {}]; pl.bag = []; pl.heals = noHeals(); pl.throws = noThrows(); pl.boost = 0;
  pl.protectedUntil = now() + SPAWN_PROTECT_MS;
  if (pl.isBot && isBr(pl.room)) pl.slots = [BR_BOT_GUNS[Math.floor(Math.random() * BR_BOT_GUNS.length)], 'pistol'];
  else if (pl.isBot) botBuy(pl);
  fillAmmo(pl);
  if (pl.isBot) pl.ai.ammo = weaponOf(pl).mag;
  broadcast(pl.room, { t: 'respawn', id: pl.id, x: r2(x), y: 0, z: r2(z), hp: START_HP });
  sendInv(pl);
}

const weaponOf = (pl) => WEAPONS[pl.slots[pl.cur]] || WEAPONS.pistol;
const BR_BOT_GUNS = ['smg', 'shotgun', 'rifle', 'rifle', 'deagle'];

// magazine size for a slot, with an extended mag attached
const magOf = (pl, i) => { const w = WEAPONS[pl.slots[i]]; return w ? Math.round(w.mag * (pl.att[i].mag ? ATTACH.extmag.mag : 1)) : 0; };

// ammo: full magazine + spare rounds for a slot (or every slot)
function fillAmmo(pl, only = null) {
  for (let i = 0; i < 2; i++) {
    if (only !== null && i !== only) continue;
    const w = WEAPONS[pl.slots[i]];
    pl.ammo[i] = magOf(pl, i);
    pl.reserve[i] = w ? w.reserve : 0;
  }
  pl.reloadUntil = 0;
}
// a reload started with the 'reload' message completes here, once its time is up
function settleReload(pl) {
  if (!pl.reloadUntil || now() < pl.reloadUntil) return;
  const w = weaponOf(pl), i = pl.cur;
  const take = Math.min(magOf(pl, i) - pl.ammo[i], pl.reserve[i]);
  pl.ammo[i] += take; pl.reserve[i] -= take;
  pl.reloadUntil = 0;
}
function handleReload(pl) {
  if (!pl || !pl.alive) return;
  settleReload(pl);
  const w = weaponOf(pl), i = pl.cur;
  if (pl.reloadUntil || pl.ammo[i] >= magOf(pl, i) || pl.reserve[i] <= 0) return;
  pl.reloadUntil = now() + Math.max(0, w.reloadMs - RELOAD_SLACK_MS);
}
// the server's count wins: a rejected shot tells the client what it really has
const sendAmmo = (pl) => pl.ws && send(pl.ws, { t: 'ammo', slot: pl.cur, mag: pl.ammo[pl.cur], reserve: pl.reserve[pl.cur] });
function sendInv(pl) {
  if (pl.ws) send(pl.ws, { t: 'inv', money: pl.money, slots: pl.slots, cur: pl.cur, armor: Math.round(pl.armor), helmet: pl.helmet, refills: pl.ammoRefills,
    att: pl.att, bag: pl.bag, heals: pl.heals, throws: pl.throws, boost: Math.round(pl.boost), helm: Math.round(pl.helmetHp), ammo: pl.ammo, reserve: pl.reserve });
}

/* ------------------------------------------------------------------- loot */
let nextLootId = 1;
function pickLoot() {
  const total = Object.values(LOOT_WEIGHTS).reduce((a, b) => a + b, 0);
  let n = Math.random() * total;
  for (const [k, w] of Object.entries(LOOT_WEIGHTS)) if ((n -= w) < 0) return k;
  return 'ammo';
}
function addLoot(room, k, x, z) {
  const [cx, cz] = collide(x, z, 0.4, room.map); // never inside a wall or rock
  const item = { id: nextLootId++, k, x: r2(cx), z: r2(cz) };
  room.loot.set(item.id, item);
  return item;
}
// env override is for tests only: one of every item in a ring next to every spawn point, so checks don't need long walks
const TEST_NEAR_SPAWN = process.env.TEST_NEAR_SPAWN === '1';
function spawnLoot(room) {
  room.loot = new Map();
  for (const [x, z] of room.map.lootSpots) {
    addLoot(room, pickLoot(), x, z);
    if (Math.random() < 0.35) addLoot(room, 'ammo', x + 0.8, z + 0.5); // guns are better with spare rounds nearby
  }
  if (TEST_NEAR_SPAWN) for (const [x, z] of room.map.spawns) {
    Object.keys(LOOT_WEIGHTS).forEach((k, i, all) => { const a = i / all.length * Math.PI * 2; addLoot(room, k, x + Math.cos(a) * 3, z + Math.sin(a) * 3); });
  }
}
// drop items at a player's feet and tell everyone
function dropAt(pl, kinds) {
  const items = kinds.map((k) => { const a = Math.random() * Math.PI * 2; return addLoot(pl.room, k, pl.x + Math.cos(a) * 0.9, pl.z + Math.sin(a) * 0.9); });
  if (items.length) broadcast(pl.room, { t: 'lootAdd', items });
}
// a gun leaving a slot: its attachments go to the bag (or the ground if the bag is full)
function stripGun(pl, i) {
  const spill = [];
  for (const k of Object.values(pl.att[i])) (pl.bag.length < BAG_SLOTS ? pl.bag : spill).push(k);
  pl.att[i] = {};
  return spill;
}
// battle royale death: guns, heal items and spare attachments fall where you died
function dropAll(pl) {
  if (!pl.room.loot) return;
  const kinds = [];
  for (let i = 0; i < 2; i++) if (pl.slots[i] && pl.slots[i] !== 'pistol') { kinds.push(pl.slots[i], ...Object.values(pl.att[i])); }
  kinds.push(...pl.bag);
  for (const k in pl.heals) kinds.push(...Array(pl.heals[k]).fill(k));
  for (const k in pl.throws) kinds.push(...Array(pl.throws[k]).fill(k));
  pl.att = [{}, {}]; pl.bag = []; pl.heals = noHeals(); pl.throws = noThrows();
  dropAt(pl, kinds);
}
// a scope is no use on a gun with its own (the sniper)
const fits = (pl, i, k) => !!pl.slots[i] && !(ATTACH[k].part === 'scope' && WEAPONS[pl.slots[i]].scope);
// returns false when the player can't take it (full, or already has better); the item then stays on the ground
function giveItem(pl, k) {
  if (WEAPONS[k]) {
    const owned = pl.slots.indexOf(k);
    if (owned >= 0) return false; // already carrying this gun
    const empty = pl.slots.indexOf(null);
    const slot = empty >= 0 ? empty : pl.cur; // both full: swap with the gun in hand
    const spill = [];
    if (pl.slots[slot]) { spill.push(pl.slots[slot], ...stripGun(pl, slot)); }
    pl.slots[slot] = k;
    pl.cur = slot;
    fillAmmo(pl, slot);
    dropAt(pl, spill);
  } else if (ATTACH[k]) {
    // straight onto a gun with that part free: the one in hand first, but a real gun before the pistol
    const part = ATTACH[k].part;
    const i = [pl.cur, 1 - pl.cur].sort((a, b) => (pl.slots[a] === 'pistol') - (pl.slots[b] === 'pistol'))
      .find((j) => fits(pl, j, k) && !pl.att[j][part]);
    if (i !== undefined) pl.att[i][part] = k;
    else if (pl.bag.length < BAG_SLOTS) pl.bag.push(k);
    else return false;
  } else if (HEALS[k]) {
    if (pl.heals[k] >= HEALS[k].max) return false;
    pl.heals[k]++;
  } else if (THROWS[k]) {
    if (pl.throws[k] >= THROWS[k].max) return false;
    pl.throws[k]++;
  } else if (k === 'ammo') {
    pl.ammoRefills++; // client refills its spare rounds when this counter changes
    for (let i = 0; i < 2; i++) if (pl.slots[i]) pl.reserve[i] = WEAPONS[pl.slots[i]].reserve;
  } else if (k === 'kevlar') { // vest: 100 extra points for chest and stomach
    if (pl.armor >= 100) return false;
    pl.armor = 100;
  } else if (k === 'helmet') { // helmet: 100 extra points for the head
    if (pl.helmetHp >= 100) return false;
    pl.helmetHp = 100; pl.helmet = true;
  } else return false;
  return true;
}
function handlePickup(pl, id) {
  const room = pl && pl.room;
  if (!pl || !pl.alive || pl.downed || !room.loot) return;
  const item = room.loot.get(Number(id));
  if (!item || Math.hypot(item.x - pl.x, item.z - pl.z) > PICKUP_RANGE) return;
  if (!giveItem(pl, item.k)) return send(pl.ws, { t: 'buyfail', why: HEALS[item.k] || THROWS[item.k] ? (HEALS[item.k] || THROWS[item.k]).name + ' full' : item.k === 'kevlar' || item.k === 'helmet' ? 'Already wearing one' : 'Can\'t carry that' });
  room.loot.delete(item.id);
  broadcast(room, { t: 'lootDel', id: item.id });
  sendInv(pl);
}
// put a spare attachment from the bag on a gun (what was there goes back in the bag)
function handleEquip(pl, bagIndex, slot) {
  if (!pl || !pl.alive || (slot !== 0 && slot !== 1) || !pl.slots[slot]) return;
  const k = pl.bag[bagIndex];
  if (!ATTACH[k] || !fits(pl, slot, k)) return;
  const part = ATTACH[k].part, prev = pl.att[slot][part];
  pl.bag.splice(bagIndex, 1);
  pl.att[slot][part] = k;
  if (prev) pl.bag.push(prev);
  sendInv(pl);
}
function handleUnequip(pl, slot, part) {
  if (!pl || !pl.alive || (slot !== 0 && slot !== 1) || !pl.att[slot][part] || pl.bag.length >= BAG_SLOTS) return;
  pl.bag.push(pl.att[slot][part]);
  delete pl.att[slot][part];
  if (part === 'mag') { // magazine shrinks back: extra rounds go to spare
    const over = pl.ammo[slot] - magOf(pl, slot);
    if (over > 0) { pl.ammo[slot] -= over; pl.reserve[slot] += over; }
  }
  sendInv(pl);
}
// drop a gun (slot), a spare attachment (bag index) or one heal item ({ heal: kind })
function handleDrop(pl, m) {
  if (!pl || !pl.alive || !pl.room.loot) return;
  if (m.slot === 0 || m.slot === 1) {
    const k = pl.slots[m.slot];
    if (!k) return;
    const spill = stripGun(pl, m.slot);
    pl.slots[m.slot] = null; pl.ammo[m.slot] = 0; pl.reserve[m.slot] = 0;
    if (pl.cur === m.slot && pl.slots[1 - m.slot]) pl.cur = 1 - m.slot;
    pl.reloadUntil = 0;
    dropAt(pl, [k, ...spill]);
  } else if (Number.isInteger(m.bag) && pl.bag[m.bag]) {
    dropAt(pl, pl.bag.splice(m.bag, 1));
  } else if (Object.hasOwn(THROWS, m.throw) && pl.throws[m.throw] > 0) {
    pl.throws[m.throw]--;
    dropAt(pl, [m.throw]);
  } else if (Object.hasOwn(HEALS, m.heal) && pl.heals[m.heal] > 0) {
    pl.heals[m.heal]--;
    dropAt(pl, [m.heal]);
  } else return;
  sendInv(pl);
}
function handleHeal(pl, k) {
  const t = now(), h = Object.hasOwn(HEALS, k) && HEALS[k];
  if (!pl || !pl.alive || pl.downed || !h || pl.heals[k] <= 0 || t - pl.lastHealAt < 1000) return;
  if (h.hp ? pl.hp >= START_HP : pl.boost >= 100) return; // nothing to gain
  pl.lastHealAt = t;
  pl.heals[k]--;
  if (h.hp) pl.hp = Math.min(START_HP, pl.hp + h.hp);
  else pl.boost = Math.min(100, pl.boost + h.boost);
  sendInv(pl);
}

/* ------------------------------------------------------------------- cars */
let nextCarId = 1;
function spawnCars(room) {
  room.cars = new Map();
  const spots = [...(room.map.carSpots || []), ...(TEST_NEAR_SPAWN ? room.map.spawns.map(([x, z]) => [x + 7, z, 0]) : [])];
  for (const [sx, sz, yaw] of spots) {
    const [x, z] = collide(sx, sz, CAR.r, room.map);
    const id = nextCarId++;
    room.cars.set(id, { id, x, z, yaw, seats: Array(CAR.seats).fill(null), speed: 0, lastDriveAt: 0, hitAt: new Map() });
  }
}
const carsPayload = (room) => [...room.cars.values()].map((c) => ({ i: c.id, x: r2(c.x), z: r2(c.z), y: r3(c.yaw) }));
function enterCar(pl, id) {
  const car = pl.room.cars && pl.room.cars.get(id);
  if (!pl.alive || pl.downed || !car || Math.hypot(car.x - pl.x, car.z - pl.z) > CAR.enter + CAR.r) return;
  const seat = car.seats.indexOf(null); // the driver's seat first when it's free
  if (seat < 0) return send(pl.ws, { t: 'buyfail', why: 'Car is full' });
  car.seats[seat] = pl.id;
  pl.car = id; pl.seat = seat;
  [pl.x, pl.z] = seatAt(car, seat); pl.y = CAR.seatY; pl.lean = 0; pl.stance = 'crouch';
  pl.reloadUntil = 0;
  if (pl.ws) send(pl.ws, { t: 'seat', car: id, seat, x: car.x, z: car.z, yaw: car.yaw });
}
// out of the seat; place = step out beside the car (otherwise: death, respawn, leaving, match over)
function leaveCar(pl, place) {
  const car = pl.car && pl.room.cars && pl.room.cars.get(pl.car);
  if (car) {
    car.seats[pl.seat] = null;
    if (pl.seat === 0) car.speed = 0;
  }
  const was = pl.car;
  pl.car = null; pl.seat = -1;
  if (!place || !car) return;
  const side = Math.cos(car.yaw), sideZ = -Math.sin(car.yaw); // the car's right-hand side
  [pl.x, pl.z] = collide(car.x + side * 2.2, car.z + sideZ * 2.2, P_RADIUS, pl.room.map);
  pl.y = 0;
  if (pl.ws && was) send(pl.ws, { t: 'seat', car: null, x: r2(pl.x), z: r2(pl.z) });
}
// a seated player's state: the driver moves the car (speed-checked, no driving through walls), everyone aims freely
function carState(pl, m, dt) {
  const car = pl.room.cars.get(pl.car), map = pl.room.map;
  if (pl.seat === 0) {
    const maxD = CAR.max * dt * 1.3 + 0.3;
    let dx = (Number(m.x) || 0) - car.x, dz = (Number(m.z) || 0) - car.z;
    const dist = Math.hypot(dx, dz);
    if (dist > maxD) { dx *= maxD / dist; dz *= maxD / dist; }
    const step = Math.hypot(dx, dz);
    if (step > 1e-6) {
      const hit = rayBoxes2D(map, car.x, car.z, dx / step, dz / step, step);
      if (hit < step) { const s = Math.max(0, hit - 0.05) / step; dx *= s; dz *= s; }
    }
    [car.x, car.z] = collide(car.x + dx, car.z + dz, CAR.r, map);
    car.speed = Math.hypot(dx, dz) / dt; // from where the server let it go, not from the client
    car.lastDriveAt = now();
    if (Number.isFinite(Number(m.cy))) car.yaw = Number(m.cy);
  }
  [pl.x, pl.z] = seatAt(car, pl.seat); pl.y = CAR.seatY; pl.lean = 0;
  pl.yaw = Number(m.yaw) || 0;
  pl.pitch = clamp(Number(m.pitch) || 0, -1.55, 1.55);
  pl.stance = 'crouch'; // seated: about crouch height
}
// every tick: riders follow their car; a fast car runs over anyone in its way
function updateCars(room, t) {
  for (const car of room.cars.values()) {
    if (t - car.lastDriveAt > 300) car.speed = 0; // no driver input: it has stopped
    const driver = room.players.get(car.seats[0]);
    car.seats.forEach((id, i) => { const p = id && room.players.get(id); if (p) [p.x, p.z] = seatAt(car, i); });
    if (!driver || car.speed < CAR.runOver) continue;
    for (const p of room.players.values()) {
      if (!p.alive || p.car || p.protectedUntil > t || (!room.settings.ff && !foes(driver, p))) continue;
      if (Math.hypot(p.x - car.x, p.z - car.z) > CAR.r + P_RADIUS + 0.2 || t - (car.hitAt.get(p.id) || 0) < 1000) continue;
      car.hitAt.set(p.id, t);
      const dmg = Math.round(car.speed * CAR.runOverMult);
      p.hp -= dmg; p.lastHurtAt = t;
      if (p.ws) send(p.ws, { t: 'hurt', dmg, hp: Math.max(0, Math.round(p.hp)), armor: Math.round(p.armor), helmet: p.helmet, helm: Math.round(p.helmetHp), by: driver.name, from: [r2(car.x), r2(car.z)] });
      if (driver.ws) send(driver.ws, { t: 'hitc', part: 'chest' });
      if (p.hp <= 0) kill(p, driver, false);
    }
  }
}

/* ------------------------------------------------------------- throwables */
let nextNadeId = 1;
function handleThrow(pl, m) {
  const t = now(), k = m.k;
  if (!pl || !pl.alive || pl.downed || pl.room.matchEnded || !Object.hasOwn(THROWS, k) || pl.throws[k] <= 0 || pl.seat === 0 || t - pl.lastThrowAt < 800) return;
  const d = Array.isArray(m.dir) ? m.dir.map(Number) : [];
  const L = Math.hypot(d[0], d[1], d[2]);
  if (!(L > 1e-6)) return;
  const [dx, dy, dz] = d.map((v) => v / L);
  // same aim check as shots: thrown roughly where you're looking (a little upward lob allowed)
  const cp = Math.cos(pl.pitch);
  const vx = -Math.sin(pl.yaw) * cp, vy = Math.sin(pl.pitch), vz = -Math.cos(pl.yaw) * cp;
  if (Math.acos(clamp(dx * vx + dy * vy + dz * vz, -1, 1)) > AIM_TOLERANCE) return;
  pl.lastThrowAt = t;
  pl.throws[k]--;
  pl.protectedUntil = 0;
  const eye = pl.y + STANCES[pl.stance].eye;
  pl.room.nades.push({ id: nextNadeId++, k, owner: pl.id, x: pl.x + dx * 0.4, y: eye, z: pl.z + dz * 0.4,
    vx: dx * THROW_SPEED, vy: dy * THROW_SPEED, vz: dz * THROW_SPEED, at: t + THROWS[k].fuse });
  sendInv(pl);
}
// flight: small steps with gravity; bounce off box sides and tops, the outer walls and the ground, losing speed each bounce
function updateNades(room, t, dt) {
  const map = room.map, N = 4, h = dt / N;
  for (const n of room.nades) {
    for (let i = 0; i < N; i++) {
      n.vy -= THROW_GRAVITY * h;
      const ox = n.x, oy = n.y, oz = n.z;
      n.x += n.vx * h; n.y += n.vy * h; n.z += n.vz * h;
      for (const b of map.boxes) {
        const bh = b.h || map.wallH;
        if (Math.abs(n.x - b.x) > b.w / 2 || Math.abs(n.z - b.z) > b.d / 2 || n.y > bh) continue;
        if (oy > bh) { n.y = bh; n.vy = -n.vy * 0.35; n.vx *= 0.6; n.vz *= 0.6; }      // landed on top
        else if (Math.abs(ox - b.x) > b.w / 2) { n.x = ox; n.vx = -n.vx * 0.45; }    // hit a side facing x
        else { n.z = oz; n.vz = -n.vz * 0.45; }                                      // hit a side facing z
      }
      const lim = map.half - 0.2;
      if (Math.abs(n.x) > lim) { n.x = Math.sign(n.x) * lim; n.vx = -n.vx * 0.45; }
      if (Math.abs(n.z) > lim) { n.z = Math.sign(n.z) * lim; n.vz = -n.vz * 0.45; }
      if (n.y < 0.08) { n.y = 0.08; n.vy = Math.abs(n.vy) < 1.5 ? 0 : -n.vy * 0.35; n.vx *= 0.6; n.vz *= 0.6; }
    }
  }
  const due = room.nades.filter((n) => t >= n.at);
  if (!due.length) return;
  room.nades = room.nades.filter((n) => t < n.at);
  for (const n of due) explode(room, n, t);
}
function explode(room, n, t) {
  const spec = THROWS[n.k];
  broadcast(room, { t: 'boom', id: n.id, k: n.k, x: r2(n.x), y: r2(n.y), z: r2(n.z), lasts: spec.lasts });
  if (n.k === 'smoke') return room.smokes.push({ x: n.x, z: n.z, r: spec.radius, until: t + spec.lasts });
  const owner = room.players.get(n.owner) || null;
  for (const p of room.players.values()) {
    if (!p.alive || p.protectedUntil > t) continue;
    if (owner && p !== owner && !room.settings.ff && !foes(owner, p)) continue; // teammates are safe unless friendly fire is on
    const dx = p.x - n.x, dz = p.z - n.z, dy = p.y + 1 - n.y, d = Math.hypot(dx, dy, dz);
    if (d >= spec.radius) continue;
    const flat = Math.hypot(dx, dz);
    if (flat > 0.3 && rayBoxes2D(room.map, n.x, n.z, dx / flat, dz / flat, flat) < flat - 0.3) continue; // a wall in between
    const hp = applyDamage(p, spec.dmg * (1 - d / spec.radius), 'chest', { armorPen: 0.6 });
    if (hp <= 0) continue;
    p.hp -= hp; p.lastHurtAt = t;
    if (p.ws) send(p.ws, { t: 'hurt', dmg: hp, hp: Math.max(0, Math.round(p.hp)), armor: Math.round(p.armor), helmet: p.helmet, helm: Math.round(p.helmetHp), by: owner ? owner.name : 'a grenade', from: [r2(n.x), r2(n.z)] });
    if (owner && owner !== p && owner.ws) send(owner.ws, { t: 'hitc', part: 'chest' });
    if (p.hp <= 0) kill(p, owner && owner !== p ? owner : null, false, p === owner ? 'their own grenade' : 'a grenade');
  }
}
// does the line from a to b pass through a smoke cloud? (bots can't see through smoke)
function smokeBetween(room, ax, az, bx, bz) {
  if (!room.smokes || !room.smokes.length) return false;
  const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1;
  return room.smokes.some((sm) => {
    const u = clamp(((sm.x - ax) * dx + (sm.z - az) * dz) / L2, 0, 1);
    return Math.hypot(ax + dx * u - sm.x, az + dz * u - sm.z) < sm.r * 0.8;
  });
}

function handleBuy(pl, w) {
  if (!pl || !pl.alive || isBr(pl.room)) return; // battle royale: loot, no shop
  const gear = GEAR[w], wp = WEAPONS[w];
  if (!gear && !wp) return;
  const owned = wp ? pl.slots.indexOf(w) : -1;
  if (owned >= 0) { pl.cur = owned; return sendInv(pl); }
  if (w === 'kevlar' && pl.armor >= 100) return send(pl.ws, { t: 'buyfail', why: 'Armor is already full' });
  if (w === 'helmet' && pl.armor >= 100 && pl.helmet) return send(pl.ws, { t: 'buyfail', why: 'Already have kevlar + helmet' });
  const price = (gear || wp).price;
  if (pl.money < price) return send(pl.ws, { t: 'buyfail', why: 'Not enough money' });
  pl.money -= price;
  if (w === 'kevlar') pl.armor = 100;
  else if (w === 'helmet') { pl.armor = 100; pl.helmet = true; }
  else if (w === 'ammo') { // client refills its reserve when this counter changes
    pl.ammoRefills++;
    for (let i = 0; i < 2; i++) if (pl.slots[i]) pl.reserve[i] = WEAPONS[pl.slots[i]].reserve;
  } else {
    const empty = pl.slots.indexOf(null);
    const slot = empty >= 0 ? empty : pl.cur; // both full: replace the gun in hand
    pl.slots[slot] = w;
    pl.cur = slot;
    fillAmmo(pl, slot);
  }
  sendInv(pl);
}

function handleSwitch(pl, slot) {
  if (!pl || (slot !== 0 && slot !== 1) || !pl.slots[slot]) return;
  if (pl.cur !== slot) pl.reloadUntil = 0; // switching guns cancels a reload (the client does the same)
  pl.cur = slot;
  sendInv(pl);
}

// lobby -> match: apply settings, add bots, spawn everyone and send each human the world
function startMatch(room) {
  if (room.phase !== 'lobby') return; // Start and the last Ready can arrive together
  const st = room.settings;
  if (st.vote) st.map = votedMap(room);
  room.phase = 'playing';
  room.map = isBr(room) ? BR_MAP : MAPS[st.map];
  room.endsAt = st.time && !isBr(room) ? now() + st.time * TIME_UNIT_MS : 0;
  room.nades = []; room.smokes = [];
  if (isBr(room)) { startZone(room); spawnLoot(room); spawnCars(room); } else { room.loot = null; room.cars = null; }
  room.matchEnded = false;
  room.teamKills = [0, 0];
  for (const p of room.players.values()) {
    p.team = st.mode === 'tdm' ? p.side : null;
    if (st.mode === 'tdm') p.color = TEAM_COLORS[p.team];
    p.kills = 0; p.deaths = 0; p.money = isBr(room) ? 0 : st.money; p.ammoRefills = 0;
  }
  const want = Math.min(st.bots, st.maxPlayers - room.players.size);
  for (let i = 0; i < want; i++) addBot(room);
  if (squadsOn(room)) { // squads: sort everyone in, then spawn again so each squad starts together
    assignSquads(room);
    for (const p of room.players.values()) if (p.isBot) respawn(p);
  }
  if (isBr(room)) room.brCount = new Set([...room.players.values()].map(squadKey)).size;
  for (const p of room.players.values()) if (!p.isBot) respawn(p);
  for (const p of room.players.values()) if (!p.isBot) sendWelcome(p);
}

/* ---------------------------------------------------------------- squads */
// battle royale in duos or squads: team = squad number, so foes() keeps squadmates from hurting each other
const squadsOn = (room) => isBr(room) && room.settings.squad > 1;
const squadKey = (p) => (p.team === null ? 'p' + p.id : 's' + p.team); // solo: everyone is their own squad
const squadCount = (room) => Math.ceil(room.settings.maxPlayers / room.settings.squad);
// lobby picks first; then humans who didn't pick join squads that already have humans (friends together),
// then bots fill squads with no humans before topping up the rest
function assignSquads(room) {
  const size = room.settings.squad, n = squadCount(room), count = Array(n).fill(0), humans = Array(n).fill(0);
  const put = (p, i) => { p.team = i; count[i]++; if (!p.isBot) humans[i]++; };
  const all = [...room.players.values()];
  for (const p of all) p.team = null;
  for (const p of all) if (!p.isBot && Number.isInteger(p.squad) && p.squad < n && count[p.squad] < size) put(p, p.squad);
  const pick = (pred) => { for (let i = 0; i < n; i++) if (count[i] < size && pred(i)) return i; return -1; };
  for (const p of all) {
    if (p.team !== null) continue;
    let i = p.isBot ? pick((j) => humans[j] === 0) : pick((j) => humans[j] > 0);
    if (i < 0) i = pick(() => true);
    put(p, i < 0 ? 0 : i);
  }
}
const squadMates = (p) => [...p.room.players.values()].filter((q) => q !== p && q.team !== null && q.team === p.team && squadsOn(p.room));
const squadName = (room, key) => {
  const ps = [...room.players.values()].filter((p) => squadKey(p) === key);
  return key[0] === 's' ? 'SQUAD ' + (Number(key.slice(1)) + 1) + ': ' + ps.map((p) => p.name).join(', ') : (ps[0] ? ps[0].name : 'NOBODY');
};
// squads still in it (someone standing)
const standingSquads = (room) => new Set([...room.players.values()].filter((p) => p.alive && !p.downed).map(squadKey));
// down: crawl slowly, can't shoot, bleed out; a squadmate can hold F next to you to get you up
const BLEED_MS = 30000, REVIVE_MS = 5000, REVIVE_RANGE = 2.4, REVIVE_HP = 30;
function knock(victim, killer, head, cause) {
  leaveCar(victim, true);
  victim.downed = true; victim.downedBy = killer || null; victim.hp = START_HP; // hp is the bleed-out meter while down
  victim.stance = 'prone'; victim.lean = 0; victim.reloadUntil = 0; victim.reviveBy = null;
  broadcast(victim.room, { t: 'knocked', victim: victim.id, killer: killer ? killer.name : cause, head: !!head });
  wipeIfAllDown(victim.room, squadKey(victim));
}
// a squad with nobody standing is out: the downed ones die too
function wipeIfAllDown(room, key) {
  const ps = [...room.players.values()].filter((p) => squadKey(p) === key);
  if (!ps.some((p) => p.alive && !p.downed)) for (const p of ps) if (p.alive && p.downed) kill(p, p.downedBy, false, 'their squad going down');
}
function handleRevive(pl, id) {
  for (const p of pl.room.players.values()) if (p.reviveBy === pl.id) p.reviveBy = null; // one at a time; no id = stop
  const target = pl.room.players.get(String(id)); // player ids are strings (p3, b7)
  if (!pl.alive || pl.downed || !target || target === pl || !target.alive || !target.downed || target.team !== pl.team || !squadsOn(pl.room)) return;
  if (Math.hypot(target.x - pl.x, target.z - pl.z) > REVIVE_RANGE) return;
  target.reviveBy = pl.id; target.reviveUntil = now() + REVIVE_MS;
}
// every tick: the downed bleed (not while someone's reviving them); revives finish or break off
function updateDowned(room, t, dt) {
  for (const p of room.players.values()) {
    if (!p.alive || !p.downed) continue;
    const r = p.reviveBy && room.players.get(p.reviveBy);
    if (p.reviveBy && (!r || !r.alive || r.downed || Math.hypot(r.x - p.x, r.z - p.z) > REVIVE_RANGE + 0.3)) p.reviveBy = null;
    if (p.reviveBy) {
      if (t >= p.reviveUntil) {
        p.downed = false; p.reviveBy = null; p.hp = REVIVE_HP; p.stance = 'stand'; p.lastHurtAt = t;
        broadcast(room, { t: 'revived', id: p.id, by: r.name });
      }
      continue;
    }
    p.hp -= START_HP / (BLEED_MS / 1000) * dt;
    if (p.hp <= 0) kill(p, p.downedBy, false, 'bleeding out');
  }
}

// match over: drop bots, unready everyone, rotate the map and show the lobby again
function backToLobby(room) {
  room.endTimer = null;
  if (!rooms.has(room.code)) return;
  for (const p of [...room.players.values()]) {
    if (p.isBot) room.players.delete(p.id);
    else { p.ready = false; p.vote = null; p.alive = false; p.team = null; p.color = COLORS[room.nextColor++ % COLORS.length]; }
  }
  room.settings.map = (room.settings.map + 1) % MAPS.length;
  room.phase = 'lobby';
  room.matchEnded = false;
  room.endsAt = 0;
  for (const p of room.players.values()) leaveCar(p, false);
  room.cars = null;
  sendLobby(room);
}

// most-voted map; a tie (or no votes) keeps the host's pick
function votedMap(room) {
  const n = MAPS.map(() => 0);
  for (const p of humansOf(room)) if (p.vote !== null) n[p.vote]++;
  let best = room.settings.map;
  n.forEach((c, i) => { if (c > n[best]) best = i; });
  return best;
}

// one way a match ends: by score (kill) or by the clock (tickRoom)
function endMatch(room, name) {
  if (room.matchEnded) return;
  room.matchEnded = true;
  broadcast(room, { t: 'winner', name, next: MAPS[(room.settings.map + 1) % MAPS.length].name, vote: room.settings.vote });
  room.endTimer = setTimeout(() => backToLobby(room), 5000);
}

// time's up: best team, or the player with most kills (fewest deaths breaks ties)
function leaderName(room) {
  if (room.settings.mode === 'tdm') {
    const [r, b] = room.teamKills;
    return r === b ? 'NOBODY (DRAW)' : r > b ? 'RED TEAM' : 'BLUE TEAM';
  }
  let top = null;
  for (const p of room.players.values()) if (!top || p.kills > top.kills || (p.kills === top.kills && p.deaths < top.deaths)) top = p;
  return top ? top.name : 'NOBODY';
}

// cause: what to show as the killer when there's no player (the zone)
function kill(victim, killer, head, cause = 'the arena') {
  const room = victim.room;
  // squads: knocked down instead, while a squadmate is still up to come and revive you
  if (squadsOn(room) && !victim.downed && squadMates(victim).some((q) => q.alive && !q.downed)) return knock(victim, killer, head, cause);
  victim.downed = false; victim.reviveBy = null;
  leaveCar(victim, false);
  victim.alive = false;
  victim.hp = 0;
  victim.deaths++;
  if (isBr(room)) return brKill(room, victim, killer, head, cause);
  victim.respawnAt = now() + room.settings.respawn * 1000;
  if (killer && foes(killer, victim)) { // team kills (friendly fire on) pay nothing and don't score
    killer.kills++;
    killer.money = Math.min(MAX_MONEY, killer.money + KILL_REWARD + (head ? HEAD_BONUS : 0));
    sendInv(killer);
    if (killer.team !== null) room.teamKills[killer.team]++;
    const score = killer.team !== null ? room.teamKills[killer.team] : killer.kills;
    if (score >= room.settings.ktw) endMatch(room, killer.team !== null ? (killer.team ? 'BLUE TEAM' : 'RED TEAM') : killer.name);
  }
  broadcast(room, { t: 'killed', victim: victim.id, killer: killer ? killer.name : cause, head: !!head, w: killer ? killer.slots[killer.cur] : null, rs: room.settings.respawn * 1000 });
}

/* ---------------------------------------------------------- battle royale */
// no respawns: the dead learn their placement; the last one standing wins
function brKill(room, victim, killer, head, cause) {
  if (killer && killer !== victim) killer.kills++;
  dropAll(victim); // what they carried is up for grabs
  if (brRespawnOpen(room)) { // early on (respawns on): come back inside the zone
    victim.respawnAt = now() + room.settings.respawn * 1000;
    wipeIfAllDown(room, squadKey(victim));
    return broadcast(room, { t: 'killed', victim: victim.id, killer: killer ? killer.name : cause, head: !!head, w: killer ? killer.slots[killer.cur] : null, rs: room.settings.respawn * 1000 });
  }
  victim.respawnAt = Infinity;
  broadcast(room, { t: 'killed', victim: victim.id, killer: killer ? killer.name : cause, head: !!head, w: killer ? killer.slots[killer.cur] : null, rs: 0 });
  wipeIfAllDown(room, squadKey(victim)); // nobody left standing to revive the downed ones
  const standing = standingSquads(room), key = squadKey(victim);
  if (standing.has(key)) { if (victim.ws) send(victim.ws, { t: 'placed', squadUp: true }); } // squadmates still fighting
  else for (const p of room.players.values()) if (squadKey(p) === key && p.ws) send(p.ws, { t: 'placed', place: standing.size + 1, of: room.brCount });
  // the last squad standing wins; if the last two fall together, the last to fall takes it
  const pending = [...room.players.values()].some((p) => !p.alive && p.respawnAt !== Infinity); // died before the cutoff, still coming back
  if (standing.size <= 1 && !pending) endMatch(room, squadName(room, standing.size ? [...standing][0] : key));
}

function startZone(room) {
  const t = now();
  room.brCount = room.players.size;
  room.zone = { x: 0, z: 0, r: 290, fromX: 0, fromZ: 0, fromR: 290, toX: 0, toZ: 0, toR: 290, phase: 0, waitUntil: 0, shrinkEnd: 0, nextDmg: t + 1000 };
  room.respawnsOver = !room.settings.brRespawn;
  nextZonePhase(room, t);
}
// pick where the next circle goes (inside the current one) and when it starts shrinking
function nextZonePhase(room, t) {
  const zn = room.zone, ph = ZONE_PHASES[zn.phase];
  zn.fromX = zn.x; zn.fromZ = zn.z; zn.fromR = zn.r;
  if (!ph) { zn.waitUntil = zn.shrinkEnd = Infinity; return; }
  const a = Math.random() * Math.PI * 2, d = Math.random() * Math.max(0, zn.r - ph[2]);
  zn.toX = clamp(zn.x + Math.cos(a) * d, -BR_MAP.half + 10, BR_MAP.half - 10);
  zn.toZ = clamp(zn.z + Math.sin(a) * d, -BR_MAP.half + 10, BR_MAP.half - 10);
  zn.toR = ph[2];
  zn.waitUntil = t + ph[0] * ZONE_SEC;
  zn.shrinkEnd = zn.waitUntil + ph[1] * ZONE_SEC;
}
function updateZone(room, t) {
  const zn = room.zone;
  if (!room.respawnsOver && !brRespawnOpen(room, t)) { // from here on it's last one standing
    room.respawnsOver = true;
    broadcast(room, { t: 'banner', text: 'RESPAWNS ARE OVER — LAST ONE STANDING WINS' });
    systemChat(room, 'Respawns are over: last one standing wins!');
  }
  // nobody left to come back and at most one alive: that's the winner
  if (room.respawnsOver) {
    const ps = [...room.players.values()], standing = standingSquads(room);
    if (standing.size <= 1 && !ps.some((p) => !p.alive && p.respawnAt !== Infinity)) {
      endMatch(room, standing.size ? squadName(room, [...standing][0]) : 'NOBODY');
      return;
    }
  }
  if (t >= zn.waitUntil && t < zn.shrinkEnd) {
    const f = (t - zn.waitUntil) / (zn.shrinkEnd - zn.waitUntil);
    zn.x = zn.fromX + (zn.toX - zn.fromX) * f; zn.z = zn.fromZ + (zn.toZ - zn.fromZ) * f; zn.r = zn.fromR + (zn.toR - zn.fromR) * f;
  } else if (t >= zn.shrinkEnd) {
    zn.x = zn.toX; zn.z = zn.toZ; zn.r = zn.toR;
    zn.phase++;
    nextZonePhase(room, t);
  }
  if (t < zn.nextDmg) return;
  zn.nextDmg = t + 1000; // outside the circle hurts once a second, more each phase
  const dmg = ZONE_PHASES[Math.min(zn.phase, ZONE_PHASES.length - 1)][3];
  for (const p of room.players.values()) {
    if (!p.alive || Math.hypot(p.x - zn.x, p.z - zn.z) <= zn.r) continue;
    p.hp -= dmg;
    p.lastHurtAt = t;
    if (p.ws) send(p.ws, { t: 'hurt', dmg, hp: Math.max(0, Math.round(p.hp)), armor: Math.round(p.armor), helmet: p.helmet, helm: Math.round(p.helmetHp), by: 'the zone' });
    if (p.hp <= 0) kill(p, null, false, 'the zone');
    if (room.matchEnded) return;
  }
}
// what clients need to draw the zone and its timer
function zoneInfo(room) {
  const zn = room.zone, t = now();
  const shrinking = t >= zn.waitUntil && t < zn.shrinkEnd;
  return {
    x: r2(zn.x), z: r2(zn.z), r: r2(zn.r), nx: r2(zn.toX), nz: r2(zn.toZ), nr: r2(zn.toR),
    st: zn.waitUntil === Infinity ? 'final' : shrinking ? 'shrink' : 'wait',
    left: zn.waitUntil === Infinity ? 0 : Math.round((shrinking ? zn.shrinkEnd : zn.waitUntil) - t),
    alive: [...room.players.values()].filter((p) => p.alive).length,
  };
}

/* ---------------------------------------------------------------- shooting */
// 3D ray vs box (floor to box height); returns [tEnter, tExit] or null
function rayBox3D(ox, oy, oz, dx, dy, dz, b) {
  let t0 = 0, t1 = Infinity;
  const axes = [[ox, dx, b.x - b.w / 2, b.x + b.w / 2], [oy, dy, 0, b.h], [oz, dz, b.z - b.d / 2, b.z + b.d / 2]];
  for (const [o, d, lo, hi] of axes) {
    if (Math.abs(d) < 1e-9) { if (o < lo || o > hi) return null; continue; }
    let ta = (lo - o) / d, tb = (hi - o) / d;
    if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; }
    t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
    if (t1 < t0) return null;
  }
  return [t0, t1];
}

// where a player's lean puts their head/chest (sideways from their facing), and where they shoot from
function leanShift(p) {
  const rx = Math.cos(p.yaw), rz = -Math.sin(p.yaw); // right vector for forward = (-sin, -cos)
  return [rx * p.lean * LEAN_OFFSET, rz * p.lean * LEAN_OFFSET];
}
function eyeOf(p) {
  const [lx, lz] = leanShift(p);
  return [p.x + lx, p.y + STANCES[p.stance].eye, p.z + lz];
}

// One bullet: walls first (with penetration), then the closest player zone in front of the blocking wall.
// Returns { end:[x,y,z], victim, part, dmg }.
function traceBullet(pl, wp, ox, oy, oz, dx, dy, dz) {
  const { map, players } = pl.room;
  // hard limits: arena edge, floor, ceiling
  let limit = 200;
  if (dx > 1e-9) limit = Math.min(limit, (map.half - ox) / dx); else if (dx < -1e-9) limit = Math.min(limit, (-map.half - ox) / dx);
  if (dz > 1e-9) limit = Math.min(limit, (map.half - oz) / dz); else if (dz < -1e-9) limit = Math.min(limit, (-map.half - oz) / dz);
  if (dy < -1e-6) limit = Math.min(limit, -oy / dy);
  if (dy > 1e-6) limit = Math.min(limit, (CEIL - oy) / dy);

  // obstacles along the ray, nearest first; thin enough ones are shot through with reduced damage
  const walls = [];
  for (const b of map.boxes) {
    const hit = rayBox3D(ox, oy, oz, dx, dy, dz, b);
    if (hit && hit[0] < limit) walls.push(hit);
  }
  walls.sort((p, q) => p[0] - q[0]);
  const passed = []; // [tExit, powerAfter]
  let power = 1, stopT = limit;
  for (const [t0, t1] of walls) {
    if (passed.length < MAX_PEN_WALLS && wp.pen && t1 - t0 <= wp.pen) { power *= wp.penMult; passed.push([t0, power]); continue; }
    stopT = t0; break;
  }

  // closest hit zone of any other player before stopT
  let bestT = stopT, victim = null, part = null;
  for (const p of players.values()) {
    if (p === pl || !p.alive || (!pl.room.settings.ff && !foes(pl, p))) continue; // friendly fire off: teammates are see-through
    if (p.protectedUntil > now()) continue; // spawn protection
    const [lx, lz] = leanShift(p);
    const fx = -Math.sin(p.yaw), fz = -Math.cos(p.yaw);
    for (const [zone, h, r, fwd] of STANCES[p.stance].zones) {
      const lean = zone === 'head' || zone === 'chest' ? 1 : 0.4; // upper body leans most
      const cx = p.x + fx * fwd + lx * lean, cz = p.z + fz * fwd + lz * lean;
      const t = raySphere(ox, oy, oz, dx, dy, dz, cx, p.y + h, cz, r);
      if (t !== null && t < bestT) { bestT = t; victim = p; part = zone; }
    }
  }
  let dmg = 0;
  if (victim) {
    // walls passed before the hit point reduce damage
    let pw = 1;
    for (const [tEnter, after] of passed) if (tEnter < bestT) pw = after;
    const [near, far, minMult] = wp.range;
    const fall = far > near ? 1 - clamp((bestT - near) / (far - near), 0, 1) * (1 - minMult) : 1;
    dmg = (part === 'head' ? wp.head : wp.body * ZONE_MULT[part]) * fall * pw;
  }
  return { end: [r2(ox + dx * bestT), r2(oy + dy * bestT), r2(oz + dz * bestT)], victim, part, dmg };
}

// armor soaks part of chest/stomach damage (and head damage with a helmet), wearing down as it does
function applyDamage(victim, dmg, part, wp) {
  if (isBr(victim.room)) { // battle royale: the vest and the helmet are 100 extra points for the parts they cover
    const pool = part === 'head' ? 'helmetHp' : part === 'chest' || part === 'stomach' ? 'armor' : null;
    if (pool && victim[pool] > 0) {
      const soak = Math.min(victim[pool], dmg);
      victim[pool] -= soak; dmg -= soak;
      victim.helmet = victim.helmetHp > 0;
    }
    return Math.round(dmg);
  }
  let hpDmg = dmg;
  const covered = part === 'chest' || part === 'stomach' || (part === 'head' && victim.helmet);
  if (victim.armor > 0 && covered) {
    hpDmg = dmg * wp.armorPen;
    victim.armor = Math.max(0, victim.armor - (dmg - hpDmg));
    if (victim.armor === 0) victim.helmet = false;
  }
  return Math.max(1, Math.round(hpDmg));
}

// bot = true: bots keep their own ammo and aim, so the anti-cheat checks are skipped
function handleShoot(pl, msg, bot = false) {
  if (!pl || !pl.alive || pl.room.matchEnded || pl.seat === 0 || pl.downed) return; // the driver's hands are on the wheel; the downed can't shoot
  const t = now();
  const wp = weaponOf(pl);
  if (t - pl.lastShot < wp.fireMs * 0.8) return; // 20% slack for network jitter
  if (!bot) {
    settleReload(pl);
    if (pl.reloadUntil || pl.ammo[pl.cur] <= 0) return sendAmmo(pl); // reloading or empty
  }

  // one direction per pellet (shotgun) or a single dir
  const raw = Array.isArray(msg.dirs) ? msg.dirs.slice(0, wp.pellets || 1) : [msg.dir];
  const dirs = [];
  for (const d of raw) {
    if (!Array.isArray(d)) continue;
    let dx = Number(d[0]) || 0, dy = Number(d[1]) || 0, dz = Number(d[2]) || 0;
    const L = Math.hypot(dx, dy, dz);
    if (!isFinite(L) || L < 1e-6) continue;
    dirs.push([dx / L, dy / L, dz / L]);
  }
  if (!dirs.length) return;
  if (!bot) {
    // aim check: the shot must go roughly where the player was last looking (no shooting behind yourself)
    const cp = Math.cos(pl.pitch);
    const vx = -Math.sin(pl.yaw) * cp, vy = Math.sin(pl.pitch), vz = -Math.cos(pl.yaw) * cp;
    const [dx, dy, dz] = dirs[0];
    if (Math.acos(clamp(dx * vx + dy * vy + dz * vz, -1, 1)) > AIM_TOLERANCE) return;
    pl.ammo[pl.cur]--; // one round per shot, shotgun included
  }
  pl.lastShot = t;
  pl.protectedUntil = 0; // shooting ends spawn protection

  const [ox, oy, oz] = eyeOf(pl);
  const ends = [];
  const dmgBy = new Map(); // victim -> { dmg, head }
  for (const [dx, dy, dz] of dirs) {
    const r = traceBullet(pl, wp, ox, oy, oz, dx, dy, dz);
    ends.push(r.end);
    if (r.victim) {
      const e = dmgBy.get(r.victim) || { hp: 0, head: false, part: r.part };
      e.hp += applyDamage(r.victim, r.dmg, r.part, wp);
      if (r.part === 'head') { e.head = true; e.part = 'head'; }
      dmgBy.set(r.victim, e);
    }
  }
  broadcast(pl.room, { t: 'shot', id: pl.id, o: [r2(ox), r2(oy), r2(oz)], p: ends[0], ps: ends.length > 1 ? ends : undefined, k: dmgBy.size > 0, w: pl.slots[pl.cur] });

  for (const [victim, e] of dmgBy) {
    if (!victim.alive) continue;
    victim.hp -= e.hp;
    victim.lastHurtAt = t;
    victim.nextRegenAt = 0;
    if (victim.isBot && foes(victim, pl)) victim.ai.target = victim.ai.target || pl; // bots turn toward enemies who shot them
    if (pl.ws) send(pl.ws, { t: 'hitc', part: e.part, dmg: e.hp });
    if (victim.ws) send(victim.ws, { t: 'hurt', dmg: e.hp, hp: Math.max(0, Math.round(victim.hp)), armor: Math.round(victim.armor), helmet: victim.helmet, helm: Math.round(victim.helmetHp), by: pl.name, from: [r2(pl.x), r2(pl.z)] });
    if (victim.hp <= 0) kill(victim, pl, e.head);
  }
}
/* -------------------------------------------------------------------- bots */
function botName(room) {
  for (const n of BOT_NAMES) {
    if (![...room.players.values()].some((p) => p.name === 'BOT ' + n)) return 'BOT ' + n;
  }
  return 'BOT ' + nextId;
}

// team mode: bots join the smaller team
function addBot(room) {
  const b = makePlayer(room, botName(room), COLORS[room.nextColor++ % COLORS.length], null, true);
  if (room.settings.mode === 'tdm') { b.team = b.side = smallerTeam(room); b.color = TEAM_COLORS[b.team]; }
  room.players.set(b.id, b);
  respawn(b);
  return b;
}

function hasLOS(from, to) {
  const dx = to.x - from.x, dz = to.z - from.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.001) return true;
  const t = rayBoxes2D(from.room.map, from.x, from.z, dx / dist, dz / dist, dist);
  return t >= dist - 0.05 && !smokeBetween(from.room, from.x, from.z, to.x, to.z);
}


// difficulty: aim error (rad), reaction before first shot, pause between bursts, burst length, crouch chance
const BOT_SKILLS = {
  easy:   { err: 0.16, react: 700, gap: [700, 1300], burst: [1, 2], crouch: 0.1, cover: 0.3 },
  normal: { err: 0.09, react: 400, gap: [450, 900],  burst: [2, 4], crouch: 0.3, cover: 0.6 },
  hard:   { err: 0.045, react: 220, gap: [250, 550], burst: [3, 6], crouch: 0.5, cover: 0.9 },
};

// bots shop like players: best gun they can afford, then armor with what's left
function botBuy(b) {
  const prefs = b.room.settings.skill === 'hard' ? ['lmg', 'rifle', 'sniper', 'shotgun', 'smg', 'deagle'] : ['rifle', 'shotgun', 'smg', 'deagle'];
  for (const w of prefs) {
    if (w === 'sniper' && Math.random() < 0.6) continue; // only some bots snipe
    if (b.money >= WEAPONS[w].price) { b.money -= WEAPONS[w].price; b.slots = [w, 'pistol']; break; }
  }
  if (b.money >= GEAR.helmet.price + 300) { b.money -= GEAR.helmet.price; b.armor = 100; b.helmet = true; }
  else if (b.money >= GEAR.kevlar.price + 300) { b.money -= GEAR.kevlar.price; b.armor = 100; }
  b.ai.ammo = weaponOf(b).mag;
  b.ai.reloadUntil = 0;
  b.ai.retreat = false;
}

// a spot on the far side of the nearest obstacle, hidden from the threat
function coverSpot(b, threat) {
  const map = b.room.map;
  let best = null, bd = Infinity;
  for (const box of map.boxes) {
    const d = Math.hypot(box.x - b.x, box.z - b.z);
    if (d > 18 || box.h < 1.2 || d >= bd) continue;
    const ax = box.x - threat.x, az = box.z - threat.z, al = Math.hypot(ax, az) || 1;
    const off = Math.max(box.w, box.d) / 2 + 1.1;
    const [cx, cz] = collide(box.x + (ax / al) * off, box.z + (az / al) * off, P_RADIUS, map);
    bd = d; best = [cx, cz];
  }
  return best;
}

function botFire(b, tp, sk) {
  const wp = weaponOf(b), ai = b.ai;
  const [ox, oy, oz] = eyeOf(b);
  // aim at chest, sometimes head on hard
  const aimH = STANCES[tp.stance].zones[Math.random() < (b.room.settings.skill === 'hard' ? 0.3 : 0.1) ? 0 : 1][1];
  let vx = tp.x - ox, vy = tp.y + aimH - oy, vz = tp.z - oz;
  const L = Math.hypot(vx, vy, vz) || 1;
  vx /= L; vy /= L; vz /= L;
  const moveErr = b.stance === 'crouch' ? 0.7 : 1;
  const dirs = [];
  for (let i = 0; i < (wp.pellets || 1); i++) {
    const e = (sk.err + wp.spread) * moveErr;
    dirs.push([vx + (Math.random() - 0.5) * e * 2, vy + (Math.random() - 0.5) * e, vz + (Math.random() - 0.5) * e * 2]);
  }
  b.lastShot = 0; // bots pace themselves below; don't let the shared fire-rate gate drop shots
  handleShoot(b, { dirs }, true);
  ai.ammo--;
  if (ai.ammo <= 0) { ai.reloadUntil = now() + wp.reloadMs; ai.ammo = wp.mag; }
}

// no pathfinding: a bot that hasn't got anywhere in 3 s picks a new waypoint
function botStuck(b, t) {
  const ai = b.ai;
  if (!ai.progAt) { ai.progAt = t; ai.progX = b.x; ai.progZ = b.z; return false; }
  if (t - ai.progAt < 3000) return false;
  const stuck = Math.hypot(b.x - ai.progX, b.z - ai.progZ) < 1;
  ai.progAt = t; ai.progX = b.x; ai.progZ = b.z;
  return stuck;
}
// outside the zone and not already heading into it: go now
function botOutsideZone(room, b, ai) {
  const zn = room.zone;
  return !!zn && Math.hypot(b.x - zn.x, b.z - zn.z) > zn.r * 0.9 && Math.hypot(ai.wpX - zn.toX, ai.wpZ - zn.toZ) > zn.toR;
}

function updateBots(room, t, dt) {
  const { map, players } = room;
  const sk = BOT_SKILLS[room.settings.skill];
  for (const b of players.values()) {
    if (!b.isBot || !b.alive || b.downed) continue; // down: lies still until revived or out
    const ai = b.ai;

    if (t >= ai.nextThink) {
      ai.nextThink = t + 300 + Math.random() * 300;
      ai.errYaw = (Math.random() - 0.5) * sk.err;
      ai.errPitch = (Math.random() - 0.5) * sk.err * 0.5;

      // keep current target while visible; otherwise pick the closest visible enemy
      let best = ai.target && ai.target.alive && hasLOS(b, ai.target) ? ai.target : null;
      if (!best) {
        let bd = 45;
        for (const p of players.values()) {
          if (!foes(b, p) || !p.alive || p.protectedUntil > t) continue;
          const d = Math.hypot(p.x - b.x, p.z - b.z);
          if (d < bd && hasLOS(b, p)) { bd = d; best = p; }
        }
      }
      if (best && best !== ai.target) ai.seenAt = t; // reaction time starts when a new target appears
      ai.target = best;

      // hurt → fall back behind cover until health regenerates
      if (!ai.retreat && best && b.hp < 45 && Math.random() < sk.cover) {
        const spot = coverSpot(b, best);
        if (spot) { ai.retreat = true; ai.wpX = spot[0]; ai.wpZ = spot[1]; ai.wpUntil = t + 6000; }
      }
      if (ai.retreat && (b.hp >= 80 || t >= ai.wpUntil + 8000)) ai.retreat = false;

      if (best && !ai.retreat) {
        if (t >= ai.strafeUntil) {
          ai.strafe = Math.random() < 0.5 ? -1 : 1;
          ai.strafeUntil = t + 500 + Math.random() * 900;
          // crouch to shoot at range sometimes; stand back up to move
          const d = Math.hypot(best.x - b.x, best.z - b.z);
          b.stance = d > 12 && Math.random() < sk.crouch ? 'crouch' : 'stand';
        }
      } else if (!ai.retreat && (t >= ai.wpUntil || Math.hypot(ai.wpX - b.x, ai.wpZ - b.z) < 2.5 || botStuck(b, t) || botOutsideZone(room, b, ai))) {
        b.stance = 'stand';
        if (room.zone) { // battle royale: wander inside where the zone is heading
          const zn = room.zone, a = Math.random() * Math.PI * 2, rr = Math.random() * Math.max(5, zn.toR * 0.8);
          ai.wpX = clamp(zn.toX + Math.cos(a) * rr, -map.half + 4, map.half - 4);
          ai.wpZ = clamp(zn.toZ + Math.sin(a) * rr, -map.half + 4, map.half - 4);
        } else {
          ai.wpX = (Math.random() * 2 - 1) * (map.half - 4);
          ai.wpZ = (Math.random() * 2 - 1) * (map.half - 4);
        }
        ai.wpUntil = t + 8000;
      }
      // switch to the pistol if the main gun is reloading and the enemy is close
      b.cur = ai.reloadUntil > t && best && Math.hypot(best.x - b.x, best.z - b.z) < 10 && b.slots[1] ? 1 : 0;
    }

    let mx = 0, mz = 0;
    let speed = MOVE_SPEED * (b.stance === 'crouch' ? 0.45 : 0.75);
    const atCover = ai.retreat && Math.hypot(ai.wpX - b.x, ai.wpZ - b.z) < 1.2;

    if (ai.retreat && !atCover) {
      // run to cover (no shooting on the way)
      b.stance = 'stand';
      const dx = ai.wpX - b.x, dz = ai.wpZ - b.z, d = Math.hypot(dx, dz) || 1;
      mx = dx / d; mz = dz / d; speed = MOVE_SPEED * 0.9;
      b.yaw = lerpAngle(b.yaw, Math.atan2(-dx, -dz), Math.min(1, dt * 6));
    } else if (atCover) {
      b.stance = 'crouch'; // wait it out
      if (ai.target) b.yaw = lerpAngle(b.yaw, Math.atan2(-(ai.target.x - b.x), -(ai.target.z - b.z)), Math.min(1, dt * 4));
    } else if (ai.target && ai.target.alive) {
      const tp = ai.target;
      const dx = tp.x - b.x, dz = tp.z - b.z;
      const d = Math.hypot(dx, dz) || 1;
      const desiredYaw = Math.atan2(-dx, -dz);
      b.yaw = lerpAngle(b.yaw, desiredYaw + ai.errYaw, Math.min(1, dt * 8));
      const desiredPitch = Math.atan2(tp.y + 1.2 - (b.y + STANCES[b.stance].eye), d);
      b.pitch = clamp(lerpAngle(b.pitch, desiredPitch + ai.errPitch, Math.min(1, dt * 8)), -1.4, 1.4);

      // strafe + keep a range that suits the gun (shotgun/SMG close, sniper far)
      const w = b.slots[b.cur];
      const [nearR, farR] = w === 'shotgun' ? [3, 8] : w === 'smg' ? [5, 14] : w === 'sniper' ? [18, 40] : [7, 18];
      const fx = -Math.sin(b.yaw), fz = -Math.cos(b.yaw);
      if (b.stance === 'stand') { mx = -fz * ai.strafe; mz = fx * ai.strafe; } // strafe-peek
      if (d > farR) { mx += fx * 0.9; mz += fz * 0.9; }
      else if (d < nearR) { mx -= fx * 0.8; mz -= fz * 0.8; }

      // fire in bursts once reaction time has passed
      const wp = weaponOf(b);
      if (t >= ai.nextShot && t >= ai.reloadUntil && t - ai.seenAt >= sk.react && hasLOS(b, tp) && Math.abs(angleDiff(b.yaw, desiredYaw)) < 0.3) {
        botFire(b, tp, sk);
        if (wp.auto && ai.burst > 0) { ai.burst--; ai.nextShot = t + wp.fireMs; }
        else {
          ai.burst = wp.auto ? sk.burst[0] + Math.floor(Math.random() * (sk.burst[1] - sk.burst[0] + 1)) : 0;
          ai.nextShot = t + Math.max(wp.fireMs, sk.gap[0] + Math.random() * (sk.gap[1] - sk.gap[0]));
        }
      }
    } else {
      // wander to waypoint
      const dx = ai.wpX - b.x, dz = ai.wpZ - b.z;
      const d = Math.hypot(dx, dz) || 1;
      mx = dx / d; mz = dz / d;
      speed = MOVE_SPEED * 0.6;
      b.yaw = lerpAngle(b.yaw, Math.atan2(-dx, -dz), Math.min(1, dt * 5));
      b.pitch = lerpAngle(b.pitch, 0, Math.min(1, dt * 5));
    }

    const ml = Math.hypot(mx, mz);
    if (ml > 0.001) {
      b.x += (mx / ml) * speed * dt;
      b.z += (mz / ml) * speed * dt;
      [b.x, b.z] = collide(b.x, b.z, P_RADIUS, map);
    }
    b.y = 0;
  }
}

/* --------------------------------------------------------------- snapshot */
function snapshotPlayers(room) {
  const out = [];
  for (const p of room.players.values()) {
    out.push({
      i: p.id, n: p.name, c: p.color, sp: p.protectedUntil > now() ? 1 : 0,
      x: r2(p.x), y: r2(p.y), z: r2(p.z),
      w: r3(p.yaw), h: r3(p.pitch),
      hp: Math.round(p.hp), k: p.kills, d: p.deaths,
      a: p.alive ? 1 : 0, b: p.isBot ? 1 : 0,
      g: p.slots[p.cur], s: p.stance, l: r2(p.lean), tm: room.settings.mode === 'tdm' ? p.team : undefined, sq: squadsOn(room) ? p.team : undefined, dn: p.downed ? 1 : undefined, rv: p.reviveBy ? Math.max(0, Math.round(p.reviveUntil - now())) : undefined, v: p.car || undefined, st: p.car ? p.seat : undefined,
    });
  }
  return out;
}

/* ------------------------------------------------------------------- comms */
function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(room, obj) {
  const data = JSON.stringify(obj);
  for (const p of room.players.values()) {
    if (p.ws && p.ws.readyState === 1) p.ws.send(data);
  }
}

/* ------------------------------------------------------------- http static */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/index.html';

    if (pathname === '/api/invite') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
      // every network this PC is on; the one the browser used comes first when it's one of them
      const host = String(req.headers.host || '').split(':')[0];
      const lan = lanAddrs().map((a) => ({ name: a.name, url: `http://${a.ip}:${PORT}`, ip: a.ip })).sort((a, b) => (b.ip === host) - (a.ip === host));
      return res.end(JSON.stringify({ url: tunnelUrl || (lan[0] ? lan[0].url : ''), online: !!tunnelUrl, lan }));
    }

    if (pathname === '/api/rooms') { // public rooms for the menu's room browser
      const list = [...rooms.values()].filter((r) => !r.settings.private).map((r) => ({
        code: r.code, host: (r.players.get(r.hostId) || {}).name || '?', map: r.settings.mode === 'br' ? BR_MAP.name : MAPS[r.settings.map].name,
        mode: r.settings.mode, players: humansOf(r).length, max: r.settings.maxPlayers, phase: r.phase,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
      return res.end(JSON.stringify(list));
    }

    let filePath, root;
    if (pathname.startsWith('/vendor/three/addons/')) {
      root = THREE_ADDONS;
      filePath = path.join(THREE_ADDONS, pathname.slice('/vendor/three/addons/'.length));
    } else if (pathname.startsWith('/vendor/three/')) {
      root = THREE_BUILD;
      filePath = path.join(THREE_BUILD, pathname.slice('/vendor/three/'.length));
    } else {
      root = PUBLIC_DIR;
      filePath = path.join(PUBLIC_DIR, pathname);
    }
    if (filePath !== root && !filePath.startsWith(root + path.sep)) {
      res.writeHead(403); return res.end('Forbidden');
    }
    fs.readFile(filePath, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(buf);
    });
  } catch (e) {
    res.writeHead(500); res.end('Error');
  }
});

/* --------------------------------------------------------------- websocket */
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

function dropBot(room) {
  const b = [...room.players.values()].find((p) => p.isBot);
  if (!b) return;
  room.players.delete(b.id);
  broadcast(room, { t: 'leave', id: b.id });
}

function sendWelcome(p) {
  const room = p.room;
  send(p.ws, {
    t: 'welcome',
    id: p.id,
    color: p.color,
    code: room.code,
    ...mapPayload(room),
    eye: EYE,
    ktw: room.settings.ktw,
    mode: room.settings.mode,
    timeLeft: room.endsAt ? Math.max(0, room.endsAt - now()) : 0,
    spectate: !p.alive,
    loot: room.loot ? [...room.loot.values()] : undefined,
    cars: room.cars ? carsPayload(room) : undefined, car: room.cars ? CAR : undefined,
    smokes: room.smokes ? room.smokes.map((sm) => ({ x: sm.x, z: sm.z, left: sm.until - now() })) : undefined,
    attach: ATTACH, heals: HEALS, throws: THROWS, boostRate: BOOST_RATE, bagSlots: BAG_SLOTS, pickupRange: PICKUP_RANGE,
    team: room.settings.mode === 'tdm' ? p.team : null,
    squad: squadsOn(room) ? p.team : null,
    weapons: WEAPONS,
    gear: GEAR,
    botSkill: room.settings.skill,
    stances: STANCES,
    players: snapshotPlayers(room),
  });
  sendInv(p);
}

// each human gets the lobby state (who's in, ready, teams, host settings)
function sendLobby(room) {
  const base = {
    t: 'lobby', code: room.code, host: room.hostId, phase: room.phase, settings: room.settings,
    maps: MAPS.map((m) => ({ name: m.name, half: m.half, boxes: m.boxes, ground: m.theme.ground[0] })), // for the map cards
    skills: Object.keys(BOT_SKILLS), ktws: KTW_OPTIONS, options: OPTIONS,
    players: humansOf(room).map((p) => ({ i: p.id, n: p.name, ready: p.ready, side: p.side, vote: p.vote, squad: p.squad })),
  };
  for (const p of humansOf(room)) send(p.ws, { ...base, you: p.id });
}

const cleanText = (v, max) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
function systemChat(room, text) { broadcast(room, { t: 'chat', n: '', text }); }

function addHuman(room, ws, rawName) {
  let name = cleanText(rawName, 16).replace(/[^\w \-.\u00c0-\uffff]/g, '').trim();
  if (!name) name = 'Player ' + nextId;
  const p = makePlayer(room, name, COLORS[room.nextColor++ % COLORS.length], ws, false);
  p.side = smallerTeam(room);
  ws._player = p;
  room.players.set(p.id, p);
  if (!room.hostId) room.hostId = p.id;
  systemChat(room, name + ' joined');
  if (room.phase === 'playing') { // drop straight into the running match
    p.team = room.settings.mode === 'tdm' ? p.side : null;
    if (p.team !== null) p.color = TEAM_COLORS[p.team];
    p.money = room.settings.money;
    if (isBr(room)) { p.alive = false; p.respawnAt = Infinity; sendWelcome(p); return; } // no joining a battle royale halfway: watch
    respawn(p);
    sendWelcome(p);
  } else {
    p.alive = false; // waiting in the lobby: can't move, shoot or buy
    sendLobby(room);
  }
}

// host-only lobby settings; anything invalid is ignored
function applySettings(room, m) {
  const st = room.settings;
  if (Number.isInteger(m.map) && m.map >= 0 && m.map < MAPS.length) st.map = m.map;
  if (m.mode === 'ffa' || m.mode === 'tdm' || m.mode === 'br') st.mode = m.mode;
  if (Object.hasOwn(BOT_SKILLS, m.skill)) st.skill = m.skill;
  if (KTW_OPTIONS.includes(m.ktw)) st.ktw = m.ktw;
  if (OPTIONS.maxPlayers.includes(m.maxPlayers) && m.maxPlayers >= humansOf(room).length) st.maxPlayers = m.maxPlayers;
  if (Number.isInteger(m.bots) && m.bots >= 0 && m.bots <= MAX_PLAYERS - 1) st.bots = m.bots;
  st.bots = Math.min(st.bots, st.maxPlayers - 1);
  for (const k of ['time', 'money', 'respawn', 'squad']) if (OPTIONS[k].includes(m[k])) st[k] = m[k];
  for (const k of ['ff', 'private', 'vote', 'brRespawn']) if (typeof m[k] === 'boolean') st[k] = m[k];
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws._player = null;

  ws.msgWindow = 0; ws.msgCount = 0;
  ws.on('message', (data) => {
    // flood limit: a client sending far more than any real game needs is dropped
    const tNow = now();
    if (tNow - ws.msgWindow >= 1000) { ws.msgWindow = tNow; ws.msgCount = 0; }
    if (++ws.msgCount > MAX_MSGS_PER_SEC) { ws.terminate(); return; }
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const pl = ws._player;
    const room = pl && pl.room;
    const inLobby = room && room.phase === 'lobby';

    switch (m.t) {
      case 'create': {
        if (pl) return; // already in a room
        addHuman(makeRoom(), ws, m.name);
        break;
      }
      case 'join': {
        if (pl) return;
        const code = String(m.room || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
        const r = rooms.get(code);
        if (!r) return send(ws, { t: 'error', why: 'Room ' + (code || '?') + ' not found' });
        if (humansOf(r).length >= r.settings.maxPlayers) return send(ws, { t: 'full' });
        if (r.players.size >= r.settings.maxPlayers) dropBot(r); // a bot gives its slot to a human
        addHuman(r, ws, m.name);
        break;
      }
      case 'ready': {
        if (!inLobby) return;
        pl.ready = !!m.on;
        if (humansOf(room).every((p) => p.ready)) startMatch(room); // everyone ready: go
        else sendLobby(room);
        break;
      }
      case 'vote': {
        if (!inLobby || !Number.isInteger(m.map) || m.map < 0 || m.map >= MAPS.length) return;
        pl.vote = m.map;
        sendLobby(room);
        break;
      }
      case 'ping':
        send(ws, { t: 'pong', c: Number(m.c) || 0 });
        break;
      case 'squad': { // pick a squad in the lobby (null = put me anywhere)
        if (!inLobby) return;
        const i = m.squad;
        if (i === null) pl.squad = null;
        else if (Number.isInteger(i) && i >= 0 && i < squadCount(room) && humansOf(room).filter((p) => p !== pl && p.squad === i).length < room.settings.squad) pl.squad = i;
        sendLobby(room);
        break;
      }
      case 'side': {
        if (!inLobby) return;
        pl.side = m.side ? 1 : 0;
        sendLobby(room);
        break;
      }
      case 'settings': {
        if (!inLobby || room.hostId !== pl.id) return;
        applySettings(room, m);
        sendLobby(room);
        break;
      }
      case 'start': {
        if (!inLobby || room.hostId !== pl.id) return;
        startMatch(room);
        break;
      }
      case 'chat': {
        if (!pl) return;
        const text = cleanText(m.text, 120);
        const t = now();
        if (!text || t - pl.lastChatAt < 500) return;
        pl.lastChatAt = t;
        broadcast(room, { t: 'chat', n: pl.name, text, tm: room.settings.mode === 'tdm' ? pl.team : undefined });
        break;
      }

      case 'state': {
        if (!pl || !pl.alive) return;
        const map = room.map;
        const t = now();
        if (t - pl.lastStateAt < 25) return; // cap state rate at 40 Hz (kills spam exploits)
        // soft anti-cheat: clamp per-update travel distance
        const dt = clamp(t - (pl.lastStateAt || t - TICK_MS), 10, 300) / 1000;
        if (pl.car) { carState(pl, m, dt); pl.lastStateAt = t; break; }
        const maxD = MOVE_SPEED * dt * (pl.downed ? 0.4 : 1.6) + 0.15; // the downed only crawl
        let dx = (Number(m.x) || 0) - pl.x;
        let dz = (Number(m.z) || 0) - pl.z;
        const dist = Math.hypot(dx, dz);
        if (dist > maxD && dist > 0) { const s = maxD / dist; dx *= s; dz *= s; }
        // no walking through walls: stop where the path first meets a box, then keep the body out of it
        const step = Math.hypot(dx, dz);
        if (step > 1e-6) {
          const hit = rayBoxes2D(map, pl.x, pl.z, dx / step, dz / step, step);
          if (hit < step) { const s = Math.max(0, hit - 0.05) / step; dx *= s; dz *= s; }
        }
        [pl.x, pl.z] = collide(pl.x + dx, pl.z + dz, P_RADIUS, map);
        pl.y = clamp(Number(m.y) || 0, 0, 3.5);
        pl.yaw = Number(m.yaw) || 0;
        pl.pitch = clamp(Number(m.pitch) || 0, -1.55, 1.55);
        if (STANCES[m.stance]) pl.stance = pl.downed ? 'prone' : m.stance;
        // lean (Q/E): only standing/crouched, and never so far the head pokes into a wall
        pl.lean = pl.stance === 'prone' ? 0 : clamp(Number(m.lean) || 0, -1, 1);
        if (pl.lean) {
          const [lx, lz] = leanShift(pl);
          const [hx, hz] = collide(pl.x + lx, pl.z + lz, 0.2, map);
          if (Math.abs(hx - pl.x - lx) + Math.abs(hz - pl.z - lz) > 0.01) pl.lean = 0;
        }
        pl.lastStateAt = t;
        break;
      }

      case 'shoot':
        handleShoot(pl, m);
        break;
      case 'reload':
        handleReload(pl);
        break;
      case 'pickup':
        handlePickup(pl, m.id);
        break;
      case 'equip':
        handleEquip(pl, m.bag, m.slot);
        break;
      case 'unequip':
        if (pl && ['grip', 'scope', 'mag'].includes(m.part)) handleUnequip(pl, m.slot, m.part);
        break;
      case 'drop':
        handleDrop(pl, m);
        break;
      case 'revive': // hold F next to a downed squadmate (no id: let go)
        if (pl) handleRevive(pl, m.id);
        break;
      case 'throw':
        handleThrow(pl, m);
        break;
      case 'car': // get in (id) or out (no id)
        if (pl && pl.car) leaveCar(pl, true);
        else if (pl) enterCar(pl, Number(m.id));
        break;
      case 'heal':
        handleHeal(pl, m.k || 'medkit');
        break;
      case 'buy':
        handleBuy(pl, String(m.w));
        break;
      case 'switch':
        handleSwitch(pl, m.slot);
        break;
    }
  });

  ws.on('close', () => {
    const pl = ws._player;
    if (!pl) return;
    const room = pl.room;
    ws._player = null;
    leaveCar(pl, false);
    room.players.delete(pl.id);
    if (room.phase === 'playing' && squadsOn(room) && pl.team !== null) wipeIfAllDown(room, squadKey(pl));
    const humans = humansOf(room);
    if (!humans.length) { // last human left: the room goes away
      clearTimeout(room.endTimer);
      rooms.delete(room.code);
      return;
    }
    if (room.hostId === pl.id) room.hostId = humans[0].id;
    broadcast(room, { t: 'leave', id: pl.id });
    systemChat(room, pl.name + ' left');
    if (room.phase === 'lobby') {
      if (humans.every((p) => p.ready)) startMatch(room);
      else sendLobby(room);
    }
  });
  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

// startup self-check: every spawn point must be clear of obstacles on its map
for (const m of [...MAPS, BR_MAP]) {
  for (const [sx, sz] of m.spawns) {
    const [cx, cz] = collide(sx, sz, P_RADIUS, m);
    if (cx !== sx || cz !== sz) throw new Error(`Map "${m.name}": spawn ${sx},${sz} is inside an obstacle`);
  }
}

/* --------------------------------------------------------------- game loop */
setInterval(() => {
  const t = now();
  const dt = TICK_MS / 1000;
  for (const room of rooms.values()) if (room.phase === 'playing') tickRoom(room, t, dt);
}, TICK_MS);

function tickRoom(room, t, dt) {
  if (room.endsAt && t >= room.endsAt && !room.matchEnded) endMatch(room, leaderName(room));
  const br = isBr(room);
  if (br && !room.matchEnded) updateZone(room, t);
  for (const p of room.players.values()) {
    if (!p.alive && t >= p.respawnAt) respawn(p);
    // health regen: 10s without damage, then +REGEN_HP every 2s (clients read hp from snapshots). Battle royale heals with med kits.
    if (!br && p.alive && p.hp < START_HP && t - p.lastHurtAt >= REGEN_DELAY_MS && t >= p.nextRegenAt) {
      p.hp = Math.min(START_HP, p.hp + REGEN_HP);
      p.nextRegenAt = t + REGEN_EVERY_MS;
    }
    if (br && p.alive && !p.downed && p.boost > 0) { // boost heals slowly as it drains (paused while down)
      const d = Math.min(p.boost, BOOST_RATE * dt);
      p.boost -= d;
      p.hp = Math.min(START_HP, p.hp + d);
    }
  }
  updateBots(room, t, dt);
  if (room.cars) updateCars(room, t);
  if (squadsOn(room)) updateDowned(room, t, dt);
  if (room.nades && room.nades.length) updateNades(room, t, dt);
  if (room.smokes && room.smokes.length) room.smokes = room.smokes.filter((sm) => sm.until > t);
  broadcast(room, { t: 'snap', ps: snapshotPlayers(room), zone: br ? zoneInfo(room) : undefined, cars: room.cars ? carsPayload(room) : undefined,
    nades: room.nades && room.nades.length ? room.nades.map((n) => ({ i: n.id, k: n.k, x: r2(n.x), y: r2(n.y), z: r2(n.z) })) : undefined });
}

// this PC's home-network addresses, Wi-Fi first (where friends' phones and laptops usually are);
// virtual adapters (VMs, WSL, Docker) are left out because nobody else can reach them
function lanAddrs() {
  const out = [];
  for (const [name, list] of Object.entries(require('os').networkInterfaces())) {
    if (/vEthernet|VirtualBox|VMware|WSL|Docker|Hyper-V|Loopback|Bluetooth|vboxnet|utun|tailscale/i.test(name)) continue;
    for (const n of list || []) if (n.family === 'IPv4' && !n.internal) out.push({ name, ip: n.address });
  }
  const wifi = (a) => (/wi-?fi|wlan|wireless|^en0$/i.test(a.name) ? 0 : 1);
  return out.sort((a, b) => wifi(a) - wifi(b));
}

/* ------------------------------------------------------------ invite link */
// `npm run online` starts a free Cloudflare quick tunnel (needs cloudflared installed) so friends
// outside your Wi-Fi can join; the public https URL is shown in the menu's invite button.
let tunnelUrl = '';
let cf = null;
function startTunnel() {
  if (cf) return cf; // already online
  const { spawn } = require('child_process');
  cf = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', 'http://localhost:' + PORT], { stdio: ['ignore', 'pipe', 'pipe'] });
  const scan = (buf) => {
    const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !tunnelUrl) {
      tunnelUrl = m[0];
      console.log('  Online:  ' + tunnelUrl + '   <- invite link for friends anywhere\n');
    }
  };
  cf.stdout.on('data', scan);
  cf.stderr.on('data', scan);
  cf.on('error', () => {
    cf = null; tunnelUrl = '';
    console.log('  Online:  cloudflared not found. Install it once with:');
    console.log('           winget install --id Cloudflare.cloudflared');
    console.log('           then run `npm run online` again.\n');
  });
  cf.on('exit', () => { tunnelUrl = ''; cf = null; });
  const stop = () => { try { cf.kill(); } catch {} process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return cf;
}

server.listen(PORT, () => {
  console.log('');
  console.log('  ARENA FPS server running');
  console.log('  Local:   http://localhost:' + PORT);
  for (const a of lanAddrs()) console.log('  Network: http://' + a.ip + ':' + PORT + '   <- friends on your ' + a.name + ' network');
  console.log('');
  if (process.argv.includes('--online')) startTunnel();
});
