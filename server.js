'use strict';
// 온라인 성당 실시간 서버 - Node 내장 모듈만 사용 (npm install 불필요)
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const env = process.env;
const num = (v, d) => (Number.isFinite(+v) && +v > 0 ? +v : d);

const CONFIG = {
  port: num(env.PORT, 3000),
  maxTotal: num(env.MAX_TOTAL, 1500),          // 전체 동시 입장 상한
  maxUnjoined: num(env.MAX_UNJOINED, 300),     // 아직 성당에 들어가지 않은 연결 상한
  maxPerIp: num(env.MAX_PER_IP, 6),           // 같은 주소에서의 동시 연결 상한
  roomCapOverride: num(env.ROOM_CAP, 0),      // 테스트용: 모든 성당 정원을 이 값으로
  trustProxy: env.TRUST_PROXY === '1',        // 호스팅 서비스 뒤에서 실행할 때 1
  allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
  retryAfterSec: 30,
  joinTimeoutMs: 10000,
  maxFrame: 1024,
  bucketCap: 10, bucketRefillPerSec: 5, maxViolations: 10,
  moveMinIntervalMs: 400,
  tickMs: 500,
  candleCooldownMs: 3000,
  candleLifeMs: 10 * 60 * 1000,
  actCooldownMs: 700,
  giftCooldownMs: 3000,
  greetCooldownMs: 1500,
  plantCooldownMs: 4000,
  maxFlowers: 600,                    // 성당(방)마다 꽃밭에 남는 꽃 수 (오래된 것부터 사라짐)
  flowerFile: env.FLOWER_FILE || path.join(__dirname, 'data', 'flowers.json'),   // 심은 꽃은 서버를 껐다 켜도 남음
  maxRooms: num(env.MAX_ROOMS, 20),   // 꽉 차면 자동으로 늘어나는 성당 수 상한 (산사의 '청연당 여러 서버'처럼)
  autoCap: num(env.AUTO_CAP, 300),    // 자동으로 연 성당 하나의 정원
  pingMs: 30000,
};


// 심은 꽃 저장: data/flowers.json (성당별). 서버를 다시 켜도 그 자리에 남는다
let FLOWER_DB = {};
try { FLOWER_DB = JSON.parse(fs.readFileSync(CONFIG.flowerFile, 'utf8')) || {}; } catch (e) { FLOWER_DB = {}; }
function flowersOf(id) { if (!Array.isArray(FLOWER_DB[id])) FLOWER_DB[id] = []; return FLOWER_DB[id]; }
let flowerTimer = null;
function saveFlowersSoon() { if (flowerTimer) return; flowerTimer = setTimeout(() => { flowerTimer = null;
  try { fs.mkdirSync(path.dirname(CONFIG.flowerFile), { recursive: true }); const tmp = CONFIG.flowerFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(FLOWER_DB)); fs.renameSync(tmp, CONFIG.flowerFile); } catch (e) { console.error('꽃 저장 실패', e.message); } }, 2000); flowerTimer.unref && flowerTimer.unref(); }

const ROOMS = [
  { id: 'peter',  name: '빛의 성당',   cap: 300 },   // 네 성당 합쳐 1,000명 (차면 같은 성당이 더 열림)
  { id: 'dome',   name: '평화의 성당', cap: 250 },
  { id: 'square', name: '은총의 성당', cap: 250 },
  { id: 'chapel', name: '작은 성당',   cap: 200 },
].map(r => ({ ...r, cap: CONFIG.roomCapOverride || r.cap, members: new Map(), dirty: new Set(), flowers: flowersOf(r.id) }));
const ROOM_BY_ID = new Map(ROOMS.map(r => [r.id, r]));
// 'auto' 입장: 자리 있는 성당 중 가장 여유 있는 곳. 모두 차면 같은 모양의 성당을 하나 더 연다
function autoRoom() {
  // 함께 머물도록: 자리가 남은 성당 중 사람이 가장 많은 곳부터 채운다 (정원의 90%까지)
  let best = null; for (const r of ROOMS) if (r.members.size < Math.max(1, Math.floor(r.cap * .9)) && (!best || r.members.size > best.members.size)) best = r;
  if (best || ROOMS.length >= CONFIG.maxRooms) return best;
  let n = 2; while (ROOM_BY_ID.has('peter-' + n)) n++;
  const r = { id: 'peter-' + n, name: '빛의 성당 ' + n, cap: CONFIG.roomCapOverride || CONFIG.autoCap, members: new Map(), dirty: new Set(), flowers: flowersOf('peter-' + n), dynamic: true };
  ROOMS.push(r); ROOM_BY_ID.set(r.id, r); return r;
}
function dropIfEmpty(r) { if (!r.dynamic) return; setTimeout(() => { if (r.members.size === 0 && ROOM_BY_ID.get(r.id) === r) { ROOM_BY_ID.delete(r.id); ROOMS.splice(ROOMS.indexOf(r), 1); } }, 60000).unref(); }

