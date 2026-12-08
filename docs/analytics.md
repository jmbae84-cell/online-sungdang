# 유입 퍼널 계측 (v38)

`https://online-sungdang.onrender.com` 에서 **어디서 들어와서 어디서 멈추는지**를 숫자로 본다.
스레드 조회수·프로필 링크 클릭은 스레드 쪽에서만 보이고, 클릭한 뒤 사이트에서 무슨 일이 일어나는지는
여기서만 보인다. 개인을 알아볼 수 있는 정보는 저장하지 않는다.

## 1. 화면이 보내는 이벤트 (`POST /api/event`)

본문은 JSON 한 덩어리(2KB 이하), 인증 없음, 응답은 늘 `204 No Content`(조용히 받고 조용히 잊는다).
보내기 실패·미지원 브라우저는 화면에서 조용히 무시한다 — 입장·3D·음악은 이벤트와 무관하게 움직인다.

| 필드 | 뜻 |
|---|---|
| `e` | 이벤트 이름 (아래 표의 것만 받는다) |
| `s` | sessionId — 그 탭에서만 쓰는 임의의 16자. 쿠키 아님(sessionStorage). 개인 식별 아님 |
| `u` | 채널 — 주소의 `utm_source`(소문자·영숫자·`_-`, 24자). 없으면 `direct` |
| `c` | `utm_content` (선택, 같은 채널 안의 소재 구분용) |
| `st` | `leave` 일 때 머문 시간(초) |
| `j` | `leave` 일 때 성당에 입장했는지 `1`/`0` |

| 이벤트 | 언제 | 세션당 |
|---|---|---|
| `entry_view` | 첫 화면(이름 입력 화면)이 뜬 순간 | 여러 번 보내도 세션 수는 1 |
| `enter_click` | 입장 버튼(이름 넣고 입장·그냥 들어가기·성당 목록)을 누른 순간 | 누를 때마다 |
| `entered` | 서버 접속(join) 성공 직후 | 1회 |
| `stay_180` / `stay_600` | 입장 후 3분 / 10분이 지난 시점(화면이 보일 때) | 각 1회 |
| `candle` | 봉헌초를 처음 켠 순간 | 1회 |
| `verse_cookie` | 오늘의 말씀 쿠키를 처음 연 순간 | 1회 |
| `advent_prayer` | 대림환 기도에 마음을 올린 순간 | 1회 |
| `sledge` | 호수 썰매를 처음 탄 순간 | 1회 |
| `dart` | 풍선 다트를 처음 시작한 순간 | 1회 |
| `share` | 카드 공유 버튼(사진 공유·링크 공유) | 1회 |
| `copy` | 말씀 복사 | 1회 |
| `capture` | 캡처 화면으로 바꿈 | 1회 |
| `leave` | 탭을 닫거나 화면을 떠날 때 (`pagehide`) — 머문 초 포함 | 떠날 때마다 |
| `guide_open` | v40: '성당이 처음이신가요'·'고해성사가 걱정되면' 안내 열기 — **오프라인 의향이 아니라 안내를 연 것** | 누를 때마다 |
| `church_search` | v39: '📍 가까운 성당 찾기' — v41부터는 '실제 미사로 가는 길' 안내에서 **내 주변 본당 찾기(위치)·이름 검색·지도 열기**를 누를 때 | 누를 때마다 |
| `phone_call` | v41: 본당 전화번호를 `tel:` 로 걸 때 (목록의 번호 버튼·직접 붙여넣은 번호 버튼) — 진짜 오프라인 의향 ② | 누를 때마다 |
| `visited_go` | v41: 안내 맨 아래 '🙏 다녀왔어요' — 진짜 오프라인 의향 ③ | 누를 때마다 |
| `offline_intent` | v39 까지 '안내 열기'를 이 이름으로 셌다. 지난 기록을 읽을 때만 쓴다(새로 쌓이지 않음) | — |

## 2. 서버 집계

- 하루(KST) 기준, `채널 × 이벤트` 사건 수 + `sessionId` 로 중복을 뺀 세션 수.
- 채널은 하루 20개까지 기억하고 나머지는 `other` 로 합친다.
- 세션 id 는 채널별 200개·하루 800개까지만 파일에 남기고, 개수(`sessN`)는 따로 센다
  (서버를 다시 켜도 그날 세션 수가 그대로 이어진다).
- 요청 제한: 접속 주소당 분당 120건(넘으면 조용히 204), 본문 2KB 초과·모르는 이벤트 이름·깨진 JSON 은 세지 않는다.
- **재방문**: 접속 주소 + 브라우저 정보를 `STATS_KEY` 로 키를 잡은 HMAC-SHA256 해시(앞 12자)로 바꿔
  "며칠 전에도 왔던 사람인지"만 본다. 원본 주소·브라우저 정보는 메모리에도 파일에도 남지 않고,
  해시의 열쇠가 `STATS_KEY` 라 서버를 다시 켜도 같은 사람을 알아본다.

## 3. 보는 곳 — `GET /api/stats?key=<STATS_KEY>`

기존 필드(`now` `today` `yesterday` `last14` `week` `live` `uptimeHours`)는 그대로 두고 세 덩이가 붙었다.
비율은 **0~1 소수**(셋째 자리 반올림).

