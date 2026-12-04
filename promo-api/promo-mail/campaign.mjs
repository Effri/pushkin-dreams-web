import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parse } from 'csv-parse/sync';
import { createAdmin } from './admin.mjs';
import { campaignPrivacy } from './privacy.mjs';

const hour = 3600000;
const offerDuration = 6 * hour;
const discount = 10;
const batch = 'x2';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i;
const columns = ['code', 'batch', 'discount', 'valid_from_msk', 'valid_until_msk', 'uses', 'seances'];
const makeToken = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');

function date(value) {
  const parsed = Date.parse(value);
  if (!value?.endsWith('+03:00') || !Number.isFinite(parsed)) {
    throw new Error('Expected an ISO date with Moscow offset (+03:00)');
  }
  return parsed;
}

function offerStatus(stageEnd, totalEnd, now) {
  return { discount: now < stageEnd ? discount : 0, stage_end: stageEnd, total_end: totalEnd, server_now: now };
}

function transact(db, run) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function invalidManifest(message) {
  return Object.assign(new Error(message), { userMessage: message });
}

export function campaignBatches(hours) {
  return new Map([[batch, [discount, 30, 0, hours]]]);
}

function createManifest(db, start, end) {
  const find = db.prepare('SELECT batch, discount, starts, ends, uses, seances FROM inventory WHERE code=?');
  const insert = db.prepare('INSERT INTO inventory VALUES(?,?,?,?,?,?,?)');
  const stats = db.prepare(`SELECT inventory.batch, inventory.discount, inventory.ends, COUNT(*) AS total,
    COUNT(issued.code) AS issued FROM inventory LEFT JOIN issued USING(code)
    GROUP BY inventory.batch, inventory.discount, inventory.ends ORDER BY inventory.discount DESC, inventory.batch`);
  const size = db.prepare('SELECT COUNT(*) AS count FROM inventory');

  function entries(csv) {
    const rows = parse(csv, {
      bom: true, skip_empty_lines: true, trim: true,
      columns(header) {
        if (header.join(',') !== columns.join(',')) throw invalidManifest('Не совпадают заголовки CSV.');
        return header;
      },
    });
    const seances = new Map();
    const codes = new Set();
    const result = rows.map((row, index) => {
      const starts = Date.parse(row.valid_from_msk);
      const ends = Date.parse(row.valid_until_msk);
      const codeKey = row.code.toUpperCase();
      if (end - start === 72 * hour && !codeKey.startsWith('DEMO-')) {
        throw invalidManifest(`Запись ${index + 1}: 72-часовой режим принимает только коды DEMO-.`);
      }
      if (row.batch !== batch || String(discount) !== row.discount || row.uses !== '1'
          || !/^[a-z0-9_-]{1,128}$/i.test(row.code) || codes.has(codeKey)
          || (row.seances !== '' && !/^\d+(?:[\s,;]+\d+)*$/.test(row.seances))
          || !row.valid_from_msk.endsWith('+03:00') || !row.valid_until_msk.endsWith('+03:00')
          || starts !== start || ends !== end) {
        throw invalidManifest(`Запись ${index + 1}: проверьте код, партию, даты, лимит и сеансы.`);
      }
      if (seances.has(row.batch) && seances.get(row.batch) !== row.seances) {
        throw invalidManifest(`Запись ${index + 1}: внутри партии сеансы должны совпадать.`);
      }
      seances.set(row.batch, row.seances);
      codes.add(codeKey);
      return [row.code, row.batch, discount, starts, ends, 1, row.seances];
    });
    if (!result.length) throw invalidManifest('Добавьте в реестр хотя бы один промокод.');
    return result;
  }

  function check(rows) {
    const pending = rows.filter(([code, ...values], index) => {
      const existing = find.get(code);
      if (existing && Object.values(existing).some((value, i) => value !== values[i])) {
        throw invalidManifest(`Запись ${index + 1}: условия кода уже зарегистрированы с другими значениями.`);
      }
      return !existing;
    });
    if (size.get().count + pending.length !== rows.length) {
      throw invalidManifest('Состав реестра изменился. Для другой кампании используйте новую базу.');
    }
    return pending;
  }

  return {
    parse: entries,
    check,
    stats: () => stats.all(),
    loaded: () => size.get().count > 0,
    apply: rows => transact(db, () => {
      const pending = check(rows);
      for (const entry of pending) insert.run(...entry);
      return pending.length;
    }),
  };
}