// 닉네임은 서버가 정해 준다 (자유 입력 없음 = 개인정보·욕설 걱정 없음)
const NICK_A = ['작은', '고요한', '따스한', '맑은', '포근한', '느린', '반짝이는', '조용한'];
const NICK_B = ['올리브잎', '종소리', '촛불', '비둘기', '들꽃', '별빛', '아침빛', '순례자'];
const pick = a => a[crypto.randomInt(a.length)];
const ACTS = new Set(['pray', 'kneel', 'stand', 'bell', 'sit', 'bench', 'cup', 'nocup', 'booth', 'toss', 'cross']);   // cross: 성수 찍고 성호 긋기
const SEATS = new Set(['kneel', 'sit', 'booth', 'bench']);   // 한 자리에 한 사람 (산사: 남의 방석에 겹쳐 앉기 금지)
const POSES = new Set(['pray', 'kneel', 'stand', 'sit', 'booth', 'bench']);
// 이용자가 적은 세례명·이름: 12자 이내, 한글·영문·숫자·공백·가운뎃점만. 그 밖이면 자동 닉네임
function cleanName(v) { if (typeof v !== 'string') return ''; const s = v.normalize('NFC').replace(/\s+/g, ' ').trim(); return s.length >= 1 && s.length <= 12 && /^[가-힣ㄱ-ㅎA-Za-z0-9 ·.\-]+$/.test(s) ? s : ''; }
const GIFTS = new Set(['coffee', 'bread', 'flower']);
// 신자끼리 나누는 인사: 정해진 문구만 (자유 채팅 없음)
const GREETS = new Set(['chanmi', 'peace', 'bless', 'pray']);

let joinedTotal = 0;
const sockets = new Set();
const perIp = new Map();

const roomsSnapshot = () => ROOMS.map(r => ({ id: r.id, name: r.name, count: r.members.size, cap: r.cap }));

// ---------- HTTP ----------
const INDEX = path.join(__dirname, 'index.html');
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  const headers = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
  if (url === '/' || url === '/index.html') {
    fs.readFile(INDEX, (err, buf) => {
      if (err) { res.writeHead(500, headers); return res.end('index.html not found'); }
      res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8',
        // 바깥 주소를 하나도 쓰지 않는다 (파일 하나로 동작)
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; media-src 'self' blob:" });
      res.end(buf);
    });
  } else if (url === '/api/rooms') {
    const o = req.headers.origin, cors = o && CONFIG.allowedOrigins.includes(o) ? { 'Access-Control-Allow-Origin': o, Vary: 'Origin' } : {};   // 화면을 Netlify 등 다른 주소에 올렸을 때
    res.writeHead(200, { ...headers, ...cors, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ total: joinedTotal, maxTotal: CONFIG.maxTotal, rooms: roomsSnapshot() }));
  } else if (url === '/healthz') {
    res.writeHead(200, headers); res.end('ok');
  } else { res.writeHead(404, headers); res.end('not found'); }
});

function clientIp(req) {
  if (CONFIG.trustProxy) {
    const xf = req.headers['x-forwarded-for'];
    if (xf) return String(xf).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

// ---------- WebSocket (RFC 6455 최소 구현) ----------
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  return Buffer.concat([head, payload]);
}

function rawSend(c, buf) {
  const s = c.socket;
  if (!s.writable || s.destroyed) return;
  if (s.writableLength > 64 * 1024) return kill(c);   // 느린 연결이 서버 메모리를 먹지 않게
  s.write(buf);
}
function send(c, obj) { rawSend(c, frame(1, Buffer.from(JSON.stringify(obj)))); }
function closeWs(c, code, reason) {
  if (c.closing) return;
  c.closing = true;
  const r = Buffer.from(reason || '');
  const p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code, 0); r.copy(p, 2);
  try { rawSend(c, frame(8, p)); } catch (e) {}
  setTimeout(() => kill(c), 1000).unref();
}
function kill(c) { try { c.socket.destroy(); } catch (e) {} }

