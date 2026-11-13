#!/usr/bin/env bash
# Riavvio del servizio Routerly sulla uat-box: attende l'uscita del vecchio
# processo e il rilascio della porta prima di avviare il nuovo (no EADDRINUSE).
# Uso: restart-service.sh [log]   Env: SERVICE_ENTRY, SERVICE_PORT, WAIT_SECS
set -u
ENTRY="${SERVICE_ENTRY:-packages/service/dist/index.js}"
PORT="${SERVICE_PORT:-3000}"
WAIT="${WAIT_SECS:-15}"
LOG="${1:-/root/.routerly/service-uat341.log}"

PAT="[${ENTRY:0:1}]${ENTRY:1}" # evita di matchare la shell che esegue pgrep
pids() { pgrep -f "$PAT" || true; }
port_busy() { ss -ltn "sport = :$PORT" | grep -q LISTEN; }
wait_free() { # attende fino a $1 secondi che processi e porta siano liberi
  local i
  for ((i = 0; i < $1 * 10; i++)); do
    [ -z "$(pids)" ] && ! port_busy && return 0
    sleep 0.1
  done
  return 1
}

old="$(pids)"
[ -n "$old" ] && kill $old
if ! wait_free "$WAIT"; then
  old="$(pids)"
  [ -n "$old" ] && kill -9 $old
  wait_free "$WAIT" || { echo "ERRORE: processo o porta $PORT ancora occupati" >&2; exit 1; }
fi

nohup node "$ENTRY" >>"$LOG" 2>&1 &
for ((i = 0; i < 100; i++)); do port_busy && break; sleep 0.1; done
port_busy || { echo "ERRORE: il servizio non ascolta su $PORT" >&2; exit 1; }
n="$(pids | wc -l)"
[ "$n" -eq 1 ] || { echo "ERRORE: $n processi attivi" >&2; exit 1; }
echo "riavviato (pid $(pids))"
