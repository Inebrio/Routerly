#!/usr/bin/env bash
# ROUT-1001 checks against setup.mjs: prints status, retry-after, x-should-retry and body of each answer.
# Usage: drive.sh [state.json]   (ROUTERLY_URL from the state file)
S=${1:-/tmp/rout1001-e2e.json}
U=$(python3 -c "import json;print(json.load(open('$S'))['url'])")
CT=$(python3 -c "import json;print(json.load(open('$S'))['cool']['token'])")
XT=$(python3 -c "import json;print(json.load(open('$S'))['ctx']['token'])")
LONG=$(python3 -c "print(' '.join(['word']*400))")
oa() { curl -s -D - -o - "$U/v1/chat/completions" -H "authorization: Bearer $1" -H 'content-type: application/json' -d "{\"model\":\"auto\",\"messages\":[{\"role\":\"user\",\"content\":\"$LONG\"}]}" | grep -iE "^HTTP|^retry-after|^x-should-retry|^\{"; }
an() { curl -s -D - -o - "$U/v1/messages" -H "x-api-key: $1" -H 'anthropic-version: 2023-06-01' -H 'content-type: application/json' -d "{\"model\":\"auto\",\"max_tokens\":10,\"messages\":[{\"role\":\"user\",\"content\":\"$LONG\"}]}" | grep -iE "^HTTP|^retry-after|^x-should-retry|^\{"; }
echo "## 1) cooldown router, first call (cool answers 429 retry-after 90, tiny/tiny2 excluded by context)"; oa "$CT"
echo; echo "## 2) cooldown router again: cool in cooldown, tiny/tiny2 excluded by context - /v1/chat/completions"; oa "$CT"
echo; echo "## 3) same - /v1/messages"; an "$CT"
echo; echo "## 4) context-only router - /v1/chat/completions"; oa "$XT"
echo; echo "## 5) context-only router - /v1/messages"; an "$XT"
