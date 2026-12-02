#!/bin/bash
# 30FPS 영상만 있는 페이지를 전체 화면(kiosk) 또는 최대화 창으로 띄워, 제한 없음/15FPS에서
# CPU 패키지 전력(RAPL), 외장 GPU 전력, gnome-shell CPU를 잽니다. GNOME(Wayland)에서
# 전체 화면 창이 매 주사마다 그리지 않으면 gnome-shell이 CPU를 많이 쓰는지 확인하는 용도입니다.
# 사용법: bench/fullscreen_video.sh <chrome> [반복 3]
set -u
EXE=$1; REPS=${2:-3}
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
cp "$HERE/../chromium/tests/test.webm" "$WORK/"
echo '<!doctype html><title>video</title><style>body{margin:0;background:#000}</style><video src=test.webm muted loop autoplay style="width:100vw;height:100vh"></video>' > "$WORK/video.html"
python3 -m http.server 8766 --bind 127.0.0.1 --directory "$WORK" >/dev/null 2>&1 & SRV=$!
RAPL=/sys/class/powercap/intel-rapl:0/energy_uj
for rep in $(seq "$REPS"); do
  for mode in kiosk start-maximized; do
    for fps in 0 15; do
      PROF=$(mktemp -d)
      EXTRA=(); [ "$fps" != 0 ] && EXTRA=(--framebudget-default-fps=$fps)
      "$EXE" --user-data-dir="$PROF" --no-first-run --no-default-browser-check --no-sandbox --test-type \
        --disable-background-networking --disable-component-update --autoplay-policy=no-user-gesture-required \
        "${EXTRA[@]}" --$mode http://127.0.0.1:8766/video.html >/dev/null 2>&1 & CH=$!
      sleep 25
      G=$(pidof gnome-shell); g0=$(awk '{print $14+$15}' /proc/$G/stat); e0=$(cat $RAPL)
      W=$(nvidia-smi --query-gpu=power.draw --format=csv,noheader,nounits -lms 500 & sleep 15; kill $! 2>/dev/null)
      g1=$(awk '{print $14+$15}' /proc/$G/stat); e1=$(cat $RAPL)
      dg=$(echo "$W" | awk '{s+=$1;n++} END{printf "%.1f", s/n}')
      echo "rep=$rep mode=$mode fps=$fps pkg_w=$(awk -v a=$e0 -v b=$e1 'BEGIN{printf "%.1f", (b-a)/15e6}') dgpu_w=$dg gnome_shell_cpu=$(( (g1-g0)/15 ))%"
      kill $CH; wait $CH 2>/dev/null
      # Chromium이 /tmp에 만드는 싱글턴 폴더는 종료해도 남으므로 함께 지웁니다.
      S=$(dirname "$(readlink "$PROF/SingletonSocket" 2>/dev/null)"); case "$S" in /tmp/org.chromium.Chromium.*) rm -rf "$S" ;; esac
      rm -rf "$PROF"; sleep 5
    done
  done
done
kill $SRV
