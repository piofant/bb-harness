# Сервер bb на VPS

Сервер bb у меня живёт на VPS одним systemd-юнитом. Рядом с ним четыре страховки: рестарт и патч времени ожидания при обрыве, защита от OOM-killer, сторож в Telegram и ночная копия. Сверху — три автоматизации bb (сторож автоматизаций и плагинов, уборка забытых worktree, автообновление агентских CLI) и запасной сервер с ночной копией и внешним сторожем. Как к серверу ходят Мак, телефон и агенты — в [docs/network.md](../docs/network.md).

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
sudo install -m 644 server/bb-export-timeout.cjs /usr/local/lib/bb-server/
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

Если выгрузка в облако упала из-за места (`storageQuotaExceeded` в журнале rclone), сторож так и пишет: «в облаке кончилось место».

Свой локальный [Telegram Bot API](https://github.com/tdlib/telegram-bot-api) (файлы до 2 ГБ): после `logOut` бот живёт на локальном сервере, поэтому сторож шлёт туда же, куда ходит бот. Адрес задай в `TELEGRAM_API` или в файле `TELEGRAM_API_FILE`, если его переключает твой скрипт (файл должен принадлежать root, писать в него другим нельзя: туда уйдёт токен). Если локальный сервер не отвечает две проверки подряд, сторож пишет об этом. Но если он лежит, само сообщение тоже не дойдёт. `TELEGRAM_CLOUD_FALLBACK=1` в таком случае шлёт тревогу через облако. Цена: первые 10 минут после `logOut` облако бота не примет, а потом запрос туда снова заведёт бота в облаке, и локальный сервер перестанет гарантированно получать обновления — после починки сделай `logOut` ещё раз. Надёжнее отдельный бот для тревог, который всегда работает через облако.

`/etc/bb/watchdog.env`:

```sh
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
# BB_UNIT=bb
# BB_HEALTH_URL=http://127.0.0.1:38886/health
# пустой BB_BACKUP_DIR — не проверять копии
# BB_BACKUP_DIR=/root/bb-backups
# локальный Bot API: адрес или файл с адресом; BOTAPI_UNIT — его служба
# TELEGRAM_API=http://127.0.0.1:8081
# TELEGRAM_API_FILE=/etc/bb/bot_api_url
# BOTAPI_UNIT=telegram-bot-api
# TELEGRAM_CLOUD_FALLBACK=1
```

Проверить без отправки: `DRY_RUN=1 python3 bb-watchdog.py`.

### Ночная копия — `bb-backup.timer`

[bb-backup.sh](bb-backup.sh) в 01:00 UTC делает `bb server export` (сначала во временную папку, чтобы оборванный архив не сошёл за свежую копию), хранит две последние копии локально и, если задан remote, три в облаке через rclone. Архив содержит секреты сервера: каталог 0700, файлы 0600, а в облако только через `rclone crypt`. Старые копии в облаке удаляются мимо корзины: корзина общего диска Google хранит их 30 дней и съедает место.

После выгрузки скрипт сверяет копию в облаке с локальной: для remote типа crypt — `rclone cryptcheck`, для остальных — `rclone check` (нужен rclone с флагом `--match`). Только после сверки в журнале появляется `upload ok`, а локально остаётся одна копия (`BB_BACKUP_KEEP_LOCAL_UPLOADED`). Если сверка не прошла, остаются две, и сторож предупредит.

**Грабля.** Когда база bb вырастает до нескольких ГБ, сервер собирает архив дольше 5 минут. Но bb CLI ждёт заголовков ответа через `fetch` из Node, а там предел 300 секунд. Выгрузка падала каждую ночь с `fetch failed: Headers Timeout Error`, хотя сервер был исправен. [bb-export-timeout.cjs](bb-export-timeout.cjs) подгружается только в `bb server export` и поднимает предел до 30 минут (`BB_EXPORT_HEADERS_TIMEOUT_MS`) лишь для запроса выгрузки. Скрипт берёт его из своей папки. Пустой `BB_EXPORT_PRELOAD=` отключает подгрузку.

`/etc/bb/backup.env`:

```sh
BB_CLI=/root/.local/share/bb-runtime/node_modules/bb-app/host-daemon/dist/bb
BB_BACKUP_REMOTE=                  # по умолчанию копия остаётся на VPS
# Для облака укажи заранее настроенный remote типа crypt, например bbcrypt:
# RCLONE_CONFIG=/root/.config/rclone/rclone.conf
```

Восстановление: `bb server import <архив>` на новой машине, подробнее — `bb server import --help`.

## Автоматизации bb — [automations/](automations)

Три скрипта запускает сам bb (плагин `automations`), отдельные таймеры не нужны. Положи папку на сервер, например в `/usr/local/lib/bb-server/automations`. Id проекта возьми из `bb project list --include-personal --json`. Каждый скрипт поддерживает `--dry-run`.

### Сторож автоматизаций и плагинов — `bb_watch.py`

Раз в час отправляет пуш на телефон через `push-notifications`, если:
- последний запуск автоматизации упал или она не запустилась вовремя (один пуш на запуск);
- включённый плагин не в статусе `running`;
- bb обновился. Тогда сторож прогоняет `npm test` твоих плагинов из `BB_WATCH_PLUGINS_DIR` (по умолчанию `~/bb-plugins`) и присылает итог «bb 0.50 → 0.51: тесты 7/8 ок», даже если всё зелёное.

Когда сообщать нечего, сторож молчит. Если пуш не ушёл, следующий запуск повторит его. Вывод тестов и ошибок маскируется от похожего на токены. Журнал — `~/.local/state/bb-watch/log.jsonl`. Падение самого сервера сюда не входит, это работа `bb-watchdog`.

```sh
bb automation create --project <id> --name 'Сторож: автоматизации и плагины' \
  --cron '17 * * * *' --timezone UTC --interpreter bash --timeout 600000 \
  --working-directory automation-storage --script 'python3 /usr/local/lib/bb-server/automations/bb_watch.py'
```

Ручная проверка тестов без обновления: `python3 bb_watch.py --dry-run --test-plugins`.

### Уборка забытых worktree — `worktree_gc.py`

Агенты заводят git worktree под задачи и не всегда их убирают. Раз в неделю скрипт удаляет копию, только если выполнено всё сразу:
- в ней нет правок, неотслеживаемых и игнорируемых файлов (`.env`, локальные данные); пересобираемое — `node_modules`, `.venv`, `__pycache__`, `dist`, `build` — не мешает;
- её HEAD влит в `--base` (по умолчанию `origin/main`);
- путь не занят живым окружением bb;
- копию не трогали сутки (`WORKTREE_GC_MIN_IDLE_HOURS`).

Ветки скрипт не трогает, копию можно вернуть через `git worktree add <путь> <ветка>`. Если список окружений bb не удалось получить, скрипт ничего не удаляет.

```sh
bb automation create --project <id> --name 'Уборка рабочих копий' \
  --cron '0 7 * * 0' --timezone UTC --interpreter bash --timeout 600000 \
  --working-directory automation-storage --script 'python3 /usr/local/lib/bb-server/automations/worktree_gc.py ~/src/my-repo'
```

### Автообновление агентских CLI — `cli_autoupdate.py`

Раз в час скрипт обновляет на всех подключённых машинах только уже установленные CLI: Codex, Claude Code и другие. Штатный `bb updates apply` заодно ставит то, чего не было, а этот скрипт так не делает. Днём обновление идёт, только если в bb нет работающих тредов: скрипт проверяет дважды с паузой 2 минуты. Ночью (`CLI_AUTOUPDATE_NIGHT_HOURS`, по умолчанию 3–5 по часам сервера или `CLI_AUTOUPDATE_TZ`) — в любом случае: идущие процессы доработают на старой версии. Машина офлайн — догонит в следующий час. Когда обновлять нечего, скрипт молчит.

```sh
bb automation create --project <id> --name 'Автообновление агентских CLI' \
  --cron '40 * * * *' --timezone UTC --interpreter bash --timeout 900000 \
  --working-directory automation-storage --script 'python3 /usr/local/lib/bb-server/automations/cli_autoupdate.py'
```

15 минут — потолок автоматизации bb. Если машин много и обновления не успевают, оставшиеся CLI обновятся в следующий час.

## Запасной сервер — [standby/](standby)

Второй VPS у другого провайдера. Раз в сутки на него приезжает копия основного. Если основной умер, запасной за ~10 минут поднимает bb с тредами, историей агентов и плагинами.

- [standby-sync.sh](standby/standby-sync.sh) на основном копирует `STANDBY_SOURCES` (по умолчанию домашнюю папку и `/etc`) через rsync по SSH в `/srv/mirror` на запасном. Живые базы SQLite, в том числе `bb.db`, едут согласованными снимками ([sqlite_snap.py](standby/sqlite_snap.py), SQLite backup API + `quick_check`), а не файлами на ходу. Истории Claude и Codex переносятся за последние 14 дней, из ночных копий bb — только последняя. Что не копировать, задаёт [rsync-filter.txt](standby/rsync-filter.txt). Пока идёт копирование, на запасном лежит `SYNC_IN_PROGRESS`, после него — `LAST_SYNC`. Если копирование упало или оборвалось, приходит сообщение в Telegram тем же ботом, что у `bb-watchdog`.
- [main_watch.py](standby/main_watch.py) на запасном раз в 2 минуты проверяет основной снаружи: `bb-watchdog` живёт на основном и падает вместе с ним. Если ни один адрес не отвечает три проверки подряд, приходит сообщение с подсказкой, как переключиться. Потом — напоминание раз в 6 часов, а когда основной вернётся — «снова отвечает». Если копия старше 36 часов, сторож предупредит раз в сутки.
- [standby-activate.sh](standby/standby-activate.sh) на запасном. Без флагов скрипт только проверяет копию и печатает план. С `--yes` он раскладывает копию жёсткими ссылками, а `bb.db` копирует целиком. Домашняя папка заменяется копией (кроме `.ssh`: туда добавляются ключи), остальные папки из `STANDBY_RESTORE` дополняются поверх. Системные каталоги и их подкаталоги (`/etc`, `/usr`, `/var`…), а также части домашней папки скрипт раскладывать отказывается: у запасного свои `hostname`, `fstab` и ключи SSH. Потом скрипт ставит юнит bb из копии `/etc`, запускает его и ждёт `/health`.

Скрипт остановится до любых изменений, если:
- копия и папки для раскладки на разных дисках (жёсткие ссылки невозможны);
- в копии каталог там, где на запасном файл, или наоборот;
- основной по адресу `STANDBY_MAIN_ADDR` ещё отвечает по SSH или адрес не задан — снимается флагом `--main-alive`, когда ты точно остановил bb на основном. Два сервера bb с одной личностью и два бота с одним токеном мешают друг другу;
- копирование не закончилось — снимается флагом `--partial`.

Подготовка запасного: та же ОС, `rsync` и `python3`, вход по ключу, `install -d -m 700 /srv/mirror`. Основной ходит на запасной по SSH-ключу. Пока основной жив, запасной можно подключить к bb обычной машиной: при активации его служба машины (`bb-host-daemon-*`) выключается, потому что сервером bb становится он сам. Файлы других пользователей сохраняют числовые uid/gid основного, поэтому таких пользователей заведи на запасном заранее с теми же id.

На основном:

```sh
sudo install -d /usr/local/lib/bb-server/standby
sudo install -m 755 server/standby/standby-sync.sh server/standby/sqlite_snap.py /usr/local/lib/bb-server/standby/
sudo install -m 644 server/standby/rsync-filter.txt /usr/local/lib/bb-server/standby/
sudo cp server/standby/systemd/standby-sync.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo /usr/local/lib/bb-server/standby/standby-sync.sh --dry-run   # план без изменений, журнал — ~/.local/state/standby-sync/sync.log
sudo systemctl enable --now standby-sync.timer
```

`/etc/bb/standby.env`:

```sh
STANDBY_HOST=root@standby          # имя из ~/.ssh/config или адрес в Tailscale
STANDBY_SSH_KEY=/root/.ssh/standby_key
# STANDBY_MIRROR=/srv/mirror
# STANDBY_SOURCES="/root /etc"
# STANDBY_WAIT_UNIT=my-vm-backup.service   # дождаться конца другой тяжёлой копии
# STANDBY_HIST_DAYS=14
```

На запасном:

```sh
sudo install -d /usr/local/lib/bb-server/standby
sudo install -m 755 server/standby/main_watch.py server/standby/standby-activate.sh /usr/local/lib/bb-server/standby/
sudo cp server/standby/systemd/main-watch.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo python3 /usr/local/lib/bb-server/standby/main_watch.py --test-alert
sudo systemctl enable --now main-watch.timer
```

`/etc/bb/standby.env` на запасном:

```sh
STANDBY_MAIN_ADDR=203.0.113.10     # публичный адрес основного: если он ещё отвечает по SSH, активация остановится
# STANDBY_RESTORE="/root /opt/myapp"  # что разложить из копии; по умолчанию — домашняя папка
# STANDBY_MIRROR=/srv/mirror
# BB_UNIT=bb
```

`/etc/bb/main-watch.env` (0600):

```sh
MAIN_WATCH_HOSTS="203.0.113.10:22:публичный адрес,main:22:Tailscale"
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
# MAIN_WATCH_SWITCH_HINT="ssh standby, затем standby-activate.sh"
```

Переключение: выключи основной в панели провайдера, затем на запасном запусти `standby-activate.sh`, прочитай план и запусти `standby-activate.sh --yes`. После этого проверь bb с телефона и включи свои боты и таймеры. Пока на запасном лежит `ACTIVATED`, `standby-sync.sh` поверх не копирует. Выключи на вернувшемся основном `standby-sync.timer`.

## Рестарт без потерь

Рестарт юнита убивает все процессы в нём (`KillMode=control-group`), то есть обрывает каждый идущий ход агента. Поэтому рестарт только вручную и только когда никто не работает. Сначала проверь активные треды, очереди и терминалы: неизвестное состояние считать занятым. Сменился только маршрут сети — рестартуй демон машины, а не весь сервер. Статус `active` сразу после старта ещё ничего не доказывает: проверь `/health` и живой ход в треде.

## Что включено в самом bb

- Провайдеры: `claude-code`, `codex`, `acp-antigravity` (плагин [antigravity-acp](../plugins/antigravity-acp)). По умолчанию Claude Code использует обычный вход пользователя сервиса. Если для systemd нужен отдельный OAuth-токен, его подключает `60-claude-auth.conf`: `CLAUDE_CODE_OAUTH_TOKEN` из `claude setup-token` в `/etc/bb/claude.env`.
- Встроенные плагины, на которые опирается работа: `provider-retry` и `concurrency-limit` (повторы и лимит параллельных ходов), `automations` (ночные задачи), `connect` (`bb connect expose`, `<handle>.getbb.app`), `push-notifications`, `secrets`, `tasks`, `side-chat`, `scheduled-send`, `provider-usage`.
- Свои плагины — из [plugins/](../plugins). Из сторонних — `host-monitor`: `bb plugin install git:https://github.com/MateoCerquetella/bb-plugins.git --subdirectory host-monitor`.
- Автоматизации bb: ночной коммит результатов рабочей папки, ежедневный перенос постоянных тредов в разделы ([areas/](../areas)), а также сторож, уборка worktree и автообновление CLI из [automations/](automations).

## Тесты

```sh
python3 -m pytest server/tests -q
```

Всё идёт во временных папках: bb, rclone, Telegram и SSH подменены заглушками, живые процессы не трогаются. Тест подгрузки для выгрузки использует Node из bb-runtime и пропускается, если его нет.
