# Сеть: Мак, сервер bb на VPS и агенты

Сервер bb работает на VPS и слушает только `127.0.0.1`. Своих устройств до него два пути: Tailscale и bb Connect (`<handle>.getbb.app`). Агенты Claude Code, Codex и Gemini запускаются на самой VPS тем же bb. Мак подключён к серверу как вторая машина, поэтому агент на VPS может выполнять команды на Маке.

Ниже `<vps-ts-ip>` — адрес VPS в tailnet (`100.x.y.z`), `<handle>` — твой адрес в bb Connect.

Если хочешь поручить настройку агенту, скопируй [готовую инструкцию для агента](claude-code-setup.md). Там же список того, что понадобится.

```mermaid
flowchart LR
  subgraph Mac
    app[bb desktop]
    macd[демон машины Мака]
    cc_mac[Claude Code / Chrome на Маке]
  end
  phone[телефон / чужое устройство]
  subgraph VPS
    ts[Tailscale Serve :38886]
    srv[сервер bb 127.0.0.1:38886]
    vpsd[демон машины VPS]
    agents[claude · codex app-server · Antigravity ACP]
    sshd[sshd :2222]
  end
  connect[(bb Connect<br/>handle.getbb.app)]
  api[(Anthropic / OpenAI / Google)]

  app -- tailnet, http --> ts --> srv
  phone -- https --> connect --> srv
  macd -- https --> connect
  srv --- vpsd --> agents --> api
  cc_mac -- SOCKS по SSH --> sshd --> api
```

## 1. С Мака на сервер bb

| Откуда | Путь | Адрес |
|---|---|---|
| bb desktop на Маке | Tailscale → Tailscale Serve → loopback | `http://<vps-ts-ip>:38886` |
| Браузер на любом устройстве в tailnet | то же | `http://<vps-ts-ip>:38886` |
| Телефон, чужое устройство, упал Tailscale | bb Connect, вход через аккаунт bb | `https://<handle>.getbb.app` |
| Терминал на VPS | SSH поверх tailnet | `ssh <vps-ts-ip> -p 2222` |

**Почему Tailscale, а не bb Connect.** Connect проводит трафик через Cloudflare: Мак → ближайший узел Cloudflare → туннель до VPS. Это лишний промежуточный узел и отдельный TLS на каждом соединении, а из РФ канал до Cloudflare к тому же рвётся. Tailscale соединяет Мак с VPS напрямую по WireGuard, без посредника. Замер с Мака, `/health` на новом соединении:

| Путь | Время ответа |
|---|---|
| Tailscale, `http://<vps-ts-ip>:38886` | 0,12–0,15 с |
| bb Connect, `https://<handle>.getbb.app` | 0,32–0,42 с |

Выигрыш есть, только пока соединение прямое. Проверь `tailscale status`: напротив VPS должно быть `direct <ip:port>`. Если там `relay "<город>"`, трафик идёт через ретранслятор Tailscale (DERP), и задержка приближается к Connect. Обычно это значит, что NAT или файрвол не пропускает UDP: на VPS открой `41641/udp`.

**Сервер на VPS.** Сервер и демон машины VPS запускаются одним systemd-юнитом:

```sh
bb-app --server-bind-host 127.0.0.1 --server-port 38886 --host-daemon-port 38887
```

Перед включением Tailscale Serve проверь правила доступа tailnet к порту 38886. В общей сети доступ может быть у других участников. Для устройств, которым разрешён доступ, настрой TCP-перенаправление:

```sh
tailscale serve --bg --tcp 38886 tcp://127.0.0.1:38886
tailscale serve status   # tcp://<vps-ts-ip>:38886 → tcp://127.0.0.1:38886
```

