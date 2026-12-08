# 온라인 성당

Render에 올리는 실시간 서버와 화면 파일입니다. 설치할 것은 없고, Node만 있으면 `node server.js`로 실행됩니다.

## 링크 (채널 구분)

글·영상에 붙일 때 아래 주소를 그대로 씁니다. `utm_source` 로 들어온 채널이 갈리고,
`/api/stats?key=…` 의 `funnel.channels` 에서 채널별 유입·입장·체류를 볼 수 있습니다. (자세히: [docs/analytics.md](docs/analytics.md))

- 스레드: `https://online-sungdang.onrender.com/?utm_source=threads`
- 디스콰이엇: `https://online-sungdang.onrender.com/?utm_source=disquiet`
- 유튜브 쇼츠(설명·고정 댓글): `https://online-sungdang.onrender.com/?utm_source=shorts`
- 카카오톡 공유 카드: `https://online-sungdang.onrender.com/?utm_source=kakao`

글별 성과를 나눠 볼 때는 `&utm_content=rainy_day` 처럼 뒤에 붙입니다.
