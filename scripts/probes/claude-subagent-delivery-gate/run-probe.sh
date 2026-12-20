#!/usr/bin/env bash
# SubagentStop delivery-gate probe for inline Claude workers (coo:1566.ey4s). Prototype only.
#
# Runs `claude -p` with isolated settings and HOME against a scripted Messages API. The main
# agent spawns subagent workers with the Agent tool; each follows a fixed script (see
# scripted-api.cjs). gate-hook.mjs is registered as a command hook on PostToolUse (Bash) and
# SubagentStop. Shipped Overlord hooks are not loaded.
#
# Usage: run-probe.sh <workers> [gate-fail-mode] [claude-binary]
#   workers: "name:request:mode,..." with mode forget|ignore|delivers|none
#   gate-fail-mode: "" (normal) | throw | exit | hang
# Prints one JSON summary line: hook decisions and each worker's final report.
set -euo pipefail
workers=$1; fail=${2:-}; bin=${3:-claude}
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'kill "${api_pid:-0}" 2>/dev/null || true; rm -rf "$work"' EXIT
mkdir -p "$work/ws" "$work/home" "$work/state"
port=$((19000 + RANDOM % 1000))
PORT=$port API_LOG="$work/api.log" FAKE_OVLD="$here/fake-ovld.mjs" WORKERS="$workers" \
  node "$here/scripted-api.cjs" & api_pid=$!
sleep 0.5
hook="{\"type\":\"command\",\"command\":\"node $here/gate-hook.mjs\",\"timeout\":5}"
cat > "$work/settings.json" <<J
{"hooks":{"PostToolUse":[{"matcher":"Bash","hooks":[$hook]}],"SubagentStop":[{"matcher":".*","hooks":[$hook]}]}}
J
(cd "$work/ws" && env -i PATH="$PATH" HOME="$work/home" ANTHROPIC_API_KEY=sk-ant-probe \
  ANTHROPIC_BASE_URL="http://127.0.0.1:$port" CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 \
  GATE_STATE="$work/state" GATE_LOG="$work/gate.jsonl" GATE_FAIL="$fail" \
  timeout 150 "$bin" -p --output-format stream-json --verbose \
  --setting-sources "" --settings "$work/settings.json" --strict-mcp-config \
  --allowedTools "Bash,Agent,Task" --model claude-haiku-5-5 -- "MAIN-PROBE spawn the workers") \
  > "$work/out.jsonl" 2> "$work/err.txt" || true
version=$("$bin" --version | awk '{print $1}')
cp "$work/api.log" "${PROBE_KEEP:-/dev/null}" 2>/dev/null || true
python3 -I - "$work" "$version" "$workers" "$fail" <<'P'
import json, os, sys
work, version, workers, fail = sys.argv[1:]
gate = [json.loads(l) for l in open(f'{work}/gate.jsonl')] if os.path.exists(f'{work}/gate.jsonl') else []
api = [json.loads(l) for l in open(f'{work}/api.log')]
reports = {}
for entry in api:
    for out in entry['out']:
        if ' report: ' in out:
            name = out.split(' report: ')[0]
            reports.setdefault(name, []).append(out.split(' report: ')[1])
delivered = sorted(os.listdir(f'{work}/state/delivered')) if os.path.isdir(f'{work}/state/delivered') else []
final = None
for line in open(f'{work}/out.jsonl'):
    try: m = json.loads(line)
    except ValueError: continue
    if m.get('type') == 'result': final = m.get('result')
stops = [{k: g.get(k) for k in ('agent', 'requestId', 'blocked', 'skipped') if g.get(k) is not None}
         for g in gate if g.get('event') == 'SubagentStop']
print(json.dumps({'claudeCodeVersion': version, 'workers': workers, 'gateFail': fail or None,
  'subagentStops': stops, 'bindings': [g.get('bound') for g in gate if g.get('bound')],
  'gateErrors': [g['error'] for g in gate if 'error' in g],
  'reports': reports, 'delivered': delivered, 'mainResult': final,
  'agentTool': next((t for e in api for t in e['tools'].split(',') if t in ('Agent', 'Task')), None)}))
P
