#!/bin/sh
# Поднимает время ожидания при обрыве связи с машиной до 10 минут во всех установленных версиях bb.
# bb обновляется сам: кладёт новую версию в $BB_HOME/app-versions/<версия> и запускает её
# без рестарта юнита. Фиксированный путь в ExecStartPre из-за этого быстро устаревает,
# поэтому патчим всё, что лежит на диске. Запуск — ExecStartPre юнита bb (с «-», чтобы
# отказ патча не мешал старту).
set -u
BB_HOME=${BB_HOME:-/root/.bb}
BB_RUNTIME=${BB_RUNTIME:-/root/.local/share/bb-runtime}
STATE_DIR=${BB_GRACE_STATE_DIR:-/var/lib/bb-grace}
PATCH="$(dirname "$0")/bb_reconnect_patch.py"
BUNDLE=node_modules/bb-app/server/dist/start-server.js

rc=0
found=0
for f in "$BB_RUNTIME/$BUNDLE" "$BB_HOME"/app-versions/*/"$BUNDLE"; do
  [ -f "$f" ] || continue
  found=1
  case "$f" in
    "$BB_HOME"/app-versions/*)
      v=${f#"$BB_HOME"/app-versions/}
      v=${v%%/*}
      ;;
    *) v=runtime ;;
  esac
  python3 "$PATCH" --source "$f" --state-dir "$STATE_DIR/$v" || rc=1
done
if [ "$found" = 0 ]; then
  echo "bb-grace-patch-all: no bb bundles under $BB_RUNTIME or $BB_HOME/app-versions" >&2
  rc=1
fi
exit $rc