server.on('upgrade', (req, socket) => {
  const bad = (code, msg) => { socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroy(); };
  const key = req.headers['sec-websocket-key'];
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') return bad(400, 'Bad Request');
  if (CONFIG.allowedOrigins.length && !CONFIG.allowedOrigins.includes(req.headers.origin || '')) return bad(403, 'Forbidden');
  const ip = clientIp(req);
  if (sockets.size >= CONFIG.maxTotal + CONFIG.maxUnjoined) return bad(503, 'Service Unavailable');
  if ((perIp.get(ip) || 0) >= CONFIG.maxPerIp) return bad(429, 'Too Many Requests');

  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);

  const c = { socket, ip, buf: Buffer.alloc(0), room: null, id: null, x: 0.5, y: 0.7, lit: false, litUntil: 0,
    tokens: CONFIG.bucketCap, lastRefill: Date.now(), violations: 0, lastMove: 0, lastCandle: 0, lastAct: 0, lastGift: 0, lastPlant: 0, pose: 'stand', cup: false, nick: '', alive: true, closing: false, gone: false };
  sockets.add(c);
  perIp.set(ip, (perIp.get(ip) || 0) + 1);
  c.joinTimer = setTimeout(() => { if (!c.room) closeWs(c, 1008, 'join timeout'); }, CONFIG.joinTimeoutMs);

  socket.on('data', chunk => {
    c.buf = Buffer.concat([c.buf, chunk]);
    parseFrames(c);
    if (c.buf.length > CONFIG.maxFrame + 64) closeWs(c, 1009, 'too big');   // 처리 후에도 쌓인 게 크면 거절
  });
  socket.on('error', () => {});
  socket.on('end', () => socket.destroy());   // 상대가 끊으면 바로 정리 (http 서버는 반쯤 열린 연결을 유지하므로 필요)
  socket.on('close', () => cleanup(c));
  send(c, { t: 'hello', rooms: roomsSnapshot(), total: joinedTotal, maxTotal: CONFIG.maxTotal });
});