```json
"funnel": {
  "channels": [
    { "source": "threads", "sessions": 42, "entryViews": 45, "enterClicks": 31, "entered": 24,
      "enterRate": 0.774,           // entered / enterClicks — 입장 버튼을 누른 사람 중 실제로 들어온 비율
      "clickToEnterRate": 0.571,    // entered / sessions — 링크로 들어온 사람 중 입장까지 간 비율
      "avgDwellSec": 213,           // 입장한 사람의 평균 체류(초)
      "candles": 18, "shares": 3, "stay180": 12, "stay600": 5 }
  ],
  "totals": { "sessions": 60, "entryViews": 63, "enterClicks": 40, "entered": 30,
              "enterRate": 0.75, "clickToEnterRate": 0.5, "avgDwellSec": 205, "...": "candles·shares·stay180·stay600·offlineIntent·churchSearch" }
},
"returning": { "todayReturning": 7, "todayNew": 53, "returningRate": 0.117 },
"offline": { "churchSearchClick": 0, "phoneCallClick": 0, "visitedGo": 0, "guideOpen": 0, "legacyOfflineIntent": 0 }   // v40: 안내 열기(guideOpen)는 의향이 아니다
```

읽는 순서(권장): **sessions**(몇 명이 왔나) → **clickToEnterRate**(링크→입장) → **avgDwellSec·stay180**(머물렀나)
→ **candles**(마음을 움직였나) → **returning**(다시 오나).

## 4. 채널별 표준 링크

`utm_source` 만 붙이면 되고, 같은 탭 안에서는 새로고침해도 채널이 유지된다.
`utm_content` 는 글·영상별로 붙여 어느 소재가 먹혔는지 본다(선택).

| 채널 | 링크 |
|---|---|
| 스레드 | `https://online-sungdang.onrender.com/?utm_source=threads` |
| 디스콰이엇 | `https://online-sungdang.onrender.com/?utm_source=disquiet` |
| 유튜브 쇼츠(설명·고정 댓글) | `https://online-sungdang.onrender.com/?utm_source=shorts` |
| 카카오톡 공유 카드 | `https://online-sungdang.onrender.com/?utm_source=kakao` |

글별로 나눠 볼 때: `?utm_source=threads&utm_content=rainy_day` 처럼 뒤에 붙인다.

## 5. 재배포해도 14일 집계를 잇는 법 — 스냅샷 (v40, 무료 플랜)

Render 무료는 파일시스템이 휘발성이라 배포할 때 `data/stats.json` 이 사라진다. 영구 디스크·유료 플랜 없이
잇는 방법이 **배포 직전 스냅샷**이다.

1. 배포 전에, 살아 있는 서버에서 원시 집계를 받아 레포에 커밋한다:
   ```
   STATS_KEY=<서버의 비밀 키> node scripts/snapshot-stats.js
   git add data/stats-snapshot.json data/flowers.json && git commit -m "📈 배포 직전 통계 스냅샷" && git push
   ```
   (`--dry` 를 붙이면 저장하지 않고 무엇이 오는지만 본다. `/api/dump` 가 없는 옛 서버면 `/api/stats` 로
   방문·입장·촛불 14일치만 받아 온다.)
2. 서버는 부팅할 때 `data/stats-snapshot.json` 과 `data/stats.json` 을 **둘 다 읽어 합친다**(`absorbStats`).
   같은 날짜·채널은 큰 값을 남기므로 같은 사건을 두 번 세지 않는다.
3. 그래서 재배포 뒤에도 `/api/stats` 의 `last14`·`yesterday` 가 0으로 돌아가지 않는다.
   (재시작 전에 오늘 이미 센 순 방문자 수는 스냅샷의 `days[today].visitors` 를 바닥값으로 이어 센다.)

- `GET /api/dump?key=<STATS_KEY>` — 스냅샷용 **원시 집계**(일별 방문·입장·촛불, 퍼널 채널별 사건 수, 재방문 해시, 오늘 값,
  심은 꽃). 화면에는 쓰지 않고, `STATS_KEY` 없이는 404 다.
- 스냅샷 파일은 커밋되므로 **공개 저장소에 올라간다**. 방문자 수·퍼널 집계뿐이고 개인을 알아볼 값은 원래 없다.

## 6. 한계 (알고 보면 되는 것)

- Render 무료 인스턴스는 **다시 배포하면 디스크가 비워진다.** 위 스냅샷을 뜨지 않고 배포하면 그 구간 숫자는 사라진다
  (스냅샷은 배포 직전 시점까지다 — 배포 후부터 새로 센다).
- `entry_view` 는 v40부터 **이름 입력 화면이 뜬 즉시** 보낸다(성당을 짓기 전). 아주 느린 기기에서 화면을 못 여는 경우만 빠진다.
- 유입 경로를 모르는 방문(주소를 직접 입력·북마크·검색)은 `direct` 로 잡힌다. `direct` 가 크면
  링크에 utm 을 안 붙인 곳이 있다는 뜻이다.
- 익명 집계라 사람 단위 추적은 하지 않는다. 같은 사람이 다른 탭으로 열면 세션은 2개, 재방문 판별은 1명으로 센다.

## 7. v41: 미사로 가는 다리 (본당 찾기)

`GET /api/near?lat=&lng=` — 방문자 위치에서 가까운 본당 5곳. 응답 `{ok, list:[{n,a,p,tel,m,y,la,ln,km}]}`
(이름·주소·전화·오늘 미사·교구·거리). `GET /api/near?q=<이름·동네>` 는 이름으로 최대 8곳.
자료는 굿뉴스(천주교 서울대교구) 공개 본당 목록이며, 서버가 12시간에 한 번 교구별로 받아 메모리에 둔다
(`PARISH`). 서버가 막 깨어나 목록이 아직 없으면 `{ok:false, why:"warming"}` 을 주고 화면은 지도 링크로 안내한다.

- 방문자 좌표는 그 요청 한 번 거리를 재는 데만 쓰고 파일·로그에 남기지 않는다.
- `media/` 라우트(v41)는 성가 음원용이다. `Range` 요청에 206 + `Content-Range` 로 답한다(iOS 스트리밍·탐색).
