// Fantasy Dash Racing 3D — Online Match relay server
// Run:  npm install  &&  npm start
// Env:  PORT (default 8080) · DATA_FILE (default ./accounts.json) · ALLOW_GUEST=0 to disable guest login
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const util = require('util');
const scrypt = util.promisify(crypto.scrypt);
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ALLOW_GUEST = process.env.ALLOW_GUEST !== '0';
const MAX_PLAYERS = 8, MIN_START = 2, QUICK_WAIT = 10, RACE_TIMEOUT = 8 * 60 * 1000, TRACKS = 5;

// ---------- accounts (username + password, scrypt) ----------
const DATA = process.env.DATA_FILE || path.join(__dirname, 'accounts.json');
let DB = { users: {}, sessions: {} };
try { DB = Object.assign(DB, JSON.parse(fs.readFileSync(DATA, 'utf8'))); } catch {}
const nowS = () => Math.floor(Date.now() / 1000);
for (const k of Object.keys(DB.sessions)) if (DB.sessions[k].exp < nowS()) delete DB.sessions[k];
let saveT = null;
function save() { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(DATA + '.tmp', JSON.stringify(DB), (e) => { if (!e) fs.rename(DATA + '.tmp', DATA, () => {}); }), 400); }
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const hashPw = async (pw, salt) => (await scrypt(pw, Buffer.from(salt, 'hex'), 32)).toString('hex');
const fails = new Map(), regs = new Map();
function limited(map, key, max, win) { const e = map.get(key); return e && e.until > Date.now() && e.n >= max ? Math.ceil((e.until - Date.now()) / 1000) : 0; }
function bump(map, key, win) { const e = map.get(key); if (!e || e.until < Date.now()) map.set(key, { n: 1, until: Date.now() + win }); else e.n++; }
const UNAME = /^[A-Za-z0-9_]{3,12}$/;
function newSession(uid) { const tok = crypto.randomBytes(24).toString('hex'); DB.sessions[sha(tok)] = { uid, exp: nowS() + 30 * 86400 }; save(); return tok; }
const profile = (u, tok) => ({ id: u.id, name: u.name, pic: '', guest: false, token: tok });
async function authenticate(m, ip) {
  switch (m.t) {
    case 'register': {
      const user = String(m.u || ''), pw = String(m.p || '');
      if (!UNAME.test(user)) throw new Error('Username 3-12 karakter (huruf, angka, _)');
      if (pw.length < 6 || pw.length > 64) throw new Error('Password minimal 6 karakter');
      const wait = limited(regs, ip, 5); if (wait) throw new Error('Terlalu banyak pendaftaran, coba ' + wait + ' dtk lagi');
      const key = user.toLowerCase(); if (DB.users[key]) throw new Error('Username sudah dipakai');
      const salt = crypto.randomBytes(16).toString('hex');
      const u = { id: 'u:' + crypto.randomBytes(6).toString('hex'), name: user.toUpperCase(), salt, hash: await hashPw(pw, salt), created: nowS() };
      if (DB.users[key]) throw new Error('Username sudah dipakai');
      DB.users[key] = u; bump(regs, ip, 3600e3); save(); return profile(u, newSession(u.id));
    }
    case 'login': {
      const key = String(m.u || '').toLowerCase(), fk = ip + ':' + key;
      const wait = limited(fails, fk, 5); if (wait) throw new Error('Terlalu banyak percobaan, coba ' + wait + ' dtk lagi');
      const u = DB.users[key]; const pw = String(m.p || '');
      const ok = u && crypto.timingSafeEqual(Buffer.from(await hashPw(pw, u.salt), 'hex'), Buffer.from(u.hash, 'hex'));
      if (!ok) { bump(fails, fk, 60e3); throw new Error('Username atau password salah'); }
      fails.delete(fk); return profile(u, newSession(u.id));
    }
    case 'resume': {
      const se = DB.sessions[sha(String(m.token || ''))];
      if (!se || se.exp < nowS()) throw new Error('Sesi berakhir, silakan login lagi');
      const u = Object.values(DB.users).find((x) => x.id === se.uid); if (!u) throw new Error('Akun tidak ditemukan');
      return profile(u, String(m.token));
    }
    case 'guest': {
      if (!ALLOW_GUEST) throw new Error('Login tamu dimatikan di server ini');
      const nm = String(m.name || 'TAMU').toUpperCase().replace(/[^A-Z0-9 ]/g, '').slice(0, 12) || 'TAMU';
      return { id: 'guest:' + crypto.randomBytes(5).toString('hex'), name: nm, pic: '', guest: true };
    }
  }
  throw new Error('Perintah tidak dikenal');
}

