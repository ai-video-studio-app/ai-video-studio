#!/usr/bin/env bash
# Wire the Gemini key from the vault file into the backend .env without printing it.
# Usage: scripts/gemini-env.sh <vault-file-path> [model-id]
set -euo pipefail
keyfile="$1"
model="${2:-}"
[ -r "$keyfile" ] || { echo "cannot read $keyfile"; exit 1; }
key="$(tr -d '\r\n' < "$keyfile")"
[ -n "$key" ] || { echo "vault file is empty"; exit 1; }
cd "$(dirname "$0")/.."
python3 - "$key" "$model" <<'PY'
import sys, re, pathlib
key, model = sys.argv[1], sys.argv[2]
p = pathlib.Path('.env')
lines = p.read_text().splitlines()
want = {'GEMINI_API_KEY': key, 'PROMPT_ENHANCER': 'llm'}
if model:
    want['GEMINI_MODEL'] = model
seen = set()
out = []
for line in lines:
    m = re.match(r'^([A-Z0-9_]+)=', line)
    if m and m.group(1) in want:
        out.append(f'{m.group(1)}={want[m.group(1)]}')
        seen.add(m.group(1))
    else:
        out.append(line)
for k, v in want.items():
    if k not in seen:
        out.append(f'{k}={v}')
p.write_text('\n'.join(out) + '\n')
print('env updated:', ', '.join(sorted(want)))
PY
echo "key length read: ${#key} chars (value not shown)"
