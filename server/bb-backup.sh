#!/usr/bin/env bash
# Ночная копия сервера bb: `bb server export` в $BB_BACKUP_DIR (хранить 2 последние) и,
# если задан BB_BACKUP_REMOTE, копия в облако через rclone (хранить 3 последние).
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
KEEP_REMOTE=${BB_BACKUP_KEEP_REMOTE:-3}
RCLONE=(rclone)
[ -n "${RCLONE_CONFIG:-}" ] && RCLONE+=(--config "$RCLONE_CONFIG")
LOG=$DIR/backup.log
PARTIAL=$DIR/.partial # недописанный архив не должен выглядеть свежей копией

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
if "$BB" server export --out "$tmp" --json > "$tmp.json" 2>&1 && [ -s "$tmp" ]; then
  if ! { mv "$tmp.json" "$out.json" && mv "$tmp" "$out"; }; then
    echo "$(date -Is) FAIL cannot move $name out of $PARTIAL" >> "$LOG"
    rm -rf "$PARTIAL" "$out" "$out.json"
    exit 1
  fi
  echo "$(date -Is) ok $name $(stat -c %s "$out") bytes" >> "$LOG"
  ls -1t "$DIR"/bb-*.tgz | tail -n +$((KEEP_LOCAL + 1)) | while read -r old; do rm -f "$old" "$old.json"; done
else
  echo "$(date -Is) FAIL $(tail -c 300 "$tmp.json" 2> /dev/null | tr '\n' ' ')" >> "$LOG"
  rm -rf "$PARTIAL"
  exit 1
fi
rm -rf "$PARTIAL"

[ -n "$REMOTE" ] || exit 0
if "${RCLONE[@]}" copy "$out" "$REMOTE" --drive-chunk-size 64M 2>> "$LOG"; then
  echo "$(date -Is) upload ok $name" >> "$LOG"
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
