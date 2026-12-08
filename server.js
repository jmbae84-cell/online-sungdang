'use strict';
// 온라인 성당 실시간 서버 - Node 내장 모듈만 사용 (npm install 불필요)
const http = require('http');
const https = require('https');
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
  npcTotal: num(env.NPC_TOTAL, 120),   // NPC 순례자 상한 (한국 시간대별 50~120명, npcTargetNow 참고)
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
        // v35: GSAP·Three.js만 cdn.jsdelivr.net 에서 받고, 사진·나머지는 이 서버에서만 받는다
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; connect-src 'self' https://cdn.jsdelivr.net ws: wss:; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self'" });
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
  } else if (url.startsWith('/media/')) {   // v41: 성가 음원 (Range 206 — iOS 스트리밍·탐색에 필요)
    const name = decodeURIComponent(url.slice(7));
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.(m4a|mp3|aac)$/.test(name) || name.includes('..')) {
      res.writeHead(404, headers); return res.end('not found');
    }
    const fp = path.join(__dirname, 'media', name);
    fs.stat(fp, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404, headers); return res.end('not found'); }
      const h = { ...headers, 'Content-Type': 'audio/mp4', 'Accept-Ranges': 'bytes',
                  'Cache-Control': 'public, max-age=604800, immutable' };
      const m = /^bytes=(\d*)-(\d*)$/.exec((req.headers.range || '').trim());
      if (m && (m[1] || m[2])) {
        let start, end;
        if (m[1] === '') { start = Math.max(0, st.size - Number(m[2])); end = st.size - 1; }   // 'bytes=-500' (끝에서 500바이트)
        else { start = Number(m[1]); end = m[2] === '' ? st.size - 1 : Math.min(Number(m[2]), st.size - 1); }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start >= st.size || end < start) {
          res.writeHead(416, { ...h, 'Content-Range': `bytes */${st.size}` }); return res.end();
        }
        res.writeHead(206, { ...h, 'Content-Range': `bytes ${start}-${end}/${st.size}`,
                             'Content-Length': end - start + 1 });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(fp, { start, end }).pipe(res);
      }
      res.writeHead(200, { ...h, 'Content-Length': st.size });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(fp).pipe(res);
    });
  } else if (url === '/api/near') {   // v41: 내 주변 본당 (굿뉴스 본당 목록을 서버가 받아 가까운 순으로 5곳)
    nearParishes(req, res, headers);
  } else if (url.startsWith('/assets/')) {   // v35: 바티칸 성 베드로 대성당 사진 등 정적 파일 (한 번 받으면 오래 캐시)
    const name = url.slice(8);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.(jpg|jpeg|png|webp|svg)$/.test(name) || name.includes('..')) { res.writeHead(404, headers); return res.end('not found'); }
    fs.readFile(path.join(__dirname, 'assets', name), (err, buf) => {
      if (err) { res.writeHead(404, headers); return res.end('not found'); }
      const ext = name.split('.').pop().toLowerCase();
      const type = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'svg' ? 'image/svg+xml' : 'image/jpeg';
      res.writeHead(200, { ...headers, 'Content-Type': type, 'Cache-Control': 'public, max-age=604800, immutable' }); res.end(buf); });
  } else if (url === '/api/event' && req.method === 'POST') {   // 유입 퍼널 계측: 성공·실패 모두 조용한 204 (화면은 그대로)
    readEventBody(req, res, headers);
  } else if (url === '/api/stats') {   // Steve 전용: 실제 방문자 통계 (주소에 key 를 모를 땐 없는 주소처럼 404)
    const q = new URLSearchParams((req.url.split('?')[1] || ''));
    if (!statsKeyOk(q.get('key') || '')) { res.writeHead(404, headers); return res.end('not found'); }
    if (!statsRateOk(clientIp(req))) { res.writeHead(429, headers); return res.end('too many requests'); }
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(statsSnapshot()));
  } else if (url === '/api/dump') {   // v40: 배포 직전 스냅샷용 — /api/stats 의 요약이 아니라 서버가 가진 원시 집계 (STATS_KEY 보호)
    const q = new URLSearchParams((req.url.split('?')[1] || ''));
    if (!statsKeyOk(q.get('key') || '')) { res.writeHead(404, headers); return res.end('not found'); }
    if (!statsRateOk(clientIp(req))) { res.writeHead(429, headers); return res.end('too many requests'); }
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(statsRawDump()));
  } else if (url === '/healthz') {
    res.writeHead(200, headers); res.end('ok');
  } else { res.writeHead(404, headers); res.end('not found'); }
});

// ---------- v41: 내 주변 본당 (굿뉴스 본당 목록을 12시간에 한 번 받아 둔다) ----------
// 본당 이름·주소·전화·오늘 미사 시간은 굿뉴스(천주교 서울대교구, catholicapi.catholic.or.kr)가 공표한 공개 목록이다.
// 방문자의 좌표는 우리 서버 메모리에서 거리를 재는 데만 쓰고, 파일에도 로그에도 남기지 않는다.
const PARISH = { list: null, at: 0, busy: false };
const PARISH_GYOS = ['11', '12', '13', '14', '15', '16', '17', '21', '22', '23', '24', '25', '31', '32', '33', '41'];
const PARISH_TTL = 12 * 60 * 60 * 1000;

function parishPost(body, cb) {   // 본당 목록 API 한 번 호출 (POST 폼)
  const data = new URLSearchParams(body).toString();
  let req;
  try {
    req = https.request({
      hostname: 'catholicapi.catholic.or.kr', path: '/app/parish/getParishList.asp', method: 'POST', timeout: 25000,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(data),
                 'User-Agent': 'online-sungdang/1.0 (parish finder)', 'Accept': 'application/json' },
    }, r => {
      let buf = '';
      r.setEncoding('utf8');
      r.on('data', d => { if (buf.length < 2e6) buf += d; });
      r.on('end', () => { try { cb(null, JSON.parse(buf)); } catch (e) { cb(e); } });
    });
  } catch (e) { return cb(e); }
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', cb);
  req.write(data); req.end();
}

function parishWarm() {   // 교구별로 나눠 받아 합친다 (한 번에 다 받으면 60초, 나눠 받으면 10초 남짓)
  if (PARISH.busy) return;
  PARISH.busy = true;
  const all = [];
  let left = PARISH_GYOS.length, failed = 0;
  const done = () => {
    if (--left > 0) return;
    PARISH.busy = false;
    if (all.length < 200) { console.error('본당 목록을 받지 못했습니다 (실패 ' + failed + ')'); return; }
    PARISH.list = all; PARISH.at = Date.now();
    console.log('본당 목록 준비 완료: ' + all.length + '곳');
  };
  for (const g of PARISH_GYOS) parishPost({ gyoCode: g, localCode: '', giguCode: '', keyword: '', PAGE: '1', P_SIZE: '500', app: 'goodnews' }, (err, json) => {
    if (err || !json || !Array.isArray(json.BOARDLIST)) { failed++; return done(); }
    for (const r of json.BOARDLIST) {
      const la = +r.lat, ln = +r.lng;
      if (!Number.isFinite(la) || !Number.isFinite(ln) || !la || !ln) continue;
      all.push({ n: r.TITLE || '', a: r.addr || '', p: r.phone || '', m: r.missatime || '', y: r.gyoguname || '', la, ln });
    }
    done();
  });
}
function parishMaybeWarm() { if (!PARISH.list || Date.now() - PARISH.at > PARISH_TTL) parishWarm(); }

