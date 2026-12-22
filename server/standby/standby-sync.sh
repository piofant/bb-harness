#!/usr/bin/env bash
# Ночная копия основного сервера bb на запасной: rsync по SSH в $STANDBY_MIRROR на запасном.
# Запуск — standby-sync.timer на основном (после ночной копии bb). Настройки — /etc/bb/standby.env.
# Что не копировать — rsync-filter.txt рядом (или STANDBY_FILTER).
#
# Живые базы SQLite (bb.db и базы плагинов, ботов, агентов) копируются согласованными снимками
# (sqlite_snap.py): основной проход их скрывает, второй кладёт снимки на их места. Пока идёт копирование,
# на запасном лежит SYNC_IN_PROGRESS; LAST_SYNC — время снимков (UTC). Если на запасном есть ACTIVATED
# (его уже включили вместо основного), копировать поверх нельзя — скрипт откажется.
# Истории агентов (Claude, Codex) из STANDBY_HISTORY_DIRS едут только за STANDBY_HIST_DAYS дней, из ночных
# копий bb — только последняя; остальное исключает фильтр. Сбой или обрыв — сообщение в Telegram
# (тот же бот, что у bb-watchdog). Ручной прогон без изменений: standby-sync.sh --dry-run
# Пути в STANDBY_SOURCES, STANDBY_HISTORY_DIRS и STANDBY_SSH_KEY — без пробелов.
set -uo pipefail
umask 077
DIR=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
ENV_FILE=${STANDBY_ENV:-/etc/bb/standby.env}
[ -f "$ENV_FILE" ] && . "$ENV_FILE"

HOST=${STANDBY_HOST:-}                       # например root@standby (имя из ~/.ssh/config или Tailscale)
MIRROR=${STANDBY_MIRROR:-/srv/mirror}        # папка копии на запасном
STATE=${STANDBY_STATE:-$HOME/.local/state/standby-sync}
FILTER=${STANDBY_FILTER:-$DIR/rsync-filter.txt}
read -r -a SOURCES <<< "${STANDBY_SOURCES:-$HOME /etc}"
read -r -a HISTORY_DIRS <<< "${STANDBY_HISTORY_DIRS:-$HOME/.claude/projects $HOME/.codex/sessions $HOME/.codex/archived_sessions}"
HIST_DAYS=${STANDBY_HIST_DAYS:-14}
BACKUP_DIR=${BB_BACKUP_DIR:-$HOME/bb-backups}
REQUIRED_DB=${STANDBY_REQUIRED_DB:-$HOME/.bb/bb.db}
MIN_FREE_GB=${STANDBY_MIN_FREE_GB:-10}
WAIT_UNIT=${STANDBY_WAIT_UNIT:-}             # служба, конец которой ждать (например, бэкап всей машины)
ALERT_ENV=${STANDBY_ALERT_ENV:-/etc/bb/watchdog.env}
if [ -n "${STANDBY_SSH:-}" ]; then
  SSH=$STANDBY_SSH
else
  SSH="ssh -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=30 -o ServerAliveCountMax=6"
  [ -n "${STANDBY_SSH_KEY:-}" ] && SSH="$SSH -i $STANDBY_SSH_KEY"
fi
LOG=$STATE/sync.log
SNAP=$STATE/snap            # снимки баз; папку $STATE исключает первое правило snap.keep
DRY=0; [[ "${1:-}" == "--dry-run" ]] && DRY=1

