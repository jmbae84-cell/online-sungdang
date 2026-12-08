#!/usr/bin/env python3
"""
성가 음원 '폰 스피커 검사' — media/ 에 넣을 음원이 휴대폰 스피커에서도 음악으로 들리는지 수치로 확인한다.

왜 필요한가
  휴대폰 스피커는 300Hz 이하를 거의 재생하지 못한다. 저역에만 몰린 오르간 즉흥연주를 넣으면
  폰에서는 선율이 사라지고 '웅~' 하는 험만 남는다. 2026-12-08에 실제로 그 일이 있었다.
  그래서 새 음원은 아래 네 가지를 통과해야 한다.

합격 기준 (plan.md 2026-12-08)
  1) 스펙트럴 중심(centroid)      >= 300 Hz   — 2초 창별 중심의 중앙값을 쓴다.
     (전체 평균 중심은 밝은 대목 몇 초에 끌려 올라가, 대부분이 드론인 곡도 통과시킨다.
      폰에서 '어떻게 들리는가'에 가까운 쪽은 대부분의 시간을 대표하는 중앙값이다.)
  2) (300-3000Hz) - (20-120Hz) 에너지 차이  >= -15 dB
  3) 폰 스피커 시뮬레이션(400Hz 1차 하이패스) 뒤 RMS가 원본 대비  -12 dB 이내
  4) 길이 >= 60초
  참고로 전체 평균 중심(centroid_all)도 함께 찍는다 — 곡 전체 에너지의 무게중심.

쓰는 법
  python3 scripts/audio-check.py media/*.m4a
  python3 scripts/audio-check.py --json media/veni-emmanuel.m4a
  python3 scripts/audio-check.py --min-dur 30 media/ad-te-levavi.m4a
  python3 scripts/audio-check.py --compare media/veni-emmanuel.new.m4a media/veni-emmanuel.m4a

ffmpeg 로 44.1kHz 모노로 디코드한 파형을 numpy FFT 로 본다. 외부 라이브러리는 numpy 뿐이다.
종료 코드: 모두 통과 0, 하나라도 실패 1, 파일을 못 읽음 2.
"""
import json
import subprocess
import sys
import os

import numpy as np

SR = 44100
NFFT = 4096
HOP = 2048

# 기준
MIN_CENTROID = 300.0        # Hz
MAX_BAND_GAP_DB = -15.0     # (300-3000) - (20-120)  >= 이 값
MAX_PHONE_LOSS_DB = -12.0   # 400Hz 하이패스 뒤 RMS 변화 >= 이 값
MIN_DURATION = 60.0         # 초

BANDS = [(20, 120), (120, 300), (300, 1000), (1000, 3000), (3000, 8000)]


def decode(path):
    """ffmpeg → float32 모노 44.1kHz"""
    cmd = ['ffmpeg', '-v', 'error', '-i', path, '-ac', '1', '-ar', str(SR),
           '-f', 'f32le', '-']
    raw = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if raw.returncode != 0:
        raise RuntimeError(raw.stderr.decode('utf-8', 'replace').strip()[:300])
    x = np.frombuffer(raw.stdout, dtype='<f4').astype(np.float64)
    if x.size < SR // 2:
        raise RuntimeError('디코드한 길이가 너무 짧습니다')
    return x


