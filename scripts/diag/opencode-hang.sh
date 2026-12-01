#!/usr/bin/env bash
# Diagnostica ROUT-530: ripete `opencode run` e, per ogni run bloccato, classifica dove si ferma.
# Uso: N=30 PORT=3000 MODEL=routerly/routerly/ada scripts/diag/opencode-hang.sh [outdir]
# Classi: A = nessuna connessione verso il proxy (client fermo prima), B = connessione ma nessuna
# richiesta nel log del service (rete/proxy), C = richiesta arrivata al service, OK = run riuscito.
set -u
N=${N:-30}; PORT=${PORT:-3000}; MODEL=${MODEL:-routerly/routerly/ada}; T=${T:-40}
OUT=${1:-./opencode-hang-$(date +%Y%m%d-%H%M%S)}; LOG=${SERVICE_LOG:-}
mkdir -p "$OUT"; : > "$OUT/summary.tsv"
for i in $(seq 1 "$N"); do
  d="$OUT/run$i"; mkdir -p "$d"; : > "$d/ss.txt"
  before=0; [ -n "$LOG" ] && before=$(wc -l < "$LOG")
  start=$(date +%s)
  if command -v strace >/dev/null; then
    timeout "$T" strace -f -tt -e trace=network -o "$d/strace.txt" opencode run -m "$MODEL" "rispondi: ok" >"$d/out.txt" 2>"$d/err.txt" &
  else
    timeout "$T" opencode run -m "$MODEL" "rispondi: ok" >"$d/out.txt" 2>"$d/err.txt" &
  fi
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do ss -tnH "dport = :$PORT" >>"$d/ss.txt" 2>/dev/null; sleep 1; done
  wait "$pid"; rc=$?; dur=$(( $(date +%s) - start ))
  conn=$(grep -c . "$d/ss.txt"); [ -f "$d/strace.txt" ] && conn=$((conn + $(grep -c "connect(.*:$PORT" "$d/strace.txt")))
  reqs=0; [ -n "$LOG" ] && reqs=$(( $(wc -l < "$LOG") - before ))
  if [ "$rc" -eq 0 ]; then c=OK; elif [ "$conn" -eq 0 ]; then c=A; elif [ "$reqs" -eq 0 ]; then c=B; else c=C; fi
  printf '%s\t%s\trc=%s\t%ss\tconn=%s\treqs=%s\n' "$i" "$c" "$rc" "$dur" "$conn" "$reqs" | tee -a "$OUT/summary.tsv"
done
echo "--- $(cut -f2 "$OUT/summary.tsv" | sort | uniq -c | tr '\n' ' ')"
