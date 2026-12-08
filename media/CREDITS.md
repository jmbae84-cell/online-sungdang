# media/ — 성가 실음원

사이트의 대림 성가 4곡은 아래 실제 연주 녹음을 씁니다. 표시 의무(CC BY)는 화면의
`음악 → 연주자·라이선스 보기`(#creditSheet)에서 확인할 수 있고, 그 내용은 여기와 같습니다.

| 파일 | 곡 | 연주·녹음 | 길이 | 라이선스 | 원본 |
|---|---|---|---|---|---|
| `veni-emmanuel.m4a` | Veni, veni Emmanuel | 크라쿠프 선교사신부회 성당 (Poland) · 녹음 MeteorTV Misjonarze | 4:15 | CC BY 3.0 | https://commons.wikimedia.org/wiki/File:Veni,_Veni_Emmanuel_-_Ko%C5%9Bciele_Ksi%C4%99%C5%BCy_Misjonarzy_w_Krakowie.opus |
| `rorate-caeli.m4a` | Rorate Caeli | Inritter | 2:19 | **CC BY-SA 4.0** (변환본, `rorate-caeli.LICENSE.txt`) | https://commons.wikimedia.org/wiki/File:Rorate_Caeli_~_Gregorian_Chant.ogg |
| `es-ist-ein-ros.m4a` | Es ist ein Ros entsprungen | U.S. Army Band "Pershing's Own" 합창단 | 2:04 | 퍼블릭 도메인 (미국 정부 저작물) | https://commons.wikimedia.org/wiki/File:U.S._Army_Band_-_Lo_How_a_Rose.ogg |
| `nun-komm.m4a` | Nun komm, der Heiden Heiland (J.G. 발터) | Anthony Mark LaMort (오르간) | 3:17 | CC BY 3.0 | https://archive.org/details/OrganChoralePreludesBachAndWalther |
| `ad-te-levavi.m4a` | Ad te levavi (대림 제1주일 입당송) | Bautsch | 0:15 | CC0 | https://commons.wikimedia.org/wiki/File:Ad.te.levavi.VIII.Ton.ogg |
| `nun-komm-verse1.m4a` | 발터 「Nun komm」 변주 1 (대안) | Anthony Mark LaMort | 1:36 | CC BY 3.0 | 위와 같음 |

- 네 곡의 선율 자체는 모두 저작권이 끝났고(Veni 15세기 · Rorate 그레고리오 성가 · Es ist ein Ros 1599 · Nun komm 1524),
  CC 표시는 **연주·녹음물**에 붙습니다.
- 모든 파일은 AAC-LC 44.1kHz 스테레오, 앞뒤 무음 정리, `moov` 앞쪽(faststart), 음량 −18 LUFS 로 통일했습니다.
- `ad-te-levavi.m4a` 는 iOS 첫 제스처에서 재생 허가를 받는 용도(175KB)로만 씁니다.

## 2026-12-08 교체 — 왜 바꿨나

`veni`와 `rose`는 Anthony Mark LaMort의 오르간 즉흥연주였는데, 에너지가 거의 전부 300Hz 아래에 있어
**휴대폰 스피커에서 선율이 사라지고 "웅~" 하는 험만** 남았습니다(대표가 "음악소리보다 윙하는 소리"라고 함).
그래서 목소리가 살아 있는 녹음으로 바꿨습니다. 다시는 같은 일이 없도록 `scripts/audio-check.py` 로
**① 스펙트럴 중심 ≥ 300Hz ② 300–3000Hz 대역이 20–120Hz 대비 −15dB 이내 ③ 400Hz 하이패스(폰 스피커 흉내) 뒤 RMS −12dB 이내
④ 60초 이상** 을 검사합니다. 새 음원을 넣기 전에 반드시:

```
python3 scripts/audio-check.py media/*.m4a
```

### 교체 전후 (같은 스크립트로 잰 값)

| 파일 | 스펙트럴 중심(2초창 중앙값) | 300–3000 vs 20–120 | 폰(400Hz HP) 후 | 판정 |
|---|---|---|---|---|
| `veni-emmanuel.m4a` 이전 (LaMort 오르간) | 245 Hz | −4.0 dB | −6.6 dB | ❌ 중심 미달 |
| `veni-emmanuel.m4a` 지금 (크라쿠프 성당) | 649 Hz | +14.8 dB | −2.9 dB | ✅ |
| `es-ist-ein-ros.m4a` 이전 (LaMort 오르간) | 257 Hz | −3.2 dB | −7.1 dB | ❌ 중심 미달 |
| `es-ist-ein-ros.m4a` 지금 (미 육군 밴드 합창) | 662 Hz | +23.7 dB | −2.2 dB | ✅ |

### 변환 방법 (다음에 음원을 바꿀 때)

```
# 1) 앞뒤 무음 정리 → 2) −18 LUFS (linear loudnorm, 2-pass) → 3) AAC 96k 44.1k 스테레오 + faststart
ffmpeg -i 원본 -af "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.15,areverse,
  silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.4,areverse,afade=t=in:st=0:d=0.4,
  loudnorm=I=-18:TP=-1.5:LRA=11:measured_I=..:measured_TP=..:measured_LRA=..:measured_thresh=..:offset=..:linear=true" \
  -ac 2 -c:a aac -b:a 96k -movflags +faststart media/파일.m4a
```

### 예비 후보 (대표가 "이건 아니다" 하면 바로 바꿀 수 있게)

원본은 아직 `scratch/audio-candidates/` 에 있습니다. 모두 `audio-check.py` 통과.

| 자리 | 후보 | 라이선스 | 길이 | 중심 | 300–3000 vs 20–120 | 폰 후 |
|---|---|---|---|---|---|---|
| veni | `veni-armyband.opus` — U.S. Army Band 취주악 편곡 (O Come, O Come Emmanuel) | PD (미 정부) | 5:31 | 758 Hz | +10.7 dB | −2.8 dB |
| veni | `veni-zagar.opus` — Peter Zagar 편곡, 목소리+첼로 | CC BY 3.0 | 3:39 | 577 Hz | +14.7 dB | −3.0 dB |
| rose | `rose-brass.ogg` — Michel Rondeau, 금관 앙상블 (Musopen) | CC BY-SA 3.0 | 2:12 | 553 Hz | +30.5 dB | −2.5 dB |
