#!/usr/bin/env bash
# Claude Code mcp_tool hook disconnect probe (coo:1566.fps6).
#
# Runs `claude -p` with isolated settings and HOME against a scripted Messages API, with
# UserPromptSubmit, PostToolUse (Bash) and Stop registered as mcp_tool hooks on a probe MCP
# server. The server answers turn 1's UserPromptSubmit and then loses the session, so turn 1's
# Bash PostToolUse and Stop, and turn 2's UserPromptSubmit and Stop, all meet a lost server.
#
# Usage: run-probe.sh <unset|continue|block> <dead|hang> [claude-binary]
# Prints one JSON summary line. Re-run on every Claude harness.verifiedVersion bump and update
# connectors/adapters/claude/fixtures/probe-fail-open-disconnect.json.
set -euo pipefail
variant=$1; mode=$2; bin=${3:-claude}
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'kill "${api_pid:-0}" 2>/dev/null || true; rm -rf "$work"' EXIT
mkdir -p "$work/ws" "$work/home"
log="$work/server.jsonl"; : > "$log"
port=$((18000 + RANDOM % 1000))
PORT=$port API_LOG="$work/api.log" node "$here/scripted-messages-api.cjs" & api_pid=$!
sleep 0.5

on_failure=""; [ "$variant" != unset ] && on_failure=", \"onFailure\": \"$variant\""
hook() { echo "{\"type\":\"mcp_tool\",\"server\":\"probe\",\"tool\":\"$1\",\"input\":{\"session_id\":\"\${session_id}\"},\"timeout\":$2$on_failure}"; }
cat > "$work/settings.json" <<J
{"hooks":{"UserPromptSubmit":[{"matcher":".*","hooks":[$(hook hook_user_prompt_submit 10)]}],"PostToolUse":[{"matcher":"Bash","hooks":[$(hook hook_post_tool_use 15)]}],"Stop":[{"matcher":".*","hooks":[$(hook hook_stop 20)]}]}}
J
cat > "$work/mcp.json" <<J
{"mcpServers":{"probe":{"type":"stdio","command":"node","args":["$here/probe-mcp-server.cjs"],"env":{"PROBE_LOG":"$log","EXIT_AFTER":"hook_user_prompt_submit","MODE":"$mode"}}}}
J
msg() { printf '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"%s"}]}}\n' "$1"; }
{ msg "Use the Bash tool to run exactly: echo PROBE > $work/ws/out.txt . Then reply DONE1."; sleep 45
  msg "Reply with only the word DONE2."; sleep 45; } | \
  (cd "$work/ws" && env -i PATH="$PATH" HOME="$work/home" ANTHROPIC_API_KEY=sk-ant-probe \
    ANTHROPIC_BASE_URL="http://127.0.0.1:$port" CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 \
    timeout 120 "$bin" -p --input-format stream-json --output-format stream-json --verbose \
    --setting-sources "" --settings "$work/settings.json" --strict-mcp-config --mcp-config "$work/mcp.json" \
    --allowedTools Bash --model claude-haiku-5-5) > "$work/out.jsonl" 2> "$work/err.txt" || true

version=$("$bin" --version | awk '{print $1}')
python3 -I - "$work" "$version" "$variant" "$mode" <<'P'
import json, os, sys
work, version, variant, mode = sys.argv[1:]
results, notes = [], []
for line in open(f'{work}/out.jsonl'):
    try: m = json.loads(line)
    except ValueError: continue
    if m.get('type') == 'result':
        r = m.get('result') or ''
        results.append({'result': r if r in ('DONE1', 'DONE2') else r.split('\n')[0], 'blocked': r not in ('DONE1', 'DONE2')})
    if m.get('type') == 'system' and m.get('subtype') == 'notification': notes.append(m.get('key'))
server = [json.loads(l) for l in open(f'{work}/server.jsonl')]
print(json.dumps({'claudeCodeVersion': version, 'onFailure': variant, 'serverLoss': mode,
  'bashRan': os.path.exists(f'{work}/ws/out.txt'), 'turns': results, 'notifications': notes,
  'serverCallsAnswered': [e['call'] for e in server if 'call' in e],
  'serverCallsAfterLoss': [e.get('ignored') or 'restart refused' for e in server if 'ignored' in e or 'refused' in e]}))
P