Почему так:
- Привязать сервер к Tailscale-адресу нельзя: bb принимает в `--server-bind-host` только `127.0.0.1` или `0.0.0.0`.
- `0.0.0.0` и `tailscale funnel` не включать: через API bb можно выполнять команды и читать файлы на машине.
- В этом примере клиент открывает `http` по IP через TCP-перенаправление. Для DNS-имени машины Tailscale также поддерживает [HTTPS](https://tailscale.com/kb/1153/enabling-https). Трафик всё равно шифрует WireGuard. Минус в том, что на http-странице Chromium прячет Clipboard API, и картинки из bb не копируются. Это чинит плагин [clickable-reads](../plugins/clickable-reads): он кладёт картинку в буфер обмена прямо на Маке.
- Имя `<vps>.<tailnet>.ts.net` работает только там, где включён MagicDNS. Надёжнее ходить по IP.

**bb desktop.** Адрес сервера задаётся в `~/Library/Application Support/bb/server-target.json`: `"target": "custom"`, `"customServerUrl": "http://<vps-ts-ip>:38886"`.

**SSH.** В этом примере sshd на VPS слушает порт 2222. На своей VPS используй действующий SSH-порт и имя пользователя. Порт 22 на Tailscale-адресе перехватывает Tailscale SSH, а в режиме check он каждые ~12 ч просит перелогиниться в браузере. Поэтому заходим обычным ключом на 2222. Блок для `~/.ssh/config`:

```
Host vps
  HostName <vps-ts-ip>
  Port 2222
  IdentityFile ~/.ssh/<ключ>
```

Трафик идёт по `tailscale0`, поэтому fail2ban на публичном интерфейсе его не видит и не банит Мак, у которого плавает внешний IP.

## 2. Мак как машина bb

Чтобы агенты могли работать с файлами и командами Мака, Мак подключается к серверу второй машиной: Settings → Machines → команда подключения в терминале Мака. На Маке остаётся демон из LaunchAgent:

```sh
bb-app host-daemon --auto-update --host-daemon-port 38888 --server-url https://<handle>.getbb.app
```

- Демон ходит через bb Connect, а не через Tailscale. Так он не зависит от того, залогинен ли Tailscale на Маке. Цена — задержка Cloudflare на каждой команде агента на Маке (`mac '…'` занимает 3–5 с на шаг). Можно указать `--server-url http://<vps-ts-ip>:38886`: путь станет короче, но без Tailscale Мак-машина пропадёт.
- Проверка: в `bb machine list` обе машины в статусе `connected`; на Маке `http://127.0.0.1:38888/status` отдаёт `connected: true`.
- Туннель Connect иногда рвётся дольше 30 секунд. По умолчанию bb в таком случае обрывает ход агента («connection to host was lost»), поэтому на сервере стоит патч, который поднимает это время до 10 минут. Как он ставится и почему слетает после обновления bb — в [server/README.md](../server/README.md).
- Когда Мак спит, машина в офлайне. Команды на Мак тогда только ставить в очередь.

Что это даёт агенту на VPS:
- выполнить команду на Маке: `bb terminal create` на машине Мака, вывод читать через `bb terminal output`. Удобная обёртка — команда `mac '<команда>'` из скилла mac-bridge;
- забрать файл с Мака: `bb file read`;
- запустить тред прямо на Маке: `bb thread spawn --machine <mac> …`.

bb CLI работает только внутри bb-терминала треда. Вызов по голому SSH даёт 401 (нет контекста авторизации) или 410 `server_moved` (запрос ушёл на старый сервер).

## 3. С VPS к агентам: Claude Code, Codex, Gemini

Агентов запускает демон машины VPS, который работает в том же юните, что и сервер. На каждый провайдер он поднимает worker, а тот запускает CLI агента:

```
systemd → bb-app → host-daemon → bb-provider-bridge-worker
   ├─ claude --input-format stream-json --output-format stream-json …   (провайдер claude-code)
   ├─ codex app-server                                                    (провайдер codex)
   └─ Antigravity ACP server                                              (провайдер acp-antigravity, плагин antigravity-acp)
```

- Агент работает в папке проекта на VPS. MCP-серверы агента запускаются его дочерними процессами.
- Вход в Claude Code — подписка, при обычном входе используется авторизация пользователя сервиса. Если настроен отдельный токен, drop-in указывает на файл `/etc/bb/claude.env`. У Codex свой вход (`codex login`), у Antigravity — свой OAuth через ACP.
- Запросы к моделям идут с VPS напрямую: VPS стоит за пределами РФ.
- Если у Claude кончился лимит, слетел вход или упал провайдер, плагин [claude-codex-fallback](../plugins/claude-codex-fallback) продолжает работу в Codex, затем в Gemini.
- Список провайдеров — `bb provider list`, модели — `bb provider models <id>`.

**Показать человеку сервер агента.** Агент поднимает сервер на VPS и выполняет `bb connect expose <port>`. Команда возвращает публичную ссылку на getbb.app, по ней страница открывается и с телефона. Для своих устройств в tailnet хватит `tailscale serve --bg --tcp <port> tcp://127.0.0.1:<port>`.

**Telegram.** Плагин [telegram-projects](../plugins/telegram-projects) с VPS ходит в Bot API: темы по проектам, ответы тредам, файлы и голосовые.

## 4. Бонус: Claude на Маке ходит через VPS

Из РФ Claude Code и claude.ai на Маке выходят в интернет через VPS:

```sh
ssh -N -D 127.0.0.1:1080 -p 2222 -i ~/.ssh/<ключ> <user>@<vps-ts-ip>    # SOCKS до VPS
python3 -m pproxy -l http://127.0.0.1:8118 -r socks5://127.0.0.1:1080    # HTTP-прокси поверх SOCKS
```

- Claude Code и демон bb на Маке: `HTTPS_PROXY=http://127.0.0.1:8118`. Loopback обязательно в `NO_PROXY`, иначе локальные соединения (ACP и т. п.) уходят в прокси и падают.
- Chrome: PAC-файл, который отправляет на `127.0.0.1:8118` только домены Claude (`anthropic.com`, `claude.ai`, `claude.com` и их поддомены), остальное идёт `DIRECT`.
- Проверка: `https://claude.ai/cdn-cgi/trace` должен показать IP и страну VPS.

## Если не работает

| Симптом | Причина | Что делать |
|---|---|---|
| bb desktop висит на «Opening bb», в `desktop.log` `ERR_CONNECTION_TIMED_OUT` | Tailscale на Маке выключен или разлогинен | войти в Tailscale; пока — `https://<handle>.getbb.app` |
| Tailscale в `NoState`, ssh висит | включён корпоративный VPN, с Tailscale они не уживаются | выключить VPN, переподключить Wi-Fi, `tailscale up` с прежними флагами |
| `ssh` на порт 22 висит | возможен запрос повторного входа в Tailscale SSH | проверить запрос на вход и порт sshd на VPS; 2222 подходит, если sshd слушает этот порт |
| Ход обрывается: «connection to host was lost» | туннель лежал дольше grace | проверить grep-ом, что патч применился к текущей версии bb — [server/README.md](../server/README.md) |
| Мак-машина офлайн | Мак спит | разбудить или поставить команду в очередь |
| bb CLI по SSH: 401 или 410 | нет контекста bb-терминала | запускать bb CLI внутри треда |
