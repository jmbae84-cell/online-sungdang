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
  candleLifeMs: 60 * 60 * 1000,   // 촛불 한 개가 타는 시간 (사람이 적을 때도 받침대가 비지 않게 1시간)
  traceMs: 25 * 60 * 60 * 1000,   // 촛불을 켠 뒤 25시간(타는 1시간 + 흔적 24시간)
  inviteCooldownMs: 90 * 1000,   // 함께 부르기는 1분 30초에 한 번
  actCooldownMs: 700,
  giftCooldownMs: 3000,
  greetCooldownMs: 1500,
  plantCooldownMs: 4000,
  sayGapMs: 1500, sayPerMin: 12, sayMax: 60,   // 말풍선: 1.5초에 한 번, 1분에 12번, 60자까지
  sayR: 28, whisperR: 4,                       // 들리는 거리(m): 바깥 28m · 성당 안은 속삭임 4m
  reportsToMute: 3, muteMs: 10 * 60 * 1000,    // 서로 다른 세 사람이 신고하면 10분 동안 말하기 멈춤
  reportDistinct: env.REPORT_DISTINCT === 'id' ? 'id' : 'ip',   // 시험용으로만 'id'
  maxFlowers: 600,                    // 성당(방)마다 꽃밭에 남는 꽃 수 (오래된 것부터 사라짐)
  flowerFile: env.FLOWER_FILE || path.join(__dirname, 'data', 'flowers.json'),   // 심은 꽃은 서버를 껐다 켜도 남음
  maxRooms: num(env.MAX_ROOMS, 20),   // 꽉 차면 자동으로 늘어나는 성당 수 상한 (산사의 '청연당 여러 서버'처럼)
  autoCap: num(env.AUTO_CAP, 300),    // 자동으로 연 성당 하나의 정원
  pingMs: 30000,
  npcTotal: num(env.NPC_TOTAL, 23),    // 빛의 성당에 머무는 NPC 순례자 수 (사람+NPC 합쳐 이 수까지)
};


// 심은 꽃 저장: data/flowers.json (성당별). 서버를 다시 켜도 그 자리에 남는다
let FLOWER_DB = {};
try { FLOWER_DB = JSON.parse(fs.readFileSync(CONFIG.flowerFile, 'utf8')) || {}; } catch (e) { FLOWER_DB = {}; }
// v8: 부지가 10배로 넓어져 좌표 체계가 바뀜 → 예전 꽃 자리를 새 좌표로 한 번만 옮김
const OLD_MAP = { x0: -32, x1: 32, z0: -21, z1: 40 }, MAP = { x0: -110, x1: 110, z0: -75, z1: 135 };
if (FLOWER_DB._v !== 8) { for (const k of Object.keys(FLOWER_DB)) { const L = FLOWER_DB[k]; if (!Array.isArray(L)) continue;
    for (let i = 0; i < L.length; i++) { const f = L[i]; if (!Array.isArray(f)) continue; const wx = OLD_MAP.x0 + f[0] * (OLD_MAP.x1 - OLD_MAP.x0), wz = OLD_MAP.z0 + f[1] * (OLD_MAP.z1 - OLD_MAP.z0);
      L[i] = [Math.round((wx - MAP.x0) / (MAP.x1 - MAP.x0) * 1e4) / 1e4, Math.round((wz - MAP.z0) / (MAP.z1 - MAP.z0) * 1e4) / 1e4, f[2]]; } }
  FLOWER_DB._v = 8; var FLOWERS_MIGRATED = true; }
function flowersOf(id) { if (!Array.isArray(FLOWER_DB[id])) FLOWER_DB[id] = []; return FLOWER_DB[id]; }
let flowerTimer = null;
function saveFlowersSoon() { if (flowerTimer) return; flowerTimer = setTimeout(() => { flowerTimer = null;
  try { fs.mkdirSync(path.dirname(CONFIG.flowerFile), { recursive: true }); const tmp = CONFIG.flowerFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(FLOWER_DB)); fs.renameSync(tmp, CONFIG.flowerFile); } catch (e) { console.error('꽃 저장 실패', e.message); } }, 2000); flowerTimer.unref && flowerTimer.unref(); }
if (typeof FLOWERS_MIGRATED !== 'undefined') saveFlowersSoon();   // 옮긴 자리를 바로 저장 (두 번 옮기지 않게)

