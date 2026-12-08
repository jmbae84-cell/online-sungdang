#!/usr/bin/env node
'use strict';
/* 온라인 성당 — 배포 직전 통계 스냅샷 (Render 무료 플랜 대응)
 *
 * Render 무료는 파일시스템이 휘발성이라 재배포하면 data/stats.json 이 사라진다.
 * 영구 디스크·유료 플랜을 쓰지 않고도 "최근 14일" 집계를 잇기 위해,
 * 배포 직전에 살아 있는 서버에서 원시 집계를 받아 레포(data/stats-snapshot.json)에 커밋한다.
 * 서버는 부팅할 때 이 파일을 읽어 런타임 파일과 합친다 (server.js 의 absorbStats).
 *
 * 쓰는 법 (레포 루트에서):
 *   STATS_KEY=... node scripts/snapshot-stats.js        # 받아서 저장 + git 커밋 안내
 *   STATS_KEY=... node scripts/snapshot-stats.js --dry  # 저장 없이 무엇이 오는지만 확인
 *
 * 환경변수
 *   STATS_KEY   서버의 /api/stats·/api/dump 비밀 키 (16자 이상). 없으면 아무것도 하지 않는다.
 *   BASE_URL    기본 https://online-sungdang.onrender.com
 *   OUT         기본 data/stats-snapshot.json
 *   FLOWERS     기본 data/flowers.json (심은 꽃도 함께 살린다)
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const KEY = process.env.STATS_KEY || '';
const BASE = (process.env.BASE_URL || 'https://online-sungdang.onrender.com').replace(/\/$/, '');
const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.OUT || path.join(ROOT, 'data', 'stats-snapshot.json');
const FLOWERS = process.env.FLOWERS || path.join(ROOT, 'data', 'flowers.json');
const DRY = process.argv.includes('--dry') || process.argv.includes('--dry-run');

function get(url, tries = 3) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('http:') ? http : https;
    const req = mod.get(url, { timeout: 90000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { body += d; });
      res.on('end', () => {
        if (res.statusCode === 200) return resolve(body);
        if (res.statusCode === 404) return reject(new Error('404 — STATS_KEY 가 서버 값과 다릅니다 (또는 키가 서버에 없습니다)'));
        if (res.statusCode === 429) return reject(new Error('429 — 요청이 너무 잦습니다. 1분 뒤 다시'));
        reject(new Error('HTTP ' + res.statusCode));
      });
    });
    req.on('timeout', () => req.destroy(new Error('시간 초과 — 무료 플랜은 잠들어 있으면 첫 응답이 1분쯤 걸립니다. 다시 실행해 보세요')));
    req.on('error', e => { if (tries > 1 && /ECONN|ETIMEDOUT|socket hang up|시간 초과/.test(String(e.message))) { setTimeout(() => get(url, tries - 1).then(resolve, reject), 4000); return; } reject(e); });
  });
}

function stamp() { return new Date(Date.now() + 9 * 3600e3).toISOString().replace('Z', '+09:00'); }
function num(v) { return Number.isFinite(+v) ? +v : 0; }

(async () => {
  if (!KEY || KEY.length < 16) {
    console.error('STATS_KEY 가 필요합니다 (서버의 비밀 키, 16자 이상).');
    process.exit(2);
  }
  console.log('대상:', BASE);
  let dump = null, raw = true;
  try {
    dump = JSON.parse(await get(BASE + '/api/dump?key=' + encodeURIComponent(KEY)));
  } catch (e) {
    if (!/^404/.test(e.message)) throw e;
    // /api/dump 가 없는 옛 서버(v39 이하): 요약(/api/stats)에서 방문·입장·촛불 14일치만 받아 온다
    raw = false;
    console.log('이 서버에는 /api/dump 가 없습니다 — /api/stats 로 방문·입장·촛불만 받아 옵니다 (퍼널 상세는 이번엔 못 살립니다)');
    const st = JSON.parse(await get(BASE + '/api/stats?key=' + encodeURIComponent(KEY)));
    const days = {};
    for (const d of st.last14 || []) if (d && d.date) days[d.date] = { visitors: num(d.visitors), joins: num(d.joins), candles: num(d.candles) };
    if (st.today && st.today.date) days[st.today.date] = { visitors: num(st.today.visitors), joins: num(st.today.joins), candles: num(st.today.candles) };
    dump = { day: (st.today && st.today.date) || null, stats: { days, funnel: {}, visitors: {}, today: null }, flowers: null };
  }
  if (!dump || !dump.stats || !dump.stats.days) throw new Error('응답에 stats.days 가 없습니다');

  const days = dump.stats.days || {};
  const keys = Object.keys(days).sort();
  const last14 = keys.slice(-14);
  const today = dump.day || keys[keys.length - 1];
  const snapshot = {
    v: 1,
    takenAt: stamp(),
    from: BASE,
    day: today,
    stats: {
      days: Object.fromEntries(last14.map(d => [d, { visitors: num(days[d].visitors), joins: num(days[d].joins), candles: num(days[d].candles) }])),
      funnel: Object.fromEntries(Object.entries(dump.stats.funnel || {}).filter(([d]) => last14.includes(d))),
      visitors: dump.stats.visitors || {},
      today: dump.stats.today || null,
    },
  };

  console.log('가져온 날짜:', last14.join(' '));
  for (const d of last14) console.log('  ' + d, '방문자', snapshot.stats.days[d].visitors, '· 입장', snapshot.stats.days[d].joins, '· 촛불', snapshot.stats.days[d].candles);
  console.log('오늘 퍼널 세션:', dump.stats.today ? JSON.stringify(dump.stats.today) : '(없음)', '· 방문자 해시', Object.keys(snapshot.stats.visitors).length, '개');

  if (DRY) { console.log('--dry: 파일을 쓰지 않았습니다.'); return; }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(snapshot));
  console.log('저장:', path.relative(ROOT, OUT), Math.round(fs.statSync(OUT).size / 1024) + 'KB');

  if (raw && dump.flowers && typeof dump.flowers === 'object') {   // 심은 꽃도 재배포에 살아남게 같이 커밋한다
    fs.writeFileSync(FLOWERS, JSON.stringify(dump.flowers));
    const n = Object.entries(dump.flowers).filter(([k]) => !k.startsWith('_')).reduce((a, [, v]) => a + (Array.isArray(v) ? v.length : 0), 0);
    console.log('저장:', path.relative(ROOT, FLOWERS), '· 꽃', n, '송이');
  }
  console.log('\n다음: git add data/stats-snapshot.json data/flowers.json && git commit -m "📈 배포 직전 통계 스냅샷" && git push');
})().catch(e => { console.error('실패:', e.message); process.exit(1); });
