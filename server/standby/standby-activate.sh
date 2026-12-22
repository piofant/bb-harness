#!/usr/bin/env bash
# Включить запасной сервер вместо основного — когда основной умер. Запускать НА ЗАПАСНОМ от root:
#   standby-activate.sh          — только проверки и план
#   standby-activate.sh --yes    — включить
# Флаги-исключения (каждый снимает одну проверку):
#   --main-alive   основной отвечает по сети (или STANDBY_MAIN_ADDR не задан), но bb на нём точно остановлен
#   --partial      последнее копирование оборвалось (есть SYNC_IN_PROGRESS), а другой копии нет
# Раскладывает копию из $STANDBY_MIRROR по местам жёсткими ссылками (cp -al: мгновенно, без лишнего места;
# файлы общие с копией; копия и папки из STANDBY_RESTORE должны быть на одном диске). Домашняя папка
# заменяется копией (кроме .ssh), остальные папки из STANDBY_RESTORE дополняются поверх. Системные
# каталоги (/, /etc, /usr, /var…) раскладывать нельзя: у запасного свои hostname, fstab, ключи SSH.
# Базу bb копирует по-настоящему: если первый запуск bb не удастся, копия останется чистой.
# Затем ставит юнит bb из копии /etc, запускает его и ждёт /health.
# Остальные службы (боты, cron, туннели) — вручную, по своему списку.
# Копия идёт с --numeric-ids: файлы других пользователей сохраняют их uid/gid основного. Если такие есть,
# заведи этих пользователей здесь с теми же id до запуска.
set -euo pipefail
ENV_FILE=${STANDBY_ENV:-/etc/bb/standby.env}
[ -f "$ENV_FILE" ] && . "$ENV_FILE"
MIRROR=${STANDBY_MIRROR:-/srv/mirror}
MAIN_ADDR=${STANDBY_MAIN_ADDR:-}                   # адрес основного: если он отвечает по SSH — остановимся
read -r -a RESTORE_RAW <<< "${STANDBY_RESTORE:-$HOME}" # что разложить из копии; домашняя папка — без .ssh
HOME_REAL=$(realpath -m "$HOME")
RESTORE=()
for dir in "${RESTORE_RAW[@]}"; do
  real=$(realpath -m "$dir")
  case $dir in /*) ;; *) echo "STANDBY_RESTORE: нужен абсолютный путь, а не $dir" >&2; exit 2 ;; esac
  case $real in
    / | /srv | /opt | /home | /etc | /etc/* | /usr | /usr/* | /var | /var/* | /boot | /boot/* | /bin | /bin/* | \
      /sbin | /sbin/* | /lib | /lib/* | /lib64 | /lib64/* | /proc | /proc/* | /sys | /sys/* | /dev | /dev/* | /run | /run/*)
      echo "STANDBY_RESTORE: $real раскладывать нельзя — это системный каталог" >&2; exit 2 ;;
    "$(realpath -m "$MIRROR")" | "$(realpath -m "$MIRROR")"/*)
      echo "STANDBY_RESTORE: $real — это сама копия" >&2; exit 2 ;;
    "$HOME_REAL"/*)
      echo "STANDBY_RESTORE: $real — часть домашней папки; укажи саму $HOME_REAL (её .ssh только дополняется)" >&2; exit 2 ;;
  esac
  RESTORE+=("$real")
done
UNIT=${BB_UNIT:-bb}
HEALTH=${BB_HEALTH_URL:-http://127.0.0.1:38886/health}
BB_DB=${STANDBY_REQUIRED_DB:-$HOME/.bb/bb.db}
YES=0; MAIN_ALIVE_OK=0; PARTIAL_OK=0
for a in "$@"; do
  case $a in
    --yes) YES=1 ;;
    --main-alive) MAIN_ALIVE_OK=1 ;;
    --partial) PARTIAL_OK=1 ;;
    *) echo "неизвестный аргумент: $a (есть --yes, --main-alive, --partial)" >&2; exit 2 ;;
  esac
done

[[ -f $MIRROR/LAST_SYNC && -s $MIRROR$BB_DB ]] || { echo "В $MIRROR нет готовой копии (LAST_SYNC или ${BB_DB#/})" >&2; exit 1; }
echo "Копия от: $(cat "$MIRROR/LAST_SYNC") (время снимков баз). Всё, что было на основном позже, сюда не попало."
if [[ -e $MIRROR/SYNC_IN_PROGRESS ]]; then
  echo "ВНИМАНИЕ: последнее копирование не закончилось (есть $MIRROR/SYNC_IN_PROGRESS)."
  echo "Файлы могут быть частично новее LAST_SYNC, а базы SQLite — от прошлой удачной копии."
  ((PARTIAL_OK)) || { echo "Если основной не вернуть и другой копии нет, добавь --partial." >&2; exit 1; }
fi

# Два сервера bb с одной личностью и два бота с одним токеном мешают друг другу — основной должен быть выключен
if [[ -z $MAIN_ADDR ]]; then
  echo "ВНИМАНИЕ: STANDBY_MAIN_ADDR не задан — не могу проверить, что основной выключен."
  if ((YES && !MAIN_ALIVE_OK)); then
    echo "Задай STANDBY_MAIN_ADDR в $ENV_FILE или подтверди флагом --main-alive, что bb на основном остановлен." >&2
    exit 1
  fi
elif timeout 5 bash -c "</dev/tcp/$MAIN_ADDR/22" 2> /dev/null; then
  echo "ВНИМАНИЕ: основной сервер $MAIN_ADDR отвечает по SSH."
  if ((!MAIN_ALIVE_OK)); then
    echo "Сначала выключи его в панели провайдера. Если он жив, но сломан и bb на нём точно остановлен, добавь --main-alive." >&2
    exit 1
  fi
fi

cat << EOF
План:
 0. служба машины bb на запасном (bb-host-daemon-*) — выключить: здесь будет сам сервер
 1. ${RESTORE[*]} ← $MIRROR (домашняя папка — кроме .ssh: туда только ключи и config, authorized_keys дополняется)
 2. $BB_DB — настоящая копия, не ссылка
 3. юнит $UNIT (+ его .d) из копии /etc → systemctl enable --now $UNIT, ждём $HEALTH
EOF
# cp -al работает только в пределах одного диска: проверяем до первого удаления
mirror_dev=$(stat -c %d "$MIRROR")
for dir in "${RESTORE[@]}" "$(dirname "$BB_DB")"; do
  probe=$dir
  while [[ ! -e $probe ]]; do probe=$(dirname "$probe"); done
  if [[ $(stat -c %d "$probe") != "$mirror_dev" ]]; then
    echo "$dir и $MIRROR на разных дисках: жёсткие ссылки невозможны. Перенеси копию на тот же диск." >&2
    exit 1
  fi
done
# папки, которые дополняются поверх: «каталог в копии ↔ файл на месте» (и наоборот) cp не перезапишет,
# и раскладка оборвалась бы на середине — ищем такие места до изменений
conflicts=()
for dir in "${RESTORE[@]}"; do
  [[ $dir == "$HOME_REAL" || ! -d $MIRROR$dir ]] && continue
  while IFS= read -r -d '' rel; do
    s=$MIRROR$dir/$rel d=$dir/$rel
    if [[ -e $d || -L $d ]] && { [[ -d $s && ! -d $d ]] || [[ ! -d $s && -d $d && ! -L $d ]]; }; then
      conflicts+=("$d")
    fi
  done < <(cd "$MIRROR$dir" && find . -mindepth 1 -printf '%P\0')
done
if ((${#conflicts[@]})); then
  printf 'Каталог в копии на месте файла (или наоборот) — разбери руками до включения:\n' >&2
  printf '  %s\n' "${conflicts[@]:0:20}" >&2
  exit 1
fi
((YES)) || { echo "Это был только план. Включить: $0 --yes"; exit 0; }

# с этого момента копия — живые файлы: основной, если вернётся, не должен копировать поверх
date -Is > "$MIRROR/ACTIVATED"

echo "0. служба машины bb на запасном"
for u in $(systemctl list-unit-files --no-legend 'bb-host-daemon-*.service' | awk '{print $1}'); do
  systemctl disable --now "$u" && echo "  выключена $u" || echo "  не выключилась $u — выключи руками"
done

echo "1. файлы"
shopt -s dotglob nullglob
for dir in "${RESTORE[@]}"; do
  src=$MIRROR$dir
  [[ -d $src ]] || { echo "  нет в копии: $dir — пропуск"; continue; }
  if [[ $dir == "$HOME_REAL" ]]; then
    for e in "$src"/*; do
      name=$(basename "$e")
      [[ $name == .ssh ]] && continue
      rm -rf "${HOME:?}/$name"
      cp -al "$e" "$HOME/$name"
    done
    install -d -m 700 "$HOME/.ssh"
    for f in "$src"/.ssh/*; do
      name=$(basename "$f")
      [[ $name == authorized_keys ]] && continue
      cp -a "$f" "$HOME/.ssh/$name"
    done
    if [[ -f $src/.ssh/authorized_keys ]]; then
      touch "$HOME/.ssh/authorized_keys"
      while IFS= read -r line; do
        [[ -z $line ]] || grep -qxF -- "$line" "$HOME/.ssh/authorized_keys" || echo "$line" >> "$HOME/.ssh/authorized_keys"
      done < "$src/.ssh/authorized_keys"
      chmod 600 "$HOME/.ssh/authorized_keys"
    fi
    chmod --reference="$src" "$HOME"
  else
    mkdir -p "$dir"
    cp -al --remove-destination "$src/." "$dir/"
  fi
done
shopt -u dotglob nullglob

echo "2. база bb"
cp -p "$MIRROR$BB_DB" "$BB_DB.new"
mv -f "$BB_DB.new" "$BB_DB"
rm -f "$BB_DB-wal" "$BB_DB-shm"

echo "3. $UNIT"
cp -a "$MIRROR/etc/systemd/system/$UNIT.service" /etc/systemd/system/
if [[ -d $MIRROR/etc/systemd/system/$UNIT.service.d ]]; then
  rm -rf "/etc/systemd/system/$UNIT.service.d"
  cp -a "$MIRROR/etc/systemd/system/$UNIT.service.d" /etc/systemd/system/
fi
systemctl daemon-reload
systemctl enable --now "$UNIT.service"
for _ in $(seq 60); do
  if curl -fsS -m 5 "$HEALTH" > /dev/null 2>&1; then
    echo "bb отвечает: $HEALTH — OK"
    echo "Дальше: проверь bb с телефона (bb Connect / Tailscale), затем включи свои боты, cron и таймеры."
    exit 0
  fi
  sleep 2
done
echo "bb не ответил за 2 минуты. Смотри: journalctl -u $UNIT -n 100 --no-pager" >&2
exit 1