// ---------- rooms ----------
const rooms = new Map(); // code -> room
const code5 = () => { let c; do c = Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[crypto.randomInt(32)]).join(''); while (rooms.has(c)); return c; };
const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
const pub = (r) => ({ t: 'room', code: r.code, host: r.host, track: r.track, laps: r.laps, state: r.state, quick: r.quick, sec: r.sec || 0,
  players: [...r.players.values()].map((p) => ({ id: p.id, name: p.name, pic: p.pic, ch: p.ch })) });
const bcast = (r, o, except) => r.players.forEach((p) => { if (p !== except) send(p.ws, o); });
function updateRoom(r) { bcast(r, pub(r)); }
function leave(ws) {
  const u = ws.u; if (!u || !u.room) return; const r = u.room; r.players.delete(u.id); u.room = null;
  if (!r.players.size) { clearTimeout(r.qt); clearTimeout(r.rt); rooms.delete(r.code); return; }
  if (r.host === u.id) r.host = [...r.players.keys()][0];
  if (r.state === 'racing') bcast(r, { t: 'left', id: u.id });
  if (r.quick && r.state === 'lobby' && r.players.size < MIN_START) { clearInterval(r.qi); r.qi = null; r.sec = 0; }
  updateRoom(r);
}
function joinRoom(ws, r, ch) {
  const u = ws.u; leave(ws);
  if (r.players.size >= MAX_PLAYERS) return send(ws, { t: 'err', m: 'Room penuh' });
  if (r.state !== 'lobby') return send(ws, { t: 'err', m: 'Balapan sudah dimulai' });
  u.room = r; u.ch = Math.max(0, Math.min(7, ch | 0)); r.players.set(u.id, u);
  send(ws, { t: 'joined', code: r.code }); updateRoom(r);
  if (r.quick) maybeQuick(r);
}
function startRace(r) {
  if (r.state !== 'lobby' || r.players.size < MIN_START) return;
  clearInterval(r.qi); r.qi = null; r.state = 'racing';
  const list = [...r.players.values()].map((p) => ({ id: p.id, name: p.name, ch: p.ch }));
  bcast(r, { t: 'go', track: r.track, laps: r.laps, players: list });
  r.fin = new Set();
  r.rt = setTimeout(() => endRace(r), RACE_TIMEOUT);
}
function endRace(r) { clearTimeout(r.rt); if (r.state !== 'racing') return; r.state = 'lobby'; r.fin = null; updateRoom(r); }
function maybeQuick(r) {
  if (r.players.size >= MAX_PLAYERS) return startRace(r);
  if (r.players.size >= MIN_START && !r.qi) {
    r.sec = QUICK_WAIT; r.qi = setInterval(() => { r.sec--; if (r.sec <= 0) { startRace(r); } else updateRoom(r); }, 1000); updateRoom(r);
  }
}