function parseFrames(c) {
  while (!c.closing && c.buf.length >= 2) {
    const b0 = c.buf[0], b1 = c.buf[1];
    const fin = !!(b0 & 0x80), op = b0 & 0x0f, masked = !!(b1 & 0x80);
    let len = b1 & 0x7f, off = 2;
    if (!masked || (b0 & 0x70)) return closeWs(c, 1002, 'protocol');
    if (len === 126) { if (c.buf.length < 4) return; len = c.buf.readUInt16BE(2); off = 4; }
    else if (len === 127) return closeWs(c, 1009, 'too big');
    if (len > CONFIG.maxFrame) return closeWs(c, 1009, 'too big');
    if (c.buf.length < off + 4 + len) return;
    const mask = c.buf.subarray(off, off + 4);
    const data = Buffer.from(c.buf.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
    c.buf = c.buf.subarray(off + 4 + len);
    if (!fin || op === 0) return closeWs(c, 1003, 'fragments unsupported');
    if (op === 8) return closeWs(c, 1000, '');
    if (op === 9) { rawSend(c, frame(10, data.subarray(0, 125))); continue; }
    if (op === 10) { c.alive = true; continue; }
    if (op !== 1) return closeWs(c, 1003, 'text only');
    onMessage(c, data.toString('utf8'));
  }
}

// ---------- 게임 로직 ----------
function takeToken(c) {
  const now = Date.now();
  c.tokens = Math.min(CONFIG.bucketCap, c.tokens + (now - c.lastRefill) / 1000 * CONFIG.bucketRefillPerSec);
  c.lastRefill = now;
  if (c.tokens < 1) { c.violations++; return false; }
  c.tokens -= 1; return true;
}

function broadcast(room, obj, except) {
  const buf = frame(1, Buffer.from(JSON.stringify(obj)));
  for (const m of room.members.values()) if (m !== except) rawSend(m, buf);
}

const clamp01 = v => Math.min(1, Math.max(0, v));
const q = v => Math.round(v * 1000) / 1000;   // 소수 셋째 자리 (넓어진 지도에서도 자리 정확히)

function onMessage(c, text) {
  if (!takeToken(c)) {
    if (c.violations >= CONFIG.maxViolations) closeWs(c, 1008, 'rate limit');
    else if (c.violations === 1 || c.violations % 3 === 0) send(c, { t: 'slow' });
    return;
  }
  let m;
  try { m = JSON.parse(text); } catch (e) { c.violations++; return; }
  if (!m || typeof m !== 'object' || typeof m.t !== 'string') { c.violations++; return; }
  switch (m.t) {   // 허용된 행동만 처리. 그 밖의 종류는 위반으로 센다.
    case 'join': return doJoin(c, m);
    case 'move': return doMove(c, m);
    case 'candle': return doCandle(c);
    case 'act': return doAct(c, m);
    case 'gift': return doGift(c, m);
    case 'greet': return doGreet(c, m);
    case 'plant': return doPlant(c, m);
    case 'leave': return leaveRoom(c), send(c, { t: 'left', rooms: roomsSnapshot() });
    default: c.violations++; if (c.violations >= CONFIG.maxViolations) closeWs(c, 1008, 'bad messages');
  }
}

function wait(c, reason) {
  send(c, { t: 'wait', reason, retryAfter: CONFIG.retryAfterSec, rooms: roomsSnapshot(), total: joinedTotal, maxTotal: CONFIG.maxTotal });
}

function doJoin(c, m) {
  if (c.room) return;
  if (joinedTotal >= CONFIG.maxTotal) return wait(c, 'server_full');
  const room = m.room === 'auto' ? autoRoom() : ROOM_BY_ID.get(String(m.room));
  if (!room) return m.room === 'auto' ? wait(c, 'server_full') : send(c, { t: 'error', reason: 'no_such_room' });
  if (room.members.size >= room.cap) return wait(c, 'room_full');
  c.id = crypto.randomBytes(3).toString('hex');
  c.nick = cleanName(m.name) || pick(NICK_A) + ' ' + pick(NICK_B); c.pose = 'stand';
  c.room = room; c.x = q(0.455 + Math.random() * 0.09); c.y = q(0.56 + Math.random() * 0.06);   // 성당 앞 광장에서 시작
  room.members.set(c.id, c); joinedTotal++;
  clearTimeout(c.joinTimer);
  send(c, { t: 'welcome', id: c.id, room: { id: room.id, name: room.name, cap: room.cap },
    nick: c.nick,
    users: [...room.members.values()].map(u => ({ id: u.id, x: u.x, y: u.y, lit: u.lit, nick: u.nick, pose: u.pose, cup: u.cup })), flowers: room.flowers, total: joinedTotal });
  broadcast(room, { t: 'join', id: c.id, x: c.x, y: c.y, lit: false, nick: c.nick, pose: c.pose, count: room.members.size }, c);
}

function doMove(c, m) {
  if (!c.room) return;
  const now = Date.now();
  if (now - c.lastMove < CONFIG.moveMinIntervalMs) return;   // 너무 잦은 위치 갱신은 조용히 버림
  if (typeof m.x !== 'number' || typeof m.y !== 'number' || !Number.isFinite(m.x) || !Number.isFinite(m.y)) { c.violations++; return; }
  c.lastMove = now;
  const x = q(clamp01(m.x)), y = q(clamp01(m.y));
  if (Math.abs(x - c.x) + Math.abs(y - c.y) < 0.01) return;   // 변화량이 작으면 전송 안 함
  c.x = x; c.y = y; c.room.dirty.add(c.id);
}

function doCandle(c) {
  if (!c.room) return;
  const now = Date.now();
  if (now - c.lastCandle < CONFIG.candleCooldownMs) return send(c, { t: 'candle_wait' });
  c.lastCandle = now; c.lit = true; c.litUntil = now + CONFIG.candleLifeMs;
  broadcast(c.room, { t: 'candle', id: c.id, lit: true });
}

// 기도하기·무릎 꿇기·일어서기·종 치기. 정해진 네 가지만 받는다.
function doAct(c, m) {
  if (!c.room) return;
  if (!ACTS.has(m.k)) { c.violations++; return; }
  const now = Date.now();
  if (now - c.lastAct < CONFIG.actCooldownMs) return;   // 너무 잦으면 조용히 버림
  c.lastAct = now;
  if (SEATS.has(m.k)) for (const o of c.room.members.values()) if (o !== c && o.pose === m.k && Math.abs(o.x - c.x) < .006 && Math.abs(o.y - c.y) < .006) return send(c, { t: 'seat_taken', k: m.k });
  if (POSES.has(m.k)) c.pose = m.k;
  if (m.k === 'cup' || m.k === 'nocup') c.cup = m.k === 'cup';
  broadcast(c.room, { t: 'act', id: c.id, k: m.k });
}

// 말없는 나눔: 같은 성당의 다른 사람에게 커피·빵·꽃을 건넨다
function doGift(c, m) {
  if (!c.room) return;
  if (!GIFTS.has(m.k) || typeof m.to !== 'string') { c.violations++; return; }
  const to = c.room.members.get(m.to);
  if (!to || to === c) return send(c, { t: 'gift_fail' });
  const now = Date.now();
  if (now - c.lastGift < CONFIG.giftCooldownMs) return send(c, { t: 'gift_wait' });
  c.lastGift = now;
  broadcast(c.room, { t: 'gift', from: c.id, to: to.id, k: m.k });
}

// 인사 나누기: '찬미 예수님' · '평화를 빕니다' 등. 받은 사람은 같은 인사로 답례(r=1)
function doGreet(c, m) {
  if (!c.room) return;
  if (!GREETS.has(m.k) || typeof m.to !== 'string') { c.violations++; return; }
  const to = c.room.members.get(m.to);
  if (!to || to === c) return send(c, { t: 'gift_fail' });
  const now = Date.now();
  if (now - (c.lastGreet || 0) < CONFIG.greetCooldownMs) return send(c, { t: 'greet_wait' });
  c.lastGreet = now;
  broadcast(c.room, { t: 'greet', from: c.id, to: to.id, k: m.k, r: m.r ? 1 : 0 });
}

// 꽃 심기 (산사의 연등·기와처럼 마당에 남는다. 글은 받지 않음)
function doPlant(c, m) {
  if (!c.room) return;
  if (typeof m.x !== 'number' || typeof m.y !== 'number' || !Number.isInteger(m.c) || m.c < 0 || m.c > 4 || !Number.isFinite(m.x) || !Number.isFinite(m.y)) { c.violations++; return; }
  const now = Date.now();
  if (now - c.lastPlant < CONFIG.plantCooldownMs) return send(c, { t: 'plant_wait' });
  c.lastPlant = now;
  const f = [q(clamp01(m.x)), q(clamp01(m.y)), m.c];
  c.room.flowers.push(f); if (c.room.flowers.length > CONFIG.maxFlowers) c.room.flowers.shift(); saveFlowersSoon();
  broadcast(c.room, { t: 'plant', f });
}

function leaveRoom(c) {
  const room = c.room;
  if (!room) return;
  room.members.delete(c.id); room.dirty.delete(c.id); joinedTotal--;
  c.room = null; c.lit = false; c.cup = false;
  broadcast(room, { t: 'leave', id: c.id, count: room.members.size });
  if (room.members.size === 0) dropIfEmpty(room);
  c.joinTimer = setTimeout(() => { if (!c.room) closeWs(c, 1008, 'join timeout'); }, CONFIG.joinTimeoutMs);
}

function cleanup(c) {
  if (c.gone) return; c.gone = true;
  clearTimeout(c.joinTimer);
  if (c.room) leaveRoom(c), clearTimeout(c.joinTimer);
  sockets.delete(c);
  const n = (perIp.get(c.ip) || 1) - 1;
  if (n <= 0) perIp.delete(c.ip); else perIp.set(c.ip, n);
}

// 위치는 변한 사람만 모아서 0.5초마다 한 번 전송. 촛불은 시간이 지나면 꺼짐.
setInterval(() => {
  const now = Date.now();
  for (const room of ROOMS) {
    if (room.dirty.size) {
      const u = [];
      for (const id of room.dirty) { const m = room.members.get(id); if (m) u.push([m.id, m.x, m.y]); }
      room.dirty.clear();
      if (u.length) broadcast(room, { t: 'pos', u });
    }
    for (const m of room.members.values()) {
      if (m.lit && now > m.litUntil) { m.lit = false; broadcast(room, { t: 'candle', id: m.id, lit: false }); }
    }
  }
}, CONFIG.tickMs).unref();

setInterval(() => {
  for (const c of sockets) {
    if (!c.alive) { kill(c); continue; }
    c.alive = false; rawSend(c, frame(9, Buffer.alloc(0)));
  }
}, CONFIG.pingMs).unref();

server.listen(CONFIG.port, () => {
  console.log(`온라인 성당 서버 시작: http://localhost:${CONFIG.port}  (전체 ${CONFIG.maxTotal}명, 주소당 ${CONFIG.maxPerIp}연결)`);
});
