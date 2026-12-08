/* ============================================================================
 * ARENA FPS — end-to-end server test
 * Simulates two human clients over real WebSockets:
 *   1. both join (bots should spawn to fill the arena)
 *   2. Alice runs up to Bob
 *   3. Alice shoots Bob until he dies
 *   4. verify kill feed, score, and Bob's respawn
 * Also checks the HTTP layer serves index.html and the three.js module.
 * Run with the server NOT already running (it boots its own on port 3123).
 * ==========================================================================*/
'use strict';

const { spawn } = require('child_process');
const http = require('http');

const PORT = 3123;
const URL = `http://localhost:${PORT}`;
let passed = 0, failed = 0;

function ok(cond, label) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ FAIL: ' + label); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpGet(path) {
  return new Promise((resolve, reject) => {
    http.get(URL + path, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.status || res.statusCode, body, headers: res.headers }));
    }).on('error', reject);
  });
}

class Client {
  // first = the opening message: { t: 'create' } or { t: 'join', room }
  constructor(name, first = { t: 'create' }, port = PORT) {
    this.name = name;
    this.events = [];
    this.ws = new WebSocket(`ws://localhost:${port}/ws`);
    this.ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      this.events.push(m);
      if (m.t === 'welcome') this.welcome = m;
      if (m.t === 'snap') this.lastSnap = m;
      if (m.t === 'lobby') this.lobby = m;
    };
    this.ws.onopen = () => this.ws.send(JSON.stringify({ ...first, name }));
  }
  send(o) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(o)); }
  waitFor(pred, timeoutMs, label, soft = false) { // soft: a timeout just returns null
    return new Promise((resolve) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const found = this.events.find(pred);
        if (found) { clearInterval(iv); resolve(found); }
        else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); if (!soft) { console.log(`  ✗ TIMEOUT waiting for: ${label}`); failed++; } resolve(null); }
      }, 25);
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

/* mirror of server LOS math, used to aim reliably in the test */
const BOXES_NOTE = 'boxes arrive from welcome payload';
function rayBoxes2D(boxes, ox, oz, dx, dz, maxD, H = 30) {
  let best = maxD;
  if (dx > 1e-9) best = Math.min(best, (H - ox) / dx);
  else if (dx < -1e-9) best = Math.min(best, (-H - ox) / dx);
  if (dz > 1e-9) best = Math.min(best, (H - oz) / dz);
  else if (dz < -1e-9) best = Math.min(best, (-H - oz) / dz);
  for (const b of boxes) {
    const minX = b.x - b.w / 2, maxX = b.x + b.w / 2, minZ = b.z - b.d / 2, maxZ = b.z + b.d / 2;
    let tmin = 0, tmax = Infinity;
    if (Math.abs(dx) < 1e-9) { if (ox < minX || ox > maxX) continue; }
    else { let t1 = (minX - ox) / dx, t2 = (maxX - ox) / dx; if (t1 > t2) [t1, t2] = [t2, t1]; tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2); }
    if (Math.abs(dz) < 1e-9) { if (oz < minZ || oz > maxZ) continue; }
    else { let t1 = (minZ - oz) / dz, t2 = (maxZ - oz) / dz; if (t1 > t2) [t1, t2] = [t2, t1]; tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2); }
    if (tmax < tmin || tmax < 0) continue;
    const t = tmin >= 0 ? tmin : null;
    if (t !== null && t < best) best = t;
  }
  return best;
}

// c walks toward (x, z) until within reach, sidestepping when something is in the way; false = stuck for good
async function walkTo(c, me, x, z, reach, ms = 25000) {
  let side = 1, stuck = 0, last = null, flips = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const p = me(), dx = x - p.x, dz = z - p.z, L = Math.hypot(dx, dz);
    if (L < reach) return true;
    stuck = last && Math.hypot(p.x - last.x, p.z - last.z) < 0.05 ? stuck + 1 : 0;
    last = p;
    if (stuck > 8) { side = -side; stuck = 0; if (++flips > 6) return false; }
    const clear = rayBoxes2D(c.welcome.boxes, p.x, p.z, dx / L, dz / L, L, c.welcome.arena.half) >= L - 0.1;
    const step = Math.min(0.6, L), sx = clear ? 0 : -dz / L * 0.6 * side, sz = clear ? 0 : dx / L * 0.6 * side;
    c.send({ t: 'state', x: p.x + dx / L * step + sx, y: 0, z: p.z + dz / L * step + sz, yaw: Math.atan2(-dx, -dz), pitch: 0 });
    await sleep(60);
  }
  return false;
}

// a walks up to b and fires at b's chest whenever the line is clear; returns how many clear shots were fired
async function duel(a, b, stop = () => false, ms = 15000) {
  const me = () => a.lastSnap && a.lastSnap.ps.find((p) => p.i === a.welcome.id);
  const them = () => a.lastSnap && a.lastSnap.ps.find((p) => p.i === b.welcome.id);
  let shots = 0, side = 1, stuck = 0, last = null;
  const t0 = Date.now();
  while (Date.now() - t0 < ms && shots < 8 && !stop()) {
    const p = me(), q = them();
    if (!p || !q || !q.a) { await sleep(50); continue; }
    // walls really block now: if we stop making progress, go around the other way
    stuck = last && Math.hypot(p.x - last.x, p.z - last.z) < 0.1 ? stuck + 1 : 0;
    last = p;
    if (stuck > 10) { side = -side; stuck = 0; }
    const dx = q.x - p.x, dz = q.z - p.z, L = Math.hypot(dx, dz) || 1;
    const clear = rayBoxes2D(a.welcome.boxes, p.x, p.z, dx / L, dz / L, L, a.welcome.arena.half) >= L - 0.1;
    if (L > 3 || !clear) { // close in (sidestep when blocked)
      const step = Math.min(0.9, L);
      const sx = clear ? 0 : -dz / L * 0.9 * side, sz = clear ? 0 : dx / L * 0.9 * side;
      a.send({ t: 'state', x: p.x + (dx / L) * step + sx, y: 0, z: p.z + (dz / L) * step + sz, yaw: Math.atan2(-dx, -dz), pitch: 0 });
      await sleep(45); continue;
    }
    const dy = 1.2 - 1.6, L3 = Math.hypot(dx, dy, dz);
    a.send({ t: 'state', x: p.x, y: 0, z: p.z, yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, L) }); // face the target, like a real client
    await sleep(30);
    a.send({ t: 'shoot', dir: [dx / L3, dy / L3, dz / L3] });
    shots++;
    await sleep(260);
  }
  return shots;
}

