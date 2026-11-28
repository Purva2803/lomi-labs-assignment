#!/usr/bin/env bash
# Kill the worker mid-extraction AND flush Redis, then check the document still
# finishes (or ends visibly failed) with no duplicate values.
# Requires the stack running (`docker compose up -d`) and OPENAI_API_KEY in .env.
set -euo pipefail
cd "$(dirname "$0")/.."
API=${API:-http://localhost:3000}

json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const o=JSON.parse(s);console.log(eval('o'+process.argv[1]))})" "$1"; }

echo "1) uploading invoice v1"
DOC=$(curl -sf -F type=invoice -F title="chaos test $(date +%s)" -F file=@fixtures/documents/invoice-001.pdf "$API/documents" | json .id)
echo "   document $DOC"

echo "2) waiting for status=extracting"
for _ in $(seq 1 100); do
  S=$(curl -sf "$API/documents/$DOC" | json .currentVersion.status)
  [ "$S" = extracting ] && break
  sleep 0.1
done
echo "   status=$S"

echo "3) killing worker + FLUSHALL on Redis"
docker compose kill worker >/dev/null
docker compose exec -T redis redis-cli FLUSHALL

echo "4) restarting worker (lease must expire, then the reconciler re-enqueues from Postgres)"
docker compose start worker >/dev/null

echo "5) waiting for a terminal state (up to 150s)"
for i in $(seq 1 150); do
  S=$(curl -sf "$API/documents/$DOC" | json .currentVersion.status)
  [ "$S" = extracted ] || [ "$S" = failed ] && break
  sleep 1
done
BODY=$(curl -sf "$API/documents/$DOC")
N=$(echo "$BODY" | json .values.length)
echo "   final status=$S after ~${i}s, values=$N, attempts=$(echo "$BODY" | json .currentVersion.attempts)"

if [ "$S" = extracted ] && [ "$N" = 5 ]; then echo "PASS: completed after crash + flush, no duplicates"; exit 0; fi
if [ "$S" = failed ]; then echo "PASS (visibly failed & retryable): $(echo "$BODY" | json .currentVersion.error)"; exit 0; fi
echo "FAIL: status=$S values=$N"; exit 1
