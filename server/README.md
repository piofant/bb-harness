# Сервер bb на VPS

Сервер bb у меня живёт на VPS одним systemd-юнитом. Рядом с ним четыре страховки: рестарт и патч времени ожидания при обрыве, защита от OOM-killer, сторож в Telegram и ночная копия. Как к серверу ходят Мак, телефон и агенты — в [docs/network.md](../docs/network.md).

## Что где

| Что | Где |
|---|---|
| Node и bb-app, из которых стартует юнит | `/root/.local/share/bb-runtime` (`npm install bb-app node@22`) |
| Версии bb, которые bb ставит себе сам при обновлении | `~/.bb/app-versions/<версия>` |
| Данные сервера: треды, база, вложения, плагины, секреты | `~/.bb` |
| Юнит и drop-in | `/etc/systemd/system/bb.service`, `bb.service.d/` |
| Скрипты страховок | `/usr/local/lib/bb-server/` |
| Настройки и токены (0600, не в git) | `/etc/bb/*.env` |

Дерево процессов:

```
systemd → bb-app (из bb-runtime) → bb-app текущей версии
            ├─ сервер         127.0.0.1:38886
            └─ демон машины   127.0.0.1:38887 → worker провайдера → claude / codex app-server / ACP
```

## Установка

На новой Linux VPS с systemd понадобятся npm, curl и права sudo. Выполни команды из корня копии этого репозитория. Если bb уже запущен, сначала проверь его локальный адрес и используй действующую установку.

```sh
sudo install -d /root/.local/share/bb-runtime
sudo npm install --prefix /root/.local/share/bb-runtime bb-app node@22
sudo install -m 644 server/systemd/bb.service /etc/systemd/system/bb.service
sudo systemctl daemon-reload
sudo systemctl enable --now bb.service
curl --fail --retry 10 --retry-connrefused http://127.0.0.1:38886/health
```

Когда сервер ответит, подключи Мак по [сетевому гайду](../docs/network.md). Для работы с Claude выбери в bb провайдер `claude-code` на VPS и отправь пробный запрос.

### Дополнительно для обслуживаемого сервера

Для патча и таймеров установи вспомогательные файлы. Сторож требует настроенного Telegram, бэкап по умолчанию сохраняется на VPS.

```sh
sudo install -d /usr/local/lib/bb-server /etc/bb
sudo install -m 755 server/bb_reconnect_patch.py server/bb-grace-patch-all.sh server/bb-oom-guard server/bb-watchdog.py server/bb-backup.sh /usr/local/lib/bb-server/
sudo cp -r server/systemd/bb.service.d server/systemd/*.timer server/systemd/bb-*.service /etc/systemd/system/
sudo systemctl daemon-reload
```

После настройки нужной функции включи соответствующий таймер командой `sudo systemctl enable --now <имя>.timer`. Изменения drop-in для bb вступят в силу при следующем запуске сервиса.

## Страховки

### Рестарт и время ожидания при обрыве — `50-resilience.conf`

- `Restart=always` и `StartLimitIntervalSec=0`: bb поднимается после любого падения, без лимита попыток.
- Если связь с машиной пропала дольше 30 секунд, bb по умолчанию обрывает ход агента («connection to host was lost»). Туннели иногда лежат дольше. [bb_reconnect_patch.py](bb_reconnect_patch.py) перед стартом меняет `HOST_RECONNECT_GRACE_MS = LEASE_TIMEOUT_MS` на 10 минут. Скрипт сохраняет оригинал, пишет квитанцию в `status.json` и отказывается патчить незнакомый бандл. Юнит при этом всё равно стартует, отказ виден в журнале.
- **Грабля.** bb обновляется сам: ставит новую версию в `~/.bb/app-versions/` и запускает её без рестарта юнита. У меня патч был прописан на конкретные версии, и 0.50.1 девять дней работала со стандартными 30 секундами. Поэтому [bb-grace-patch-all.sh](bb-grace-patch-all.sh) патчит все версии, которые лежат на диске. После обновления проверь и перезапусти юнит, когда агенты свободны:

  ```sh
  grep -o 'HOST_RECONNECT_GRACE_MS = [^;]*' ~/.bb/app-versions/*/node_modules/bb-app/server/dist/start-server.js
  ```

- Имя константы меняется между версиями: в 0.44 это `DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS`, с 0.46 — `HOST_RECONNECT_GRACE_MS`. Перед обновлением проверь новую версию:

  ```sh
  npm pack bb-app@X && tar -xzOf bb-app-X.tgz package/server/dist/start-server.js | grep -c 'HOST_RECONNECT_GRACE_MS = LEASE_TIMEOUT_MS;'
  ```

  Должно быть `1`, иначе сначала доработай патч.

