#!/usr/bin/env bash
# Full cycle with raw curl against a running server: signup -> project ->
# character reference -> scene -> generate -> poll -> download -> probe.
set -euo pipefail
API="${API:-http://127.0.0.1:8080}"
EMAIL="demo-$(date +%s)@example.com"
PASSWORD="Demo-password-123"
jget() { python3 -c "import sys,json;print(json.load(sys.stdin)$1)"; }

echo "### POST /api/auth/signup"
curl -s -o /tmp/d1.json -w 'HTTP %{http_code}\n' -X POST "$API/api/auth/signup" \
  -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}"
cat /tmp/d1.json; echo
TOKEN=$(jget "['accessToken']" < /tmp/d1.json)

echo "### GET /api/auth/me"
curl -s -w '\nHTTP %{http_code}\n' "$API/api/auth/me" -H "Authorization: Bearer $TOKEN"

echo "### POST /api/projects"
curl -s -o /tmp/d2.json -w 'HTTP %{http_code}\n' -X POST "$API/api/projects" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Demo film","characterBible":"Yara: 28-year-old potter, curly auburn hair, freckles, clay-stained apron.","visualStyle":"Soft natural light, warm earth tones, 50mm, film grain.","defaultAspectRatio":"9:16","defaultDurationSec":5}'
cat /tmp/d2.json; echo
PROJECT=$(jget "['id']" < /tmp/d2.json)

echo "### POST /api/projects/$PROJECT/character-refs"
curl -s -o /tmp/d3.json -w 'HTTP %{http_code}\n' -X POST "$API/api/projects/$PROJECT/character-refs" \
  -H "Authorization: Bearer $TOKEN" -F "image=@/tmp/phase1-ref.png;type=image/png" -F "label=Yara front view"
cat /tmp/d3.json; echo

echo "### POST /api/projects/$PROJECT/scenes"
curl -s -o /tmp/d4.json -w 'HTTP %{http_code}\n' -X POST "$API/api/projects/$PROJECT/scenes" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"title":"Wheel throw","idea":"Yara throws a pot on the wheel, clay turning under her hands, she looks up and smiles.","aspectRatio":"9:16","durationSec":5}'
cat /tmp/d4.json; echo
SCENE=$(jget "['id']" < /tmp/d4.json)

echo "### POST /api/scenes/$SCENE/generate"
curl -s -o /tmp/d5.json -w 'HTTP %{http_code}\n' -X POST "$API/api/scenes/$SCENE/generate" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{}'
cat /tmp/d5.json; echo
JOB=$(jget "['jobId']" < /tmp/d5.json)

echo "### GET /api/jobs/$JOB  (polling)"
for i in $(seq 1 60); do
  curl -s -o /tmp/d6.json "$API/api/jobs/$JOB" -H "Authorization: Bearer $TOKEN"
  STATUS=$(jget "['status']" < /tmp/d6.json)
  echo "  poll $i: $STATUS"
  [ "$STATUS" = "succeeded" ] && break
  [ "$STATUS" = "failed" ] && { cat /tmp/d6.json; exit 1; }
  sleep 1
done
python3 -c "import json;d=json.load(open('/tmp/d6.json'));print('  videoUrl:',d['videoUrl'][:90]+'...');print('  cost:',d['costCredits'],'credits')"
URL=$(jget "['videoUrl']" < /tmp/d6.json)

echo "### GET the signed video URL (no auth header: the signature is the grant)"
curl -s -o /tmp/demo-video.mp4 -w 'HTTP %{http_code}  bytes=%{size_download}  type=%{content_type}\n' "$URL"
/opt/instinct/media/bin/ffprobe -v error -show_entries stream=codec_name,width,height:format=duration -of default=nw=1 /tmp/demo-video.mp4

echo "### GET /api/credits"
curl -s "$API/api/credits" -H "Authorization: Bearer $TOKEN" | python3 -m json.tool | head -30