mkdir -p "$STATE"
log() { echo "$(date -Is) $*" >> "$LOG"; }
alert() {
  (( DRY )) && { echo "ALERT: $1"; return 0; }
  python3 - "$ALERT_ENV" "$1" <<'PY' || log "alert not sent"
import sys, urllib.parse, urllib.request
cfg = {}
try:
    for line in open(sys.argv[1]):
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            cfg[k.strip()] = v.strip().strip("'\"")
except OSError:
    sys.exit(1)
if not (cfg.get("TELEGRAM_BOT_TOKEN") and cfg.get("TELEGRAM_CHAT_ID")):
    sys.exit(1)
import os, re
api = cfg.get("TELEGRAM_API", "")
if cfg.get("TELEGRAM_API_FILE"):  # тот же переключатель адреса, что у bb-watchdog
    try:
        with open(cfg["TELEGRAM_API_FILE"]) as f:
            st = os.fstat(f.fileno())  # туда уйдёт токен: файл root или наш, чужим не записать
            if st.st_uid in (0, os.getuid()) and not st.st_mode & 0o022:
                api = f.read()
    except OSError:
        pass
api = api.strip().rstrip("/")
if not re.match(r"^https?://[\w.\-:\[\]]+(/[\w.\-/]*)?$", api):
    api = "https://api.telegram.org"
data = urllib.parse.urlencode({"chat_id": cfg["TELEGRAM_CHAT_ID"], "text": sys.argv[2]}).encode()
try:
    urllib.request.urlopen(f"{api}/bot{cfg['TELEGRAM_BOT_TOKEN']}/sendMessage", data, timeout=15).close()
except Exception:  # без текста ошибки: в адресе лежит токен
    sys.exit(1)
PY
}
FINISHED=0; ALERTED=0; LOCKED=0
fail() { log "FAIL $*"; ALERTED=1; alert "⚠️ Копия на запасной сервер не сделана: $*. Журнал: $LOG"; exit 1; }
on_exit() {
  local rc=$?
  (( LOCKED )) || return 0  # не наш запуск: снимки и журнал принадлежат тому, кто держит блокировку
  rm -rf "$SNAP" "$SNAP.list" "$SNAP.filter" "$SNAP.keep"
  if (( ! FINISHED && ! ALERTED )); then
    log "ABORTED rc=$rc"
    alert "⚠️ Копирование на запасной сервер оборвалось (код $rc): сервер перезагружали или кончилось время. Журнал: $LOG"
  fi
}
trap on_exit EXIT
trap 'exit 143' TERM INT HUP

[ -n "$HOST" ] || { echo "standby-sync: задай STANDBY_HOST в $ENV_FILE" >&2; exit 2; }
[[ $MIRROR =~ ^/[A-Za-z0-9._/-]+$ ]] || { echo "standby-sync: STANDBY_MIRROR — абсолютный путь без пробелов" >&2; exit 2; }
[ -f "$FILTER" ] || { echo "standby-sync: нет фильтра $FILTER" >&2; exit 2; }

exec 9> "$STATE/lock"
# второе копирование ждёт первое до 4 ч
flock -w 14400 9 || fail "4 часа ждал, пока закончится прошлое копирование (блокировка $STATE/lock)"
LOCKED=1
# прошлый запуск могли убить до on_exit (SIGKILL, питание): его снимки не должны попасть в новую копию
rm -rf "$SNAP" "$SNAP.list" "$SNAP.filter" "$SNAP.keep"
STATE_RULE="- $(realpath -m "$STATE" | sed -e 's/[][*?\\]/\\&/g')/"
if [ -n "$WAIT_UNIT" ]; then
  unit_running() {
    [[ $(systemctl show -p ActiveState --value "$WAIT_UNIT" 2> /dev/null) =~ ^(active|activating|deactivating|reloading)$ ]]
  }
  for _ in $(seq 240); do unit_running || break; sleep 60; done
  unit_running && fail "4 часа ждал конца $WAIT_UNIT"
fi
log "run start$( (( DRY )) && echo ' (dry-run)')"

probe=$($SSH "$HOST" "test -d $MIRROR && { test -e $MIRROR/ACTIVATED && echo activated || echo ready; }" 2>> "$LOG")
[[ $probe == activated ]] && fail "запасной сервер уже включён вместо основного ($MIRROR/ACTIVATED) — копировать поверх нельзя, выключи standby-sync.timer"
[[ $probe == ready ]] || fail "запасной сервер не отвечает по SSH или нет $MIRROR"

# 1. кандидаты в живые базы (с учётом фильтра): файлы -wal и *.db/*.sqlite*; какие из них правда живые
#    (SQLite и менялись за 48 ч) и хватит ли места — решает sqlite_snap.py; база bb — обязательно.
mkdir -p "$STATE/empty"
nice -n 10 ionice -c3 rsync -aRx --dry-run --out-format='%n' --filter="$STATE_RULE" --filter="merge $FILTER" \
  --filter='+ */' --filter='+ *-wal' --filter='+ *.db' --filter='+ *.sqlite' --filter='+ *.sqlite3' \
  --filter='+ *.db3' --filter='- *' "${SOURCES[@]}" "$STATE/empty/" 2>> "$LOG" |
  grep -E -- '(-wal|\.db|\.sqlite3?|\.db3)$' | sed -e 's|^/*|/|' > "$STATE/dbs.txt"
