// Подгружается только для `bb server export` (bb-backup.sh, через NODE_OPTIONS=--require=…).
// bb CLI ждёт ответа сервера через fetch из Node, а у него ожидание заголовков ответа — 300 с.
// Сервер начинает отдавать архив, только когда соберёт его, и на базе в несколько ГБ это дольше:
// выгрузка падает с «fetch failed: Headers Timeout Error», хотя сервер исправен.
// Здесь ожидание поднимается только для запросов к /server/export; остальные запросы CLI не меняются.
'use strict'

const timeoutMs = Number(process.env.BB_EXPORT_HEADERS_TIMEOUT_MS) || 30 * 60 * 1000

// Глобальный диспетчер undici создаётся при первом fetch: data:-адрес создаёт его без сети.
fetch('data:,').catch(() => {})
const dispatcher = globalThis[Symbol.for('undici.globalDispatcher.1')]
if (dispatcher && typeof dispatcher.dispatch === 'function') {
  const dispatch = dispatcher.dispatch.bind(dispatcher)
  dispatcher.dispatch = (options, handler) => {
    if (String(options.path || '').split('?')[0].endsWith('/server/export')) {
      options = { ...options, headersTimeout: timeoutMs }
    }
    return dispatch(options, handler)
  }
} else {
  // Другая версия Node: работаем со стандартным ожиданием, но сообщаем об этом в журнал копии.
  process.stderr.write('bb-export-timeout: undici dispatcher not found, default headers timeout stays\n')
}