function telOf(p) {   // '02-425-2206~7' 같은 표기를 tel: 로 쓸 수 있게 첫 번호만
  const first = String(p || '').split(/[~,]/)[0];
  const d = first.replace(/[^0-9]/g, '');
  return d.length >= 8 && d.length <= 12 ? d : '';
}
function nearKm(a, b, c, d) {
  const R = 6371, rad = x => x * Math.PI / 180;
  const dLa = rad(c - a), dLo = rad(d - b);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
function parishOut(r, km) {
  return { n: r.n, a: r.a, p: r.p, tel: telOf(r.p), m: r.m, y: r.y, la: r.la, ln: r.ln, km: km == null ? null : Math.round(km * 10) / 10 };
}

function nearParishes(req, res, headers) {
  const q = new URLSearchParams((req.url.split('?')[1] || ''));
  const send = obj => { res.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const kw = (q.get('q') || '').trim().slice(0, 24);
  if (kw) {   // 이름·동네로 직접 찾기 (사용자가 아는 본당 이름이 있을 때)
    return parishPost({ gyoCode: '', localCode: '', giguCode: '', keyword: kw, PAGE: '1', P_SIZE: '8', app: 'goodnews' }, (err, json) => {
      if (err || !json || !Array.isArray(json.BOARDLIST)) return send({ ok: false, why: 'api' });
      send({ ok: true, list: json.BOARDLIST.filter(r => +r.lat && +r.lng).map(r => parishOut({ n: r.TITLE || '', a: r.addr || '', p: r.phone || '', m: r.missatime || '', y: r.gyoguname || '', la: +r.lat, ln: +r.lng })).slice(0, 8) });
    });
  }
  const la = +q.get('lat'), ln = +q.get('lng');
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) return send({ ok: false, why: 'pos' });
  if (!PARISH.list) { parishMaybeWarm(); return send({ ok: false, why: 'warming' }); }
  parishMaybeWarm();   // 오래됐으면 뒤에서 새로 받아 둔다 (지금 응답은 있는 목록으로)
  const near = PARISH.list.map(r => ({ r, km: nearKm(la, ln, r.la, r.ln) })).sort((x, y) => x.km - y.km).slice(0, 5);
  send({ ok: true, list: near.map(o => parishOut(o.r, o.km)), total: PARISH.list.length, at: PARISH.at });
}

// ---------- Steve 전용 통계 (/api/stats) ----------
function statsKeyOk(k) {
  if (!STATS_KEY || STATS_KEY.length < 16 || typeof k !== 'string' || !k) return false;
  const a = Buffer.from(k, 'utf8'), b = Buffer.from(STATS_KEY, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);   // 길이가 다르면 그 자리에서 거절
}
const STATS_HITS = new Map();   // 접속 주소별 요청 수 (분당 30회)
function statsRateOk(ip) {
  const now = Date.now(); let o = STATS_HITS.get(ip);
  if (!o || now - o.t > 60000) { o = { n: 0, t: now }; STATS_HITS.set(ip, o); if (STATS_HITS.size > 5000) STATS_HITS.clear(); }
  o.n++;
  return o.n <= 30;
}
/* v40: visitors 와 joins 는 다른 사건이다 —
   visitors = 오늘 성당에 들어온 '서로 다른 사람' 수 (접속 주소+브라우저 해시, 같은 사람은 하루 한 번)
   joins    = 오늘 성당에 들어온 '횟수' (같은 사람이 나갔다 다시 들어오면 그만큼 늘어난다)
   그래서 joins 가 visitors 보다 큰 것이 정상이다. 한 사람이 한 번 들어오면 둘 다 1씩 늘어난다. */
function statsRawDump() {   // 재배포 직전에 떠서 레포에 커밋하는 원시 집계 (scripts/snapshot-stats.js 가 받아 간다)
  const day = kstDay(); rollStats(day);
  const days = {}; for (const [d, o] of STATS.days) days[d] = { visitors: o.visitors, joins: o.joins, candles: o.candles };
  days[day] = { visitors: visitorsToday(), joins: STATS.joins, candles: statDay(day).candles };
  return { v: 1, takenAt: new Date(Date.now() + 9 * 3600e3).toISOString().replace('Z', '+09:00'), day,
    stats: { days, funnel: funnelSave(), visitors: Object.fromEntries(FUNNEL.seen), today: funnelTodaySave(day) },
    flowers: FLOWER_DB };
}
function statsSnapshot() {
  const day = kstDay(); rollStats(day);
  const pick = (d) => { const o = STATS.days.get(d); return { date: d, visitors: o ? o.visitors : 0, joins: o ? o.joins : 0, candles: o ? o.candles : 0 }; };
  const today = { date: day, visitors: visitorsToday(), joins: STATS.joins, candles: statDay(day).candles };
  const yesterday = pick(kstDay(Date.now() - 86400e3));
  const last14 = [];
  for (let i = 13; i >= 0; i--) { const d = kstDay(Date.now() - i * 86400e3); last14.push(d === day ? today : pick(d)); }
  const week = last14.slice(-7).reduce((a, o) => a + o.visitors, 0);
  let real = 0, npc = 0, total = 0;
  for (const r of ROOMS) { total += r.members.size; for (const m of r.members.values()) { if (m.isNpc) npc++; else real++; } }
  const f = funnelSnapshot(day);
  return {
    now: new Date(Date.now() + 9 * 3600e3).toISOString().replace('Z', '+09:00'),
    today, yesterday, last14,
    week: { visitors: week, avgPerDay: Math.round(week / 7 * 10) / 10 },
    live: { real, npc, total },
    funnel: f.funnel, returning: f.returning, offline: f.offline,
    uptimeHours: Math.round((Date.now() - STARTED_AT) / 36e5 * 10) / 10,
  };
}
// 오늘 채널별 퍼널과 재방문·신규 (비율은 0~1 사이 소수, 셋째 자리에서 반올림)
function funnelSnapshot(day) {
  const d = FUNNEL.days.get(day);
  const n = (c, k) => (c && c.e && c.e[k]) || 0;
  const r3 = v => Math.round(v * 1000) / 1000;
  const channels = [];
  const tot = { sessions: 0, entryViews: 0, enterClicks: 0, entered: 0, candles: 0, shares: 0, stay180: 0, stay600: 0, offlineIntent: 0, churchSearch: 0, guideOpen: 0, phoneCall: 0, visitedGo: 0 };
  if (d) for (const [src, c] of d.ch) {
    const sessions = c.sessN || 0, entryViews = n(c, 'entry_view'), enterClicks = n(c, 'enter_click'), entered = n(c, 'entered'), candles = n(c, 'candle'), shares = n(c, 'share');
    channels.push({ source: src, sessions, entryViews, enterClicks, entered,
      enterRate: enterClicks ? r3(entered / enterClicks) : 0, clickToEnterRate: sessions ? r3(entered / sessions) : 0,
      avgDwellSec: c.dwellN ? Math.round(c.dwellSum / c.dwellN) : 0, candles, shares,
      stay180: n(c, 'stay_180'), stay600: n(c, 'stay_600') });
    tot.entryViews += entryViews; tot.enterClicks += enterClicks; tot.entered += entered; tot.candles += candles; tot.shares += shares;
    tot.stay180 += n(c, 'stay_180'); tot.stay600 += n(c, 'stay_600'); tot.offlineIntent += n(c, 'offline_intent'); tot.churchSearch += n(c, 'church_search');
    tot.guideOpen += n(c, 'guide_open'); tot.phoneCall += n(c, 'phone_call'); tot.visitedGo += n(c, 'visited_go');
  }
  channels.sort((a, b) => b.sessions - a.sessions || b.entryViews - a.entryViews);
  tot.sessions = d ? d.sessN : 0;
  tot.enterRate = tot.enterClicks ? r3(tot.entered / tot.enterClicks) : 0;
  tot.clickToEnterRate = tot.sessions ? r3(tot.entered / tot.sessions) : 0;
  let dwellSum = 0, dwellN = 0; if (d) for (const c of d.ch.values()) { dwellSum += c.dwellSum; dwellN += c.dwellN; }
  tot.avgDwellSec = dwellN ? Math.round(dwellSum / dwellN) : 0;
  const t = FUNNEL.today, live = t.d === day;
  const ret = (live ? t.retBase + t.ret.size : 0), neu = (live ? t.neuBase + t.neu.size : 0);
  return {
    funnel: { channels, totals: tot },
    returning: { todayReturning: ret, todayNew: neu, returningRate: ret + neu ? r3(ret / (ret + neu)) : 0 },
    // v40: 진짜 오프라인 의향 — 성당 찾기 · 전화 걸기 · 다녀왔어요. guideOpen 은 안내를 연 것뿐이라 의향이 아니다.
    offline: { churchSearchClick: tot.churchSearch, phoneCallClick: tot.phoneCall, visitedGo: tot.visitedGo, guideOpen: tot.guideOpen, legacyOfflineIntent: tot.offlineIntent },
  };
}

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

  const c = { socket, ip, ua: String(req.headers['user-agent'] || '').slice(0, 300), buf: Buffer.alloc(0), room: null, id: null, x: 0.5, y: 0.7, lit: false, litUntil: 0,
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

/* ---------- 실제 방문자 집계 (한국 시간 기준) ----------
   순 방문자(unique): 같은 사람이 하루에 여러 번 들어와도 한 명. 키는 기동 때 한 번 만드는 비밀
   소금 + 날짜 + 접속 주소 + 브라우저 정보의 HMAC-SHA256 해시라, 원본 주소와 브라우저 정보는
   메모리에도 파일에도 남지 않는다. 이 숫자는 사이트 화면에 보이지 않고 /api/stats 로만 나간다. */
const STATS_KEY = env.STATS_KEY || '';        // 16자 이상. 비어 있으면 /api/stats 는 늘 404
const STATS = {
  salt: STATS_KEY && STATS_KEY.length >= 16 ? Buffer.from('visit|' + STATS_KEY, 'utf8') : crypto.randomBytes(32),   // v40: STATS_KEY 에서 파생한 고정 salt — 재시작해도 같은 사람을 다시 세지 않는다 (키가 없으면 예전처럼 임시 salt)
  day: '',                        // 오늘(한국 날짜) 'YYYY-MM-DD'
  keys: new Set(),                // 오늘 순 방문자 해시
  joins: 0,                       // 오늘 입장 횟수 (같은 사람이 여러 번 들어오면 그만큼 늘어남)
  baseVisitors: 0,                // 재시작 전에 오늘 이미 세어진 수 (파일에서 복원한 값)
  days: new Map(),                // 'YYYY-MM-DD' -> { visitors, joins, candles } (최근 14일)
};
const STATS_MAX_KEYS = 50000;     // 메모리 보호: 하루 5만 명까지만 키를 들고 센다
const STATS_KEEP_DAYS = 14;
const STARTED_AT = Date.now();
const statsFile = env.STATS_FILE || path.join(__dirname, 'data', 'stats.json');
const SNAP_FILE = env.STATS_SNAPSHOT || path.join(__dirname, 'data', 'stats-snapshot.json');   // v40: 레포에 커밋되는 스냅샷 (재배포해도 남는 유일한 자리)
const CANDLES = { day: '', n: 0, by: {} };
const INTENTS = ['thanks', 'heal', 'repose', 'family', 'self'];   // 촛불 지향: 감사·치유·위령·가족·나를 위해 (정해진 것만, 글은 받지 않음)   // 오늘(한국 시간) 켜진 촛불 수 · 메모리에만
/* 봉헌초는 늘 5개 이상 타고 있다 — 사람이 하나도 초를 켜지 않아도 받침대가 어둡지 않게,
   먼저 다녀간 이들이 남기고 간 초 7개를 새로 들어온 화면마다 다시 채워 준다(꺼지면 자동 보충).
   실제로 사람이 켠 초(1시간)와 섞여 화면의 '지금 N개 타는 중'에 함께 세어진다.
   id는 화면의 초 받침(30칸)에서 서로 겹치지 않는 자리에 놓이도록 고른 것. */
const KEEPER_IDS = ['candle-a', 'candle-c', 'candle-e', 'candle-j', 'candle-o', 'candle-t', 'candle-x'];
const KEEPER_MS = 25 * 60 * 60 * 1000;   // 한 번 들어온 화면에서는 하루가 지나도 꺼지지 않게
function keeperEmbers() { return KEEPER_IDS.map(id => [id, KEEPER_MS]); }
const kstDay = (t) => new Date((t || Date.now()) + 9 * 3600e3).toISOString().slice(0, 10);
function statDay(d) { let o = STATS.days.get(d); if (!o) { o = { visitors: 0, joins: 0, candles: 0 }; STATS.days.set(d, o); } return o; }
function visitorsToday() { return STATS.baseVisitors + STATS.keys.size; }
function pruneStats() { const list = [...STATS.days.keys()].sort(); while (list.length > STATS_KEEP_DAYS) { const k = list.shift(); if (k !== STATS.day) STATS.days.delete(k); } }
function visitorKey(day, ip, ua) { try { return crypto.createHmac('sha256', STATS.salt).update(day + '|' + String(ip) + '|' + String(ua || '')).digest('hex'); } catch (e) { return ''; } }

/* ---------- 유입 퍼널 계측 (/api/event) — 채널별로 '들어와서 어디서 멈추는지' ----------
   개인을 알아볼 수 있는 값은 남기지 않는다. 화면이 보내는 sessionId 는 그 탭에서만 쓰는
   임의의 문자열이고, 접속 주소·브라우저 정보는 재방문 판별에만 쓰는 HMAC 해시(앞 12자)로
   바꿔 보관한다(원본 주소·브라우저 정보는 메모리에도 파일에도 남지 않는다).
   해시의 열쇠는 STATS_KEY 라 서버를 다시 켜도 같은 사람을 알아볼 수 있다. */
/* v40: offline_intent 는 사실 '성당이 처음이신가요' 안내를 연 것(guide_open)이었다.
   진짜 오프라인 의향은 셋으로 나눠 센다 — 성당 찾기(church_search) · 전화(tel:) 걸기(phone_call) · 다녀왔어요(visited_go).
   phone_call·visited_go 는 화면 버튼이 붙는 날부터 쌓인다(지금은 보낼 곳이 없다). 옛 이름은 지난 기록 복원용으로만 남긴다. */
const FUNNEL_EVENTS = new Set(['entry_view', 'enter_click', 'entered', 'stay_180', 'stay_600', 'candle', 'verse_cookie', 'advent_prayer', 'sledge', 'dart', 'share', 'copy', 'capture', 'leave', 'offline_intent', 'guide_open', 'church_search', 'phone_call', 'visited_go']);
const FUNNEL_DAY_KEEP = 14;          // 며칠치를 기억할지
const FUNNEL_MAX_CHANNELS = 20;      // 하루에 기억하는 채널 수 (넘으면 other 로)
const FUNNEL_MAX_SESSIONS = 50000;   // 하루 세션 상한 (메모리 보호)
const FUNNEL_CH_SESS_IDS = 200;      // 채널별로 파일에 남기는 세션 id 수 (나머지는 개수만)
const FUNNEL_DAY_SESS_IDS = 800;     // 하루 전체로 남기는 세션 id 수
const FUNNEL_VISITORS_MAX = 2000;    // 재방문 판별용 방문자 해시 보관 수
const FUNNEL_BODY_MAX = 2048;        // 이벤트 본문 크기 제한
const FUNNEL_RATE_PER_MIN = 120;     // 접속 주소당 분당 이벤트 수
const FUNNEL_SALT = STATS_KEY && STATS_KEY.length >= 16 ? Buffer.from('funnel|' + STATS_KEY, 'utf8') : crypto.randomBytes(32);
const FUNNEL = {
  days: new Map(),   // 'YYYY-MM-DD' -> { ch: Map(채널 -> { e:{이벤트:수}, sess:Set, sessN, dwellSum, dwellN }), sess:Set, sessN }
  seen: new Map(),   // 방문자 해시 -> 마지막으로 본 날 (오늘 처음 보는 사람인지 판별)
  today: { d: '', ret: new Set(), neu: new Set(), retBase: 0, neuBase: 0 },   // 오늘 재방문·신규 (base 는 재시작 전 값)
  hits: new Map(),   // 접속 주소별 분당 요청 수
};
const funnelChannel = v => { const s = String(v == null ? '' : v).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24); return s || 'direct'; };
const funnelSid = v => (typeof v === 'string' ? v : '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
function funDay(day) {
  let d = FUNNEL.days.get(day);
  if (!d) { d = { ch: new Map(), sess: new Set(), sessN: 0 }; FUNNEL.days.set(day, d); pruneFunnel(); }
  return d;
}
function funChannel(d, src) {
  let c = d.ch.get(src); if (c) return c;
  if (d.ch.size >= FUNNEL_MAX_CHANNELS && !d.ch.has('other')) { src = 'other'; c = d.ch.get(src); if (c) return c; }
  c = { e: {}, sess: new Set(), sessN: 0, dwellSum: 0, dwellN: 0 }; d.ch.set(src, c); return c;
}
function funSess(set, obj, sid, maxIds) {
  if (!sid || !obj || obj.sessN >= FUNNEL_MAX_SESSIONS) return;
  if (set.has(sid)) return;
  set.add(sid); obj.sessN++;
  if (set.size > maxIds) { const it = set.values().next(); if (!it.done) set.delete(it.value); }   // 오래된 id 부터 (개수는 sessN 이 지킨다)
}
function pruneFunnel() { const list = [...FUNNEL.days.keys()].sort(); while (list.length > FUNNEL_DAY_KEEP) FUNNEL.days.delete(list.shift()); }
function funnelVisitor(ip, ua) { try { return crypto.createHmac('sha256', FUNNEL_SALT).update('v1|' + String(ip) + '|' + String(ua || '').slice(0, 300)).digest('hex').slice(0, 12); } catch (e) { return ''; } }
function funnelRoll(day) {
  const t = FUNNEL.today; if (t.d === day) return;
  t.d = day; t.ret = new Set(); t.neu = new Set(); t.retBase = 0; t.neuBase = 0;
}
function funnelVisitorCount(h) {
  if (!h) return; const day = kstDay(); funnelRoll(day); const t = FUNNEL.today;
  if (t.ret.has(h) || t.neu.has(h)) return;
  const prev = FUNNEL.seen.get(h);
  if (prev && prev < day) t.ret.add(h); else t.neu.add(h);
  FUNNEL.seen.set(h, day);
  if (FUNNEL.seen.size > FUNNEL_VISITORS_MAX) for (const k of FUNNEL.seen.keys()) { FUNNEL.seen.delete(k); if (FUNNEL.seen.size <= FUNNEL_VISITORS_MAX * .8) break; }
}
function funnelRateOk(ip) {
  const now = Date.now(); let o = FUNNEL.hits.get(ip);
  if (!o || now - o.t > 60000) { o = { n: 0, t: now }; FUNNEL.hits.set(ip, o); if (FUNNEL.hits.size > 5000) FUNNEL.hits.clear(); }
  return ++o.n <= FUNNEL_RATE_PER_MIN;
}
function funnelRecord(j, ip, ua) {
  if (!j || typeof j !== 'object') return;
  const name = typeof j.e === 'string' ? j.e : '';
  if (!FUNNEL_EVENTS.has(name)) return;                       // 모르는 이름은 조용히 버린다
  const day = kstDay(), d = funDay(day), src = funnelChannel(j.u), c = funChannel(d, src), sid = funnelSid(j.s);
  c.e[name] = (c.e[name] || 0) + 1;
  funSess(c.sess, c, sid, FUNNEL_CH_SESS_IDS); funSess(d.sess, d, sid, FUNNEL_DAY_SESS_IDS);
  if (name === 'leave' && j.j === 1) {   // 입장한 사람의 체류 시간만 (초)
    const st = Math.floor(+j.st || 0);
    if (st > 0 && st <= 7200) { c.dwellSum += st; c.dwellN++; }
  }
  funnelVisitorCount(funnelVisitor(ip, ua));
  saveStatsSoon();
}
function readEventBody(req, res, headers) {
  const cors = (() => { const o = req.headers.origin; return o && CONFIG.allowedOrigins.includes(o) ? { 'Access-Control-Allow-Origin': o, Vary: 'Origin' } : {}; })();
  let done = false;
  const end204 = () => { if (done) return; done = true; try { res.writeHead(204, { ...headers, ...cors }); res.end(); } catch (e) {} };
  if (!funnelRateOk(clientIp(req))) { req.resume(); return end204(); }   // 너무 잦으면 조용히 넘긴다
  let size = 0; const chunks = [];
  req.on('data', c => { if (done) return; size += c.length; if (size > FUNNEL_BODY_MAX) { req.resume(); return end204(); } chunks.push(c); });
  req.on('end', () => { if (done) return; try { funnelRecord(JSON.parse(Buffer.concat(chunks).toString('utf8')), clientIp(req), req.headers['user-agent']); } catch (e) {} end204(); });
  req.on('error', () => { done = true; });
}
// 파일에 저장할 퍼널 모양 (세션 id 는 최근 것만 조금, 개수는 sessN 이 지킨다)
function funnelSave() {
  const out = {};
  for (const [day, d] of FUNNEL.days) {
    const ch = {};
    for (const [src, c] of d.ch) ch[src] = { e: c.e, sessN: c.sessN, sess: [...c.sess].slice(-FUNNEL_CH_SESS_IDS), dwellSum: c.dwellSum, dwellN: c.dwellN };
    out[day] = { ch, sessN: d.sessN, sess: [...d.sess].slice(-FUNNEL_DAY_SESS_IDS) };
  }
  return out;
}
// 오늘 재방문·신규 누적 (재시작해도 이어 세도록)
function funnelTodaySave(day) {
  const t = FUNNEL.today, live = t.d === day;
  return { d: t.d || day, ret: live ? t.retBase + t.ret.size : 0, neu: live ? t.neuBase + t.neu.size : 0 };
}
// 날짜가 바뀌면 어제 값을 확정하고 오늘 칸을 새로 연다 (한국 자정)
function rollStats(day) {
  if (STATS.day === day) return false;
  if (STATS.day) { const p = statDay(STATS.day); p.visitors = visitorsToday(); p.joins = STATS.joins; }
  STATS.day = day; STATS.keys.clear();
  const d = statDay(day);
  STATS.joins = d.joins || 0; STATS.baseVisitors = d.visitors || 0;   // 파일에서 복원한 오늘 값 위에 이어 센다
  saveStatsNow();
  return true;
}
let statsTimer = null, statsSavedAt = 0;
function saveStatsSoon() { if (statsTimer) return; const wait = Math.max(1000, 60000 - (Date.now() - statsSavedAt)); statsTimer = setTimeout(() => { statsTimer = null; saveStatsNow(); }, wait); if (statsTimer.unref) statsTimer.unref(); }
// best-effort 저장: Render 무료 인스턴스는 다시 배포하면 디스크가 지워지므로 실패해도 서비스는 그대로
function saveStatsNow() {
  if (statsTimer) { clearTimeout(statsTimer); statsTimer = null; }
  try {
    const day = STATS.day || kstDay();
    pruneStats();
    const days = {};
    for (const [d, o] of STATS.days) days[d] = { visitors: o.visitors, joins: o.joins, candles: o.candles };
    days[day] = { visitors: visitorsToday(), joins: STATS.joins, candles: statDay(day).candles };
    fs.mkdirSync(path.dirname(statsFile), { recursive: true });
    const tmp = statsFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 2, updated: new Date().toISOString(), days, funnel: funnelSave(), visitors: Object.fromEntries(FUNNEL.seen), today: funnelTodaySave(day) }));
    fs.renameSync(tmp, statsFile);
    statsSavedAt = Date.now();
  } catch (e) { console.error('방문 집계 저장 실패', e.message); }
}
// 성당에 들어온 순간 한 번: 순 방문자(해시)와 입장 횟수를 오늘 칸에 남긴다
function recordVisit(ip, ua) {
  try {
    const day = kstDay(); rollStats(day);
    STATS.joins++;   // 입장 횟수 (같은 사람이 여러 번 들어오면 그만큼) · 서로 다른 사람 수는 아래 keys 가 센다
    if (STATS.keys.size < STATS_MAX_KEYS) { const k = visitorKey(day, ip, ua); if (k) STATS.keys.add(k); }
    const d = statDay(day); d.visitors = visitorsToday(); d.joins = STATS.joins;
    saveStatsSoon();
  } catch (e) { console.error('방문 집계 실패', e.message); }
}
/* v40: 지난 집계 복원 — 두 곳을 읽어 합친다.
   ① data/stats-snapshot.json : 배포 직전에 라이브 서버에서 떠서 레포에 커밋한 스냅샷 (재배포·재시작에도 살아남는다)
   ② data/stats.json          : 이 인스턴스가 쓰는 런타임 파일 (휘발성)
   둘 다 같은 사건을 담을 수 있으므로 날짜·채널별로 큰 값(합집합)을 남겨 두 번 세지 않는다. */
