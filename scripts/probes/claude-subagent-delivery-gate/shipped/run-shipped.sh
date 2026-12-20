#!/usr/bin/env bash
# Live probe of the SHIPPED inline subagent reminder hooks (coo:1574.v5sp) on claude -p.
# Runs claude -p (isolated HOME and settings) against a scripted Messages API, with the plugin's
# real overlord_hook_subagent_attach / overlord_hook_subagent_stop hooks from hooks.json, the real
# rendered hooks server (--hooks) and the real built CLI (`cd cli && yarn build` first), a stub
# backend that answers attach and the Stop delivery status, and a fake `overlord` MCP server for
# attach/deliver. Usage: run-shipped.sh <workers> [broken]
#   workers: "name:request:mode,..." with mode forget|ignore|delivers|none|bash
#   broken: OVLD_BIN exits 3 (hook failure must fail open)
set -euo pipefail
workers=$1; mode=${2:-}
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/../../../.." && pwd)
work=$(mktemp -d); trap 'kill "${api:-0}" "${be:-0}" 2>/dev/null || true; rm -rf "$work"' EXIT
mkdir -p $work/ws $work/home $work/state $work/ovld $work/bin
printf '#!/bin/sh\nexec node %s/cli/bin/ovld.mjs "$@"\n' "$repo" > $work/bin/ovld; chmod +x $work/bin/ovld
(cd "$repo/cli" && npx tsx -e "import('./src/connector-core-render.ts').then(m=>require('fs').writeFileSync('$work/overlord-mcp.mjs', m.renderConnectorMcpShim({adapterKey:'claude'})))")
aport=$((19000 + RANDOM % 500)); bport=$((19600 + RANDOM % 300))
PORT=$aport API_LOG=$work/api.log FAKE_OVLD=x WORKERS="$workers" node $here/scripted-api.cjs & api=$!
STATE=$work/state BLOG=$work/backend.log BPORT=$bport node $here/stub-backend.cjs & be=$!
sleep 0.5
ovldbin=$work/bin/ovld
[ "$mode" = "broken" ] && { printf '#!/bin/sh\nexit 3\n' > $work/broken; chmod +x $work/broken; ovldbin=$work/broken; }
python3 - "$work" "$repo" <<'P'
import json,sys
work=sys.argv[1]
h=json.load(open(sys.argv[2]+'/connectors/adapters/claude/hooks/hooks.json'))['hooks']
def fix(entries):
    for e in entries:
        for x in e['hooks']: x['server']='overlord-hooks'
    return entries
post=[e for e in h['PostToolUse'] if e['hooks'][0]['tool']=='overlord_hook_subagent_attach']
json.dump({'hooks':{'PostToolUse':fix(post),'SubagentStop':fix(h['SubagentStop'])}},open(f'{work}/settings.json','w'))
P
envs="\"OVLD_HOME\":\"$work/ovld\",\"OVLD_BIN\":\"$ovldbin\",\"OVERLORD_BACKEND_URL\":\"http://127.0.0.1:$bport\",\"OVERLORD_BACKEND_URL_DEV\":\"http://127.0.0.1:$bport\",\"OVERLORD_USER_TOKEN\":\"ovld_probe\""
cat > $work/mcp.json <<J
{"mcpServers":{"overlord-hooks":{"command":"node","args":["$work/overlord-mcp.mjs","--hooks"],"env":{$envs}},
"overlord":{"command":"node","args":["$here/fake-overlord-mcp.cjs"],"env":{"STATE":"$work/state"}}}}
J
(cd $work/ws && env -i PATH="$work/bin:$PATH" HOME=$work/home ANTHROPIC_API_KEY=sk-ant-probe ANTHROPIC_BASE_URL=http://127.0.0.1:$aport \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 OVLD_HOME=$work/ovld OVERLORD_BACKEND_URL=http://127.0.0.1:$bport OVERLORD_BACKEND_URL_DEV=http://127.0.0.1:$bport OVERLORD_USER_TOKEN=ovld_probe \
  timeout 200 claude -p --output-format stream-json --verbose --setting-sources "" --settings $work/settings.json --mcp-config $work/mcp.json --strict-mcp-config \
  --allowedTools "Bash,Agent,Task,mcp__overlord__overlord_attach_session,mcp__overlord__overlord_deliver_session" --model claude-haiku-5-5 -- "MAIN-PROBE spawn the workers" < /dev/null) > $work/out.jsonl 2> $work/err.txt || true
python3 - "$work" "$workers" "$mode" <<'P'
import json,os,sys
work,workers,mode=sys.argv[1:]
api=[json.loads(l) for l in open(f'{work}/api.log')]
be=[json.loads(l) for l in open(f'{work}/backend.log')] if os.path.exists(f'{work}/backend.log') else []
reports={}
for e in api:
    for o in e['out']:
        if ' report: ' in o: n,r=o.split(' report: ',1); reports.setdefault(n,[]).append(r)
final=None
for l in open(f'{work}/out.jsonl'):
    try: m=json.loads(l)
    except ValueError: continue
    if m.get('type')=='result': final=m.get('result')
binds=os.listdir(f'{work}/ovld/hook-subagent-bindings') if os.path.isdir(f'{work}/ovld/hook-subagent-bindings') else []
rem=os.listdir(f'{work}/ovld/hook-subagent-reminders') if os.path.isdir(f'{work}/ovld/hook-subagent-reminders') else []
print(json.dumps({'claudeCodeVersion':os.popen('claude --version').read().split()[0],'workers':workers,'mode':mode or None,
 'stopReads':[{'sessionKey':b['flags'].get('--session-key'),'needed':b['out'].get('deliveryStatus',{}).get('needed')} for b in be if b['p']=='/api/protocol/hook-event'],
 'cliAttaches':[b['flags'].get('--execution-request-id') for b in be if b['p']=='/api/protocol/attach'],
 'reminderMarkers':len(rem),'remainingBindings':len(binds),
 'delivered':sorted(os.listdir(f'{work}/state/delivered')) if os.path.isdir(f'{work}/state/delivered') else [],
 'reports':reports,'mainResult':final}))
P