st=("${PIPESTATUS[@]}")
# неполный список = живые базы поедут файлами на ходу; rsync 24 — файлы исчезли по ходу, grep 1 — баз нет
(( (st[0] == 0 || st[0] == 24) && st[1] <= 1 && st[2] == 0 )) ||
  fail "не составился список баз для снимков (коды ${st[*]})"
snapped_at=$(date -Is)
required=()
[ -n "$REQUIRED_DB" ] && required=(--required "$REQUIRED_DB")
timeout 1800 python3 "$DIR/sqlite_snap.py" --out "$SNAP" "${required[@]}" < "$STATE/dbs.txt" >> "$LOG" 2>&1
case $? in
  0) ;;
  2) fail "на основном мало места для снимков баз (подробности в журнале)" ;;
  124) fail "снимки баз не уложились в 30 минут" ;;
  *) fail "не снялся снимок базы bb" ;;
esac

# 1b. что вернуть из исключённого фильтром: истории агентов за HIST_DAYS дней (с ними открытые треды
#     продолжаются с памятью) и последнюю ночную копию bb. Спецсимволы шаблонов rsync экранируем,
#     чтобы путь совпадал только сам с собой.
{
  # служебная папка самого копирования (снимки, журнал) на запасной не едет, где бы она ни лежала
  printf '%s\n' "$STATE_RULE"
  for d in "${HISTORY_DIRS[@]}"; do
    [ -d "$d" ] && find "$d" -type f -name '*.jsonl' -mtime -"$HIST_DAYS" -print 2> /dev/null
  done
  ls -t "$BACKUP_DIR"/bb-*.tgz 2> /dev/null | head -1
  true
} | sed -e '/^- /!{s/[][*?\\]/\\&/g;s/^/+ /;}' > "$SNAP.keep" || fail "не собрался список свежих историй"
log "keep rules: $(wc -l < "$SNAP.keep")"

# 2. отметка «копия в процессе»: если основной умрёт посреди копирования, при переключении будет видно
(( DRY )) || $SSH "$HOST" "touch $MIRROR/SYNC_IN_PROGRESS" 2>> "$LOG" || fail "не записалась отметка SYNC_IN_PROGRESS"

# 3. основной проход; изменения применяются в конце (--delay-updates, --delete-delay)
args=(-aHAXx --numeric-ids --relative --delete --delete-excluded --delete-delay --delay-updates
  --timeout=600 --stats --filter="merge $SNAP.filter" --filter="merge $SNAP.keep"
  --filter="merge $FILTER" -e "$SSH")
(( DRY )) && args+=(--dry-run)
nice -n 10 ionice -c3 rsync "${args[@]}" "${SOURCES[@]}" "$HOST:$MIRROR/" > "$STATE/rsync.out" 2>> "$LOG"
rc=$?
grep -E '^(Number of regular files transferred|Total file size|Total transferred file size|sent )' "$STATE/rsync.out" |
  sed 's/^/  /' >> "$LOG"
# 24 — файлы исчезли во время копирования (обычное дело для живого сервера)
(( rc == 0 || rc == 24 )) || fail "rsync завершился с кодом $rc"

# 4. снимки баз на их места; -I — сравнивать содержимое всегда (у снимка может совпасть размер и время)
args=(-aI --numeric-ids --no-implied-dirs --files-from="$SNAP.list" --timeout=600 -e "$SSH")
(( DRY )) && args+=(--dry-run)
nice -n 10 ionice -c3 rsync "${args[@]}" "$SNAP/" "$HOST:$MIRROR/" 2>> "$LOG" || fail "не доехали снимки баз (rsync код $?)"

if (( DRY )); then FINISHED=1; log "dry-run ok"; exit 0; fi
$SSH "$HOST" "echo '$snapped_at' > $MIRROR/LAST_SYNC && rm -f $MIRROR/SYNC_IN_PROGRESS" 2>> "$LOG" ||
  fail "не записалась отметка LAST_SYNC"
touch "$STATE/last-ok"
free_gb=$($SSH "$HOST" "df --output=avail -BG $MIRROR | tail -1 | tr -dc 0-9" 2>> "$LOG")
FINISHED=1
log "done ok (rsync rc=$rc), snapshots from $snapped_at, standby free ${free_gb:-?} GB"
if [[ -n "$free_gb" ]] && (( free_gb < MIN_FREE_GB )); then
  alert "⚠️ На запасном сервере осталось ${free_gb} ГБ — копия скоро перестанет влезать. Журнал: $LOG"
fi
exit 0
