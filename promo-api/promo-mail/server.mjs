import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import nodemailer from 'nodemailer';
import { openCampaign } from './campaign.mjs';

const textTemplate = readFileSync(new URL('./promo-code.txt', import.meta.url), 'utf8');
const htmlTemplate = readFileSync(new URL('./promo-code.html', import.meta.url), 'utf8');
const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i;
const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, char => htmlEntities[char]);
}

function reply(response, status, result) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify({ status: result }));
}

export function createPromoServer(config, transport) {
  const attempts = [];
  const recipients = new Map();
  function makePromoMail(email, promo) {
    const expires = promo.ends ? new Intl.DateTimeFormat('ru-RU', {
      timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    }).format(promo.ends) : '';
    const discount = expires ? `Скидка ${promo.discount}%` : '';
    const validity = expires ? `действует до ${expires} по московскому времени` : '';
    const details = expires ? `${discount}\n${validity}` : '';
    const htmlDetails = expires ? `
      <p style="margin:18px 0 0;color:#fff;font-size:21px;line-height:25px;">
        <strong style="font-size:26px;line-height:31px;">${escapeHtml(discount)}</strong><br>
        действует до ${escapeHtml(expires)}<br>
        по московскому времени
      </p>` : '';
    const origin = config.PROMO_ORIGIN || 'https://pushkin.show';
    const fields = {
      code: promo.code,
      details,
      ticketsUrl: new URL('/', origin).href,
      logoUrl: new URL('/assets/promo/email/promo-wordmark.png', origin).href,
      backgroundUrl: new URL('/assets/promo/email/promo-background.png', origin).href,
    };
    const placeholders = /\{(code|details|ticketsUrl|logoUrl|backgroundUrl)\}/g;
    return {
      from: config.SMTP_FROM,
      to: email,
      subject: `Ваш промокод на «Сны Пушкина» — ${promo.code}`,
      text: textTemplate.replace(placeholders, (_, field) => fields[field]),
      html: htmlTemplate.replace(placeholders, (_, field) => field === 'details' ? htmlDetails : escapeHtml(fields[field])),
    };
  }

  async function send(message) {
    const result = await transport.sendMail(message);
    if (!result.accepted?.length) throw new Error('Recipient rejected');
  }

  if (config.PROMO_DB || config.PROMO_MANIFEST) {
    const campaign = openCampaign(config, send, makePromoMail);
    const server = createServer({ requestTimeout: 10000 }, campaign.handle);
    server.once('close', campaign.close);
    return server;
  }

  return createServer({ requestTimeout: 10000 }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/promo/request') {
      return reply(response, 404, 'not_found');
    }
    if (request.headers.origin !== config.PROMO_ORIGIN) {
      return reply(response, 403, 'forbidden');
    }
    if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      return reply(response, 415, 'invalid');
    }
    const length = Number(request.headers['content-length']);
    if (!Number.isInteger(length) || length < 1 || length > 1024) {
      return reply(response, 400, 'invalid');
    }

    let email;
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      email = JSON.parse(Buffer.concat(chunks)).email;
    } catch {
      return reply(response, 400, 'invalid');
    }
    if (typeof email !== 'string' || email.trim().length > 254 || !emailPattern.test(email.trim())) {
      return reply(response, 400, 'invalid');
    }
    email = email.trim();
    const key = email.toLowerCase();
    const allowed = config.PROMO_TEST_RECIPIENT?.trim().toLowerCase();
    if (allowed && key !== allowed) return reply(response, 403, 'forbidden');

    const now = Date.now();
    while (attempts.length && attempts[0] <= now - 60000) attempts.shift();
    for (const [address, started] of recipients) {
      if (started <= now - 300000) recipients.delete(address);
    }
    if (recipients.has(key) || attempts.length >= 10) return reply(response, 429, 'limited');
    attempts.push(now);
    recipients.set(key, now);

    try {
      await send(makePromoMail(email, { code: config.PROMO_CODE }));
    } catch (error) {
      console.error('SMTP delivery failed', error.code || error.name);
      if (recipients.get(key) === now) recipients.delete(key);
      return reply(response, 502, 'unavailable');
    }
    return reply(response, 200, 'sent');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.loadEnvFile(fileURLToPath(new URL('./.env.example', import.meta.url)));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const config = process.env;
  const capture = config.PROMO_MAIL_CAPTURE === '1';
  const checkSmtp = process.argv.includes('--check-smtp');
  const required = [
    ...(capture ? ['PROMO_MANIFEST'] : ['SMTP_HOST', 'SMTP_FROM', 'SMTP_USER']),
    ...(capture || config.SMTP_PASSWORD_FILE ? [] : ['SMTP_PASSWORD']),
    ...(checkSmtp ? [] : ['PROMO_ORIGIN',
      ...(config.PROMO_DB || config.PROMO_MANIFEST ? ['PROMO_START', 'PROMO_DB', 'PROMO_KEY_FILE'] : ['PROMO_CODE'])])];
  const missing = required.filter(name => !config[name]);
  if (missing.length) {
    console.error('Missing settings:', missing.join(', '));
    process.exit(1);
  }
  const smtp = {
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 8000,
  };
  if (capture) {
    const host = config.SMTP_HOST || 'promo-mailpit';
    if (!['promo-mailpit', '127.0.0.1'].includes(host)) throw new Error('Mail capture requires an internal Mailpit host');
    Object.assign(smtp, { host, port: Number(config.SMTP_PORT || 1025), secure: false });
    config.SMTP_FROM = 'promo-preview@example.test';
  } else {
    const password = config.SMTP_PASSWORD_FILE
      ? readFileSync(config.SMTP_PASSWORD_FILE, 'utf8').replace(/\r?\n$/, '')
      : config.SMTP_PASSWORD;
    if (!password) throw new Error('SMTP password is empty');
    const port = Number(config.SMTP_PORT || 465);
    const mode = config.SMTP_TLS_MODE || (port === 587 ? 'starttls' : 'implicit');
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !['implicit', 'starttls'].includes(mode)) {
      throw new Error('Set a valid SMTP_PORT and SMTP_TLS_MODE (implicit or starttls)');
    }
    Object.assign(smtp, {
      host: config.SMTP_HOST,
      port,
      secure: mode === 'implicit',
      requireTLS: mode === 'starttls',
      auth: { user: config.SMTP_USER, pass: password },
    });
  }
  const transport = nodemailer.createTransport(smtp);
  if (checkSmtp) {
    try {
      await transport.verify();
      console.log('SMTP connection verified');
    } catch (error) {
      console.error('SMTP verification failed', error.code || error.name);
      process.exitCode = 1;
    } finally {
      transport.close();
    }
  } else {
    const host = config.PROMO_HOST || '127.0.0.1';
    const port = Number(config.PROMO_PORT || 8787);
    const server = createPromoServer(config, transport).listen(port, host, () => {
      console.log(`Promo mail listening on ${host}:${server.address().port}`);
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
  }
}