async function main() {
  console.log('\nARENA FPS e2e test\n------------------');

  // --- HTTP layer ---
  const idx = await httpGet('/');
  ok(idx.status === 200 && idx.body.includes('ARENA'), 'GET / serves index.html');
  const three = await httpGet('/vendor/three/three.module.js');
  ok(three.status === 200 && three.body.length > 100000, `GET /vendor/three/three.module.js (${three.body.length} bytes)`);
  const css = await httpGet('/style.css');
  ok(css.status === 200, 'GET /style.css');
  const glb = await new Promise((res) => http.get(URL + '/models/Soldier.glb', (r) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => res({ status: r.statusCode, buf: Buffer.concat(c) })); }));
  ok(glb.status === 200 && glb.buf.slice(0, 4).toString() === 'glTF', `soldier model is served (${(glb.buf.length / 1048576).toFixed(1)} MB glTF)`);

  // --- join two players ---
  const alice = new Client('Alice');
  const lob = await alice.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Alice)');
  ok(lob && /^[A-Z]{4}$/.test(lob.code) && lob.host === lob.you, `Alice created room ${lob?.code} and is host`);
  ok(!alice.events.some((m) => m.t === 'inv' || m.t === 'welcome'), 'no game messages while waiting in the lobby');
  alice.send({ t: 'settings', ktw: 15, bots: 1 }); // the test server's default kills-to-win is 1 (for the match-end check)
  await alice.waitFor((m) => m.t === 'lobby' && m.settings.ktw === 15, 2000, 'settings applied');
  alice.send({ t: 'start' });
  await alice.waitFor((m) => m.t === 'welcome', 5000, 'welcome(Alice)');
  ok(!!alice.welcome, 'Alice received welcome');
  ok(Array.isArray(alice.welcome.boxes) && alice.welcome.boxes.length > 5, 'welcome includes map boxes (' + BOXES_NOTE + ')');
  ok(alice.welcome.weapons && alice.welcome.weapons.sniper && alice.welcome.mapName, 'welcome includes weapon table and map name (' + alice.welcome.mapName + ')');
  const inv0 = await alice.waitFor((m) => m.t === 'inv', 2000, 'inv(Alice)');
  ok(inv0 && inv0.money === 800 && inv0.slots[0] === 'pistol' && inv0.slots[1] === null, 'Alice starts with a pistol and $800');

  // --- buying ---
  const lastInv = () => [...alice.events].reverse().find((m) => m.t === 'inv');
  alice.send({ t: 'buy', w: 'sniper' });
  const fail = await alice.waitFor((m) => m.t === 'buyfail', 2000, 'buyfail(sniper)');
  ok(fail && /money/i.test(fail.why), 'buying a $1500 sniper with $800 is refused');
  alice.send({ t: 'buy', w: 'smg' });
  await alice.waitFor((m) => m.t === 'inv' && m.slots.includes('smg'), 2000, 'inv with smg');
  ok(lastInv().money === 200 && lastInv().slots[1] === 'smg' && lastInv().cur === 1, 'bought SMG: $200 left, SMG in slot 2 and in hand');
  alice.send({ t: 'switch', slot: 0 });
  await alice.waitFor((m) => m.t === 'inv' && m.cur === 0, 2000, 'switch to pistol');
  ok(lastInv().cur === 0, 'switching to slot 1 (pistol) works');
  alice.send({ t: 'switch', slot: 1 });
  await alice.waitFor((m) => m.t === 'inv' && m.cur === 1 && m.slots[1] === 'smg' && m !== inv0, 2000, 'switch back to smg');

  const bob = new Client('Bob', { t: 'join', room: lob.code });
  await bob.waitFor((m) => m.t === 'welcome', 5000, 'welcome(Bob)');
  ok(!!bob.welcome && bob.welcome.code === lob.code, 'Bob joined the running match by room code');

  // wait for a snapshot that actually contains Bob (avoid reading a stale one)
  const snapWithBob = await alice.waitFor(
    (m) => m.t === 'snap' && m.ps.some((p) => p.i === bob.welcome.id),
    3000, 'snapshot containing Bob'
  );
  ok(!!snapWithBob, 'Alice sees Bob in snapshots');

  const botCount = (snapWithBob || alice.lastSnap).ps.filter((p) => p.b).length;
  ok(botCount >= 1, `bots spawned to fill arena (${botCount} bots)`);

  const bobState = () => alice.lastSnap.ps.find((p) => p.i === bob.welcome.id);
  const aliceState = () => alice.lastSnap.ps.find((p) => p.i === alice.welcome.id);

  // --- Alice runs toward Bob until within 3m ---
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    const a = aliceState(), b = bobState();
    if (!a || !b) { await sleep(50); continue; }
    const dx = b.x - a.x, dz = b.z - a.z;
    const d = Math.hypot(dx, dz);
    if (d < 3) break;
    const step = Math.min(0.9, d);
    alice.send({ t: 'state', x: a.x + (dx / d) * step, y: 0, z: a.z + (dz / d) * step, yaw: Math.atan2(-dx, -dz), pitch: 0 });
    await sleep(40);
  }
  const bs0 = bobState(), as0 = aliceState();
  ok(bs0 && as0 && Math.hypot(bs0.x - as0.x, bs0.z - as0.z) < 4,
    `Alice approached Bob (final distance ${bs0 && as0 ? Math.hypot(bs0.x - as0.x, bs0.z - as0.z).toFixed(1) : '?'}m)`);

  // --- Alice shoots Bob until kill (with LOS-safe repositioning) ---
  let killed = null;
  for (let round = 0; round < 3 && !killed; round++) {
    // nudge sideways to shake cover, then fire
    for (let i = 0; i < 10 && !killed; i++) {
      const a = aliceState(), b = bobState();
      if (!a || !b) break;
      const ox = a.x, oz = a.z;
      const tx = b.x, tz = b.z;
      let vx = tx - ox, vz = tz - oz;
      const L = Math.hypot(vx, vz) || 1;
      vx /= L; vz /= L;
      const los = rayBoxes2D(alice.welcome.boxes, ox, oz, vx, vz, L, alice.welcome.arena.half) >= L - 0.1;
      if (!los) {
        // strafe 1m perpendicular
        alice.send({ t: 'state', x: ox + -vz * 1.2, y: 0, z: oz + vx * 1.2, yaw: Math.atan2(-vx, -vz), pitch: 0 });
        await sleep(45);
        continue;
      }
      // aim at chest, slight vertical component
      const dy = 1.2 - 1.6;
      const L3 = Math.sqrt(vx * vx + dy * dy + vz * vz);
      alice.send({ t: 'state', x: ox, y: 0, z: oz, yaw: Math.atan2(-vx, -vz), pitch: Math.atan2(dy, 1) });
      await sleep(30);
      alice.send({ t: 'shoot', dir: [vx / L3, dy / L3, vz / L3] });
      killed = alice.events.find((m) => m.t === 'killed' && m.victim === bob.welcome.id);
      await sleep(140);
    }
  }
  ok(!!killed, 'Bob was killed by Alice (kill event received)');
  ok(killed && killed.killer === 'Alice', 'kill feed names Alice as killer');

  const bobDeathSnap = alice.lastSnap.ps.find((p) => p.i === bob.welcome.id);
  const aliceAfterKill = alice.lastSnap.ps.find((p) => p.i === alice.welcome.id);
  ok(bobDeathSnap && bobDeathSnap.d >= 1, `Bob deaths incremented (${bobDeathSnap?.d})`);
  ok(aliceAfterKill && aliceAfterKill.k >= 1, `Alice kills incremented (${aliceAfterKill?.k})`);
  const paid = await alice.waitFor((m) => m.t === 'inv' && m.money >= 500, 2000, 'kill reward');
  ok(!!paid, `kill reward paid (money now $${paid?.money})`);

  // --- gear: kevlar sets armor, ammo refill bumps the refill counter ---
  const m0 = lastInv().money;
  alice.send({ t: 'buy', w: 'kevlar' });
  const kev = await alice.waitFor((m) => m.t === 'inv' && m.armor === 100, 2000, 'kevlar');
  ok(kev && kev.money === m0 - 400 && !kev.helmet, `bought kevlar: armor 100, $400 spent ($${kev?.money} left)`);
  if (kev && kev.money >= 100) {
    alice.send({ t: 'buy', w: 'ammo' });
    const am = await alice.waitFor((m) => m.t === 'inv' && m.refills === 1, 2000, 'ammo refill');
    ok(am && am.money === kev.money - 100, 'bought an ammo refill for $100');
  }

  const hitc = alice.events.find((m) => m.t === 'hitc');
  ok(!!hitc, 'Alice received hit confirmation');
  const hurt = bob.events.find((m) => m.t === 'hurt');
  ok(!!hurt, 'Bob received damage event');

  // --- Bob respawns ---
  const respawned = await bob.waitFor((m) => m.t === 'respawn' && m.id === bob.welcome.id, 6000, 'respawn(Bob)');
  ok(!!respawned, 'Bob respawned within 6s');
  const aliveSnap = await bob.waitFor(
    (m) => m.t === 'snap' && m.ps.some((p) => p.i === bob.welcome.id && p.a === 1),
    3000, 'Bob alive in snapshot'
  );
  ok(!!aliveSnap, 'Bob alive again in snapshot');

  // --- health regen: hit Bob once, then +10 hp after 10 s without damage ---
  alice.send({ t: 'reload' }); // the kill used up part of the SMG magazine
  await sleep(1700);
  const mark0 = bob.events.length;
  await duel(alice, bob, () => bob.events.slice(mark0).some((m) => m.t === 'hurt'));
  const firstHit = bob.events.slice(mark0).find((m) => m.t === 'hurt' && m.hp > 0);
  const hitHp = firstHit ? firstHit.hp : null;
  if (hitHp === null) { console.log('  - skipped regen check (could not land a single hit)'); }
  else {
    // healed = hp went up without a respawn in between (a respawn would also reset hp to 100)
    const mark = bob.events.length;
    const before = new Set(bob.events.slice(0, mark)); // only look at messages that arrive after the hit
    const healed = await bob.waitFor((m) => !before.has(m) && m.t === 'snap' && m.ps.some((p) => p.i === bob.welcome.id && p.a && p.hp > hitHp), 16000, 'regen', true);
    const respawned = bob.events.slice(mark).some((m) => m.t === 'respawn' && m.id === bob.welcome.id);
    const botHit = bob.events.slice(mark).some((m) => m.t === 'hurt' && /^BOT /.test(m.by)); // resets the regen timer
    if (!healed && botHit) console.log('  - skipped regen check (a bot kept shooting Bob)');
    else ok(!!healed && !respawned, `Bob regenerated health after 10s (from ${hitHp})`);
  }

  // --- state validation: teleport attempt gets clamped ---
  const before = aliceState();
  alice.send({ t: 'state', x: before.x + 50, y: 0, z: before.z + 50, yaw: 0, pitch: 0 });
  await sleep(150);
  const after = aliceState();
  const moved = Math.hypot(after.x - before.x, after.z - before.z);
  ok(moved < 4.5, `speed validation clamped teleport attempt (moved ${moved.toFixed(2)}m)`);

  // --- chat ---
  alice.send({ t: 'chat', text: 'gg <b>bob</b>' });
  const chat = await bob.waitFor((m) => m.t === 'chat' && m.n === 'Alice', 2000, 'chat relayed');
  ok(chat && chat.text === 'gg <b>bob</b>', 'chat message relayed to the room');

  alice.close();
  bob.close();
  await sleep(200);

  // --- bad room code ---
  const lost = new Client('Lost', { t: 'join', room: 'ZZZZ' });
  const err = await lost.waitFor((m) => m.t === 'error', 2000, 'bad code error');
  ok(err && /not found/i.test(err.why), 'joining a room that does not exist is refused');
  lost.close();

  // --- ready-up, team deathmatch with no friendly fire, match end back to the lobby ---
  const carol = new Client('Carol');
  const cl = await carol.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Carol)');
  carol.send({ t: 'settings', mode: 'tdm', bots: 0 });
  await carol.waitFor((m) => m.t === 'lobby' && m.settings.mode === 'tdm', 2000, 'tdm set');
  const dave = new Client('Dave', { t: 'join', room: cl.code });
  await dave.waitFor((m) => m.t === 'lobby' && m.players.length === 2, 3000, 'lobby(Dave)');
  ok(!dave.welcome, 'joining a room in its lobby waits there');
  carol.send({ t: 'side', side: 0 }); dave.send({ t: 'side', side: 0 }); // same team
  await carol.waitFor((m) => m.t === 'lobby' && m.players.every((p) => p.side === 0), 2000, 'both on red');
  carol.send({ t: 'ready', on: true });
  await sleep(200);
  ok(!carol.welcome, 'match waits until everyone is ready');
  dave.send({ t: 'ready', on: true });
  await carol.waitFor((m) => m.t === 'welcome', 3000, 'welcome after ready-up');
  await dave.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Dave)');
  ok(carol.welcome && carol.welcome.mode === 'tdm' && carol.welcome.team === 0, 'all ready: TDM match started, Carol on red');

  const shotsLanded = await duel(carol, dave);
  ok(shotsLanded > 0 && !dave.events.some((m) => m.t === 'hurt'), `teammate is not damaged (${shotsLanded} clear shots)`);

  // move Dave to blue in the next match? Instead: new room, opposite teams, kills-to-win 1 (test default)
  carol.close(); dave.close();
  await sleep(200);
  const eve = new Client('Eve');
  const el = await eve.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Eve)');
  eve.send({ t: 'settings', mode: 'tdm', bots: 0 });
  const frank = new Client('Frank', { t: 'join', room: el.code });
  await frank.waitFor((m) => m.t === 'lobby' && m.players.length === 2, 3000, 'lobby(Frank)');
  eve.send({ t: 'side', side: 0 }); frank.send({ t: 'side', side: 1 });
  await eve.waitFor((m) => m.t === 'lobby' && m.settings.mode === 'tdm' && m.players.some((p) => p.side === 1), 2000, 'opposite teams');
  eve.send({ t: 'start' }); // host can start without everyone ready
  await eve.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Eve)');
  await frank.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Frank)');
  ok(!!frank.welcome && frank.welcome.team === 1, 'host started the match, Frank on blue');
  await duel(eve, frank, () => eve.events.some((m) => m.t === 'winner'));
  const win = eve.events.find((m) => m.t === 'winner');
  ok(win && win.name === 'RED TEAM', `red team won (${win?.name})`);
  const back = await frank.waitFor((m) => m.t === 'lobby' && m.phase === 'lobby' && m.settings.map === 1, 7000, 'back to lobby');
  ok(back && back.players.every((p) => !p.ready), 'after the match everyone is back in the lobby, next map selected');
  eve.close(); frank.close();
  await sleep(200);

  // --- room browser, private rooms, max players, map vote, start money, friendly fire, respawn time ---
  const gina = new Client('Gina');
  const gl = await gina.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Gina)');
  gina.send({ t: 'settings', private: true, bots: 0 });
  await gina.waitFor((m) => m.t === 'lobby' && m.settings.private, 2000, 'private set');
  let list = JSON.parse((await httpGet('/api/rooms')).body);
  ok(!list.some((r) => r.code === gl.code), 'private room is hidden from the room list');
  gina.send({ t: 'settings', private: false, maxPlayers: 2, mode: 'tdm', ff: true, money: 3000, respawn: 1, vote: true, map: 0 });
  await gina.waitFor((m) => m.t === 'lobby' && !m.settings.private && m.settings.maxPlayers === 2, 2000, 'options set');
  list = JSON.parse((await httpGet('/api/rooms')).body);
  const row = list.find((r) => r.code === gl.code);
  ok(row && row.host === 'Gina' && row.players === 1 && row.max === 2 && row.mode === 'tdm', 'public room is listed with host, players and mode');
  const hank = new Client('Hank', { t: 'join', room: gl.code });
  await hank.waitFor((m) => m.t === 'lobby' && m.players.length === 2, 3000, 'lobby(Hank)');
  const ivan = new Client('Ivan', { t: 'join', room: gl.code });
  ok(!!(await ivan.waitFor((m) => m.t === 'full', 2000, 'room full')), 'max players (2) refuses a third player');
  ivan.close();
  gina.send({ t: 'side', side: 0 }); hank.send({ t: 'side', side: 0 });
  gina.send({ t: 'vote', map: 1 }); hank.send({ t: 'vote', map: 1 });
  await gina.waitFor((m) => m.t === 'lobby' && m.players.every((p) => p.vote === 1 && p.side === 0), 2000, 'votes in');
  gina.send({ t: 'start' });
  await gina.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Gina)');
  await hank.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Hank)');
  ok(gina.welcome.mapName === 'Warehouse', `map vote chose the voted map (${gina.welcome.mapName})`);
  const ginv = await gina.waitFor((m) => m.t === 'inv', 2000, 'inv(Gina)');
  ok(ginv && ginv.money === 3000, 'start money option applied ($3000)');
  await duel(gina, hank, () => gina.events.some((m) => m.t === 'killed'));
  const tk = gina.events.find((m) => m.t === 'killed');
  ok(hank.events.some((m) => m.t === 'hurt') && tk && tk.killer === 'Gina', 'friendly fire on: teammate takes damage and can be killed');
  ok(tk && tk.rs === 1000, 'respawn time option sent with the kill (1 s)');
  await sleep(300);
  const lastG = [...gina.events].reverse().find((m) => m.t === 'inv');
  ok(lastG && lastG.money === 3000, 'a team kill pays no reward');
  gina.close(); hank.close();
  await sleep(200);

  // --- time limit (test server: 1 "minute" = 1 s) ---
  const jo = new Client('Jo');
  await jo.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Jo)');
  jo.send({ t: 'settings', time: 5, bots: 0 });
  await jo.waitFor((m) => m.t === 'lobby' && m.settings.time === 5, 2000, 'time set');
  jo.send({ t: 'start' });
  const jw = await jo.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Jo)');
  ok(jw && jw.timeLeft > 3000 && jw.timeLeft <= 5000, `welcome carries the time left (${jw?.timeLeft} ms)`);
  const tw = await jo.waitFor((m) => m.t === 'winner', 8000, 'time limit winner');
  ok(tw && tw.name === 'Jo', 'time limit ends the match, leader wins');
  jo.close();
  await sleep(200);

  // --- anti-cheat: server-side ammo, aim check, walls, flood limit ---
  const kim = new Client('Kim');
  await kim.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Kim)');
  kim.send({ t: 'settings', bots: 0, map: 0, vote: false });
  await kim.waitFor((m) => m.t === 'lobby' && m.settings.bots === 0, 2000, 'kim settings');
  kim.send({ t: 'start' });
  await kim.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Kim)');
  await kim.waitFor((m) => m.t === 'snap', 2000, 'snap(Kim)');
  const kimMe = () => kim.lastSnap.ps.find((p) => p.i === kim.welcome.id);
  const k0 = kimMe();
  const face = (yaw) => { const p = kimMe(); kim.send({ t: 'state', x: p.x, y: 0, z: p.z, yaw, pitch: 0 }); };
  const fwd = (yaw) => [-Math.sin(yaw), 0, -Math.cos(yaw)];
  const shots = () => kim.events.filter((m) => m.t === 'shot' && m.id === kim.welcome.id).length;
  face(k0.w); await sleep(60);
  kim.send({ t: 'shoot', dir: fwd(k0.w + Math.PI) }); // straight behind
  await sleep(250);
  ok(shots() === 0, 'a shot far from where the player is looking is rejected');
  for (let i = 0; i < 13; i++) { kim.send({ t: 'shoot', dir: fwd(k0.w) }); await sleep(215); }
  await sleep(150);
  const empty = kim.events.find((m) => m.t === 'ammo');
  ok(shots() === 12 && empty && empty.mag === 0, `pistol fires 12, the 13th is refused and the real count is sent (${shots()} shots)`);
  kim.send({ t: 'reload' });
  kim.send({ t: 'shoot', dir: fwd(k0.w) }); await sleep(250);
  ok(shots() === 12, 'no shooting while reloading');
  await sleep(1100);
  kim.send({ t: 'shoot', dir: fwd(k0.w) }); await sleep(250);
  ok(shots() === 13, 'reload refills the magazine from spare ammo');
  // walk in one fixed direction straight through the nearest block: the server must stop Kim at its face
  const start = kimMe();
  // a block Kim can walk into square-on: its closest point is on a flat face, not a corner (at a corner or an angle you slide, which is allowed)
  const near = (b) => [Math.max(b.x - b.w / 2, Math.min(start.x, b.x + b.w / 2)), Math.max(b.z - b.d / 2, Math.min(start.z, b.z + b.d / 2))];
  const square = kim.welcome.boxes.filter((b) => Math.abs(start.x - b.x) < b.w / 2 - 0.6 || Math.abs(start.z - b.z) < b.d / 2 - 0.6);
  const H = kim.welcome.arena.half;
  // no block square-on from this spawn: walk straight at the nearest outer wall instead
  const box = square.reduce((best, b) => { const [x, z] = near(b), [bx, bz] = near(best); return Math.hypot(x - start.x, z - start.z) < Math.hypot(bx - start.x, bz - start.z) ? b : best; }, square[0] || null);
  const [cx, cz] = box ? near(box) : Math.abs(start.x) > Math.abs(start.z) ? [Math.sign(start.x) * H, start.z] : [start.x, Math.sign(start.z) * H];
  const L0 = Math.hypot(cx - start.x, cz - start.z), ux = (cx - start.x) / L0, uz = (cz - start.z) / L0;
  for (let i = 0; i < 60; i++) {
    const p = kimMe();
    kim.send({ t: 'state', x: p.x + ux * 0.6, y: 0, z: p.z + uz * 0.6, yaw: 0, pitch: 0 });
    await sleep(60);
  }
  const end = kimMe();
  const inside = kim.welcome.boxes.some((b) => Math.abs(end.x - b.x) < b.w / 2 && Math.abs(end.z - b.z) < b.d / 2);
  const past = (end.x - cx) * ux + (end.z - cz) * uz; // > 0 = got through the block's face
  ok(!inside && past < 0, `walls stop movement (walked ${Math.hypot(end.x - start.x, end.z - start.z).toFixed(1)} m into a block and stopped at its face)`);
  let closed = false;
  kim.ws.addEventListener('close', () => { closed = true; });
  for (let i = 0; i < 400; i++) kim.send({ t: 'chat', text: '' });
  await sleep(300);
  ok(closed, 'a client flooding the server is disconnected');

  // --- spawn protection: a second server with protection on (the main one runs with it off) ---
  // zone 10x slower here, and every item plus a car next to each spawn (TEST_NEAR_SPAWN), so the loot and car checks walk only a few metres
  const sp = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: '3124', SPAWN_PROTECT_MS: '1500', TIME_UNIT_MS: '600000', TEST_NEAR_SPAWN: '1' }, stdio: 'ignore' });
  for (let i = 0; i < 40; i++) { try { await new Promise((res, rej) => http.get('http://localhost:3124/', res).on('error', rej)); break; } catch { await sleep(150); } }
  const lia = new Client('Lia', { t: 'create' }, 3124);
  await lia.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Lia)');
  lia.send({ t: 'settings', bots: 0 });
  await lia.waitFor((m) => m.t === 'lobby' && m.settings.bots === 0, 2000, 'lia settings');
  lia.send({ t: 'start' });
  await lia.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Lia)');
  const fresh = await lia.waitFor((m) => m.t === 'snap', 2000, 'snap(Lia)');
  ok(fresh && fresh.ps[0].sp === 1, 'a fresh spawn is protected');
  await sleep(1800);
  ok(lia.lastSnap.ps[0].sp === 0, 'spawn protection wears off');
  lia.close();

  // --- battle royale loot (same server: the zone runs at normal speed there) ---
  const max = new Client('Max', { t: 'create' }, 3124);
  await max.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Max)');
  max.send({ t: 'settings', mode: 'br', bots: 0 });
  await max.waitFor((m) => m.t === 'lobby' && m.settings.mode === 'br' && m.settings.bots === 0, 2000, 'max br');
  const nia = new Client('Nia', { t: 'join', room: max.lobby.code }, 3124); // a second player, to shoot at a driver later
  await nia.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Nia)');
  max.send({ t: 'start' });
  await nia.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Nia)');
  const mw = await max.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Max)');
  await max.waitFor((m) => m.t === 'snap', 2000, 'snap(Max)');
  const maxMe = () => max.lastSnap.ps.find((p) => p.i === mw.id);
  const maxInv = () => [...max.events].reverse().find((m) => m.t === 'inv');
  ok(mw && mw.loot.length > 100 && mw.attach.grip, `loot is spread over the map (${mw?.loot.length} items)`);
  // walk to the nearest item of some kinds (trying the next one if the way is blocked) and pick it up
  const fetchLoot = async (kinds) => {
    const from = maxMe(), gone = new Set(max.events.filter((m) => m.t === 'lootDel').map((m) => m.id));
    // items with a clear straight path first (many lie in the open), then the rest; nearest first in each
    const lane = (it) => {
      const L = Math.hypot(it.x - from.x, it.z - from.z), dx = (it.x - from.x) / L, dz = (it.z - from.z) / L;
      return [-0.5, 0, 0.5].every((o) => rayBoxes2D(mw.boxes, from.x - dz * o, from.z + dx * o, dx, dz, L, mw.arena.half) >= L);
    };
    const near = mw.loot.filter((i) => kinds.includes(i.k) && !gone.has(i.id))
      .map((i) => [lane(i) ? 0 : 1000, i]).sort((a, b) => a[0] + Math.hypot(a[1].x - from.x, a[1].z - from.z) - b[0] - Math.hypot(b[1].x - from.x, b[1].z - from.z))
      .map(([, i]) => i).slice(0, 12);
    for (const it of near) {
      if (!(await walkTo(max, maxMe, it.x, it.z, 1.5, 12000))) continue;
      max.send({ t: 'pickup', id: it.id });
      const got = await max.waitFor((m) => m.t === 'lootDel' && m.id === it.id, 1500, '', true);
      await walkTo(max, maxMe, from.x, from.z, 1.5, 12000); // back out the way we came, so we never end up stuck in a house
      if (got) { await sleep(150); return it; }
    }
    console.log('  ✗ could not reach any ' + kinds); failed++;
    return null;
  };
  const mx0 = maxMe();
  const far = mw.loot.find((it) => Math.hypot(it.x - mx0.x, it.z - mx0.z) > 20);
  max.send({ t: 'pickup', id: far.id });
  await sleep(300);
  ok(!max.events.some((m) => m.t === 'lootDel' && m.id === far.id), 'an item out of reach cannot be picked up');
  const target = await fetchLoot(Object.keys(mw.attach)), got = !!target;
  const part = target && mw.attach[target.k].part;
  await sleep(150);
  ok(got && maxInv().att[0][part] === target.k, `walked ${target ? Math.round(Math.hypot(target.x - mx0.x, target.z - mx0.z)) : '?'} m and picked up a ${mw.attach[target?.k]?.name}: it goes straight onto the gun in hand`);
  max.send({ t: 'unequip', slot: 0, part }); await sleep(200);
  ok(!maxInv().att[0][part] && maxInv().bag.includes(target?.k), 'taking it off puts it in the backpack');
  max.send({ t: 'equip', bag: 0, slot: 0 }); await sleep(200);
  ok(maxInv().att[0][part] === target?.k && maxInv().bag.length === 0, 'putting it back on the gun from the backpack');
  max.send({ t: 'drop', slot: 0 });
  const dropped = await max.waitFor((m) => m.t === 'lootAdd' && m.items.some((it) => it.k === 'pistol'), 2000, 'gun dropped');
  await sleep(150);
  ok(dropped && maxInv().slots[0] === null && maxInv().bag.includes(target?.k), 'dropping the gun leaves it on the ground; its attachment goes to the backpack');
  max.send({ t: 'pickup', id: dropped?.items.find((it) => it.k === 'pistol').id }); await sleep(250);
  ok(maxInv().slots.includes('pistol') && maxInv().ammo[maxInv().slots.indexOf('pistol')] === 12, 'picking the gun back up, with a full magazine');
  const wear = await fetchLoot(['kevlar', 'helmet']);
  ok(wear && (wear.k === 'kevlar' ? maxInv().armor === 100 : maxInv().helm === 100), `a ${wear?.k === 'kevlar' ? 'vest' : 'helmet'} gives 100 armor points`);
  const boostItem = await fetchLoot(['drink', 'pills']);
  ok(boostItem && maxInv().heals[boostItem.k] === 1, `picked up ${mw.heals[boostItem?.k]?.name}`);
  max.send({ t: 'heal', k: boostItem?.k });
  await sleep(200);
  const b0 = maxInv().boost;
  ok(b0 === mw.heals[boostItem?.k]?.boost && maxInv().heals[boostItem?.k] === 0, `using it fills the boost bar (${b0})`);

  // --- cars ---
  const lastSeat = () => [...max.events].reverse().find((m) => m.t === 'seat');
  const snapCar = (id) => max.lastSnap.cars.find((c) => c.i === id);
  ok(mw.cars && mw.cars.length >= 10 && mw.car, `cars are parked around the map (${mw.cars?.length})`);
  const c0 = maxMe();
  const byDist = [...mw.cars].sort((a, b) => Math.hypot(a.x - c0.x, a.z - c0.z) - Math.hypot(b.x - c0.x, b.z - c0.z));
  max.send({ t: 'car', id: byDist[byDist.length - 1].i }); await sleep(300);
  ok(!lastSeat(), 'a car far away can\'t be entered');
  // walk to the nearest car, trying the next one if the way is blocked
  let tcar = null;
  for (const c of byDist.slice(0, 6)) if (await walkTo(max, maxMe, c.x, c.z, 3)) { tcar = c; break; }
  if (!tcar) { console.log('  ✗ could not reach a car'); failed++; } else {
    max.send({ t: 'car', id: tcar?.i });
    const seated = await max.waitFor((m) => m.t === 'seat' && m.car === tcar?.i, 2000, 'got in the car');
    ok(seated && seated.seat === 0, 'walked up to a car and got in the driver\'s seat');
    await sleep(150);
    const seatedMe = maxMe(), parkedCar = snapCar(tcar.i);
    ok(seatedMe.y === mw.car.seatY && Math.hypot(seatedMe.x - parkedCar.x, seatedMe.z - parkedCar.z) > 0.3, 'a rider sits up in the seat, where others see them');
    await duel(nia, max, () => max.events.some((m) => m.t === 'hurt' && m.by === 'Nia'), 40000);
    ok(max.events.some((m) => m.t === 'hurt' && m.by === 'Nia'), 'someone in a car can be shot');
    // drive ~20 m/s down the clearest direction: far faster than running, and the server lets it through
    const carStart = snapCar(tcar.i);
    const ang = [...Array(16).keys()].map((k) => k / 16 * Math.PI * 2)
      .map((a) => [a, rayBoxes2D(mw.boxes, carStart.x, carStart.z, Math.sin(a), Math.cos(a), 40, mw.arena.half)]).sort((a, b) => b[1] - a[1])[0][0];
    let dxp = carStart.x, dzp = carStart.z;
    for (let i = 0; i < 12; i++) {
      dxp += Math.sin(ang) * 1.1; dzp += Math.cos(ang) * 1.1;
      max.send({ t: 'state', x: dxp, y: 0.35, z: dzp, yaw: 0, pitch: 0, cy: 0 });
      await sleep(55);
    }
    await sleep(150);
    const driven = Math.hypot(snapCar(tcar.i).x - carStart.x, snapCar(tcar.i).z - carStart.z);
    ok(driven > 9, `driving is much faster than running (${driven.toFixed(1)} m in 0.7 s)`);
    ok(Math.hypot(maxMe().x - snapCar(tcar.i).x, maxMe().z - snapCar(tcar.i).z) < 1, 'the driver moves with the car');
    const carBefore = snapCar(tcar.i);
    await sleep(300);
    max.send({ t: 'state', x: carBefore.x + 80, y: 0.35, z: carBefore.z, yaw: 0, pitch: 0, cy: 0 }); await sleep(200);
    const jump = Math.hypot(snapCar(tcar.i).x - carBefore.x, snapCar(tcar.i).z - carBefore.z);
    ok(jump < 10.5, `a car can't be teleported either (moved ${jump.toFixed(1)} m of 80)`);
    max.send({ t: 'car' });
    const out = await max.waitFor((m) => m.t === 'seat' && m.car === null, 2000, 'got out');
    const parked = snapCar(tcar.i);
    ok(out && Math.hypot(out.x - parked.x, out.z - parked.z) > 1.5 && !mw.boxes.some((b) => Math.abs(out.x - b.x) < b.w / 2 && Math.abs(out.z - b.z) < b.d / 2),
      'getting out puts you beside the car, not inside a wall');
  }

  // --- throwables: pick up a grenade, drop it at your own feet ---
  const nade = await fetchLoot(['frag']);
  ok(nade && maxInv().throws.frag === 1, 'picked up a grenade');
  const fm = maxMe();
  max.send({ t: 'state', x: fm.x, y: 0, z: fm.z, yaw: fm.w, pitch: -1.5 }); await sleep(80);
  max.send({ t: 'throw', k: 'frag', dir: [0, -1, 0] });
  const flying = await max.waitFor((m) => m.t === 'snap' && m.nades && m.nades.length, 1500, 'grenade in flight');
  ok(flying && maxInv().throws.frag === 0, 'throwing it uses it up, and it flies (in the snapshots)');
  const boom = await nia.waitFor((m) => m.t === 'boom' && m.k === 'frag', 4000, 'grenade goes off');
  ok(boom && Math.hypot(boom.x - fm.x, boom.z - fm.z) < 1.5, 'it goes off after the fuse, where it landed, and everyone sees it');
  const burnt = await max.waitFor((m) => m.t === 'hurt' && m.by === 'Max', 1000, 'blast hurts');
  ok(!!burnt, `standing on your own grenade hurts (${burnt?.dmg} damage after armor)`);
  max.close(); nia.close(); sp.kill();

  // --- squads: a third server, battle royale in duos (slow zone; each player spawns with a grenade for the knock-down checks) ---
  const sq = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: '3125', SPAWN_PROTECT_MS: '0', TIME_UNIT_MS: '600000', START_THROWS: '1' }, stdio: 'ignore' });
  for (let i = 0; i < 40; i++) { try { await new Promise((res, rej) => http.get('http://localhost:3125/', res).on('error', rej)); break; } catch { await sleep(150); } }
  const sam = new Client('Sam', { t: 'create' }, 3125);
  await sam.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Sam)');
  sam.send({ t: 'settings', mode: 'br', squad: 2, sqBots: 2, maxPlayers: 4 });
  await sam.waitFor((m) => m.t === 'lobby' && m.settings.squad === 2, 2000, 'duos set');
  const tia = new Client('Tia', { t: 'join', room: sam.lobby.code }, 3125);
  const uma = new Client('Uma', { t: 'join', room: sam.lobby.code }, 3125);
  await tia.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Tia)');
  await uma.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Uma)');
  sam.send({ t: 'squad', squad: 0 }); await sleep(100);
  tia.send({ t: 'squad', squad: 0 }); await sleep(100);
  uma.send({ t: 'squad', squad: 0 }); await sleep(250);
  const picks = sam.lobby.players;
  ok(picks.find((p) => p.n === 'Sam').squad === 0 && picks.find((p) => p.n === 'Tia').squad === 0 && picks.find((p) => p.n === 'Uma').squad === null,
    'friends pick the same squad; a full squad refuses a third');
  uma.close(); await sleep(200);
  sam.send({ t: 'start' });
  const samW = await sam.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Sam)');
  const tiaW = await tia.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Tia)');
  ok(samW && tiaW && samW.squad === 0 && tiaW.squad === 0 && samW.team === null, 'Sam and Tia start in squad 1 (and no red/blue team)');
  const samS0 = await sam.waitFor((m) => m.t === 'snap', 2000, 'snap(Sam)');
  const samMe0 = samS0.ps.find((p) => p.i === samW.id), tiaMe0 = samS0.ps.find((p) => p.i === tiaW.id), sqBots = samS0.ps.filter((p) => p.b);
  ok(Math.hypot(samMe0.x - tiaMe0.x, samMe0.z - tiaMe0.z) < 8 && sqBots.length === 2 && sqBots.every((b) => b.sq === 1), `squads land together (${Math.hypot(samMe0.x - tiaMe0.x, samMe0.z - tiaMe0.z).toFixed(1)} m apart); the bots make up squad 2`);

  // knock-down: Sam drops his grenade at his feet; with Tia still up he goes down instead of dying
  const samMe = () => sam.lastSnap.ps.find((p) => p.i === samW.id);
  const sm = samMe();
  sam.send({ t: 'state', x: sm.x, y: 0, z: sm.z, yaw: sm.w, pitch: -1.5 }); await sleep(80);
  sam.send({ t: 'throw', k: 'frag', dir: [0, -1, 0] });
  const knocked = await tia.waitFor((m) => m.t === 'knocked' && m.victim === samW.id, 4500, 'Sam knocked');
  await sleep(150);
  ok(knocked && samMe().dn === 1 && samMe().a === 1 && !sam.events.some((m) => m.t === 'killed' && m.victim === samW.id), 'a squad player is knocked down, not killed, while a squadmate is up');
  ok(!tia.events.some((m) => m.t === 'hurt'), 'the grenade did not hurt his squadmate (friendly fire off)');
  const shotsBefore = tia.events.filter((m) => m.t === 'shot').length;
  sam.send({ t: 'state', x: samMe().x, y: 0, z: samMe().z, yaw: 0, pitch: 0 }); await sleep(60);
  sam.send({ t: 'shoot', dir: [0, 0, -1] }); await sleep(250);
  ok(tia.events.filter((m) => m.t === 'shot').length === shotsBefore, 'the downed can\u2019t shoot');
  const bleed0 = samMe().hp; await sleep(1200);
  ok(samMe().hp < bleed0, `the downed bleed out (${bleed0} → ${samMe().hp})`);
  // Tia walks over and holds F
  const tiaMe = () => tia.lastSnap.ps.find((p) => p.i === tiaW.id);
  await walkTo(tia, tiaMe, samMe().x, samMe().z, 1.5, 8000);
  tia.send({ t: 'revive', id: samW.id });
  const revived = await sam.waitFor((m) => m.t === 'revived' && m.id === samW.id, 7000, 'Sam revived');
  await sleep(150);
  ok(revived && !samMe().dn && samMe().hp === 30, `a squadmate holding F for 5 s gets you up with 30 HP (by ${revived?.by})`);
  // Tia goes down too (her own grenade); then Sam leaves: nobody is standing, so Tia is out
  const tm = tiaMe();
  tia.send({ t: 'state', x: tm.x, y: 0, z: tm.z, yaw: tm.w, pitch: -1.5 }); await sleep(80);
  tia.send({ t: 'throw', k: 'frag', dir: [0, -1, 0] });
  await tia.waitFor((m) => m.t === 'knocked' && m.victim === tiaW.id, 4500, 'Tia knocked');
  sam.close();
  const wiped = await tia.waitFor((m) => m.t === 'killed' && m.victim === tiaW.id, 2000, 'Tia out with her squad');
  ok(!!wiped, 'with nobody left standing in the squad, the downed are out');
  tia.close(); sq.kill();

  // --- battle royale (server side): own map, zone in snapshots, last one standing ---
  const ray = new Client('Ray');
  await ray.waitFor((m) => m.t === 'lobby', 3000, 'lobby(Ray)');
  ray.send({ t: 'settings', mode: 'br', bots: 1, brRespawn: false });
  await ray.waitFor((m) => m.t === 'lobby' && m.settings.mode === 'br', 2000, 'br set');
  ray.send({ t: 'start' });
  const rw = await ray.waitFor((m) => m.t === 'welcome', 3000, 'welcome(Ray)');
  ok(rw && rw.mapName === 'Outlands' && rw.arena.half === 200 && rw.boxes.length > 200, `battle royale uses its own big map (${rw?.boxes.length} solid boxes)`);
  const zs = await ray.waitFor((m) => m.t === 'snap' && m.zone, 2000, 'zone in snapshot');
  ok(zs && zs.zone.r > 200 && zs.zone.alive === 2, 'snapshots carry the safe zone and how many are alive');
  const brWin = await ray.waitFor((m) => m.t === 'winner', 15000, 'zone ends the round'); // test zone runs ~60x faster
  ok(!!brWin, `the zone closes and the last one standing wins (${brWin?.name})`);
  ray.close();
  await sleep(200);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

/* ---------------------------------------------------------------- boot server */
const server = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, PORT: String(PORT), KILLS_TO_WIN: '1', TIME_UNIT_MS: '1000', SPAWN_PROTECT_MS: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', () => {});
server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));

const t0 = Date.now();
(async () => {
  while (Date.now() - t0 < 8000) {
    try { await httpGet('/'); break; } catch { await sleep(150); }
  }
  try {
    await main();
  } catch (e) {
    console.error('TEST CRASH:', e);
    process.exit(1);
  } finally {
    server.kill();
  }
})();
