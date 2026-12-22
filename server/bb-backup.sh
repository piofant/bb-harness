#!/usr/bin/env bash
# Ночная копия сервера bb: `bb server export` в $BB_BACKUP_DIR (хранить 2 последние) и,
# если задан BB_BACKUP_REMOTE, копия в облако через rclone (хранить 3 последние). Выгрузку в облако
# скрипт сверяет с локальным архивом; после удачной сверки локально остаётся BB_BACKUP_KEEP_LOCAL_UPLOADED
# копий (по умолчанию 1), при сбое выгрузки — BB_BACKUP_KEEP_LOCAL.
# Архив не зашифрован и содержит секреты сервера: каталог 0700, файлы 0600, а remote —
# только зашифрованный (rclone crypt). Настройки — в /etc/bb/backup.env.
# Запуск — bb-backup.timer. bb CLI нужен Node из bb-runtime: PATH задаёт bb-backup.service.
set -uo pipefail
umask 077
ENV_FILE=${BB_BACKUP_ENV:-/etc/bb/backup.env}
[ -f "$ENV_FILE" ] && . "$ENV_FILE"

DIR=${BB_BACKUP_DIR:-/root/bb-backups}
BB=${BB_CLI:-bb}
REMOTE=${BB_BACKUP_REMOTE:-} # например bbcrypt: или gdrive:bb-backups
case "$REMOTE" in "" | *: | */) ;; *) REMOTE="$REMOTE/" ;; esac
KEEP_LOCAL=${BB_BACKUP_KEEP_LOCAL:-2}
KEEP_LOCAL_UPLOADED=${BB_BACKUP_KEEP_LOCAL_UPLOADED:-1}
KEEP_REMOTE=${BB_BACKUP_KEEP_REMOTE:-3}
# Большой сервер собирает архив дольше 300 с, и bb CLI обрывает ожидание ответа (Headers Timeout Error).
# Предзагрузка поднимает ожидание только для запроса выгрузки. Пустое значение — без неё.
PRELOAD=${BB_EXPORT_PRELOAD-$(dirname "$(readlink -f "$0")")/bb-export-timeout.cjs}
for var in KEEP_LOCAL KEEP_LOCAL_UPLOADED KEEP_REMOTE; do
  [[ ${!var} =~ ^[1-9][0-9]*$ ]] || { echo "bb-backup: BB_BACKUP_$var должно быть целым числом ≥ 1, а не '${!var}'" >&2; exit 2; }
done
RCLONE=(rclone)
[ -n "${RCLONE_CONFIG:-}" ] && RCLONE+=(--config "$RCLONE_CONFIG")
LOG=$DIR/backup.log
PARTIAL=$DIR/.partial # недописанный архив не должен выглядеть свежей копией

prune_local() {
  ls -1t "$DIR"/bb-*.tgz | tail -n +$(($1 + 1)) | while read -r old; do rm -f "$old" "$old.json"; done
}

mkdir -p "$DIR" && chmod 700 "$DIR"
exec 9> "$DIR/.lock"
if ! flock -n 9; then
  echo "$(date -Is) SKIP another backup is running" >> "$LOG"
  exit 1
fi
rm -rf "$PARTIAL" && mkdir -p "$PARTIAL"
name="bb-$(date -u +%Y%m%d-%H%M%S).tgz"
out="$DIR/$name"
tmp="$PARTIAL/$name"
export_env=()
if [ -n "$PRELOAD" ]; then
  if [ -f "$PRELOAD" ]; then
    export_env=(env "NODE_OPTIONS=--require=$PRELOAD ${NODE_OPTIONS:-}")
  else
    echo "$(date -Is) WARN preload $PRELOAD not found: export waits for headers only 300 s" >> "$LOG"
  fi
fi
if "${export_env[@]}" "$BB" server export --out "$tmp" --json > "$tmp.json" 2>&1 && [ -s "$tmp" ]; then
  if ! { mv "$tmp.json" "$out.json" && mv "$tmp" "$out"; }; then
    echo "$(date -Is) FAIL cannot move $name out of $PARTIAL" >> "$LOG"
    rm -rf "$PARTIAL" "$out" "$out.json"
    exit 1
  fi
  echo "$(date -Is) ok $name $(stat -c %s "$out") bytes" >> "$LOG"
  prune_local "$KEEP_LOCAL"
else
  echo "$(date -Is) FAIL $(tail -c 300 "$tmp.json" 2> /dev/null | tr '\n' ' ')" >> "$LOG"
  rm -rf "$PARTIAL"
  exit 1
fi
rm -rf "$PARTIAL"

# Сверка выгрузки: для remote типа crypt — cryptcheck (сравнивает содержимое через шифр),
# для остальных — check. Успех — только если файл попал в список совпавших.
verify_upload() {
  local type cmd=check
  type=$("${RCLONE[@]}" listremotes --long 2> /dev/null | awk -v r="${REMOTE%%:*}:" '$1 == r { print $2 }')
  [ "$type" = crypt ] && cmd=cryptcheck
  [ -n "$type" ] || echo "$(date -Is) WARN remote type of ${REMOTE%%:*}: unknown, verifying with rclone check" >> "$LOG"
  "${RCLONE[@]}" "$cmd" "$DIR" "$REMOTE" --one-way --include "/$name" --match - 2>> "$LOG" | grep -Fx "$name" > /dev/null
}

[ -n "$REMOTE" ] || exit 0
if "${RCLONE[@]}" copy "$out" "$REMOTE" --drive-chunk-size 64M 2>> "$LOG" && verify_upload; then
  echo "$(date -Is) upload ok $name" >> "$LOG"
  # Копия в облаке сверена — локально хватит меньшего числа копий
  prune_local "$KEEP_LOCAL_UPLOADED"
  # Старые копии удалять мимо корзины: корзина общего диска Google хранит их 30 дней
  # и занимает место — однажды из-за этого перестала влезать копия всей машины.
  "${RCLONE[@]}" lsf "$REMOTE" --files-only 2> /dev/null | grep -E '^bb-.*\.tgz$' | sort -r |
    tail -n +$((KEEP_REMOTE + 1)) |
    while read -r old; do
      "${RCLONE[@]}" deletefile --drive-use-trash=false "$REMOTE$old" 2>> "$LOG" ||
        echo "$(date -Is) prune FAIL $old" >> "$LOG"
    done
else
  echo "$(date -Is) upload FAIL $name" >> "$LOG"
  exit 1
fi
exit 0 # сбой чистки облака виден в журнале строками prune FAIL и копию не отменяет