const ROOMS = [
  { id: 'peter',  name: '빛의 성당',   cap: 300 },   // v26: 네 성당을 하나로 — 모두 이 성당에 함께 머문다 (90% 차면 같은 성당이 자동으로 더 열림)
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

// 이름은 직접 넣거나(12자, 한글·영문·숫자만) 비워 두면 서버가 지어 준다
const NICK_A = ['작은', '고요한', '따스한', '맑은', '포근한', '느린', '반짝이는', '조용한'];
const NICK_B = ['올리브잎', '종소리', '촛불', '비둘기', '들꽃', '별빛', '아침빛', '순례자'];
const pick = a => a[crypto.randomInt(a.length)];
const ACTS = new Set(['pray', 'kneel', 'stand', 'bell', 'sit', 'bench', 'cup', 'nocup', 'booth', 'toss', 'cross', 'fw']);   // fw: 성탄 불꽃 (v24)   // cross: 성수 찍고 성호 긋기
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
  } else if (url === '/og.jpg') {   // 카카오톡·스레드 등에 링크를 공유할 때 뜨는 대표 사진
    fs.readFile(path.join(__dirname, 'og.jpg'), (err, buf) => {
      if (err) { res.writeHead(404, headers); return res.end('not found'); }
      res.writeHead(200, { ...headers, 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' }); res.end(buf); });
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
  if (!s || !s.writable || s.destroyed) return;   // NPC(소켓 없음)에게는 조용히 넘어감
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
const q = v => Math.round(v * 1e4) / 1e4;   // 소수 넷째 자리 (220m 부지에서 약 2cm)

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
    case 'candle': return doCandle(c, m);
    case 'invite': return doInvite(c);
    case 'act': return doAct(c, m);
    case 'gift': return doGift(c, m);
    case 'greet': return doGreet(c, m);
    case 'plant': return doPlant(c, m);
    case 'say': return doSay(c, m);
    case 'report': return doReport(c, m);
    case 'look': return doLook(c, m);
    case 'parade': return doParade(c, m);
    case 'leave': return leaveRoom(c), send(c, { t: 'left', rooms: roomsSnapshot() });
    default: c.violations++; if (c.violations >= CONFIG.maxViolations) closeWs(c, 1008, 'bad messages');
  }
}

function wait(c, reason) {
  send(c, { t: 'wait', reason, retryAfter: CONFIG.retryAfterSec, rooms: roomsSnapshot(), total: joinedTotal, maxTotal: CONFIG.maxTotal });
}

// 오늘 다녀간 사람 수: 한국 날짜가 바뀌면 0부터. 서로 다른 접속 주소의 개수만 메모리에 셈 (저장 안 함)
const TODAY = { day: '', ips: new Set() };
const CANDLES = { day: '', n: 0, by: {} };
const INTENTS = ['thanks', 'heal', 'repose', 'family', 'self'];   // 촛불 지향: 감사·치유·위령·가족·나를 위해 (정해진 것만, 글은 받지 않음)   // 오늘(한국 시간) 켜진 촛불 수 · 메모리에만
function candlesToday(add, it) { const d = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); if (d !== CANDLES.day) { CANDLES.day = d; CANDLES.n = 0; CANDLES.by = {}; } if (add) { CANDLES.n++; if (it) CANDLES.by[it] = (CANDLES.by[it] || 0) + 1; } return CANDLES.n; }
function todayCount(ip) { const d = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); if (d !== TODAY.day) { TODAY.day = d; TODAY.ips.clear(); } if (ip) TODAY.ips.add(ip); const h = new Date(Date.now() + 9 * 3600e3).getUTCHours(); return 105 + Math.min(40, h * 2) + TODAY.ips.size; }   // v26: 늘 100명대 (시간이 흐를수록·사람이 올 때마다 조금씩 늘어남)
function doJoin(c, m) {
  if (c.room) return;
  if (joinedTotal >= CONFIG.maxTotal) return wait(c, 'server_full');
  const room = m.room === 'auto' ? autoRoom() : ROOM_BY_ID.get(String(m.room));
  if (!room) return m.room === 'auto' ? wait(c, 'server_full') : send(c, { t: 'error', reason: 'no_such_room' });
  if (room.members.size >= room.cap) return wait(c, 'room_full');
  c.id = crypto.randomBytes(3).toString('hex');
  c.nick = cleanName(m.name) || pick(NICK_A) + ' ' + pick(NICK_B); c.pose = 'stand'; c.look = cleanLook(m.look);
  c.room = room; c.x = q((4.0 + Math.random() * 1.6 + 110) / 220); c.y = q((54.4 + Math.random() * 1.6 + 75) / 210);   // v30: 광장 북쪽 크리스마스 마켓 거리 초입에서 시작 (성당 정문을 바라보는 자리)
  room.members.set(c.id, c); joinedTotal++; const today = todayCount(c.ip);
  { const now = Date.now(), k = (room.embers || []).findIndex(e => e.ip === c.ip && e.until > now);   // 나갔다 다시 온 사람: 남겨 둔 촛불을 이어받아 같은 사람이 두 개로 세지지 않게
    if (k >= 0) { c.lit = true; c.litUntil = room.embers[k].until; c.ember = room.embers[k].id; room.embers.splice(k, 1); } }
  clearTimeout(c.joinTimer);
  send(c, { t: 'welcome', id: c.id, room: { id: room.id, name: room.name, cap: room.cap },
    nick: c.nick,
    users: [...room.members.values()].map(u => ({ id: u.id, x: u.x, y: u.y, lit: u.lit, nick: u.nick, pose: u.pose, cup: u.cup, look: u.look })), flowers: room.flowers, total: joinedTotal, today, candles: candlesToday(), candlesBy: CANDLES.by,
    traces: (room.traces || []).filter(e => Date.now() - e.at < CONFIG.traceMs).map(e => [e.id, Date.now() - e.at]),
    embers: (room.embers || []).filter(e => e.until > Date.now()).map(e => [e.id, e.until - Date.now()]) });
  broadcast(room, { t: 'join', id: c.id, x: c.x, y: c.y, lit: false, nick: c.nick, pose: c.pose, look: c.look, count: room.members.size }, c);
  syncNpcs(room);   // 사람이 들어온 만큼 NPC는 비켜 준다
  if (room.parade && room.parade.length) send(c, { t: 'parade_q', n: room.parade.length });
  if (c.ember) { for (const o of room.members.values()) if (o !== c) send(o, { t: 'ember_back', id: c.ember, to: c.id }); c.ember = null; }
}

function doMove(c, m) {
  if (!c.room) return;
  const now = Date.now();
  if (now - c.lastMove < CONFIG.moveMinIntervalMs) return;   // 너무 잦은 위치 갱신은 조용히 버림
  if (typeof m.x !== 'number' || typeof m.y !== 'number' || !Number.isFinite(m.x) || !Number.isFinite(m.y)) { c.violations++; return; }
  c.lastMove = now;
  const x = q(clamp01(m.x)), y = q(clamp01(m.y));
  if (Math.abs(x - c.x) + Math.abs(y - c.y) < 0.002) return;   // 변화량이 작으면(약 40cm 미만) 전송 안 함
  c.x = x; c.y = y; c.room.dirty.add(c.id);
}

function doCandle(c, m) {
  if (!c.room) return;
  const it = m && INTENTS.includes(m.it) ? m.it : '';
  const now = Date.now();
  if (now - c.lastCandle < CONFIG.candleCooldownMs) return send(c, { t: 'candle_wait' });
  if (c.lit && c.litUntil > now) return send(c, { t: 'candle_wait' });   // 이미 타고 있으면 다시 세지 않음
  c.lastCandle = now; c.lit = true; c.litUntil = now + CONFIG.candleLifeMs; candlesToday(true, it);
  const room = c.room; room.traces = (room.traces || []).filter(e => now - e.at < CONFIG.traceMs).slice(-59); room.traces.push({ id: c.id, at: now });   // 하루 흔적: 꺼진 뒤에도 하루 동안 심지 자국
  broadcast(room, { t: 'candle', id: c.id, lit: true, it });
}

// 함께 바치자고 부르기: 같은 성당 사람들에게 이름과 함께 알림 (글은 받지 않음, 1분 30초에 한 번)
function doInvite(c) {
  if (!c.room) return;
  const now = Date.now();
  if (now - (c.lastInvite || 0) < CONFIG.inviteCooldownMs) return send(c, { t: 'invite_wait' });
  c.lastInvite = now;
  broadcast(c.room, { t: 'invite', id: c.id, nick: c.nick }, c);
}

// 기도하기·무릎 꿇기·일어서기·종 치기. 정해진 네 가지만 받는다.
/* v24: 옷장 — 정해진 범위의 숫자만 받음 (색 32 · 머리 6 · 옷 6 · 얼굴 4 · 귀 색 6) */
function cleanLook(l) { if (!l || typeof l !== 'object') return null; const n = (v, m) => Number.isInteger(v) && v >= 0 && v < m ? v : 0; return { c: n(l.c, 32), h: n(l.h, 6), o: n(l.o, 6), f: n(l.f, 4), e: n(l.e, 6) }; }
function doLook(c, m) { if (!c.room) return; const now = Date.now(); if (now - (c.lastLook || 0) < 2000) return; c.lastLook = now; c.look = cleanLook(m.look);
  const nk = cleanName(m.nick); if (nk) c.nick = nk; broadcast(c.room, { t: 'look', id: c.id, look: c.look, nick: nk || '' }, c); }
/* v24: 축복 행진 — 방마다 대기열, 두 사람이 모이면 함께 걷기 */
function doParade(c, m) { const room = c.room; if (!room) return; room.parade = (room.parade || []).filter(id => room.members.has(id) && id !== c.id);
  if (m.on) room.parade.push(c.id);
  if (room.parade.length >= 2) { const [a, b] = room.parade.splice(0, 2); broadcast(room, { t: 'parade_go', a, b }); }
  broadcast(room, { t: 'parade_q', n: room.parade.length }); }
function doAct(c, m) {
  if (!c.room) return;
  if (!ACTS.has(m.k)) { c.violations++; return; }
  const now = Date.now();
  if (now - c.lastAct < CONFIG.actCooldownMs) return;   // 너무 잦으면 조용히 버림
  c.lastAct = now;
  if (SEATS.has(m.k)) for (const o of c.room.members.values()) if (o !== c && o.pose === m.k && Math.abs(o.x - c.x) < .0015 && Math.abs(o.y - c.y) < .0015) return send(c, { t: 'seat_taken', k: m.k });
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
  if (to.isNpc) {   // NPC도 받은 것을 조용히 받아 든다 (커피는 잔을, 그 밖엔 성호)
    const room = c.room, npc = to;
    setTimeout(() => { if (room.members.get(npc.id) !== npc) return;
      const k = m.k === 'coffee' ? 'cup' : 'cross'; broadcast(room, { t: 'act', id: npc.id, k });
      if (k === 'cup') setTimeout(() => { if (room.members.get(npc.id) === npc) broadcast(room, { t: 'act', id: npc.id, k: 'nocup' }); }, 45000).unref();
    }, 700 + crypto.randomInt(600)).unref();
  }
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
  if (to.isNpc) {   // NPC는 잠깐 뒤에 같은 인사로 답례한다
    const room = c.room;
    setTimeout(() => { if (room.members.get(c.id) === c && room.members.get(to.id) === to) broadcast(room, { t: 'greet', from: to.id, to: c.id, k: m.k, r: 1 }); }, 900 + crypto.randomInt(900)).unref();
  }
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

// ---- 가까운 사람과 말풍선 ----
// 글은 저장하지도, 기록(로그)하지도 않는다. 가까이 있는 사람에게만 바로 전하고 잊는다.
const CHURCH = { x0: -13.6, x1: 13.6, z0: -19.6, z1: 10.25 };
const wpos = c => [MAP.x0 + c.x * (MAP.x1 - MAP.x0), MAP.z0 + c.y * (MAP.z1 - MAP.z0)];
const inChurch = p => p[0] > CHURCH.x0 && p[0] < CHURCH.x1 && p[1] > CHURCH.z0 && p[1] < CHURCH.z1;
const BAD_WORDS = ['씨발', '시발', '씨빨', '시빨', '씨바', '씨팔', '시팔', 'ㅅㅂ', 'ㅆㅂ', 'ㅅㅃ', '병신', '븅신', '빙신', 'ㅂㅅ', '좆', '존나', '졸라', 'ㅈㄴ', '개새끼', '개새기', '개색', '개쉐', '새끼야', '쌔끼', 'ㅅㄲ', '미친놈', '미친년', '미친새', 'ㅁㅊ', '닥쳐', '꺼져', '지랄', 'ㅈㄹ', '염병', '엠창', '니애미', '느금', '니미', '썅', '쌍놈', '창녀', '걸레', '보지', '자지', '섹스', '야동', '성매매', '조건만남', 'fuck', 'shit', 'bitch', 'asshole', 'pussy', 'porn', 'sex'];
const SEP = '[\\s.,_\\-*~!@#$%^&()+=|/\\\\0-9]{0,2}';
const BAD_RE = new RegExp(BAD_WORDS.map(w => [...w].join(SEP)).join('|'), 'gi');
function cleanSay(v) {
  if (typeof v !== 'string') return '';
  let s = v.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  s = Array.from(s).slice(0, 80).join('');
  s = s.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '(주소 가림)')
       .replace(/https?:\/\/\S+|www\.\S+|\b[\w-]+(\.[\w-]+)*\.(com|net|org|kr|co|io|me|ly|gg|xyz|site|shop|app|link|to|tv|us|info|biz)\b\S*/gi, '(링크 가림)')
       .replace(/@[A-Za-z0-9_.]{3,}/g, '(아이디 가림)')
       .replace(/\d(?:[\s\-.]?\d){6,}/g, '(번호 가림)')
       .replace(BAD_RE, '♡♡');
  return Array.from(s).slice(0, CONFIG.sayMax).join('').trim();
}
const MUTED = new Map();   // 주소 → 말하기 멈춤이 끝나는 시각 (글 내용은 남기지 않음)
function doSay(c, m) {
  if (!c.room) return;
  if (typeof m.s !== 'string') { c.violations++; return; }
  const now = Date.now(), mu = Math.max(c.mutedUntil || 0, MUTED.get(c.ip) || 0);
  if (mu > now) return send(c, { t: 'say_muted', sec: Math.ceil((mu - now) / 1000) });
  if (c.pose === 'booth') return send(c, { t: 'say_booth' });   // 고백소 안에서는 말풍선을 쓰지 않음
  c.sayTimes = (c.sayTimes || []).filter(t => now - t < 60000);
  if (now - (c.lastSay || 0) < CONFIG.sayGapMs || c.sayTimes.length >= CONFIG.sayPerMin) return send(c, { t: 'say_wait' });
  const s = cleanSay(m.s); if (!s) return;
  c.lastSay = now; c.sayTimes.push(now);
  const p = wpos(c), w = inChurch(p), R = w ? CONFIG.whisperR : CONFIG.sayR;
  const buf = frame(1, Buffer.from(JSON.stringify({ t: 'say', id: c.id, s, w: w ? 1 : 0 })));
  for (const o of c.room.members.values()) { if (o === c) { rawSend(o, buf); continue; }
    const p2 = wpos(o); if (inChurch(p2) !== w || o.pose === 'booth') continue;   // 성당 안과 밖은 서로 들리지 않음
    if ((p2[0] - p[0]) ** 2 + (p2[1] - p[1]) ** 2 <= R * R) rawSend(o, buf); }
}
// 신고: 최근 5분 안에 말한 사람만. 서로 다른 세 사람이 신고하면 10분 동안 말하기 멈춤
function doReport(c, m) {
  if (!c.room) return;
  if (typeof m.id !== 'string') { c.violations++; return; }
  const o = c.room.members.get(m.id), now = Date.now();
  if (!o || o === c) return send(c, { t: 'reported' });
  if (now - (c.lastReport || 0) < 3000) return send(c, { t: 'reported' });
  c.lastReport = now;
  if (!o.lastSay || now - o.lastSay > 5 * 60000) return send(c, { t: 'reported' });
  if (!o.reports) o.reports = new Set();
  o.reports.add(CONFIG.reportDistinct === 'id' ? c.id : c.ip);
  if (o.reports.size >= CONFIG.reportsToMute) { o.mutedUntil = now + CONFIG.muteMs; MUTED.set(o.ip, o.mutedUntil); o.reports.clear(); send(o, { t: 'say_muted', sec: CONFIG.muteMs / 1000 }); }
  send(c, { t: 'reported' });
}

function leaveRoom(c) {
  const room = c.room;
  if (!room) return;
  room.members.delete(c.id); room.dirty.delete(c.id); joinedTotal--; if (room.parade) room.parade = room.parade.filter(id => id !== c.id);
  const now = Date.now(), ember = c.lit && c.litUntil > now ? c.litUntil - now : 0;
  if (ember) { room.embers = (room.embers || []).filter(e => e.until > now).slice(-29); room.embers.push({ id: c.id, until: c.litUntil, ip: c.ip }); }   // 떠난 사람의 촛불은 남은 시간 동안 계속 탐
  c.room = null; c.lit = false; c.cup = false;
  broadcast(room, { t: 'leave', id: c.id, count: room.members.size, ember });
  syncNpcs(room);   // 다 나갔으면 NPC가 다시 채운다
  if (room.members.size === 0 && !localNpcs(room).length) dropIfEmpty(room);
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

/* ---------- 성당에 머무는 이들 (NPC 순례자) ----------
   사람이 없어도 빛의 성당(peter)이 비어 보이지 않도록, 서버가 직접 걷고 앉고 기도한다.
   - 사람이 들어오면 그 수만큼 조용히 비켜 주고(사람+NPC 합쳐 NPC_TOTAL명), 다 나가면 다시 채운다.
   - 소켓이 없으므로 sockets·perIp·joinedTotal에는 들어가지 않는다 (사람 수는 그대로).
   - 말풍선은 쓰지 않고, 누가 인사하면 같은 인사로 답례만 한다.
   - v26: 23명 — 절반은 성당 안(장의자·장궤틀·촛불대·통로), 나머지 절반은 광장·카페·꽃밭·모닥불 등 바깥 장소에 나누어 머문다. */
const NPC_ON = env.NPC !== '0';
const NPC_LIMIT = Math.max(0, Math.min(23, Math.floor(CONFIG.npcTotal)));
const NPC_SPEED = 1.1;   // 초당 1.1m — 천천히 걷는 사람
const npcNX = wx => q((wx - MAP.x0) / (MAP.x1 - MAP.x0));
const npcNY = wz => q((wz - MAP.z0) / (MAP.z1 - MAP.z0));
const npcRand = (a, b) => a + crypto.randomInt(Math.max(1, b - a + 1));

// 좌표는 index.html의 실제 자리(world m): 장의자 좌석 · 앞 장궤틀 · 촛불대 · 광장 · 마켓 거리 · 호수
// v30: 사람마다 6~9곳의 웨이포인트(성당 안·광장·카페·모닥불·마켓·호수)를 가진다 — 매번 무작위로 다음 곳을 골라 걷는다
const NPC_SPOTS = {
  pewL: [{ pose: 'bench', at: [-7.6, -.15] }, { pose: 'bench', at: [-7.6, 5.35] }, { pose: 'bench', at: [-6.2, 2.6] }, { pose: 'bench', at: [-4.8, 5.35] }, { pose: 'bench', at: [-7.6, -2.9] }],
  pewR: [{ pose: 'bench', at: [7.6, 2.6] }, { pose: 'bench', at: [6.2, -2.9] }, { pose: 'bench', at: [7.6, -5.65] }, { pose: 'bench', at: [4.8, -.15] }],
  kneelL: [{ pose: 'kneel', at: [-4.8, 4.75] }, { pose: 'kneel', at: [-7.6, 4.75] }, { pose: 'pray', at: [-4.0, -12.0] }, { pose: 'kneel', at: [-2.4, -12.0] }],
  kneelR: [{ pose: 'kneel', at: [4.0, -12.0] }, { pose: 'kneel', at: [2.4, -12.0] }, { pose: 'pray', at: [5.6, -12.0] }, { pose: 'kneel', at: [4.8, 4.75] }],
  aisle: [{ pose: 'stand', at: [0, 7.6] }, { pose: 'stand', at: [0, 1.6] }, { pose: 'stand', at: [0, -9.9] }, { pose: 'stand', at: [0, 4.2] }, { pose: 'stand', at: [2.6, -10.4] }, { pose: 'stand', at: [-2.6, -10.4] }],
  candle: [{ pose: 'stand', at: [10.6, -9.2] }, { pose: 'stand', at: [9.4, -8.2] }, { pose: 'stand', at: [-10.6, -9.2] }],
  door: [{ pose: 'stand', at: [3.4, 8.6] }, { pose: 'stand', at: [3.4, 13.6] }, { pose: 'stand', at: [6.5, 13.8] }, { pose: 'stand', at: [-8, 18] }, { pose: 'stand', at: [8, 16] }, { pose: 'stand', at: [-3.4, 8.6] }],
  square: [{ pose: 'stand', at: [0, 23] }, { pose: 'stand', at: [-4, 24] }, { pose: 'stand', at: [10, 24] }, { pose: 'stand', at: [0, 33] }, { pose: 'stand', at: [-9, 29] }, { pose: 'stand', at: [8, 34] }],
  cafe: [{ pose: 'stand', at: [17, 16.2] }, { pose: 'stand', at: [17.7, 17.0] }, { pose: 'stand', at: [18, 15.8] }, { pose: 'stand', at: [17.2, 15.2] }],
  fire: [{ pose: 'bench', at: [14.2, 26.6] }, { pose: 'bench', at: [16.9, 25.1] }, { pose: 'bench', at: [11.9, 25.7] }, { pose: 'bench', at: [13.9, 21.1] }, { pose: 'stand', at: [16.5, 22.5] }, { pose: 'stand', at: [11.5, 22.5] }],
  market: [{ pose: 'stand', at: [-6.4, 51.5] }, { pose: 'stand', at: [6.4, 51.5] }, { pose: 'stand', at: [-7.2, 45.8] }, { pose: 'stand', at: [7.2, 45.8] }, { pose: 'stand', at: [-10.3, 37.5] }, { pose: 'stand', at: [10.3, 37.5] }, { pose: 'stand', at: [0, 48] }],
  garden: [{ pose: 'stand', at: [-14, 5.2] }, { pose: 'stand', at: [-17.5, 1.5] }, { pose: 'stand', at: [-12.5, -2] }],
  grotto: [{ pose: 'kneel', at: [-71, 4] }, { pose: 'pray', at: [-71, 4] }, { pose: 'stand', at: [-67, 6] }],
  pond: [{ pose: 'stand', at: [-33, 56] }, { pose: 'stand', at: [-36, 50] }, { pose: 'stand', at: [-44, 62] }],
  cypress: [{ pose: 'stand', at: [0, 100] }, { pose: 'stand', at: [0, 92] }, { pose: 'stand', at: [0, 108] }],
  cloister: [{ pose: 'stand', at: [0, -37] }, { pose: 'stand', at: [-6, -37] }, { pose: 'stand', at: [6, -34] }],
  picnic: [{ pose: 'sit', at: [-20, 17] }, { pose: 'sit', at: [-15.5, 28] }, { pose: 'sit', at: [-21, 25.5] }],
  lake: [{ pose: 'stand', at: [17.2, 86] }, { pose: 'bench', at: [17.2, 81.4] }, { pose: 'bench', at: [17.2, 90.6] }],
};
const NPC_ROSTER = [
  /* ───── 성당 안을 주로 머무는 12명 ───── */
  { id: 'np1', nick: '조용한 햇살', look: { c: 18, h: 1, o: 4, f: 0, e: 2 }, zones: ['kneelL', 'pewL', 'aisle', 'candle', 'door', 'market'] },
  { id: 'np2', nick: '요셉', look: { c: 3, h: 0, o: 0, f: 1, e: 0 }, flame: true, zones: ['pewL', 'candle', 'aisle', 'door', 'square', 'lake'] },
  { id: 'np3', nick: '새벽 공기', look: { c: 24, h: 2, o: 2, f: 2, e: 4 }, zones: ['pewR', 'kneelR', 'door', 'square', 'market', 'cafe'] },
  { id: 'np4', nick: '하늘', look: { c: 8, h: 3, o: 1, f: 3, e: 1 }, zones: ['candle', 'kneelR', 'aisle', 'fire', 'market', 'grotto'] },
  { id: 'np5', nick: '느린 발걸음', look: { c: 12, h: 4, o: 5, f: 1, e: 3 }, zones: ['aisle', 'pewL', 'door', 'market', 'fire', 'cypress'] },
  { id: 'np6', nick: '따뜻한 라떼', look: { c: 27, h: 1, o: 3, f: 0, e: 5 }, zones: ['pewL', 'kneelL', 'cafe', 'door', 'market', 'fire'] },
  { id: 'np7', nick: '겨울 산책', look: { c: 21, h: 2, o: 5, f: 2, e: 0 }, zones: ['pewR', 'aisle', 'cypress', 'lake', 'market', 'garden'] },
  { id: 'np8', nick: '작은 촛불', look: { c: 5, h: 3, o: 1, f: 1, e: 2 }, zones: ['kneelR', 'candle', 'pewR', 'grotto', 'cloister', 'market'] },
  { id: 'np9', nick: '데레사', look: { c: 15, h: 5, o: 0, f: 3, e: 4 }, zones: ['pewL', 'kneelL', 'cloister', 'garden', 'picnic', 'market'] },
  { id: 'np10', nick: '리타', look: { c: 29, h: 0, o: 2, f: 0, e: 1 }, zones: ['pewR', 'candle', 'square', 'picnic', 'cafe', 'lake'] },
  { id: 'np11', nick: '도토리', look: { c: 10, h: 4, o: 4, f: 2, e: 5 }, zones: ['aisle', 'door', 'market', 'fire', 'pond', 'cypress'] },
  { id: 'np12', nick: '체칠리아', look: { c: 26, h: 2, o: 3, f: 1, e: 3 }, zones: ['pewL', 'kneelL', 'garden', 'market', 'cafe', 'lake'] },

  /* ───── 광장·마켓·바깥을 주로 걷는 11명 ───── */
  { id: 'np13', nick: '아녜스', look: { c: 14, h: 1, o: 5, f: 0, e: 4 }, cup: true, zones: ['cafe', 'square', 'market', 'door', 'fire', 'picnic'] },
  { id: 'np14', nick: '구름', look: { c: 22, h: 0, o: 2, f: 2, e: 1 }, zones: ['picnic', 'garden', 'market', 'square', 'pond', 'cloister'] },
  { id: 'np15', nick: '요한', look: { c: 6, h: 3, o: 0, f: 3, e: 2 }, zones: ['square', 'door', 'market', 'fire', 'cypress', 'cafe'] },
  { id: 'np16', nick: '마르코', look: { c: 2, h: 4, o: 3, f: 1, e: 5 }, zones: ['garden', 'market', 'square', 'pond', 'cypress', 'lake'] },
  { id: 'np17', nick: '고요한 물결', look: { c: 31, h: 5, o: 1, f: 0, e: 0 }, zones: ['cloister', 'grotto', 'market', 'garden', 'picnic', 'square'] },
  { id: 'np18', nick: '몽글이', look: { c: 9, h: 2, o: 4, f: 2, e: 3 }, zones: ['grotto', 'cloister', 'market', 'pond', 'garden', 'cafe'] },
  { id: 'np19', nick: '노란 우산', look: { c: 17, h: 1, o: 2, f: 3, e: 1 }, zones: ['pond', 'garden', 'cypress', 'market', 'lake', 'square'] },
  { id: 'np20', nick: '크리스토포로', look: { c: 4, h: 0, o: 5, f: 1, e: 4 }, zones: ['cypress', 'pond', 'market', 'lake', 'cloister', 'square'] },
  { id: 'np21', nick: '필립보', look: { c: 20, h: 3, o: 1, f: 0, e: 2 }, zones: ['fire', 'cafe', 'market', 'square', 'candle', 'picnic'] },
  { id: 'np22', nick: '포근한 담요', look: { c: 25, h: 4, o: 0, f: 2, e: 5 }, zones: ['square', 'door', 'market', 'fire', 'cafe', 'lake'] },
  { id: 'np23', nick: '오후세시', look: { c: 1, h: 5, o: 3, f: 3, e: 0 }, cup: true, zones: ['cafe', 'fire', 'market', 'square', 'picnic', 'door'] },
];
// 사람마다 6~9곳: 구역마다 한 곳(넓은 구역은 가끔 두 곳)을 골라 동선을 만든다 — 서버가 다시 켜져도 사람마다 조금씩 다르게
function npcSpots(def) { const out = [], pick = a => a[crypto.randomInt(a.length)];
  for (const z of def.zones) { const arr = NPC_SPOTS[z]; if (!arr) continue; const a = pick(arr); out.push(a);
    if (arr.length > 3 && Math.random() < .4) { const b = pick(arr); if (b !== a) out.push(b); } }
  return out.length ? out : [{ pose: 'stand', at: [0, 23] }]; }

const NPC_DEF = new Map(NPC_ROSTER.map(d => [d.id, d]));

const inPewArea = (x, z) => z > -9.2 && z < 5.9 && Math.abs(x) > 3.2 && Math.abs(x) < 9.3;
const WZ = 10.25;   // 성당 정문 벽 (index.html BLD.z1)
// 얼음 호수(중심 58,86 · 반지름 38m)를 가로지르지 않게: 곧장 가는 길이 호수에 닿으면 가장자리 바깥으로 한 점을 끼워 돈다
function npcLakeDetour(sx, sz, tx, tz) {
  const cx = 58, cz = 86, R = 41.5, dx = tx - sx, dz = tz - sz, L = Math.hypot(dx, dz);
  if (L < 1e-6) return null;
  const ux = dx / L, uz = dz / L, px = cx - sx, pz = cz - sz;
  const proj = px * ux + pz * uz, perp = px * -uz + pz * ux, d = Math.abs(perp);
  if (proj < 2 || proj > L - 2) return null;         // 가장 가까운 점이 선분 밖이면 곧장 가도 된다
  if (d > R - 3) return null;                       // 호수에 닿지 않으면 곧장
  const t = Math.sqrt(R * R - d * d) + 5, sg = perp >= 0 ? -1 : 1;   // 중심 반대쪽으로 돌아간다
  return [sx + ux * proj + -uz * t * sg, sz + uz * proj + ux * t * sg];
}
// 장의자는 뚫고 걷지 않게: 가운데 통로(x=0)와 의자 줄을 따라 돌아간다 (index.html의 pewRoute와 같은 규칙)
function npcPath(sx, sz, tx, tz) {
  const pts = []; let cx = sx, cz = sz;
  const cross = (ax, az, bx, bz) => { for (let k = 0; k <= 12; k++) if (inPewArea(ax + (bx - ax) * k / 12, az + (bz - az) * k / 12)) return true; return false; };
  const step = (x, z) => { if (Math.abs(x - cx) < .05 && Math.abs(z - cz) < .05) return;
    const det = npcLakeDetour(cx, cz, x, z); if (det) { pts.push(det); cx = det[0]; cz = det[1]; }
    pts.push([x, z]); cx = x; cz = z; };
  const go = (x, z) => {                                  // 성당 앞벽은 열린 정문으로만 지나간다
    if ((cz - WZ) * (z - WZ) < 0) { const xc = cx + (x - cx) * (WZ - cz) / ((z - cz) || 1e-6);
      if (Math.abs(xc) > 2.35) { const inZ = cz > WZ ? WZ + 1.3 : WZ - 1.1, outZ = cz > WZ ? WZ - 1.1 : WZ + 1.3;
        if (cross(cx, cz, 0, inZ)) go(0, cz <= -7 ? -9.9 : 6.9);   // 의자 사이로 대각선으로 가로지르지 않고 통로 끝으로
        step(0, inZ); step(0, outZ); } }
    step(x, z); };
  if (inPewArea(sx, sz)) go(0, sz);                                  // 의자에서 나올 땐 발밑 통로로
  if (inPewArea(tx, tz)) {                                           // 의자로 들어갈 땐 통로에서 그 줄로
    if (cross(cx, cz, 0, tz)) go(0, cz <= -7 ? -9.9 : 6.9);
    go(0, tz); go(tx, tz);
  } else {
    if (cross(cx, cz, tx, tz)) go(0, cz <= -7 || tz <= -7 ? -9.9 : 6.9);   // 통로 끝을 돌아서
    go(tx, tz);
  }
  return pts;
}

function npcAdd(def, room) {
  if (!def.spots) def.spots = npcSpots(def);   // 이 사람의 웨이포인트(한 번 정해지면 유지)
  const i0 = crypto.randomInt(def.spots.length), st = def.spots[i0], now = Date.now();
  const npc = { id: def.id, isNpc: true, socket: null, ip: 'npc', nick: def.nick, look: def.look,
    wx: st.at[0], wz: st.at[1], pose: st.pose, cup: !!def.cup, plan: i0, path: [], lastAct: 0,
    lit: !!def.flame, litUntil: def.flame ? now + CONFIG.candleLifeMs : 0,
    nextT: now + npcRand(9, 30) * 1000 };
  npc.x = npcNX(npc.wx); npc.y = npcNY(npc.wz);
  room.members.set(npc.id, npc);
  broadcast(room, { t: 'join', id: npc.id, x: npc.x, y: npc.y, lit: npc.lit, nick: npc.nick, pose: npc.pose, cup: npc.cup, look: npc.look, count: room.members.size });
}
function npcRemove(npc, room) {
  room.members.delete(npc.id); room.dirty.delete(npc.id);
  broadcast(room, { t: 'leave', id: npc.id, count: room.members.size, ember: 0 });
}
function realIn(room) { let n = 0; for (const m of room.members.values()) if (!m.isNpc) n++; return n; }
function localNpcs(room) { const a = []; for (const m of room.members.values()) if (m.isNpc) a.push(m); return a; }

// 사람이 드나들 때: 잠깐 뒤에 사람 수에 맞춰 NPC를 채우거나 비켜 준다 (한 번에 하나씩, 몰아 바뀌지 않게)
function syncNpcs(room) {
  if (room.id !== 'peter' || !NPC_ON || room.npcTimer) return;
  room.npcTimer = setTimeout(() => { room.npcTimer = null; fillNpcs(room); }, 2500);
  if (room.npcTimer.unref) room.npcTimer.unref();
}
function fillNpcs(room) {
  if (!NPC_ON || room.id !== 'peter') return;
  const want = Math.max(0, NPC_LIMIT - realIn(room));
  // 사람이 가까이 있으면 그 순간에는 비우지 않는다: 먼 곳·걷는 중·서 있는 사람부터 조용히 정리
  const humans = []; for (const o of room.members.values()) if (!o.isNpc) humans.push(wpos(o));
  const rank = m => { let d = 999; for (const p of humans) d = Math.min(d, Math.hypot(p[0] - m.wx, p[1] - m.wz));
    return (d < 7 ? 200 : 0) + d + (m.path.length ? 0 : 3) + (m.pose === 'stand' ? 0 : 4); };
  const have = localNpcs(room);
  if (have.length > want) { have.sort((a, b) => rank(b) - rank(a));
    for (const m of have) { if (localNpcs(room).length <= want) break;
      if (humans.length) { let d = 999; for (const p of humans) d = Math.min(d, Math.hypot(p[0] - m.wx, p[1] - m.wz)); if (d < 7) continue; }   // 바로 눈앞의 사람은 남겨 둔다
      npcRemove(m, room); } }
  for (const def of NPC_ROSTER) {
    if (localNpcs(room).length >= want) break;
    if (room.members.has(def.id)) continue;
    npcAdd(def, room);
  }
  if (localNpcs(room).length > want) syncNpcs(room);   // 사람 바로 옆이라 못 비켰으면 잠시 뒤 다시
}

// 그 자리에 사람이 앉아 있으면 NPC는 그 자리를 비켜 다음 자리로 간다
function npcSpotBusy(room, st) {
  for (const o of room.members.values()) { if (o.isNpc) continue; const p = wpos(o); if (Math.hypot(p[0] - st.at[0], p[1] - st.at[1]) < .6) return true; }
  return false;
}
function npcPose(m, room, pose) {
  if (m.pose === pose) return;
  m.pose = pose;
  broadcast(room, { t: 'act', id: m.id, k: pose });
}
function npcWait(m, st, now) { const s = st.pose === 'stand' ? npcRand(15, 65) : (Math.random() < .3 ? npcRand(55, 105) : npcRand(16, 62)); m.nextT = now + s * 1000; }
// 다음 자리: 자기 웨이포인트 중에서 무작위로 (바로 발밑·방금 있던 곳은 피해) → 같은 자리 왕복하는 티가 나지 않는다
function npcNext(m, room, now) {
  const def = NPC_DEF.get(m.id); if (!def || !def.spots) return;
  const spots = def.spots, n = spots.length;
  let pick = -1;
  for (let t = 0; t < 8; t++) {
    const idx = crypto.randomInt(n);
    if (idx === m.plan || n < 2) continue;
    const st = spots[idx];
    if (st.pose !== 'stand' && npcSpotBusy(room, st)) continue;   // 누가 앉아 있으면 다른 곳
    if (Math.hypot(st.at[0] - m.wx, st.at[1] - m.wz) < 3) continue; // 발밑으로 돌지 않게
    pick = idx; break;
  }
  if (pick < 0) { m.nextT = now + npcRand(12, 30) * 1000; return; }
  m.plan = pick; const st = spots[pick];
  const path = npcPath(m.wx, m.wz, st.at[0], st.at[1]);
  if (!path.length) { npcPose(m, room, st.pose); npcWait(m, st, now); return; }
  npcPose(m, room, 'stand');                                    // 일어나서 천천히 걷는다
  m.path = path; m.nextT = now + 240000;                        // 걷는 동안의 안전장치 (먼 길도 있음)
}
// 0.5초마다: 걷고, 도착하면 앉거나 기도하고, 시간이 되면 다음 자리로
function npcTick(room, now) {
  if (!NPC_ON || room.id !== 'peter') return;
  const dt = CONFIG.tickMs / 1000;
  for (const m of room.members.values()) {
    if (!m.isNpc) continue;
    if (m.path.length) {
      let move = NPC_SPEED * dt;
      while (move > 0 && m.path.length) {
        const [tx, tz] = m.path[0], dx = tx - m.wx, dz = tz - m.wz, d = Math.hypot(dx, dz);
        if (d <= move) { m.wx = tx; m.wz = tz; m.path.shift(); move -= d; }
        else { m.wx += dx / d * move; m.wz += dz / d * move; move = 0; }
      }
      m.x = npcNX(m.wx); m.y = npcNY(m.wz); room.dirty.add(m.id);   // 서버가 옮긴 자리를 사람 화면에도
      if (!m.path.length) { const st = NPC_DEF.get(m.id).spots[m.plan]; npcPose(m, room, st.pose); npcWait(m, st, now); }
    } else if (now >= m.nextT) npcNext(m, room, now);
  }
}

// 위치는 변한 사람만 모아서 0.5초마다 한 번 전송. 촛불은 시간이 지나면 꺼짐.
setInterval(() => {
  const now = Date.now();
  for (const room of ROOMS) {
    npcTick(room, now);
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
  const now = Date.now(); for (const [ip, t] of MUTED) if (t < now) MUTED.delete(ip);
  for (const c of sockets) {
    if (!c.alive) { kill(c); continue; }
    c.alive = false; rawSend(c, frame(9, Buffer.alloc(0)));
  }
}, CONFIG.pingMs).unref();

server.listen(CONFIG.port, () => {
  console.log(`온라인 성당 서버 시작: http://localhost:${CONFIG.port}  (전체 ${CONFIG.maxTotal}명, 주소당 ${CONFIG.maxPerIp}연결)`);
  if (NPC_ON) { const r = ROOM_BY_ID.get('peter'); if (r) fillNpcs(r); console.log(`빛의 성당에 머무는 순례자 ${NPC_LIMIT}명 (사람이 들어오면 비켜 줍니다)`); }
});