### Защита от OOM — `bb-oom-guard.timer`

Сервер bb — самый большой процесс на машине, и с обычным приоритетом OOM-killer убивает его сразу после Chrome, а с ним все треды. [bb-oom-guard](bb-oom-guard) раз в 5 минут ставит серверу `oom_score_adj = -500`. Таймер нужен потому, что после обновления у сервера новый PID. Агентские сессии остаются с обычным приоритетом и при нехватке памяти уходят первыми.

Грабля: новые версии bb (0.50.1 точно) запускают сервер с флагами между `node` и путём к скрипту, и старый шаблон `pgrep` молча перестал находить процесс. Шаблон в репозитории эти флаги пропускает. Проверка — должно быть `-500`:

```sh
pgrep -f 'bb-app/server/dist/index\.js' | xargs -I{} cat /proc/{}/oom_score_adj
```

### Сторож в Telegram — `bb-watchdog.timer`

[bb-watchdog.py](bb-watchdog.py) раз в 2 минуты дёргает `/health`. После двух неудач подряд (2–4 минуты, чтобы не шуметь на рестартах) пишет «bb не отвечает», после восстановления — сколько лежал. Если Telegram не принял сообщение, сторож повторит его на следующей проверке. Раз в сутки предупреждает, если копия старше 36 часов или не ушла в облако. Сторож работает отдельно от bb: когда bb лежит, плагин Telegram молчит вместе с ним.

`/etc/bb/watchdog.env`:

```sh
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
# BB_UNIT=bb
# BB_HEALTH_URL=http://127.0.0.1:38886/health
# пустой BB_BACKUP_DIR — не проверять копии
# BB_BACKUP_DIR=/root/bb-backups
```

Проверить без отправки: `DRY_RUN=1 python3 bb-watchdog.py`.

### Ночная копия — `bb-backup.timer`

[bb-backup.sh](bb-backup.sh) в 01:00 UTC делает `bb server export` (сначала во временную папку, чтобы оборванный архив не сошёл за свежую копию), хранит две последние копии локально и, если задан remote, три в облаке через rclone. Архив содержит секреты сервера: каталог 0700, файлы 0600, а в облако только через `rclone crypt`. Старые копии в облаке удаляются мимо корзины: корзина общего диска Google хранит их 30 дней и съедает место.

`/etc/bb/backup.env`:

```sh
BB_CLI=/root/.local/share/bb-runtime/node_modules/bb-app/host-daemon/dist/bb
BB_BACKUP_REMOTE=                  # по умолчанию копия остаётся на VPS
# Для облака укажи заранее настроенный remote типа crypt, например bbcrypt:
# RCLONE_CONFIG=/root/.config/rclone/rclone.conf
```

Восстановление: `bb server import <архив>` на новой машине, подробнее — `bb server import --help`.

## Рестарт без потерь

Рестарт юнита убивает все процессы в нём (`KillMode=control-group`), то есть обрывает каждый идущий ход агента. Поэтому рестарт только вручную и только когда никто не работает. Сначала проверь активные треды, очереди и терминалы: неизвестное состояние считать занятым. Сменился только маршрут сети — рестартуй демон машины, а не весь сервер. Статус `active` сразу после старта ещё ничего не доказывает: проверь `/health` и живой ход в треде.

## Что включено в самом bb

- Провайдеры: `claude-code`, `codex`, `acp-antigravity` (плагин [antigravity-acp](../plugins/antigravity-acp)). По умолчанию Claude Code использует обычный вход пользователя сервиса. Если для systemd нужен отдельный OAuth-токен, его подключает `60-claude-auth.conf`: `CLAUDE_CODE_OAUTH_TOKEN` из `claude setup-token` в `/etc/bb/claude.env`.
- Встроенные плагины, на которые опирается работа: `provider-retry` и `concurrency-limit` (повторы и лимит параллельных ходов), `automations` (ночные задачи), `connect` (`bb connect expose`, `<handle>.getbb.app`), `push-notifications`, `secrets`, `tasks`, `side-chat`, `scheduled-send`, `provider-usage`.
- Свои плагины — из [plugins/](../plugins). Из сторонних — `host-monitor`: `bb plugin install git:https://github.com/MateoCerquetella/bb-plugins.git --subdirectory host-monitor`.
- Автоматизации bb: ночной коммит результатов рабочей папки, еженедельная уборка забытых git worktree, ежедневный перенос постоянных тредов в разделы ([areas/](../areas)).