def spectrum(x):
    """프레임별 크기 스펙트럼 (평균) 과 주파수 축"""
    if x.size < NFFT:
        x = np.pad(x, (0, NFFT - x.size))
    n_frames = 1 + (x.size - NFFT) // HOP
    if n_frames > 4000:                      # 긴 곡은 고르게 4000프레임만
        idx = np.linspace(0, x.size - NFFT, 4000).astype(np.int64)
    else:
        idx = np.arange(n_frames) * HOP
    win = np.hanning(NFFT)
    mag = np.zeros(NFFT // 2 + 1)
    peak = 0.0
    for i in idx:
        seg = x[i:i + NFFT] * win
        peak = max(peak, float(np.max(np.abs(seg))))
        mag += np.abs(np.fft.rfft(seg))
    mag /= len(idx)
    freq = np.fft.rfftfreq(NFFT, 1.0 / SR)
    return mag, freq, peak


def analyse(path, min_dur=MIN_DURATION):
    x = decode(path)
    dur = x.size / SR
    mag, freq, peak = spectrum(x)

    # 스펙트럴 중심 — 2초 창별 중심(전력 가중)의 중앙값 + 전체 평균
    win_n = int(2 * SR)
    cents = []
    fq = np.fft.rfftfreq(NFFT, 1.0 / SR)
    w = np.hanning(NFFT)
    for s in range(0, max(1, x.size - win_n), win_n):
        seg = x[s:s + win_n]
        m = 1 + (seg.size - NFFT) // HOP if seg.size >= NFFT else 0
        if m <= 0:
            break
        P = np.zeros(NFFT // 2 + 1)
        for i in range(min(m, 40)):
            P += np.abs(np.fft.rfft(seg[i * (NFFT // 2):i * (NFFT // 2) + NFFT] * w)) ** 2
        cents.append(float(np.sum(fq * P) / max(np.sum(P), 1e-20)))
    centroid_med = float(np.median(cents)) if cents else 0.0
    centroid_all = float(np.sum(freq * mag) / max(np.sum(mag), 1e-12))
    centroid = centroid_med

    # 대역별 에너지 (전력 합) — 20-120Hz 를 0dB 로 둔 상대값
    p = mag ** 2
    band_e = {}
    for lo, hi in BANDS:
        m = (freq >= lo) & (freq < hi)
        band_e[(lo, hi)] = float(np.sum(p[m]))
    ref = max(band_e[(20, 120)], 1e-12)
    band_db = {f'{lo}-{hi}': 10 * np.log10(max(e, 1e-20) / ref) for (lo, hi), e in band_e.items()}

    # 폰 스피커 시뮬레이션 — 400Hz 1차 하이패스
    fc = 400.0
    a = 1.0 / (1.0 + 2 * np.pi * fc / SR)
    y = np.empty_like(x)
    prev_x = 0.0
    prev_y = 0.0
    for i in range(x.size):                  # 1차 IIR (수백만 샘플이라 벡터화보다 이게 단순·정확)
        prev_y = a * (prev_y + x[i] - prev_x)
        prev_x = x[i]
        y[i] = prev_y
    rms0 = float(np.sqrt(np.mean(x ** 2)) + 1e-12)
    rms1 = float(np.sqrt(np.mean(y ** 2)) + 1e-12)
    phone_loss_db = 20 * np.log10(rms1 / rms0)

    mid = (band_e[(300, 1000)] + band_e[(1000, 3000)])
    low = band_e[(20, 120)]
    band_gap_db = 10 * np.log10(max(mid, 1e-20) / max(low, 1e-12))

    checks = {
        'centroid': centroid >= MIN_CENTROID,
        'band': band_gap_db >= MAX_BAND_GAP_DB,
        'phone': phone_loss_db >= MAX_PHONE_LOSS_DB,
        'duration': dur >= min_dur,
    }
    return {
        'file': path,
        'duration_s': round(dur, 1),
        'centroid_hz': round(centroid, 0),
        'centroid_all_hz': round(centroid_all, 0),
        'centroid_windows': len(cents),
        'band_db': {k: round(v, 1) for k, v in band_db.items()},
        'band_gap_db': round(band_gap_db, 1),
        'phone_loss_db': round(phone_loss_db, 1),
        'peak_dbfs': round(20 * np.log10(max(peak, 1e-12)), 1),
        'checks': checks,
        'pass': all(checks.values()),
    }


def fmt(r):
    b = r['band_db']
    mark = '✅' if r['pass'] else '❌'
    lines = [
        f"{mark} {r['file']}",
        f"   길이 {r['duration_s']}s · 스펙트럴 중심 {r['centroid_hz']:.0f}Hz (전체 평균 {r['centroid_all_hz']:.0f}Hz) · "
        f"300-3000 vs 20-120 {r['band_gap_db']:+.1f}dB · 폰(400Hz HP) 후 {r['phone_loss_db']:+.1f}dB",
        "   대역별: " + ' · '.join(f"{k} {v:+.1f}" for k, v in b.items()),
        "   검사: " + ' · '.join(f"{k} {'통과' if v else '실패'}" for k, v in r['checks'].items()),
    ]
    return '\n'.join(lines)


def main(argv):
    as_json = '--json' in argv
    min_dur = MIN_DURATION
    files = []
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == '--json':
            pass
        elif a == '--min-dur':
            i += 1
            min_dur = float(argv[i])
        elif a in ('-h', '--help'):
            print(__doc__)
            return 0
        else:
            files.append(a)
        i += 1
    if not files:
        print(__doc__)
        return 2

    rows, code = [], 0
    for f in files:
        try:
            r = analyse(f, min_dur)
        except Exception as e:
            print(f"❌ {f}: 읽지 못했습니다 — {e}", file=sys.stderr)
            code = 2
            continue
        rows.append(r)
        code = code or (0 if r['pass'] else 1)

    if as_json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
    else:
        for r in rows:
            print(fmt(r))
        if len(rows) > 1:
            print(f"\n{sum(1 for r in rows if r['pass'])}/{len(rows)} 통과 "
                  f"(기준: 중심 ≥{MIN_CENTROID:.0f}Hz · 대역차 ≥{MAX_BAND_GAP_DB:+.0f}dB · "
                  f"폰 손실 ≥{MAX_PHONE_LOSS_DB:+.0f}dB · 길이 ≥{min_dur:.0f}s)")
    return code


if __name__ == '__main__':
    sys.exit(main(sys.argv))
