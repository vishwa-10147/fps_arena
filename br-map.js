/* ============================================================================
 * Battle royale map: a 400 x 400 m open area, generated from a fixed seed so
 * every match (and every client) gets the same layout.
 *
 * Everything solid is an axis-aligned box (the server's collision and bullets only
 * know boxes on flat ground). Roofs and tree tops are decoration the client draws.
 * ==========================================================================*/
'use strict';

// small seeded random generator (mulberry32)
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HALF = 200;
const WALL = 0x9c9484, ROCK = 0x7b7f82, TRUNK = 0x6b4a2e, CONTAINER = [0xb5532f, 0x2f6fb5, 0x3f8f4a, 0xc9a13a];
const CRATE = 0xa4713d; // same colour as the arena crates: the client gives it the crate texture

function generateBrMap(seed = 47) {
  const r = rng(seed);
  const rand = (a, b) => a + r() * (b - a);
  const boxes = [], roofs = [], lootSpots = [], spawns = [];
  const taken = []; // footprints (with margin) already used, so things don't overlap
  const free = (x, z, w, d, m = 2) => Math.abs(x) + w / 2 < HALF - 4 && Math.abs(z) + d / 2 < HALF - 4 &&
    !taken.some((t) => Math.abs(t.x - x) < (t.w + w) / 2 + m && Math.abs(t.z - z) < (t.d + d) / 2 + m);
  const place = (w, d, m, tries = 60) => {
    for (let i = 0; i < tries; i++) {
      const x = Math.round(rand(-HALF + 10, HALF - 10)), z = Math.round(rand(-HALF + 10, HALF - 10));
      if (free(x, z, w, d, m)) { taken.push({ x, z, w, d }); return [x, z]; }
    }
    return null;
  };

  // houses: four walls with a wide doorway (bots have no pathfinding), a flat roof drawn on top, loot inside
  const T = 0.4, H = 3.6, DOOR = 3;
  for (let i = 0; i < 22; i++) {
    const w = Math.round(rand(9, 15)), d = Math.round(rand(8, 12));
    const at = place(w, d, 6);
    if (!at) continue;
    const [x, z] = at;
    const side = Math.floor(r() * 4); // which wall has the doorway
    const wall = (bx, bz, bw, bd) => boxes.push({ x: bx, z: bz, w: bw, d: bd, h: H, c: WALL, k: 'wall' });
    const horiz = (zz, door) => { // wall along x at z = zz
      if (!door) return wall(x, zz, w, T);
      const seg = (w - DOOR) / 2;
      wall(x - w / 2 + seg / 2, zz, seg, T);
      wall(x + w / 2 - seg / 2, zz, seg, T);
    };
    const vert = (xx, door) => { // wall along z at x = xx
      if (!door) return wall(xx, z, T, d - 2 * T);
      const seg = (d - 2 * T - DOOR) / 2;
      wall(xx, z - (d - 2 * T) / 2 + seg / 2, T, seg);
      wall(xx, z + (d - 2 * T) / 2 - seg / 2, T, seg);
    };
    horiz(z - d / 2 + T / 2, side === 0);
    horiz(z + d / 2 - T / 2, side === 1);
    vert(x - w / 2 + T / 2, side === 2);
    vert(x + w / 2 - T / 2, side === 3);
    roofs.push({ x, z, w, d, h: H });
    if (r() < 0.6) boxes.push({ x: x + rand(-w / 4, w / 4), z: z + rand(-d / 4, d / 4), w: 1.4, d: 1.4, h: 1.4, c: CRATE });
    for (let k = 0; k < 3; k++) lootSpots.push([x + rand(-w / 2 + 1.5, w / 2 - 1.5), z + rand(-d / 2 + 1.5, d / 2 - 1.5)]);
  }

  // shipping containers, alone or in small stacks of rows
  for (let i = 0; i < 18; i++) {
    const along = r() < 0.5, w = along ? 6 : 2.5, d = along ? 2.5 : 6;
    const at = place(w, d, 3);
    if (!at) continue;
    boxes.push({ x: at[0], z: at[1], w, d, h: 2.6, c: CONTAINER[i % CONTAINER.length], k: 'container' });
    lootSpots.push([at[0] + (along ? 0 : 2.5), at[1] + (along ? 2.5 : 0)]);
  }

  // rocks for cover in the open
  for (let i = 0; i < 45; i++) {
    const w = rand(1.6, 4), d = rand(1.6, 4);
    const at = place(w, d, 2);
    if (at) boxes.push({ x: at[0], z: at[1], w: +w.toFixed(1), d: +d.toFixed(1), h: +rand(1.1, 2.4).toFixed(1), c: ROCK, k: 'rock' });
  }

  // trees: a solid trunk; the leaves start above head height so they never hide anyone
  for (let i = 0; i < 140; i++) {
    const at = place(0.7, 0.7, 1.5);
    if (at) boxes.push({ x: at[0], z: at[1], w: 0.7, d: 0.7, h: 7, c: TRUNK, k: 'tree' });
  }

  // loot out in the open too
  for (let i = 0; i < 60; i++) lootSpots.push([Math.round(rand(-HALF + 8, HALF - 8)), Math.round(rand(-HALF + 8, HALF - 8))]);

  // spawn points: clear ground, spread over the map
  for (let i = 0; spawns.length < 48 && i < 2000; i++) {
    const x = Math.round(rand(-HALF + 8, HALF - 8)), z = Math.round(rand(-HALF + 8, HALF - 8));
    if (free(x, z, 2, 2, 1)) spawns.push([x, z]);
  }

  // cars park in the open; made last so everything above keeps the same layout for this seed
  const carSpots = [];
  for (let i = 0; i < 14; i++) {
    const at = place(5, 5, 3);
    if (at) carSpots.push([at[0], at[1], +(r() * Math.PI * 2).toFixed(2)]);
  }

  return {
    name: 'Outlands', half: HALF, wallH: 5, br: true,
    theme: { ground: ['#7c8b58', '#72824f'], wall: 0x8f8a7c, skyTop: 0x4a8fd6, haze: 0xc6d3c2, fog: [70, 210] },
    spawns, boxes, roofs, lootSpots, carSpots,
  };
}

module.exports = { generateBrMap };
