# HANDOFF ROUT-762

## Fatto
- File fuori dal repo prodotto: `/opt/routerly/ops/rtr` (backup `rtr.bak-20261112-rout762`), nuovo test `/opt/routerly/ops/test_deploy.py`.
- `KILL_ORPHANS`: dopo `systemctl stop`, TERM poi KILL a ogni `node` con cwd `*/packages/service/dist` (copre `node index.js` a mano). Usato in `deploy()` e `box_clean()`.
- `deploy()`: `rm -f .deployed-sha` prima dello stop; `.deployed-sha` scritto solo dopo health ok e controllo pid/cgroup (AC2). Il controllo pid in ascolto su :3000 era gia' presente.
- AC3 README: non serve (comportamento interno di `rtr uat deploy`, non documentato nel README). AC4: nessuna immagine Docker toccata, non necessaria.
- Dashboard/CLI: not_impacted (script operativo fuori prodotto).

## Resta (fase test)
- AC1 su uat-box: avviare `node index.js` a mano con cwd `/root/.routerly/app/packages/service/dist`, `rtr uat deploy` di un commit diverso, poi `ss -ltnp 'sport = :3000'`: pid = MainPID dell'unita'.
- AC2: deploy con health forzato a fallire, poi `cat /root/.routerly/app/.deployed-sha` (assente).

## Come provare
- `cd /opt/routerly/ops && python3 test_deploy.py && python3 test_workers.py` (verdi)