function absorbStats(j) {
  if (!j || typeof j !== 'object') return;
  if (j.days && typeof j.days === 'object') for (const [d, o] of Object.entries(j.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !o) continue;
    const cur = STATS.days.get(d) || { visitors: 0, joins: 0, candles: 0 };
    STATS.days.set(d, { visitors: Math.max(cur.visitors, Math.max(0, Math.floor(+o.visitors) || 0)), joins: Math.max(cur.joins, Math.max(0, Math.floor(+o.joins) || 0)), candles: Math.max(cur.candles, Math.max(0, Math.floor(+o.candles) || 0)) });
  }
  if (j.funnel && typeof j.funnel === 'object') for (const [day, o] of Object.entries(j.funnel)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !o || typeof o !== 'object') continue;
    let d = FUNNEL.days.get(day); if (!d) { d = { ch: new Map(), sess: new Set(), sessN: 0 }; FUNNEL.days.set(day, d); }
    d.sessN = Math.max(d.sessN, Math.max(0, Math.floor(+o.sessN) || 0));
    for (const sid of Array.isArray(o.sess) ? o.sess : []) { const s2 = funnelSid(sid); if (s2 && d.sess.size < FUNNEL_DAY_SESS_IDS) d.sess.add(s2); }
    if (o.ch && typeof o.ch === 'object') for (const [src, c] of Object.entries(o.ch)) {
      if (!c || typeof c !== 'object') continue;
      const key = funnelChannel(src); let x = d.ch.get(key);
      if (!x) { x = { e: {}, sess: new Set(), sessN: 0, dwellSum: 0, dwellN: 0 }; d.ch.set(key, x); }
      if (c.e && typeof c.e === 'object') for (const [k, v] of Object.entries(c.e)) if (FUNNEL_EVENTS.has(k)) x.e[k] = Math.max(x.e[k] || 0, Math.max(0, Math.floor(+v) || 0));
      x.sessN = Math.max(x.sessN, Math.max(0, Math.floor(+c.sessN) || 0));
      x.dwellSum = Math.max(x.dwellSum, Math.max(0, Math.floor(+c.dwellSum) || 0));
      x.dwellN = Math.max(x.dwellN, Math.max(0, Math.floor(+c.dwellN) || 0));
      for (const sid of Array.isArray(c.sess) ? c.sess : []) { const s2 = funnelSid(sid); if (s2 && x.sess.size < FUNNEL_CH_SESS_IDS) x.sess.add(s2); }
    }
  }
  if (j.visitors && typeof j.visitors === 'object') for (const [h, day] of Object.entries(j.visitors)) {
    if (/^[0-9a-f]{8,16}$/.test(h) && /^\d{4}-\d{2}-\d{2}$/.test(String(day)) && FUNNEL.seen.size < FUNNEL_VISITORS_MAX) {
      const prev = FUNNEL.seen.get(h); if (!prev || prev < String(day)) FUNNEL.seen.set(h, String(day));
    }
  }
  if (j.today && typeof j.today === 'object' && /^\d{4}-\d{2}-\d{2}$/.test(String(j.today.d || ''))) {
    if (FUNNEL.today.d && FUNNEL.today.d !== String(j.today.d)) return;   // 다른 날 값은 오늘 칸에 넣지 않는다
    funnelRoll(String(j.today.d));
    FUNNEL.today.retBase = Math.max(FUNNEL.today.retBase, Math.max(0, Math.floor(+j.today.ret) || 0));
    FUNNEL.today.neuBase = Math.max(FUNNEL.today.neuBase, Math.max(0, Math.floor(+j.today.neu) || 0));
  }
}
try { const j = JSON.parse(fs.readFileSync(SNAP_FILE, 'utf8')); absorbStats(j && j.stats ? j.stats : j); } catch (e) {}   // ① 배포 직전 스냅샷 (커밋본)
try { const j = JSON.parse(fs.readFileSync(statsFile, 'utf8')); absorbStats(j && j.stats ? j.stats : j); } catch (e) {}   // ② 이 인스턴스의 런타임 파일
pruneFunnel();
rollStats(kstDay());
function candlesToday(add, it) { const d = kstDay(); if (d !== CANDLES.day) { CANDLES.day = d; CANDLES.n = statDay(d).candles || 0; CANDLES.by = {}; } if (add) { CANDLES.n++; if (it) CANDLES.by[it] = (CANDLES.by[it] || 0) + 1; } try { rollStats(d); statDay(d).candles = CANDLES.n; if (add) saveStatsSoon(); } catch (e) {} return CANDLES.n; }
function doJoin(c, m) {
  if (c.room) return;
  if (joinedTotal >= CONFIG.maxTotal) return wait(c, 'server_full');
  const room = m.room === 'auto' ? autoRoom() : ROOM_BY_ID.get(String(m.room));
  if (!room) return m.room === 'auto' ? wait(c, 'server_full') : send(c, { t: 'error', reason: 'no_such_room' });
  if (room.members.size >= room.cap) return wait(c, 'room_full');
  c.id = crypto.randomBytes(3).toString('hex');
  c.nick = cleanName(m.name) || pick(NICK_A) + ' ' + pick(NICK_B); c.pose = 'stand'; c.look = cleanLook(m.look);
  c.room = room; c.x = q((4.0 + Math.random() * 1.6 + 110) / 220); c.y = q((54.4 + Math.random() * 1.6 + 75) / 210);   // v30: 광장 북쪽 크리스마스 마켓 거리 초입에서 시작 (성당 정문을 바라보는 자리)
  room.members.set(c.id, c); joinedTotal++; recordVisit(c.ip, c.ua);   // 실제 순 방문자 집계 (화면에는 안 보임)
  { const now = Date.now(), k = (room.embers || []).findIndex(e => e.ip === c.ip && e.until > now);   // 나갔다 다시 온 사람: 남겨 둔 촛불을 이어받아 같은 사람이 두 개로 세지지 않게
    if (k >= 0) { c.lit = true; c.litUntil = room.embers[k].until; c.ember = room.embers[k].id; room.embers.splice(k, 1); } }
  clearTimeout(c.joinTimer);
  send(c, { t: 'welcome', id: c.id, room: { id: room.id, name: room.name, cap: room.cap },
    nick: c.nick,
    users: [...room.members.values()].map(u => ({ id: u.id, x: u.x, y: u.y, lit: u.lit, nick: u.nick, pose: u.pose, cup: u.cup, look: u.look })), flowers: room.flowers, total: joinedTotal, candles: candlesToday(), candlesBy: CANDLES.by,
    traces: (room.traces || []).filter(e => Date.now() - e.at < CONFIG.traceMs).map(e => [e.id, Date.now() - e.at]),
    // 먼저 다녀간 이들이 남긴 초(늘 타는 초) + 이 성당에서 얼마 전에 나간 사람의 남은 초
    embers: [...keeperEmbers(), ...(room.embers || []).filter(e => e.until > Date.now()).map(e => [e.id, e.until - Date.now()])] });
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
   - v36: 로스터 120명 — 성당 안 장의자·제대 앞 장궤틀과 광장 벤치·모닥불·카페·마켓 거리 중심으로 모여
     대부분 앉아서(또는 무릎 꿇고) 오래 머문다. 연못·동굴·회랑 같은 먼 외곽으로 도는 이는 몇 명뿐.
   - v36: 시간대에 따라 50~120명 — 한국 시간(KST) 새벽엔 조용하고 저녁·밤에 가장 붐빈다 (npcTargetNow). */
const NPC_ON = env.NPC !== '0';
const NPC_MAX = 120;                                   // 로스터 크기 = 한 번에 머물 수 있는 NPC 수
const NPC_LIMIT = Math.max(0, Math.min(NPC_MAX, Math.floor(CONFIG.npcTotal)));
const NPC_SPEED = 1.0;   // 초당 1.0m — 천천히 걷는 사람 (인피스처럼 차분한 걸음)
const npcNX = wx => q((wx - MAP.x0) / (MAP.x1 - MAP.x0));
const npcNY = wz => q((wz - MAP.z0) / (MAP.z1 - MAP.z0));
const npcRand = (a, b) => a + crypto.randomInt(Math.max(1, b - a + 1));

/* ── 시간대별 목표 인원 (한국 시간, UTC+9) ──
   실제 성당의 하루처럼 새벽엔 드물고 저녁·밤에 가장 붐빈다. 서버가 어느 시간대(UTC)에 떠 있든
   한국 시간으로 계산한다. 범위 안에서 3~5분 주기의 완만한 사인 파동으로 ±3~5명씩 오르내린다
   (같은 값이 반복되면 기계적으로 보이므로 11분짜리 긴 파동을 겹쳐 두었다. 시간만 알면 누구나
   같은 값을 얻는 결정적 함수라 시험하기도 쉽다). */
const NPC_BANDS = [
  { from: 0,  to: 1,  label: '자정',    min: 65,  max: 80 },   // 00:00~00:59
  { from: 1,  to: 6,  label: '새벽',    min: 50,  max: 65 },   // 01:00~05:59
  { from: 6,  to: 12, label: '오전',    min: 75,  max: 95 },   // 06:00~11:59
  { from: 12, to: 18, label: '오후',    min: 85,  max: 105 },  // 12:00~17:59
  { from: 18, to: 24, label: '저녁·밤', min: 105, max: 120 },  // 18:00~23:59
];
function npcTargetNow(now) {
  const t = Number.isFinite(now) ? now : Date.now();
  const d = new Date(t + 9 * 3600e3);                       // 한국 시간 (서버 시간대와 상관없이)
  const h = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  const band = NPC_BANDS.find(b => h >= b.from && h < b.to) || NPC_BANDS[0];
  const mid = (band.min + band.max) / 2, room = (band.max - band.min) / 2;
  const s = t / 1000;
  let wave = 3.2 * Math.sin(s * 2 * Math.PI / 268) + 1.6 * Math.sin(s * 2 * Math.PI / 683 + 1.7);   // ±4.8명까지
  wave = Math.max(-room, Math.min(room, wave));
  const v = Math.round(mid + wave);
  return Math.max(0, Math.min(NPC_LIMIT, Math.max(band.min, Math.min(band.max, v))));
}
// 지금 시간대 이름 (로그·시험용)
function npcBandNow(now) { const t = Number.isFinite(now) ? now : Date.now();
  const h = new Date(t + 9 * 3600e3).getUTCHours(); return (NPC_BANDS.find(b => h >= b.from && h < b.to) || NPC_BANDS[0]); }

// 좌표는 index.html의 실제 가구 자리(world m). 앉는 자리는 실제 의자·통나무·담요·장궤틀 위에 맞춘다.
const pewSeats = sx => { const out = []; for (let r = 0; r < 6; r++) for (const k of [-1.4, 0, 1.4]) out.push({ pose: 'bench', at: [sx * (6.2 + k), -8.4 + r * 2.75] }); return out; };
const benchSeats = list => { const out = []; for (const [x, z, tx, tz] of list) { const f = Math.atan2(tx - x, tz - z), px = Math.cos(f), pz = -Math.sin(f);
  out.push({ pose: 'bench', at: [x + px * .5, z + pz * .5] }, { pose: 'bench', at: [x - px * .5, z - pz * .5] }); } return out; };
const picnicSeats = () => { const out = []; for (const [cx, cz] of [[-20, 17], [-15.5, 28], [-21, 25.5]]) for (const [dx, dz] of [[.9, .65], [-.9, .65], [.9, -.65], [-.9, -.65]]) out.push({ pose: 'sit', at: [cx + dx, cz + dz] }); return out; };
const NPC_SPOTS = {
  /* ── 성당 안 ── */
  pewL: pewSeats(-1),   // 왼쪽 장의자 18석
  pewR: pewSeats(1),    // 오른쪽 장의자 18석
  kneel: [{ pose: 'kneel', at: [-2.4, -12] }, { pose: 'kneel', at: [-4, -12] }, { pose: 'kneel', at: [-5.6, -12] },
          { pose: 'kneel', at: [2.4, -12] }, { pose: 'kneel', at: [4, -12] }, { pose: 'kneel', at: [5.6, -12] }],   // 제대 앞 장궤틀 6석
  aisle: [{ pose: 'stand', at: [0, 7.6] }, { pose: 'stand', at: [0, 4.2] }, { pose: 'stand', at: [0, 1.6] }, { pose: 'stand', at: [0, -6.4] },
          { pose: 'stand', at: [-2.6, -10.4] }, { pose: 'stand', at: [2.6, -10.4] }],
  candle: [{ pose: 'stand', at: [10.6, -9.2] }, { pose: 'stand', at: [9.7, -8.2] }, { pose: 'stand', at: [10.2, -10.4] },
           { pose: 'stand', at: [-10.6, -9.2] }, { pose: 'stand', at: [-9.7, -8.2] }],
  /* ── 정문 ── */
  door: [{ pose: 'stand', at: [3.4, 8.6] }, { pose: 'stand', at: [-3.4, 8.6] }, { pose: 'stand', at: [3.4, 13.6] }, { pose: 'stand', at: [-3, 14] },
         { pose: 'stand', at: [6.5, 13.8] }, { pose: 'stand', at: [-8, 17] }, { pose: 'stand', at: [8, 16] }, { pose: 'stand', at: [5.2, 11.2] }, { pose: 'stand', at: [-5.2, 11.2] }],
  /* ── 광장 · 성탄 트리 ── */
  square: [{ pose: 'stand', at: [0, 23] }, { pose: 'stand', at: [-4, 24] }, { pose: 'stand', at: [10, 24] }, { pose: 'stand', at: [0, 33] },
           { pose: 'stand', at: [-9, 29] }, { pose: 'stand', at: [8, 34] }, { pose: 'stand', at: [-8.6, 27] }, { pose: 'stand', at: [12, 30] },
           { pose: 'stand', at: [5.5, 29.5] }, { pose: 'stand', at: [-5.5, 31] }, { pose: 'stand', at: [14, 27] }, { pose: 'stand', at: [-2, 36.5] }, { pose: 'stand', at: [3.5, 25.5] }],
  plazaBench: benchSeats([[-9.5, 19, 0, 27], [9.5, 19, 0, 27], [-11.5, 33.5, 0, 27], [11.5, 33.5, 0, 27], [27.6, 26, 0, 27]]),   // 광장 벤치 5개 = 10석
  /* ── 카페 ── */
  cafe: [{ pose: 'stand', at: [17, 16.2] }, { pose: 'stand', at: [17.7, 17] }, { pose: 'stand', at: [18, 15.8] }, { pose: 'stand', at: [17.2, 15.2] }, { pose: 'stand', at: [16.3, 16.9] }],
  cafeBench: benchSeats([[21.6, 9.2, 17, 13], [23.6, 18.5, 17, 13]]),
  /* ── 모닥불 (통나무 3개 = 6석) ── */
  fire: [{ pose: 'bench', at: [16.68, 25.59] }, { pose: 'bench', at: [17.07, 24.67] }, { pose: 'bench', at: [11.58, 25.33] },
         { pose: 'bench', at: [12.18, 26.14] }, { pose: 'bench', at: [14.37, 21.06] }, { pose: 'bench', at: [13.38, 21.17] },
         { pose: 'stand', at: [16.9, 22.2] }, { pose: 'stand', at: [11.4, 22.4] }, { pose: 'stand', at: [14.2, 27.4] }],
  /* ── 크리스마스 마켓 거리 ── */
  market: [{ pose: 'stand', at: [-6.4, 51.5] }, { pose: 'stand', at: [6.4, 51.5] }, { pose: 'stand', at: [-7.2, 45.8] }, { pose: 'stand', at: [7.2, 45.8] },
           { pose: 'stand', at: [-10.3, 37.5] }, { pose: 'stand', at: [10.3, 37.5] }, { pose: 'stand', at: [0, 48] }, { pose: 'stand', at: [2.6, 42] }, { pose: 'stand', at: [-2.6, 55] },
           { pose: 'stand', at: [-6.4, 48.6] }, { pose: 'stand', at: [6.4, 48.6] }, { pose: 'stand', at: [-8.6, 41.6] }, { pose: 'stand', at: [8.6, 41.6] }, { pose: 'stand', at: [-3.6, 52.8] }, { pose: 'stand', at: [3.6, 52.8] }],
  /* ── 꽃밭 · 정원 ── */
  garden: [{ pose: 'stand', at: [-14, 5.2] }, { pose: 'stand', at: [-17.5, 1.5] }, { pose: 'stand', at: [-12.5, -2] }],
  gardenBench: benchSeats([[-15.6, 8.6, -17, -1], [-26.4, 2, -17, -1]]),
  /* ── 피크닉 담요 ── */
  picnic: [...picnicSeats(), ...benchSeats([[-25.2, 28.5, -17, 22]])],
  /* ── 성모 동굴 ── */
  grotto: [{ pose: 'kneel', at: [-71.2, .25] }, { pose: 'kneel', at: [-71.2, 1.75] }, { pose: 'kneel', at: [-71.2, 3.25] },
           { pose: 'kneel', at: [-71.2, 4.75] }, { pose: 'kneel', at: [-71.2, 6.25] }, { pose: 'kneel', at: [-71.2, 7.75] }, { pose: 'stand', at: [-67, 6] }],
  grottoBench: benchSeats([[-64.5, -2.5, -78, 4], [-64, 4, -78, 4], [-64.5, 10.5, -78, 4]]),
  /* ── 연못 (물가 둔덕에만 선다) ── */
  pond: [{ pose: 'stand', at: [-33, 48] }, { pose: 'stand', at: [-38, 69] }, { pose: 'stand', at: [-58, 48] }, { pose: 'stand', at: [-28, 57] }],
  pondBench: benchSeats([[-48, 45.5, -48, 58], [-29.5, 60, -48, 58], [-66.5, 55, -48, 58]]),
  /* ── 열주 회랑 ── */
  cloister: [{ pose: 'stand', at: [0, -37] }, { pose: 'stand', at: [-6, -34] }, { pose: 'stand', at: [6, -34] }],
  cloisterBench: benchSeats([[-6.5, -37.5, 0, -42], [6.5, -37.5, 0, -42], [-6.5, -46.5, 0, -42], [6.5, -46.5, 0, -42], [-19.5, -22.5, 0, -30]]),
  /* ── 사이프러스 길 ── */
  cypress: [{ pose: 'stand', at: [0, 100] }, { pose: 'stand', at: [0, 92] }, { pose: 'stand', at: [0, 108] }],
  cypressBench: benchSeats([[-5.9, 86, 0, 86], [5.9, 86, 0, 86], [-5.9, 110, 0, 110], [5.9, 110, 0, 110]]),
  /* ── 호수 부두 (부두 옆 벤치 2개) ── */
  lake: [{ pose: 'stand', at: [17.2, 86] }, { pose: 'bench', at: [17.2, 81.4] }, { pose: 'bench', at: [17.2, 90.6] }, { pose: 'stand', at: [15.4, 84.2] }, { pose: 'stand', at: [15.8, 92.4] }],
};

/* 닉네임은 실제 순례자처럼 섞는다 — 형용사+명사 · 흔한 이름 · 세례명.
   칸: [id, 닉네임, 색, 머리, 옷, 얼굴, 귀색, '거점들', '깃발'] (깃발: flame=촛불을 든 사람, cup=커피를 든 사람) */
const NPC_ROSTER = [
  ['np1', '조용한 햇살', 18, 1, 4, 0, 2, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np2', '요셉', 3, 0, 0, 1, 0, 'pewR pewL kneel aisle candle door', 'flame'],
  ['np3', '새벽 공기', 24, 2, 2, 2, 4, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np4', '하늘', 8, 3, 1, 3, 1, 'pewR pewL kneel aisle candle door'],
  ['np5', '느린 발걸음', 12, 4, 5, 1, 3, 'pondBench grottoBench cloisterBench cypressBench lake market square pewR'],
  ['np6', '따뜻한 라떼', 27, 1, 3, 0, 5, 'square plazaBench fire cafe cafeBench market door picnic pewR'],
  ['np7', '겨울 산책', 21, 2, 5, 2, 0, 'pewL pewR kneel aisle candle door square'],
  ['np8', '작은 촛불', 5, 3, 1, 1, 2, 'pewR pewL kneel aisle candle door', 'flame'],
  ['np9', '데레사', 15, 5, 0, 3, 4, 'pewL pewR kneel aisle candle door square'],
  ['np10', '리타', 29, 0, 2, 0, 1, 'pewR kneel aisle door square fire plazaBench cafe cafeBench market'],
  ['np11', '도토리', 10, 4, 4, 2, 5, 'pewL pewR kneel aisle candle door square'],
  ['np12', '체칠리아', 26, 2, 3, 1, 3, 'square plazaBench fire cafe cafeBench market door picnic pewR'],
  ['np13', '아녜스', 14, 1, 5, 0, 4, 'pewL pewR kneel aisle candle door square', 'cup'],
  ['np14', '구름', 22, 0, 2, 2, 1, 'square plazaBench fire cafe cafeBench market door picnic pewR'],
  ['np15', '요한', 6, 3, 0, 3, 2, 'gardenBench picnic plazaBench door pewL kneel square market'],
  ['np16', '마르코', 2, 4, 3, 1, 5, 'pewR pewL kneel aisle candle door'],
  ['np17', '고요한 물결', 31, 5, 1, 0, 0, 'pewL pewR kneel aisle candle door square'],
  ['np18', '몽글이', 9, 2, 4, 2, 3, 'gardenBench picnic plazaBench door pewL kneel square market'],
  ['np19', '노란 우산', 17, 1, 2, 3, 1, 'pewL pewR kneel aisle candle door square'],
  ['np20', '크리스토포로', 4, 0, 5, 1, 4, 'pewR pewL kneel aisle candle door'],
  ['np21', '필립보', 20, 3, 1, 0, 2, 'pewL pewR kneel aisle candle door square'],
  ['np22', '포근한 담요', 25, 4, 0, 2, 5, 'pewR pewL kneel aisle candle door', 'flame'],
  ['np23', '오후세시', 1, 5, 3, 3, 0, 'pewL pewR kneel aisle candle door square', 'flame cup'],
  ['np24', '민지', 28, 0, 4, 1, 2, 'pewR pewL kneel aisle candle door'],
  ['np25', '서준', 11, 3, 2, 0, 3, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np26', '지우', 19, 1, 0, 2, 4, 'pewR pewL kneel aisle candle door'],
  ['np27', '예린', 30, 2, 5, 1, 1, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np28', '현우', 7, 4, 3, 3, 5, 'pewR kneel aisle door square fire plazaBench cafe cafeBench market'],
  ['np29', '수빈', 23, 5, 1, 0, 0, 'pewL pewR kneel aisle candle door square'],
  ['np30', '준호', 13, 0, 2, 2, 3, 'pewR pewL kneel aisle candle door'],
  ['np31', '다온', 16, 3, 4, 1, 2, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np32', '하람', 3, 2, 0, 3, 4, 'pewR pewL kneel aisle candle door'],
  ['np33', '은우', 25, 4, 5, 0, 1, 'gardenBench picnic plazaBench door pewL kneel square market'],
  ['np34', '세아', 9, 1, 3, 2, 5, 'pondBench grottoBench cloisterBench cypressBench lake market square pewR'],
  ['np35', '로운', 21, 5, 2, 1, 0, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np36', '아린', 27, 0, 1, 3, 3, 'pewR kneel aisle door square fire plazaBench cafe cafeBench market'],
  ['np37', '시온', 14, 3, 5, 2, 2, 'pondBench grottoBench cloisterBench cypressBench lake market square pewR'],
  ['np38', '한결', 6, 2, 0, 0, 4, 'pondBench grottoBench cloisterBench cypressBench lake market square pewR'],
  ['np39', '보람', 18, 4, 3, 1, 1, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np40', '가온', 31, 1, 2, 3, 5, 'pewR pewL kneel aisle candle door'],
  ['np41', '나린', 12, 5, 4, 0, 2, 'gardenBench picnic plazaBench door pewL kneel square market'],
  ['np42', '마리아', 5, 0, 5, 2, 3, 'pewR pewL kneel aisle candle door'],
  ['np43', '안나', 22, 3, 1, 1, 0, 'pewL pewR kneel aisle candle door square'],
  ['np44', '엘리사벳', 29, 2, 4, 3, 4, 'square plazaBench fire cafe cafeBench market door picnic pewR'],
  ['np45', '프란치스코', 2, 4, 2, 0, 5, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np46', '클라라', 26, 1, 0, 2, 1, 'pewR pewL kneel aisle candle door'],
  ['np47', '루카', 17, 5, 3, 1, 3, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np48', '마태오', 7, 0, 1, 3, 2, 'pewR kneel aisle door square fire plazaBench cafe cafeBench market'],
  ['np49', '도미니코', 20, 3, 5, 0, 0, 'pewL pewR kneel aisle candle door square'],
  ['np50', '카타리나', 28, 2, 2, 2, 4, 'square plazaBench fire cafe cafeBench market door picnic pewR'],
  ['np51', '모니카', 15, 4, 0, 1, 5, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np52', '바오로', 10, 1, 4, 3, 1, 'square plazaBench fire cafe cafeBench market door picnic pewR'],
  ['np53', '세실리아', 23, 5, 1, 0, 3, 'pewL pewR kneel aisle candle door square'],
  ['np54', '따뜻한 머그', 4, 2, 3, 1, 2, 'pewR kneel aisle door square fire plazaBench cafe cafeBench market', 'cup'],
  ['np55', '겨울 오후', 24, 3, 4, 2, 0, 'pewL pewR kneel aisle candle door square'],
  ['np56', '겨울빛', 14, 1, 5, 2, 0, 'pewR pewL kneel aisle candle door'],
  ['np57', '민서', 21, 2, 2, 0, 5, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np58', '도현', 28, 3, 5, 2, 4, 'pewR pewL kneel aisle candle door'],
  ['np59', '하윤', 4, 4, 2, 0, 3, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np60', '은총', 11, 5, 5, 2, 2, 'pewR pewL kneel aisle candle door'],
  ['np61', '베네딕토', 18, 0, 2, 0, 1, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np62', '스텔라', 25, 1, 5, 2, 0, 'pewR pewL kneel aisle candle door'],
  ['np63', '지안', 1, 2, 2, 0, 5, 'pewL pewR kneel aisle candle door square'],
  ['np64', '예준', 8, 3, 5, 2, 4, 'pewR pewL kneel aisle candle door'],
  ['np65', '세라', 15, 4, 2, 0, 3, 'pewL pewR kneel aisle candle door square'],
  ['np66', '하늘빛', 22, 5, 5, 2, 2, 'pewR kneel aisle door square fire plazaBench cafe cafeBench market'],
  ['np67', '수아', 29, 0, 2, 0, 1, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np68', '건우', 5, 1, 5, 2, 0, 'pewR pewL kneel aisle candle door'],
  ['np69', '마들렌', 12, 2, 2, 0, 5, 'pewL pewR kneel aisle candle door square'],
  ['np70', '유진', 19, 3, 5, 2, 4, 'pewR pewL kneel aisle candle door'],
  ['np71', '태오', 26, 4, 2, 0, 3, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np72', '소망', 2, 5, 5, 2, 2, 'pewR pewL kneel aisle candle door'],
  ['np73', '라파엘', 9, 0, 2, 0, 1, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np74', '나윤', 16, 1, 5, 2, 0, 'pewR pewL kneel aisle candle door'],
  ['np75', '시우', 23, 2, 2, 0, 5, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np76', '예은', 30, 3, 5, 2, 4, 'pewR pewL kneel aisle candle door'],
  ['np77', '가브리엘', 6, 4, 2, 0, 3, 'pewL pewR kneel aisle candle door square'],
  ['np78', '하준', 13, 5, 5, 2, 2, 'pewR kneel aisle door square fire plazaBench cafe cafeBench market'],
  ['np79', '미카엘', 20, 0, 2, 0, 1, 'pewL pewR kneel aisle candle door square'],
  ['np80', '겨울나무', 27, 1, 5, 2, 0, 'pewR pewL kneel aisle candle door'],
  /* ── v36: 120명으로 늘린 40명 (세례명 · 이름 · 풍경 닉네임이 섞이게, 외형도 겹치지 않게) ── */
  ['np81',  '서연', 3, 1, 2, 0, 4, 'pewL pewR kneel aisle candle door square'],
  ['np82',  '아우구스티노', 19, 0, 5, 2, 1, 'pewR pewL kneel aisle candle door square', 'flame'],
  ['np83',  '지호', 7, 2, 1, 3, 0, 'square plazaBench fire cafe cafeBench market door picnic pewR'],
  ['np84',  '유나', 26, 3, 4, 1, 2, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np85',  '하은', 11, 4, 0, 2, 5, 'pewR pewL kneel aisle candle door'],
  ['np86',  '도윤', 30, 5, 3, 0, 3, 'pondBench grottoBench cloisterBench cypressBench lake market square pewR'],
  ['np87',  '예진', 2, 1, 5, 3, 4, 'pewL pewR kneel aisle candle door square', 'cup'],
  ['np88',  '승우', 22, 0, 3, 1, 1, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np89',  '채원', 14, 3, 4, 2, 0, 'pewR pewL kneel aisle candle door'],
  ['np90',  '소윤', 8, 2, 0, 3, 5, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np91',  '태윤', 28, 4, 5, 0, 2, 'gardenBench picnic plazaBench door pewL kneel square market'],
  ['np92',  '예서', 5, 5, 1, 2, 3, 'pewR pewL kneel aisle candle door square'],
  ['np93',  '바르바라', 17, 1, 3, 0, 4, 'pewL pewR kneel aisle candle door square', 'flame'],
  ['np94',  '안드레아', 21, 0, 4, 3, 1, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np95',  '시몬', 9, 2, 2, 0, 5, 'pewR kneel aisle door square fire plazaBench cafe cafeBench market'],
  ['np96',  '토마스', 25, 3, 0, 1, 0, 'pewL pewR kneel aisle candle door', 'cup'],
  ['np97',  '아가타', 12, 4, 5, 2, 2, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np98',  '루치아', 29, 5, 1, 3, 4, 'pewR pewL kneel aisle candle door square'],
  ['np99',  '클레멘스', 6, 0, 3, 0, 1, 'pewL pewR kneel aisle candle door', 'flame'],
  ['np100', '이냐시오', 16, 1, 4, 1, 5, 'square plazaBench fire cafe cafeBench picnic market door pewR'],
  ['np101', '알폰소', 24, 2, 0, 3, 0, 'pewR pewL kneel aisle candle door'],
  ['np102', '헬레나', 4, 3, 2, 2, 3, 'pewL kneel aisle door square plazaBench fire cafe cafeBench', 'cup'],
  ['np103', '베로니카', 20, 4, 5, 0, 4, 'pewR pewL kneel aisle candle door square', 'flame'],
  ['np104', '마르타', 27, 5, 3, 1, 1, 'gardenBench picnic plazaBench door pewL kneel square market'],
  ['np105', '요안나', 13, 0, 1, 3, 5, 'pewL pewR kneel aisle candle door'],
  ['np106', '수산나', 31, 1, 4, 0, 2, 'square plazaBench fire cafe cafeBench market door picnic pewR'],
  ['np107', '리디아', 2, 2, 0, 2, 4, 'pondBench grottoBench cloisterBench cypressBench lake market square pewR'],
  ['np108', '세바스티아노', 18, 3, 5, 3, 0, 'pewR kneel aisle door square fire plazaBench cafe cafeBench market', 'flame'],
  ['np109', '그레고리오', 10, 4, 2, 1, 3, 'pewL pewR kneel aisle candle door square'],
  ['np110', '아나스타시아', 23, 5, 4, 0, 5, 'pewR pewL kneel aisle candle door', 'cup'],
  ['np111', '도로테아', 6, 0, 3, 2, 1, 'pewL kneel aisle door square plazaBench fire cafe cafeBench'],
  ['np112', '테레지아', 15, 1, 0, 3, 4, 'pewR pewL kneel aisle candle door square', 'flame'],
  ['np113', '프리실라', 28, 2, 5, 0, 0, 'cloisterBench cloister aisle door square plazaBench market pewL'],
  ['np114', '창가 자리', 8, 3, 2, 1, 2, 'cafe cafeBench market door square plazaBench fire pewL'],
  ['np115', '저녁 기도', 21, 4, 1, 3, 5, 'pewL pewR kneel aisle candle door'],
  ['np116', '묵주 알', 3, 5, 4, 0, 3, 'grotto grottoBench cloisterBench gardenBench picnic pondBench square pewL'],
  ['np117', '겨울 성당', 17, 0, 0, 2, 1, 'cypress cypressBench lake market square plazaBench fire cafe cafeBench'],
  ['np118', '새벽 종소리', 30, 1, 3, 3, 4, 'pewR pewL kneel aisle candle door square'],
  ['np119', '광장의 별', 12, 2, 5, 1, 0, 'square plazaBench fire cafe cafeBench market door picnic'],
  ['np120', '겨울 순례', 25, 3, 1, 0, 5, 'pondBench grottoBench cloisterBench cypressBench lake market square pewR'],
].map(([id, nick, c, h, o, f, e, zones, flag]) => ({ id, nick, look: { c, h, o, f, e },
  zones: zones.split(' '), flame: !!(flag && flag.includes('flame')), cup: !!(flag && flag.includes('cup')) }));

// 사람마다 6~9곳: 구역마다 한 곳(넓은 구역은 가끔 두 곳)을 골라 동선을 만든다 — 서버가 다시 켜져도 사람마다 조금씩 다르게
function npcSpots(def) { const out = [], pick = a => a[crypto.randomInt(a.length)]; let extra = 0;
  for (const z of def.zones) { const arr = NPC_SPOTS[z]; if (!arr) continue; const a = pick(arr); out.push(npcJitter(a));
    if (!extra && arr.length > 4 && Math.random() < .35) { const b = pick(arr); if (b !== a) { out.push(npcJitter(b)); extra++; } } }
  return out.length ? out : [{ pose: 'stand', at: [0, 23] }]; }
// 서 있는 자리는 조금씩 흩어 놓는다 (120명이 같은 점에 겹치지 않게). 앉는 자리는 가구 위 그대로 둔다.
function npcJitter(st) { if (st.pose !== 'stand') return { pose: st.pose, at: [st.at[0], st.at[1]] };
  const r = () => (Math.random() - .5) * 1.1, x = st.at[0] + r(), z = st.at[1] + r();
  return { pose: 'stand', at: inPewArea(x, z) ? [st.at[0], st.at[1]] : [x, z] }; }   // 장의자 자리로는 흗리지 않게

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
// 연못(중심 -48,58 · 가로 32m · 세로 18m)도 물을 가로지르지 않게: 둘레 바깥으로 한 점을 끼워 돈다
function npcPondDetour(sx, sz, tx, tz) {
  const cx = -48, cz = 58, rx = 16, rz = 9, m = 1.3;
  const ax = (sx - cx) / rx, az = (sz - cz) / rz, bx = (tx - cx) / rx, bz = (tz - cz) / rz;   // 원이 되도록 늘려서
  const dx = bx - ax, dz = bz - az, L = Math.hypot(dx, dz);
  if (L < 1e-6) return null;
  const ux = dx / L, uz = dz / L, proj = -ax * ux - az * uz, perp = -ax * -uz + (-az) * ux, d = Math.abs(perp);
  if (proj < 0 || proj > L) return null;             // 가장 가까운 점이 선분 밖이면 곧장 가도 된다
  if (d > m) return null;                           // 연못에 닿지 않으면 곧장
  const t = Math.sqrt(m * m - d * d) + .35, sg = perp >= 0 ? -1 : 1;
  return [cx + (ax + ux * proj + -uz * t * sg) * rx, cz + (az + uz * proj + ux * t * sg) * rz];
}
// 장의자는 뚫고 걷지 않게: 가운데 통로(x=0)와 의자 줄을 따라 돌아간다 (index.html의 pewRoute와 같은 규칙)
function npcPath(sx, sz, tx, tz) {
  const pts = []; let cx = sx, cz = sz;
  const cross = (ax, az, bx, bz) => { for (let k = 0; k <= 12; k++) if (inPewArea(ax + (bx - ax) * k / 12, az + (bz - az) * k / 12)) return true; return false; };
  const step = (x, z) => { if (Math.abs(x - cx) < .05 && Math.abs(z - cz) < .05) return;
    for (const detour of [npcLakeDetour, npcPondDetour]) { const det = detour(cx, cz, x, z); if (det) { pts.push(det); cx = det[0]; cz = det[1]; } }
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
  const spots = def.spots;
  // 처음 자리: 넷 중 셋은 이미 앉아·무릎 꿇은 자리에 있게 (성당에 들어갔을 때 빈 의자가 없도록)
  const seated = spots.map((s, i) => s.pose !== 'stand' ? i : -1).filter(i => i >= 0);
  const i0 = seated.length && Math.random() < .78 ? seated[crypto.randomInt(seated.length)] : crypto.randomInt(spots.length);
  // 120명이 한꺼번에 들어와도 같은 자리에 겹쳐 앉지 않게: 앉는 자리는 반드시 비어 있어야 한다
  let pick = -1;
  for (let t = 0; t < spots.length; t++) { const k = (i0 + t) % spots.length, s = spots[k];
    if (npcSpotGap(room, s, null) >= (s.pose === 'stand' ? .7 : 1.0)) { pick = k; break; } }   // 빈 자리를 찾으면 거기로
  let st;
  if (pick >= 0) st = spots[pick];
  else {
    // 자기 자리가 다 찼으면: 남의 자리에 겹쳐 앉지 않고, 가장 넉넉한 서 있는 자리 옆에 조금 비켜 선다
    // (앉을 자리밖에 없는 사람도 겹쳐 앉지는 않고 그 옆에 서서 머문다)
    let best = -1, bestGap = -1;
    for (let k = 0; k < spots.length; k++) { if (spots[k].pose !== 'stand') continue;
      const g = npcSpotGap(room, spots[k], null); if (g > bestGap) { bestGap = g; best = k; } }
    pick = best >= 0 ? best : i0;
    const b = spots[pick], r = () => (Math.random() - .5) * 1.8;
    st = { pose: 'stand', at: [b.at[0] + r(), b.at[1] + r()] };
  }
  const now = Date.now();
  const npc = { id: def.id, isNpc: true, socket: null, ip: 'npc', nick: def.nick, look: def.look,
    wx: st.at[0], wz: st.at[1], pose: st.pose, cup: !!def.cup, plan: pick, path: [], lastAct: 0,
    lit: !!def.flame, litUntil: def.flame ? now + CONFIG.candleLifeMs : 0,
    nextT: now + npcRand(20, 55) * 1000 };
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
function fillNpcs(room, maxAdd, maxRemove) {
  if (!NPC_ON || room.id !== 'peter') return;
  // 한 번에 maxAdd/maxRemove명까지만 움직인다 — 시간대가 바뀌어도 사람들이 뚝 사라지거나 나타나지 않게
  const add = maxAdd == null ? 4 : maxAdd, rem = maxRemove == null ? 4 : maxRemove;
  const want = Math.max(0, Math.min(NPC_LIMIT, npcTargetNow()) - realIn(room));
  const humans = []; for (const o of room.members.values()) if (!o.isNpc) humans.push(wpos(o));
  const near = m => { let d = 999; for (const p of humans) d = Math.min(d, Math.hypot(p[0] - m.wx, p[1] - m.wz)); return d; };
  // 줄일 때: 성당 안에서 앉아 기도하는 사람은 마지막까지 남기고, 바깥에 서 있는 사람부터 조용히 정리
  const rank = m => (near(m) < 7 ? 1000 : 0)            // 바로 눈앞의 사람은 가장 나중에
    + (inChurch([m.wx, m.wz]) ? 0 : 200)                // 바깥에 있는 사람 먼저
    + (m.pose === 'stand' ? 60 : 0)                     // 서 있는 사람 먼저
    + (m.path.length ? 20 : 0)                          // 걷는 중이면 조금 먼저
    + Math.min(60, near(m)) * 0.5;                      // 멀리 있는 사람부터
  const have = localNpcs(room);
  if (have.length > want && rem > 0) {
    have.sort((a, b) => rank(b) - rank(a));
    let n = 0;
    for (const m of have) { if (n >= rem || localNpcs(room).length <= want) break;
      if (near(m) < 7) continue;                          // 바로 눈앞의 사람은 남겨 둔다
      npcRemove(m, room); n++; }
  }
  if (add > 0 && localNpcs(room).length < want) {
    const pool = NPC_ROSTER.filter(d => !room.members.has(d.id));
    for (let i = pool.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); const t = pool[i]; pool[i] = pool[j]; pool[j] = t; }   // 매번 같은 사람만 머물지 않게
    let n = 0;
    for (const def of pool) { if (n >= add || localNpcs(room).length >= want) break; npcAdd(def, room); n++; }
  }
  if (localNpcs(room).length > want) syncNpcs(room);   // 사람 바로 옆이라 못 비켰으면 잠시 뒤 다시
}

// 그 자리에 사람이나 다른 NPC가 이미 있으면 비켜 다음 자리로 간다 (120명이 겹쳐 앉거나 서지 않게)
function npcSpotGap(room, st, m) {   // 그 자리에서 가장 가까운 사람·다른 NPC·가려는 자리까지의 거리
  let gap = 99;
  for (const o of room.members.values()) {
    if (o === m) continue;
    if (!o.isNpc) { const p = wpos(o); gap = Math.min(gap, Math.hypot(p[0] - st.at[0], p[1] - st.at[1])); continue; }
    gap = Math.min(gap, Math.hypot(o.wx - st.at[0], o.wz - st.at[1]));                 // 이미 그 자리에 있거나 그 근처
    const od = NPC_DEF.get(o.id), os = od && od.spots && od.spots[o.plan];             // 그 자리로 가고 있는 중
    if (os) gap = Math.min(gap, Math.hypot(os.at[0] - st.at[0], os.at[1] - st.at[1]));
  }
  return gap;
}
function npcSpotBusy(room, st, m) {
  const near = st.pose === 'stand' ? .7 : 1.0;
  return npcSpotGap(room, st, m) < near;
}
function npcPose(m, room, pose) {
  if (m.pose === pose) return;
  m.pose = pose;
  broadcast(room, { t: 'act', id: m.id, k: pose });
}
// 대기: 앉아서 쉬는 시간은 넉넉하게(90~260초), 서 있는 시간은 차분하게(20~40초)
function npcWait(m, st, now) { const s = st.pose === 'stand' ? npcRand(20, 40) : (Math.random() < .35 ? npcRand(170, 260) : npcRand(90, 170)); m.nextT = now + s * 1000; }
// 다음 자리: 자기 웨이포인트 중에서 (앉는 자리를 여섯 배로 자주) → 성당·광장에 앉아 쉬는 이가 많다
function npcNext(m, room, now) {
  const def = NPC_DEF.get(m.id); if (!def || !def.spots) return;
  const spots = def.spots, w = spots.map(s => s.pose === 'stand' ? 1 : 6);
  const total = w.reduce((a, b) => a + b, 0);
  let pick = -1, st = null;
  for (let t = 0; t < 16; t++) {
    let r = Math.random() * total, idx = 0;
    for (; idx < spots.length - 1; idx++) { r -= w[idx]; if (r <= 0) break; }
    const s = spots[idx];
    if (spots.length > 1 && idx === m.plan) continue;                       // 방금 있던 자리는 피한다
    if (Math.hypot(s.at[0] - m.wx, s.at[1] - m.wz) < 2.5) continue;         // 발밑으로 돌지 않게
    if (npcSpotBusy(room, s, m)) continue;                                  // 누가 앉아 있으면 다른 곳
    pick = idx; st = s; break;
  }
  if (pick < 0) { m.nextT = now + npcRand(20, 45) * 1000; return; }         // 갈 만한 자리가 없으면 잠시 더 쉰다
  m.plan = pick;
  const path = npcPath(m.wx, m.wz, st.at[0], st.at[1]);
  if (!path.length) { npcPose(m, room, st.pose); npcWait(m, st, now); return; }
  npcPose(m, room, 'stand');                                                // 일어나서 천천히 걷는다
  m.path = path; m.nextT = now + 300000;                                    // 걷는 동안의 안전장치 (먼 길도 있음)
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
      if (!m.path.length) { const st = NPC_DEF.get(m.id).spots[m.plan];
        if (st.pose !== 'stand' && npcSpotBusy(room, st, m)) { npcPose(m, room, 'stand'); m.nextT = now + npcRand(1, 3) * 1000; }   // 그새 사람이 앉았으면 겹쳐 앉지 않고 비켜 다음 자리로
        else { npcPose(m, room, st.pose); npcWait(m, st, now); } }
    } else if (now >= m.nextT) npcNext(m, room, now);
  }
}

/* 15초마다 목표 인원과 지금 인원을 견춰 본다. 시간대가 바뀌거나 파동으로 목표가 오르내리면
   한 번에 두 명씩만 더하고 덜어, 화면에서는 사람들이 조금씩 드나드는 것처럼 보인다. */
const npcAdjustTimer = setInterval(() => {
  const room = ROOM_BY_ID.get('peter'); if (room) fillNpcs(room, 2, 2);
}, 15000);
if (npcAdjustTimer.unref) npcAdjustTimer.unref();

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

// 서버가 내려갈 때 오늘 집계를 한 번 더 저장 (Render 재시작·재배포)
for (const sig of ['SIGTERM', 'SIGINT']) { try { process.on(sig, () => { saveStatsNow(); process.exit(0); }); } catch (e) {} }

server.listen(CONFIG.port, () => {
  console.log(`온라인 성당 서버 시작: http://localhost:${CONFIG.port}  (전체 ${CONFIG.maxTotal}명, 주소당 ${CONFIG.maxPerIp}연결)`);
  parishWarm();   // v41: 내 주변 본당 목록을 미리 받아 둔다 (화면 요청이 오면 바로 대답하게)
  if (NPC_ON) { const r = ROOM_BY_ID.get('peter'); if (r) fillNpcs(r, Infinity, Infinity);
    console.log(`빛의 성당에 머무는 순례자 ${localNpcs(ROOM_BY_ID.get('peter')).length}명 · 한국 시간 ${npcBandNow().label} 목표 ${npcTargetNow()}명 (사람이 들어오면 비켜 줍니다)`); }
});