// ---------- server ----------
const server = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/plain' }); s.end('Fantasy Dash Racing online server OK\nrooms: ' + rooms.size + '\n'); });
const wss = new WebSocketServer({ server, maxPayload: 4096 });
wss.on('connection', (ws, req) => {
  ws.ip = ((req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?'; ws.u = null; ws.cnt = 0; ws.t0 = Date.now(); ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('message', async (raw) => {
    const now = Date.now(); if (now - ws.t0 > 1000) { ws.t0 = now; ws.cnt = 0; }
    if (++ws.cnt > 60) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (['register', 'login', 'resume', 'guest'].includes(m.t)) {
      if (ws.busy) return; ws.busy = true;
      try { const p = await authenticate(m, ws.ip); [...wss.clients].filter((c) => c !== ws && c.u && c.u.id === p.id).forEach((c) => { leave(c); c.close(); });
        if (ws.u) leave(ws); ws.u = { id: p.id, name: p.name, pic: '', ws, room: null, ch: 0 }; send(ws, { t: 'authok', id: p.id, name: p.name, pic: '', guest: !!p.guest, token: p.token || '' }); }
      catch (e) { send(ws, { t: 'err', m: e.message, auth: 1 }); }
      ws.busy = false; return;
    }
    if (m.t === 'logout') { if (m.token) { delete DB.sessions[sha(String(m.token))]; save(); } leave(ws); ws.u = null; return; }
    const u = ws.u; if (!u) return send(ws, { t: 'err', m: 'Belum login' });
    const r = u.room;
    switch (m.t) {
      case 'quick': {
        let room = [...rooms.values()].find((x) => x.quick && x.state === 'lobby' && x.players.size < MAX_PLAYERS);
        if (!room) { room = { code: code5(), host: u.id, track: crypto.randomInt(TRACKS), laps: [3, 5, 7].includes(m.laps) ? m.laps : 3, state: 'lobby', quick: true, players: new Map() }; rooms.set(room.code, room); }
        joinRoom(ws, room, m.ch); break; }
      case 'create': { const room = { code: code5(), host: u.id, track: 0, laps: [3, 5, 7].includes(m.laps) ? m.laps : 3, state: 'lobby', quick: false, players: new Map() }; rooms.set(room.code, room); joinRoom(ws, room, m.ch); break; }
      case 'join': { const room = rooms.get(String(m.code || '').toUpperCase()); if (!room) return send(ws, { t: 'err', m: 'Room tidak ditemukan' }); joinRoom(ws, room, m.ch); break; }
      case 'leave': leave(ws); send(ws, { t: 'left', id: u.id, self: 1 }); break;
      case 'ch': u.ch = Math.max(0, Math.min(7, m.ch | 0)); if (r && r.state === 'lobby') updateRoom(r); break;
      case 'track': if (r && r.host === u.id && r.state === 'lobby' && !r.quick) { r.track = Math.max(0, Math.min(TRACKS - 1, m.i | 0)); updateRoom(r); } break;
      case 'laps': if (r && r.host === u.id && r.state === 'lobby' && !r.quick && [3, 5, 7].includes(m.n)) { r.laps = m.n; updateRoom(r); } break;
      case 'start': if (r && r.host === u.id) startRace(r); break;
      case 's': if (r && r.state === 'racing') bcast(r, { t: 's', id: u.id, x: m.x, z: m.z, h: m.h, v: m.v, dr: m.dr, bo: m.bo, st: m.st, y: m.y, ai: m.ai, ba: m.ba, sm: m.sm }, u); break;
      case 'use': case 'mg': if (r && r.state === 'racing') bcast(r, { t: m.t, id: u.id, i: m.i }, u); break;
      case 'fin': if (r && r.state === 'racing' && r.fin && !r.fin.has(u.id)) { r.fin.add(u.id); bcast(r, { t: 'fin', id: u.id, time: Number(m.time) || 0 }, u); if (r.fin.size >= r.players.size) setTimeout(() => endRace(r), 4000); } break;
    }
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => {});
});
setInterval(() => wss.clients.forEach((ws) => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 20000);
server.listen(PORT, () => console.log('Online server on :' + PORT + ' · accounts: ' + Object.keys(DB.users).length + (ALLOW_GUEST ? ' · guest ON' : ' · guest OFF')));
