import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

const maxUpload = 256 * 1024;
const pageSize = 50;
const submissionStatuses = {
  promo_queued: 'Код выдан',
  already_issued: 'Код уже был выдан',
  sold_out: 'Коды закончились',
  conflict: 'Предложение связано с другим адресом',
  expired: 'Предложение истекло',
  code_expired: 'Код истёк',
};
const ttl = 10 * 60000;
const digest = value => createHash('sha256').update(value).digest();
const date = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short',
});
const day = 86400000;
const moscowOffset = 3 * 3600000;
const moscowDateTime = timestamp => new Date(timestamp + moscowOffset).toISOString().slice(0, -5) + '+03:00';
function parseMoscowDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const timestamp = Date.parse(`${value}T00:00:00+03:00`);
  return Number.isFinite(timestamp) && moscowDateTime(timestamp).slice(0, 10) === value ? timestamp : NaN;
}

function csvCell(value) {
  const safe = /^[=+\-@\t\r\n]/.test(value) ? "'" + value : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const table = (headers, rows, action) => `<div class="table-scroll"><table><thead><tr>${headers.map(text => `<th scope="col">${text}</th>`).join('')}${action ? '<th scope="col">Действие</th>' : ''}</tr></thead><tbody>${
  rows.map((row, index) => `<tr>${row.map(value => `<td>${escapeHtml(value)}</td>`).join('')}${action ? `<td>${action(row, index)}</td>` : ''}</tr>`).join('')
}</tbody></table></div>`;

function layout(title, content, active = '') {
  const nav = [
    ['inventory', '/promo/admin/', 'Реестр'],
    ['issued', '/promo/admin/issued', 'Выданные коды'],
    ['submissions', '/promo/admin/submissions', 'Заявки'],
  ];
  return `<link rel="stylesheet" href="/promo/admin/style.css">
    <header class="topbar"><div class="shell">
      <a class="brand" href="/promo/admin/">Сны Пушкина</a>
      <nav aria-label="Разделы админки">${nav.map(([id, url, label]) =>
        `<a href="${url}"${active === id ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>
    </div></header>
    <main class="shell"><h1>${title}</h1>${content}</main>`;
}

async function readForm(req, contentType, limit) {
  const size = Number(req.headers['content-length']);
  if (!Number.isInteger(size) || size < 1 || size > limit) return null;
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const type = req.headers['content-type'];
    if (body.length !== size || type?.split(';')[0].trim() !== contentType) return null;
    return await new Response(body, { headers: { 'Content-Type': type } }).formData();
  } catch {
    return null;
  }
}

export function createAdmin(config, origin, manifest, respond, clock,
  { listIssued, listSubmissions, revokeIssued, listInventory, findInventory, returnCode, setHistoryLabel }) {
  if (!config.PROMO_ADMIN_USER && !config.PROMO_ADMIN_PASSWORD_FILE) return null;
  const user = config.PROMO_ADMIN_USER;
  if (!user || !/^[a-z0-9._-]+$/i.test(user) || !config.PROMO_ADMIN_PASSWORD_FILE) {
    throw new Error('Set PROMO_ADMIN_USER and PROMO_ADMIN_PASSWORD_FILE to enable the admin');
  }
  const password = readFileSync(config.PROMO_ADMIN_PASSWORD_FILE, 'utf8').trim();
  if (password.length < 16) throw new Error('Admin password must contain at least 16 characters');
  const expected = digest(`${user}:${password}`);
  const previews = new Map();
  const stylesheet = readFileSync(new URL('./admin.css', import.meta.url));

  const dashboard = (notice = '') => {
    const stats = manifest.stats();
    const total = stats.reduce((sum, row) => sum + row.total, 0);
    const issued = stats.reduce((sum, row) => sum + row.issued, 0);
    return layout('Промокоды', `${notice}<dl class="stats">
      ${[['Загружено', total], ['Выдано', issued], ['Осталось в реестре', total - issued]]
        .map(([label, count]) => `<div><dt>${label}</dt><dd>${count}</dd></div>`).join('')}
      </dl><section class="panel"><h2>Партии</h2>${stats.length
        ? table(['Партия', 'Скидка', 'Загружено', 'Выдано', 'Остаток', 'Срок кассы, МСК'],
          stats.map(row => [row.batch, `${row.discount}%`, row.total, row.issued, row.total - row.issued, date.format(row.ends)]))
        : '<p>Загрузите CSV, чтобы добавить промокоды.</p>'}
      <a class="secondary" href="/promo/admin/inventory">Все промокоды</a></section>
      <section class="panel"><h2>Импорт CSV</h2>
        <form method="post" action="/promo/admin/preview" enctype="multipart/form-data">
          <label for="manifest">Файл реестра</label>
          <div class="actions"><input id="manifest" name="manifest" type="file" accept=".csv,text/csv" required>
          <button>Проверить файл</button></div>
        </form>
      </section>`, 'inventory');
  };
  const back = '<a class="secondary" href="/promo/admin/">К реестру</a>';
  const errorPage = (res, status, message) => respond(res, status, layout('Импорт CSV',
    `<section class="panel"><p role="alert">${escapeHtml(message)}</p>${back}</section>`, 'inventory'));

  const issuedPath = '/promo/admin/issued';
  const revokePath = issuedPath + '/revoke';
  const inventoryPath = '/promo/admin/inventory';
  const returnPath = inventoryPath + '/return';
  const inventoryLink = `<a class="secondary" href="${inventoryPath}">К списку промокодов</a>`;

  function inventoryPage(searchParams) {
    const requested = Number(searchParams.get('page'));
    const count = Math.max(1, Math.ceil(manifest.stats().reduce((sum, row) => sum + row.total, 0) / pageSize));
    const page = Number.isSafeInteger(requested) ? Math.min(count, Math.max(1, requested)) : 1;
    const now = clock();
    const entries = listInventory(pageSize, (page - 1) * pageSize);
    const dates = new Map(entries.map(row => [row.code, row]));
    return layout('Все промокоды', `<section class="panel">
      ${entries.length ? table(['Промокод', 'Партия', 'Скидка', 'Статус', 'Срок кассы, МСК'],
        entries.map(row => [row.code, row.batch, `${row.discount}%`, row.revoked_at !== null ? 'Отозван'
          : row.issued_at !== null ? 'Выдан' : row.ends <= now ? 'Истёк' : 'В реестре', date.format(row.ends)]),
        ([code]) => {
          const row = dates.get(code);
          return row.issued_at === null || row.ends <= now ? '—' :
            `<form method="post" action="${returnPath}">
              <input type="hidden" name="issuedAt" value="${row.issued_at}">
              <button class="secondary" name="code" value="${escapeHtml(code)}">Вернуть в работу</button>
            </form>`;
        }) : '<p>Загрузите CSV, чтобы добавить промокоды.</p>'}
      ${count > 1 ? `<div class="actions">
        ${page > 1 ? `<a class="secondary" href="?page=${page - 1}" rel="prev">Назад</a>` : ''}
        <span>Страница ${page} из ${count}</span>
        ${page < count ? `<a class="secondary" href="?page=${page + 1}" rel="next">Далее</a>` : ''}
      </div>` : ''}
    </section>`, 'inventory');
  }

  function issuedPage(search = '', requestedPage = 1) {
    const term = search.toLowerCase();
    const rows = listIssued().filter(row => !term || row.email?.toLowerCase().includes(term)
      || row.historyLabel?.toLowerCase().includes(term));
    const count = Math.max(1, Math.ceil(rows.length / pageSize));
    const page = Number.isSafeInteger(requestedPage) ? Math.min(count, Math.max(1, requestedPage)) : 1;
    const entries = rows.slice((page - 1) * pageSize, page * pageSize);
    const searchValue = escapeHtml(search);
    return layout('Выданные промокоды', `<section class="panel">
      <form class="actions export-form" method="post" action="${issuedPath}">
        <label>Поиск по email <input type="search" name="email" value="${searchValue}" maxlength="254"></label>
        <button>Найти</button>${search ? `<a class="secondary" href="${issuedPath}">Сбросить</a>` : ''}
      </form>
      ${entries.length
        ? table(['Промокод', 'Email получателя', 'Дата выдачи, МСК', 'Статус'],
          entries.map(row => [row.code, row.historyLabel ?? row.email ?? 'Адрес недоступен', date.format(row.issued_at),
            row.returned_at !== null ? 'Возвращён в реестр' : row.revoked_at !== null ? 'Отозван' : 'Выдан']),
          ([code, , , status], index) => status !== 'Выдан' ? '—' :
            `<form method="post" action="${revokePath}">
              <input type="hidden" name="issuedAt" value="${entries[index].issued_at}">
              <button type="submit" class="secondary" name="code" value="${escapeHtml(code)}">Отозвать</button>
            </form>`)
        : `<p>${search ? 'По этому запросу ничего не найдено.' : 'Промокоды ещё не выдавались.'}</p>`}
      ${count > 1 ? `<form class="actions" method="post" action="${issuedPath}" aria-label="Страницы выдач">
        <input type="hidden" name="email" value="${searchValue}">
        ${page > 1 ? `<button class="secondary" name="page" value="${page - 1}">Назад</button>` : ''}
        <span>Страница ${page} из ${count}</span>
        ${page < count ? `<button class="secondary" name="page" value="${page + 1}">Далее</button>` : ''}
      </form>` : ''}
    </section><section class="panel">
        <h2>Выгрузка CSV</h2>
        <form class="actions export-form" method="get" action="/promo/admin/issued.csv">
          <label>С даты <input type="date" name="from"></label>
          <label>По дату включительно <input type="date" name="to"></label>
          <button>Скачать CSV</button>
        </form>
        <p>Период по Москве. Если даты не указаны, выгружается весь период.</p>
    </section>`, 'issued');
  }

  return async (req, res, pathname) => {
    const credentials = /^Basic ([a-z0-9+/=]+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!credentials || !timingSafeEqual(digest(Buffer.from(credentials, 'base64')), expected)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Pushkin promo", charset="UTF-8"');
      return respond(res, 401, '<p>Войдите для управления партиями.</p>');
    }
    if (req.method === 'GET' && ['/promo/admin', '/promo/admin/'].includes(pathname)) {
      return respond(res, 200, dashboard());
    }
    if (req.method === 'GET' && pathname === '/promo/admin/style.css') {
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(stylesheet);
    }
    if (req.method === 'GET' && pathname === issuedPath) {
      return respond(res, 200, issuedPage());
    }
    if (req.method === 'GET' && pathname === inventoryPath) {
      return respond(res, 200, inventoryPage(new URL(req.url, origin).searchParams));
    }
    if (req.method === 'GET' && pathname === '/promo/admin/issued.csv') {
      const { searchParams } = new URL(req.url, origin);
      const from = searchParams.get('from') || '';
      const to = searchParams.get('to') || '';
      const start = from ? parseMoscowDate(from) : 0;
      const end = to ? parseMoscowDate(to) + day : Number.MAX_SAFE_INTEGER;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
        return respond(res, 400, layout('Выгрузка CSV', `<section class="panel">
          <p role="alert">Проверьте даты периода. Начальная дата должна быть раньше конечной или совпадать с ней.</p>
          <a class="secondary" href="/promo/admin/issued">К выданным кодам</a>
        </section>`, 'issued'));
      }
      const rows = listIssued(start, end).map(row =>
        [row.email || '', row.code, moscowDateTime(row.issued_at)].map(csvCell).join(','));
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="issued-promocodes.csv"',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end('\uFEFF' + ['email,code,issued_at_msk', ...rows].join('\r\n') + '\r\n');
    }
    if (req.method === 'GET' && pathname === '/promo/admin/submissions') {
      const requestedPage = Number(new URL(req.url, origin).searchParams.get('page'));
      const page = Number.isSafeInteger(requestedPage * pageSize) && Number.isInteger(requestedPage) && requestedPage > 0
        ? requestedPage : 1;
      const entries = listSubmissions(pageSize + 1, (page - 1) * pageSize);
      return respond(res, 200, layout('Заявки на промокод', `<section class="panel">
        ${entries.length
          ? table(['Email', 'Дата заявки, МСК', 'Статус'], entries.slice(0, pageSize)
            .map(row => [row.email, date.format(row.submittedAt), submissionStatuses[row.status] || 'Статус не сохранён']))
          : '<p>На этой странице нет сохранённых заявок.</p>'}
        ${page > 1 || entries.length > pageSize ? `<div class="actions">
          ${page > 1 ? `<a class="secondary" href="?page=${page - 1}" rel="prev">Назад</a>` : ''}
          <span>Страница ${page}</span>
          ${entries.length > pageSize ? `<a class="secondary" href="?page=${page + 1}" rel="next">Далее</a>` : ''}
        </div>` : ''}
      </section>`, 'submissions'));
    }
    if (req.method !== 'POST') return respond(res, 404, '<p>Страница не найдена.</p>');
    if (req.headers.origin !== origin) return respond(res, 403, '<p>Откройте форму на сайте.</p>');
    if (pathname === issuedPath + '/history-label') {
      const data = await readForm(req, 'application/x-www-form-urlencoded', 4096);
      const email = String(data?.get('email') ?? '').trim().toLowerCase();
      const label = String(data?.get('label') ?? '').trim();
      const dateValue = data?.get('issuedAt');
      const issuedAt = dateValue ? Number(dateValue) : null;
      if (!email || email.length > 254 || !data?.has('label') || label.length > 254
          || /[\u0000-\u001f\u007f]/.test(label)
          || (issuedAt !== null && (!Number.isSafeInteger(issuedAt) || issuedAt <= 0))) {
        return respond(res, 400, { status: 'invalid' });
      }
      const result = setHistoryLabel(email, label, issuedAt);
      return respond(res, { updated: 200, ambiguous: 409, not_found: 404 }[result.status], result);
    }
    if (pathname === issuedPath) {
      const data = await readForm(req, 'application/x-www-form-urlencoded', 4096);
      if (!data) return respond(res, 400, '<p>Не удалось прочитать параметры поиска.</p>');
      return respond(res, 200, issuedPage(String(data.get('email') ?? '').trim().slice(0, 254), Number(data.get('page') ?? 1)));
    }
    if (pathname === returnPath) {
      const data = await readForm(req, 'application/x-www-form-urlencoded', 1024);
      const code = data?.get('code') ?? '';
      const issuedAt = Number(data?.get('issuedAt'));
      if (!/^[a-z0-9_-]{1,128}$/i.test(code) || !Number.isSafeInteger(issuedAt) || issuedAt <= 0) {
        return respond(res, 400, '<p>Выберите выдачу для возврата.</p>');
      }
      const current = findInventory(code);
      if (!current || current.issued_at !== issuedAt) {
        return respond(res, 409, layout('Выдача изменилась', `<section class="panel">${inventoryLink}</section>`, 'inventory'));
      }
      if (data.get('confirm') === '1') {
        const status = returnCode(code, issuedAt);
        const message = {
          returned: 'Код возвращён в реестр и снова доступен для выдачи.',
          expired: 'Срок действия кода или кампании истёк.',
          sending: 'Письмо с кодом сейчас отправляется. Повторите операцию позже.',
          changed: 'Выдача изменилась. Откройте список заново.',
        }[status];
        return respond(res, status === 'returned' ? 200 : 409, layout('Возврат промокода',
          `<section class="panel"><p>${message}</p>${inventoryLink}</section>`, 'inventory'));
      }
      return respond(res, 200, layout('Вернуть промокод в работу?', `<section class="panel">
        <p><strong>${escapeHtml(code)}</strong></p>
        <p>Код снова попадёт в выдачу. Перед возвратом убедитесь в Intickets, что у кода осталось использование, и что получатель больше им не воспользуется.</p>
        <form class="actions" method="post" action="${returnPath}">
          <input type="hidden" name="code" value="${escapeHtml(code)}">
          <input type="hidden" name="issuedAt" value="${issuedAt}">
          <button name="confirm" value="1">Подтвердить возврат</button>${inventoryLink}
        </form>
      </section>`, 'inventory'));
    }
    if (pathname === revokePath) {
      const data = await readForm(req, 'application/x-www-form-urlencoded', 1024);
      const code = data?.get('code');
      if (!/^[a-z0-9_-]{1,128}$/i.test(code ?? '') || !code) return respond(res, 400, '<p>Укажите промокод.</p>');
      const issuedAt = Number(data.get('issuedAt'));
      const row = listIssued().find(entry => entry.code === code && entry.returned_at === null && entry.issued_at === issuedAt);
      if (!row) return respond(res, 404, '<p>Выдача не найдена.</p>');
      const returnLink = `<a class="secondary" href="${issuedPath}">К выданным кодам</a>`;
      if (row.revoked_at !== null || data.get('confirm') === '1') {
        if (row.revoked_at === null && !revokeIssued(code, issuedAt)) {
          return respond(res, 409, layout('Выдача изменилась', `<section class="panel">${returnLink}</section>`, 'issued'));
        }
        return respond(res, 200, layout('Промокод отозван',
          `<section class="panel"><p><strong>${escapeHtml(code)}</strong></p>
          <p>На этот email можно запросить новый промокод. Условия использования ранее выданного кода в Intickets сохраняются.</p>
          ${returnLink}</section>`, 'issued'));
      }
      return respond(res, 200, layout('Отозвать промокод?', `<section class="panel">
        <p><strong>${escapeHtml(code)}</strong>${row.email ? ` · ${escapeHtml(row.email)}` : ''}</p>
        <p>Отзыв касается только этого кода. Он останется в истории, а получатель сможет запросить новый промокод.</p>
        <form class="actions" method="post" action="${revokePath}">
          <input type="hidden" name="code" value="${escapeHtml(code)}">
          <input type="hidden" name="issuedAt" value="${issuedAt}">
          <button name="confirm" value="1">Подтвердить отзыв</button>${returnLink}
        </form>
      </section>`, 'issued'));
    }
    const now = clock();
    for (const [token, preview] of previews) if (preview.expires <= now) previews.delete(token);

    if (pathname === '/promo/admin/preview') {
      const data = await readForm(req, 'multipart/form-data', maxUpload + 4096);
      const file = data?.get('manifest');
      if (!(file instanceof File) || file.size < 1 || file.size > maxUpload) {
        return errorPage(res, 400, 'Выберите CSV размером до 256 КБ.');
      }
      let entries;
      try {
        entries = manifest.parse(await file.text());
        manifest.check(entries);
      } catch (error) {
        const message = error.userMessage || 'Не удалось прочитать CSV или проверить его формат.';
        return errorPage(res, 422, message);
      }
      if (previews.size >= 8) previews.delete(previews.keys().next().value);
      const token = randomBytes(32).toString('base64url');
      previews.set(token, { entries, expires: now + ttl });
      const batches = Map.groupBy(entries, entry => entry[1]);
      return respond(res, 200, layout('Проверка импорта', `<section class="panel">${
        table(['Партия', 'Скидка', 'Кодов', 'Действует с, МСК', 'Действует до, МСК', 'Лимит', 'Сеансы'],
          [...batches].map(([batch, [first, ...rest]]) => [
            batch, `${first[2]}%`, rest.length + 1, date.format(first[3]), date.format(first[4]), first[5], first[6] || 'Все сеансы',
          ]))
      }<form method="post" action="/promo/admin/import"><input type="hidden" name="token" value="${token}">
      <div class="actions"><button>Подтвердить импорт</button>${back}</div></form></section>`, 'inventory'));
    }
    if (pathname === '/promo/admin/import') {
      const data = await readForm(req, 'application/x-www-form-urlencoded', 1024);
      const token = data?.get('token');
      const preview = previews.get(token);
      if (!preview) return errorPage(res, 400, 'Проверка истекла. Загрузите файл снова.');
      previews.delete(token);
      try {
        const added = manifest.apply(preview.entries);
        return respond(res, 200, dashboard(`<p class="notice" role="status">Импорт завершён. Добавлено ${added} из ${preview.entries.length} кодов.</p>`));
      } catch (error) {
        return errorPage(res, 409, error.userMessage || 'Импорт не выполнен.');
      }
    }
    return respond(res, 404, '<p>Страница не найдена.</p>');
  };
}