function respond(res, status, body, cookie, styleSource = "'none'") {
  const json = typeof body !== 'string';
  res.writeHead(status, {
    'Content-Type': json ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'strict-origin',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'none'; style-src ${styleSource}; form-action 'self'; frame-ancestors 'none'`,
    ...(cookie ? { 'Set-Cookie': cookie } : {}),
  });
  res.end(json ? JSON.stringify(body) : `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Сны Пушкина</title>${body}</html>`);
}

async function readBody(req, type) {
  if (req.headers['content-type']?.split(';')[0].trim() !== type) return null;
  const size = Number(req.headers['content-length']);
  if (!Number.isInteger(size) || size < 1 || size > 1024) return null;
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    return type === 'application/json' ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body));
  } catch {
    return null;
  }
}

export function openCampaign(config, send, makePromoMail, clock = Date.now) {
  const start = date(config.PROMO_START);
  const hours = Number(config.PROMO_HOURS || 24);
  const end = config.PROMO_END ? date(config.PROMO_END) : start + hours * hour;
  const retention = Number(config.PROMO_RETENTION_DAYS ?? 7);
  const purgeAt = end + (5 + retention * 24) * hour;
  const origin = new URL(config.PROMO_ORIGIN);
  if ((!config.PROMO_END && ![22, 24, 72].includes(hours)) || end <= start
      || !config.PROMO_DB || origin.origin !== config.PROMO_ORIGIN
      || !Number.isInteger(retention) || retention < 0 || retention > 365
      || (origin.protocol !== 'https:' && (origin.protocol !== 'http:'
        || !['127.0.0.1', 'localhost'].includes(origin.hostname)))) {
    throw new Error('Invalid campaign window, SQLite path, retention or site origin');
  }
  const privacy = campaignPrivacy(config.PROMO_KEY_FILE, `pushkin/${origin.origin}/${start}/${(end - start) / hour}`);
  const db = new DatabaseSync(config.PROMO_DB);
  let manifest;
  let admin;
  try {
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version !== 1 && (version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get())) {
      throw new Error('Use a new SQLite database for the encrypted campaign');
    }
    db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS campaign_config (id INTEGER PRIMARY KEY CHECK (id = 1), fingerprint TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inventory (
      code TEXT PRIMARY KEY, batch TEXT NOT NULL, discount INTEGER NOT NULL, starts INTEGER NOT NULL,
      ends INTEGER NOT NULL, uses INTEGER NOT NULL CHECK (uses = 1), seances TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS offers (id TEXT PRIMARY KEY, started INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS visits (id TEXT PRIMARY KEY, offer TEXT NOT NULL REFERENCES offers(id));
    CREATE TABLE IF NOT EXISTS profiles (
      email_key TEXT PRIMARY KEY, offer TEXT UNIQUE NOT NULL REFERENCES offers(id), confirmed INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS challenges (
      hash TEXT PRIMARY KEY, email_key TEXT NOT NULL, recipient BLOB NOT NULL,
      offer TEXT NOT NULL REFERENCES offers(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS issued (
      email_key TEXT REFERENCES profiles(email_key) ON DELETE SET NULL, discount INTEGER NOT NULL,
      code TEXT PRIMARY KEY REFERENCES inventory(code), issued_at INTEGER NOT NULL,
      personal_end INTEGER NOT NULL, UNIQUE (email_key, discount)
    );
    CREATE TABLE IF NOT EXISTS revocations (
      code TEXT PRIMARY KEY REFERENCES issued(code), revoked_at INTEGER NOT NULL,
      email_key TEXT REFERENCES profiles(email_key) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS returned_codes (
      id INTEGER PRIMARY KEY, code TEXT NOT NULL REFERENCES inventory(code),
      email_key TEXT REFERENCES profiles(email_key) ON DELETE SET NULL,
      issued_at INTEGER NOT NULL, revoked_at INTEGER, returned_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS limits (key TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY, recipient BLOB NOT NULL, submitted_at INTEGER NOT NULL, status TEXT, history_label BLOB
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
      payload BLOB, attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', lease_until INTEGER, sent_at INTEGER, expires INTEGER NOT NULL
    );
    PRAGMA user_version = 1;
    COMMIT;
  `);
    db.prepare('INSERT OR IGNORE INTO campaign_config VALUES (1,?)').run(privacy.fingerprint);
    if (db.prepare('SELECT fingerprint FROM campaign_config').get().fingerprint !== privacy.fingerprint) {
      throw new Error('SQLite belongs to another campaign or was initialized with a different key');
    }
    transact(db, () => {
      const submissionColumns = db.prepare('PRAGMA table_info(submissions)').all().map(column => column.name);
      if (!submissionColumns.includes('status')) {
        db.exec('ALTER TABLE submissions ADD COLUMN status TEXT');
      }
      if (!submissionColumns.includes('history_label')) {
        db.exec('ALTER TABLE submissions ADD COLUMN history_label BLOB');
      }
      if (db.prepare('PRAGMA table_info(revocations)').all().some(column => column.name === 'email_key')) return;
      db.exec(`
        ALTER TABLE revocations ADD COLUMN email_key TEXT REFERENCES profiles(email_key) ON DELETE SET NULL;
        UPDATE revocations SET email_key = (SELECT email_key FROM issued WHERE issued.code = revocations.code);
        UPDATE issued SET email_key = NULL WHERE code IN (SELECT code FROM revocations);
      `);
    });
    manifest = createManifest(db, start, end);
    admin = createAdmin(config, origin.origin, manifest,
      (res, status, body) => respond(res, status, body, undefined, "'self'"), clock,
      { listIssued, listSubmissions, revokeIssued, listInventory, findInventory, returnCode, setHistoryLabel });
    if (config.PROMO_MANIFEST) manifest.apply(manifest.parse(readFileSync(config.PROMO_MANIFEST)));
    if (!manifest.loaded() && !admin) throw new Error('Set PROMO_MANIFEST or configure the admin to upload a manifest');
  } catch (error) {
    db.close();
    privacy.close();
    throw error;
  }
  const q = sql => db.prepare(sql);
  const findOffer = q('SELECT offers.* FROM visits JOIN offers ON visits.offer=offers.id WHERE visits.id=?');
  const offerById = q('SELECT started FROM offers WHERE id=?');
  const attach = q('INSERT INTO visits VALUES (?,?) ON CONFLICT(id) DO UPDATE SET offer=excluded.offer');
  const queue = q('INSERT INTO outbox(kind,payload,next_try,expires) VALUES (?,?,?,?)');
  const recordSubmission = q('INSERT INTO submissions(id,recipient,submitted_at,status) VALUES (?,?,?,?)');
  function enqueue(email, kind, fields, now, expires) {
    queue.run(kind, privacy.seal({ email, ...fields }, kind), now, expires);
  }
  const available = q(`SELECT * FROM inventory WHERE batch=? AND discount=? AND uses=1
    AND starts<=? AND ends>? AND code NOT IN (SELECT code FROM issued) ORDER BY code LIMIT 1`);
  const hasIssuedCode = q('SELECT 1 FROM issued WHERE email_key=? AND discount=?');
  const isRevoked = q('SELECT 1 FROM revocations WHERE code=?');
  const allowed = config.PROMO_TEST_RECIPIENT?.trim().toLowerCase();
  const secure = origin.protocol === 'https:' ? '; Secure' : '';
  const cookie = (visit, now) => `pushkin_campaign=${visit}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(1, Math.ceil((end - now) / 1000))}${secure}`;
  const expiresAt = offer => Math.min(end, offer.started + offerDuration);
  let stopped = false;
  let running = false;
  let nextCleanup = 0;

  function readRecipient(row) {
    return privacy.open(row.recipient, `submission:${row.id}`);
  }

  function readHistoryLabel(row) {
    return row.history_label
      ? privacy.open(row.history_label, `history-label:${row.id}`)
      : undefined;
  }

  function listSubmissions(limit, offset) {
    if (clock() >= purgeAt) return [];
    const historicalIssue = q(`SELECT 1 FROM issued LEFT JOIN revocations USING(code)
      WHERE COALESCE(issued.email_key, revocations.email_key)=? AND issued_at=?
      UNION ALL SELECT 1 FROM returned_codes WHERE email_key=? AND issued_at=? LIMIT 1`);
    return q(`SELECT id, recipient, submitted_at, status, history_label FROM submissions
      ORDER BY submitted_at DESC, id LIMIT ? OFFSET ?`).all(limit, offset)
      .map(row => {
        const email = readRecipient(row);
        const key = privacy.emailKey(`email:${email.toLowerCase()}`);
        const status = row.status ?? (historicalIssue.get(key, row.submitted_at, key, row.submitted_at) ? 'promo_queued' : null);
        return { email: readHistoryLabel(row) ?? email, submittedAt: row.submitted_at, status };
      });
  }

  function listIssued(from = 0, until = Number.MAX_SAFE_INTEGER) {
    const issued = q(`SELECT issued.code, COALESCE(issued.email_key, revocations.email_key) AS email_key, issued_at, revoked_at, NULL AS returned_at
      FROM issued LEFT JOIN revocations USING(code)
      WHERE issued_at >= ? AND issued_at < ?
      UNION ALL SELECT code, email_key, issued_at, revoked_at, returned_at FROM returned_codes
      WHERE issued_at >= ? AND issued_at < ? ORDER BY issued_at DESC, code`).all(from, until, from, until);
    const byRecipient = new Map(issued.filter(row => row.email_key).map(row => [`${row.email_key}:${row.issued_at}`, row]));
    if (byRecipient.size && clock() < purgeAt) {
      for (const submission of q(`SELECT id, recipient, submitted_at, history_label FROM submissions
        WHERE submitted_at >= ? AND submitted_at < ?`).iterate(from, until)) {
        const email = readRecipient(submission);
        const key = privacy.emailKey(`email:${email.toLowerCase()}`);
        const row = byRecipient.get(`${key}:${submission.submitted_at}`);
        if (row) {
          row.email = email;
          row.submissionId = submission.id;
          row.historyLabel = readHistoryLabel(submission);
        }
      }
    }
    return issued;
  }

  function setHistoryLabel(email, label, issuedAt) {
    return transact(db, () => {
      if (clock() >= purgeAt) return { status: 'not_found' };
      let ids;
      if (issuedAt === null) {
        ids = q('SELECT id, recipient FROM submissions').all()
          .filter(row => readRecipient(row).toLowerCase() === email)
          .map(row => row.id);
      } else {
        const matches = listIssued(issuedAt, issuedAt + 1).filter(row => row.email?.toLowerCase() === email);
        if (matches.length > 1) return {
          status: 'ambiguous',
          matches: matches.map(row => ({ code: row.code, issued_at: row.issued_at })),
        };
        ids = matches.map(row => row.submissionId);
      }
      if (!ids.length) return { status: 'not_found' };
      const update = q('UPDATE submissions SET history_label=? WHERE id=?');
      for (const id of ids) {
        update.run(label ? privacy.seal(label, `history-label:${id}`) : null, id);
      }
      return { status: 'updated', count: ids.length };
    });
  }

  function revokeIssued(code, issuedAt) {
    return transact(db, () => {
      const saved = q(`INSERT INTO revocations (code, revoked_at, email_key)
        SELECT code, ?, email_key FROM issued WHERE code=? AND issued_at=? ON CONFLICT(code) DO NOTHING`)
        .run(clock(), code, issuedAt);
      if (saved.changes) q('UPDATE issued SET email_key=NULL WHERE code=?').run(code);
      return saved.changes > 0;
    });
  }

  const inventoryWithIssue = `SELECT inventory.code, inventory.batch, inventory.discount, inventory.ends,
    issued.issued_at, revocations.revoked_at, COALESCE(issued.email_key, revocations.email_key) AS email_key
    FROM inventory LEFT JOIN issued USING(code) LEFT JOIN revocations USING(code)`;
  function listInventory(limit, offset) {
    return q(`${inventoryWithIssue} ORDER BY inventory.code LIMIT ? OFFSET ?`).all(limit, offset);
  }

  function findInventory(code) {
    return q(`${inventoryWithIssue} WHERE inventory.code=?`).get(code);
  }

  function returnCode(code, issuedAt) {
    return transact(db, () => {
      const current = findInventory(code);
      const now = clock();
      if (!current || current.issued_at === null || current.issued_at !== issuedAt) return 'changed';
      if (now >= end || now >= current.ends) return 'expired';
      const pending = q("SELECT id, payload, state, lease_until FROM outbox WHERE kind='promo' AND payload IS NOT NULL").all()
        .filter(row => privacy.open(row.payload, 'promo').code === code);
      if (pending.some(row => row.state === 'sending' && row.lease_until > now)) return 'sending';
      const cancel = q("UPDATE outbox SET state='failed',payload=NULL,lease_until=NULL WHERE id=?");
      for (const row of pending) cancel.run(row.id);
      q(`INSERT INTO returned_codes(code,email_key,issued_at,revoked_at,returned_at) VALUES (?,?,?,?,?)`)
        .run(code, current.email_key, current.issued_at, current.revoked_at, now);
      q('DELETE FROM revocations WHERE code=?').run(code);
      q('DELETE FROM issued WHERE code=?').run(code);
      return 'returned';
    });
  }

  function cleanup(now) {
    q('DELETE FROM limits WHERE expires<=?').run(now);
    q('DELETE FROM challenges WHERE expires<=?').run(now);
    q("DELETE FROM outbox WHERE payload IS NULL AND expires<=?").run(now);
    if (now < purgeAt) return;
    q('DELETE FROM submissions').run();
    q('DELETE FROM challenges').run();
    q('DELETE FROM profiles').run();
    q('DELETE FROM visits').run();
    q('DELETE FROM offers').run();
  }

  function closeDatabase() {
    db.close();
    privacy.close();
  }

  async function drain() {
    if (running || stopped) return;
    running = true;
    try {
      while (!stopped) {
        const now = clock();
        const row = transact(db, () => {
          q("UPDATE outbox SET state='failed', payload=NULL WHERE expires<=? AND (state='queued' OR (state='sending' AND lease_until<=?))").run(now, now);
          if (now >= nextCleanup) {
            cleanup(now);
            nextCleanup = now + 60000;
          }
          const current = q(`SELECT * FROM outbox WHERE expires>? AND
            ((state='queued' AND next_try<=?) OR (state='sending' AND lease_until<=?)) ORDER BY id LIMIT 1`).get(now, now, now);
          if (current) q("UPDATE outbox SET state='sending', lease_until=? WHERE id=?").run(now + 5 * 60000, current.id);
          return current;
        });
        if (!row) break;
        try {
          const payload = privacy.open(row.payload, row.kind);
          if (row.kind === 'promo' && isRevoked.get(payload.code)) {
            q("UPDATE outbox SET state='failed',payload=NULL,lease_until=NULL WHERE id=?").run(row.id);
            continue;
          }
          const message = row.kind === 'confirm' ? {
            from: config.SMTP_FROM, to: payload.email, subject: 'Сны Пушкина — подтвердите email',
            text: `Подтвердите email, чтобы получить промокод:\n${origin.origin}/promo/confirm?token=${payload.token}\n\nСсылка действует до 15 минут.`,
          } : makePromoMail(payload.email, payload);
          await send({ ...message, messageId: `<pushkin-promo-${start}-${row.id}@${origin.hostname}>` });
          q("UPDATE outbox SET state='sent',sent_at=?,payload=NULL,lease_until=NULL WHERE id=?").run(clock(), row.id);
        } catch (error) {
          console.error('SMTP campaign delivery failed', error.code || error.name);
          const attempts = row.attempts + 1;
          const failed = attempts >= 5;
          q('UPDATE outbox SET state=?,attempts=?,next_try=?,payload=?,lease_until=NULL WHERE id=?')
            .run(failed ? 'failed' : 'queued', attempts, clock() + Math.min(900000, 30000 * 2 ** attempts),
              failed ? null : row.payload, row.id);
        }
      }
    } catch {
      console.error('Campaign outbox processing failed');
    } finally {
      running = false;
      if (stopped) closeDatabase();
    }
  }

  const timer = setInterval(drain, 2000);
  timer.unref();

  function verify(token, visit, now) {
    const challenge = q('SELECT * FROM challenges WHERE hash=?').get(hash(token));
    if (!challenge || now >= challenge.expires) {
      return 'Ссылка истекла или уже использована. Запросите новую.';
    }
    q('DELETE FROM challenges WHERE hash=?').run(challenge.hash);
    const recipient = privacy.open(challenge.recipient, challenge.hash);
    const { status } = issueCode(challenge.email_key, challenge.offer, visit, recipient, now);
    return {
      conflict: 'Это предложение уже связано с другим адресом.',
      already_issued: 'На этот email уже выдан промокод. Проверьте почту и папку «Спам».',
      expired: 'Адрес подтверждён. Срок предложения истёк.',
      sold_out: 'Адрес подтверждён. Коды этой ступени разобрали.',
      code_expired: 'Срок действия промокода истёк.',
      promo_queued: 'Адрес подтверждён. Промокод поставлен в очередь на отправку.',
    }[status];
  }

  function issueCode(emailKey, offerId, visit, recipient, now) {
    const offer = offerById.get(offerId);
    if (!offer || now >= expiresAt(offer)) return { status: 'expired' };
    if (hasIssuedCode.get(emailKey, discount)) return { status: 'already_issued' };
    q('INSERT OR IGNORE INTO profiles VALUES (?,?,?)').run(emailKey, offerId, now);
    const profile = q('SELECT * FROM profiles WHERE email_key=?').get(emailKey);
    if (!profile) return { status: 'conflict' };
    if (!findOffer.get(visit)) attach.run(visit, offerId);
    const code = available.get(batch, discount, now, now);
    if (!code) return { status: 'sold_out' };
    if (code.ends <= now) return { status: 'code_expired' };
    q('INSERT INTO issued VALUES (?,?,?,?,?)').run(emailKey, discount, code.code, now, end);
    enqueue(recipient, 'promo', code, now, code.ends);
    return { status: 'promo_queued', code: code.code };
  }

  async function handle(req, res) {
    const url = new URL(req.url, origin);
    const pathname = url.pathname;
    if (admin && (pathname === '/promo/admin' || pathname.startsWith('/promo/admin/'))) {
      return admin(req, res, pathname);
    }
    if (req.method === 'GET' && pathname === '/promo/confirm') {
      const token = url.searchParams.get('token');
      if (!tokenPattern.test(token ?? '')) return respond(res, 400, '<p>Неверная ссылка.</p>');
      return respond(res, 200, `<form method="post" action="/promo/verify"><input type="hidden" name="token" value="${token}"><button>Подтвердить email и получить промокод</button></form>`);
    }
    if (req.method !== 'POST' || !['/promo/status', '/promo/request', '/promo/verify'].includes(pathname)) {
      return respond(res, 404, { status: 'not_found' });
    }
    if (req.headers.origin !== origin.origin) return respond(res, 403, { status: 'forbidden' });
    const now = clock();
    const present = /(?:^|;\s*)pushkin_campaign=([\w-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
    const visit = present ?? makeToken();
    if (pathname === '/promo/status') {
      const offer = transact(db, () => {
        const current = findOffer.get(visit);
        if (current || !manifest.loaded() || now < start || now >= end) return current;
        if (!present) return null;
        q('INSERT INTO offers VALUES (?,?)').run(visit, now);
        attach.run(visit, visit);
        return { started: now };
      });
      if (offer === null) return respond(res, 200, { retry: true }, cookie(visit, now));
      return respond(res, 200, offer ? offerStatus(expiresAt(offer), end, now) : {
        discount: 0, stage_end: now, total_end: now, server_now: now,
      }, offer && now < end ? cookie(visit, now) : undefined);
    }
    if (pathname === '/promo/verify') {
      const data = await readBody(req, 'application/x-www-form-urlencoded');
      if (!tokenPattern.test(data?.token ?? '')) return respond(res, 400, '<p>Неверная ссылка.</p>');
      const message = transact(db, () => verify(data.token, visit, now));
      void drain();
      return respond(res, 200, `<p>${message}</p>`, cookie(visit, now));
    }
    const data = await readBody(req, 'application/json');
    const email = typeof data?.email === 'string' ? data.email.trim() : '';
    if (!emailPattern.test(email) || email.length > 254) return respond(res, 400, { status: 'invalid' });
    const normalizedEmail = email.toLowerCase();
    if (allowed && allowed !== normalizedEmail) return respond(res, 403, { status: 'forbidden' });
    const result = transact(db, () => {
      const offer = findOffer.get(visit);
      if (!offer || now >= expiresAt(offer)) return { status: 'expired' };
      const emailKey = privacy.emailKey(`email:${normalizedEmail}`);
      const alreadyIssued = Boolean(hasIssuedCode.get(emailKey, discount));
      q('DELETE FROM limits WHERE expires<=?').run(now);
      const keys = [emailKey, hash(`visit:${visit}`)];
      const limited = q('SELECT 1 FROM limits WHERE key=?');
      const total = q('SELECT COUNT(*) AS count FROM submissions WHERE submitted_at>?')
        .get(now - 60000).count;
      if (total >= 60 || keys.some(key => limited.get(key))) {
        return { status: alreadyIssued ? 'already_issued' : 'limited' };
      }
      const limit = q('INSERT INTO limits VALUES (?,?)');
      for (const key of keys) limit.run(key, now + 60000);
      const submissionId = hash(makeToken());
      const result = alreadyIssued ? { status: 'already_issued' } : issueCode(emailKey, offer.id, visit, email, now);
      recordSubmission.run(submissionId, privacy.seal(email, `submission:${submissionId}`), now, result.status);
      return result;
    });
    void drain();
    return respond(res, {
      expired: 410, code_expired: 410, conflict: 409, already_issued: 409, sold_out: 409, limited: 429, promo_queued: 202,
    }[result.status], result);
  }

  return {
    async handle(req, res) {
      try {
        await handle(req, res);
      } catch {
        console.error('Campaign request failed');
        if (!res.headersSent) respond(res, 500, { status: 'unavailable' });
      }
    },
    close() {
      clearInterval(timer);
      stopped = true;
      if (!running) closeDatabase();
    },
  };
}
