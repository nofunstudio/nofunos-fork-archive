#!/bin/zsh
# Spare-port proof of a t3 server binary against an APFS clone of a state file. Never touches a live server.
# usage: proof.sh <label> <path-to-t3-binary> <pristine-clone-dir>   (clone dir holds statev2.sqlite*)
set -u
label=$1; bin=$2; pristine=$3
root=${PROOF_ROOT:-$HOME/.m5-builds/t3-nofun-server/proof-home}
port=${PROOF_PORT:-3899}
run=$root/run-$label
out=$root/results-$label.json
[[ $port == 3873 ]] && { echo "refusing the live port"; exit 2; }
rm -rf $run; mkdir -p $run/base/userdata $run/home
cp -c $pristine/statev2.sqlite* $run/base/userdata/
# Neutralize anything in the CLONE that could start work or reach another machine.
sqlite3 $run/base/userdata/statev2.sqlite "update scheduled_tasks set enabled=0; delete from scheduled_task_webhook_pending; delete from peer_environment_links;" || exit 3
now_ms() { python3 -c 'import time;print(int(time.time()*1000))'; }
t0=$(now_ms)
# Empty HOME and a minimal PATH: no provider credentials or CLIs, so a turn could not reach a model.
env -i ${=PROOF_ENV:-} HOME=$run/home PATH=/usr/bin:/bin:/usr/sbin:/sbin TMPDIR=${TMPDIR:-/tmp} T3CODE_HOME=$run/base \
  $bin serve --host 127.0.0.1 --port $port --base-dir $run/base --no-browser > $run/server.out 2> $run/server.err &
pid=$!
echo $pid > $run/server.pid
nofun-closeout register pid $pid >/dev/null 2>&1
echo "label=$label pid=$pid"
# time to first healthy response
first=""
for i in $(seq 1 1200); do
  code=$(curl -s -o /dev/null -m 2 -w '%{http_code}' http://127.0.0.1:$port/.well-known/t3/environment)
  if [[ $code == 200 ]]; then first=$(( $(now_ms) - t0 )); break; fi
  kill -0 $pid 2>/dev/null || { echo "server exited early"; tail -5 $run/server.err; break; }
  sleep 0.1
done
echo "first_healthy_ms=$first"
# health reply time, idle: 30 samples
idle=$(for i in $(seq 1 30); do curl -s -o /dev/null -m 5 -w '%{time_total}\n' http://127.0.0.1:$port/.well-known/t3/environment; sleep 0.2; done | sort -n | awk '{a[NR]=$1} END{printf "{\"median_ms\":%d,\"p95_ms\":%d,\"max_ms\":%d}", a[int(NR/2)+1]*1000, a[int(NR*0.95)]*1000, a[NR]*1000}')
echo "health_idle=$idle"
# trace and process measurements over a 120 s window with steady read traffic (thread list and show through the CLI)
logs=$run/base/userdata/logs
size() { cat $logs/server.trace.ndjson* 2>/dev/null | wc -c | tr -d ' '; }
spans() { cat $logs/server.trace.ndjson* 2>/dev/null | grep -c '"type":"effect-span"'; }
s0=$(size); n0=$(spans)
end=$(( $(date +%s) + 120 ))
cli_errors=0; cli_calls=0
while (( $(date +%s) < end )); do
  $bin thread list --base-dir $run/base --project ${PROOF_PROJECT:-.} --json >/dev/null 2>&1 || cli_errors=$((cli_errors+1)); cli_calls=$((cli_calls+1))
  curl -s -o /dev/null -m 5 -w '%{time_total}\n' http://127.0.0.1:$port/.well-known/t3/environment >> $run/health-load.txt
  sleep 0.5
done
s1=$(size); n1=$(spans)
load=$(sort -n $run/health-load.txt | awk '{a[NR]=$1} END{printf "{\"samples\":%d,\"median_ms\":%d,\"p95_ms\":%d,\"max_ms\":%d}", NR, a[int(NR/2)+1]*1000, a[int(NR*0.95)]*1000, a[NR]*1000}')
# Same data both ways: the thread list and three opened threads are compared by hash, never printed.
listing=$($bin thread list --base-dir $run/base --project ${PROOF_PROJECT:-.} --json 2>/dev/null)
list_sha=$(print -r -- "$listing" | python3 -c 'import sys,json,hashlib;d=json.load(sys.stdin);ids=sorted(str(t.get("id") or t.get("threadId")) for t in (d if isinstance(d,list) else d.get("threads",[])));print(len(ids),hashlib.sha256("\n".join(ids).encode()).hexdigest()[:16])' 2>/dev/null)
ids=$(print -r -- "$listing" | python3 -c 'import sys,json;d=json.load(sys.stdin);t=(d if isinstance(d,list) else d.get("threads",[]));print(" ".join(str(x.get("id") or x.get("threadId")) for x in t[:3]))' 2>/dev/null)
shows=""
for id in ${=ids}; do
  h=$($bin thread show $id --base-dir $run/base --json 2>/dev/null | python3 -c 'import sys,hashlib;print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest()[:16])')
  shows="$shows\"$h\","
done
kill $pid 2>/dev/null; for i in $(seq 1 50); do kill -0 $pid 2>/dev/null || break; sleep 0.2; done
kill -0 $pid 2>/dev/null && { kill -9 $pid; echo "force-killed $pid"; }
stderr_bytes=$(wc -c < $run/server.err | tr -d ' ')
cat > $out <<JSON
{"label":"$label","first_healthy_ms":${first:-null},"health_idle":$idle,"health_under_cli_load":$load,
 "trace_bytes_in_120s":$((s1-s0)),"trace_spans_in_120s":$((n1-n0)),"cli_calls":$cli_calls,"cli_errors":$cli_errors,
 "thread_list":"$list_sha","three_threads_sha":[${shows%,}],"server_stderr_bytes":$stderr_bytes}
JSON
cat $out
