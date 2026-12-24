#!/bin/sh
# Run from an isolated checkout with the two local services already started.
set -eu
cd "$(dirname "$0")"
: "${PYTHON:=python3}"
: "${BASE_URL:=http://127.0.0.1:3000}"
: "${CINATRA_RANKER_REPO:?Set CINATRA_RANKER_REPO to the Java checkout}"
: "${CINATRA_MODELS:?Set CINATRA_MODELS to the verified local model directory}"
: "${MVN:=mvn}"
: "${1:?Pass the absolute path to an authorised MP4 or WebM}"
report="${REPORT_DIR:-$PWD/.data/check-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$report"
echo "$report"
run() {
  name=$1
  shift
  if "$@" >"$report/$name.log" 2>&1
  then echo "PASS $name"
  else tail -30 "$report/$name.log" >&2; exit 1
  fi
}
run java "$MVN" -B -ntp -f "$CINATRA_RANKER_REPO/pom.xml" -pl services/clips -am test
run node node --test *.test.mjs
run backup "$PYTHON" -B -m unittest -v test_state_backup.py
run segmentation "$PYTHON" -B -m unittest -v test_segment_audit.py
run speech "$PYTHON" -B -m unittest -v test_transcribe.py
run model env RUN_CLIP_TEST=1 "$PYTHON" -m unittest -v test_analyze.py
run evaluation "$PYTHON" -B -m unittest discover -s "$CINATRA_RANKER_REPO/services/clips/evaluation" -v
extra=''
if [ -n "${CINATRA_MOVIELENS:-}" ]; then extra='--with-source'; fi
"$PYTHON" harness.py "$1" --base "$BASE_URL" $extra >"$report/result.json"
cat "$report/result.json"
if [ "${CHECK_DISCOVERY:-0}" = 1 ]; then
  "$PYTHON" discovery_check.py --base "$BASE_URL" >"$report/discovery.json"
  echo 'PASS discovery'
  "$PYTHON" product_check.py --base "$BASE_URL" >"$report/product.json"
  echo 'PASS product'
  "$PYTHON" draft_check.py --base "$BASE_URL" >"$report/draft.json"
  echo 'PASS draft'
fi
if [ "${CHECK_SHARING:-0}" = 1 ]; then
  "$PYTHON" sharing_check.py --base "$BASE_URL" "$1" >"$report/sharing.json"
  echo 'PASS sharing'
fi
echo 'PASS all'
