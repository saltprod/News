// Cloudflare Worker for @Cryptotradr_bot.
//   POST /tg            Telegram webhook (checked by X-Telegram-Bot-Api-Secret-Token)
//   POST /setup         points the webhook here and sets admin commands (X-Setup-Secret)
//   GET  /api/me        called by the Mini App on open: records the visit, says if you're the admin
//   GET  /api/admin/users, /api/admin/messages?user=ID   admin panel data
//   POST /api/invoice, /api/trial                       buy the Trader plan for Stars, or start the free trial
//   GET  /api/admin/money, POST /api/admin/{plan,grant,revoke,cancel,refund}   money and access, owner only
//   POST /api/wallet, /api/swap/quote, /api/swap/sent  TON wallet (TON Connect) and STON.fi swaps signed by the user
//   POST /api/admin/broadcast (multipart), /api/admin/broadcast/send; GET /api/admin/broadcasts   messages to everyone
// The Mini App proves who it is with Telegram's signed initData ("Authorization: tma <initData>").

import { buildSwap, parseWallet, SwapError, TOKENS, tokenList } from './swap.js';

const enc = new TextEncoder();
const MAX_AUTH_AGE = 24 * 3600; // seconds an initData stays valid

async function hmac(key, message) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(message)));
}
const toHex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
function sameString(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export async function verifyInitData(initData, botToken, now = Date.now() / 1000) {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const checkString = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac('WebAppData', botToken);
  if (!sameString(toHex(await hmac(secret, checkString)), hash)) return null;
  const age = now - Number(params.get('auth_date'));
  if (!(age >= -60 && age < MAX_AUTH_AGE)) return null;
  try { const user = JSON.parse(params.get('user')); return user && user.id ? user : null; } catch { return null; }
}

async function tg(env, method, payload) {
  const res = await fetch(`${env.TG_API}/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) console.warn('telegram', method, body.description);
  return body;
}

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fullName = u => [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Без имени';
const isAdmin = (env, id) => String(id) === String(env.ADMIN_ID);

function messageText(m) {
  if (m.text) return m.text;
  if (m.successful_payment) return `[оплата ${m.successful_payment.total_amount} ⭐]`;
  const kind = m.photo ? 'фото' : m.video ? 'видео' : m.voice ? 'голосовое' : m.video_note ? 'кружок' : m.sticker ? 'стикер ' + (m.sticker.emoji || '')
    : m.document ? 'файл' : m.audio ? 'аудио' : m.location ? 'геопозиция' : m.contact ? 'контакт' : m.animation ? 'GIF' : 'сообщение';
  return `[${kind.trim()}]` + (m.caption ? ' ' + m.caption : '');
}

// Inserts or updates a person; returns true the first time we see them.
async function touchUser(env, u, kind, when = Math.floor(Date.now() / 1000)) {
  const isMessage = kind === 'message' ? 1 : 0, isOpen = kind === 'open' ? 1 : 0;
  const fields = [u.first_name ?? null, u.last_name ?? null, u.username ?? null, u.language_code ?? null, u.is_premium ? 1 : 0];
  const inserted = await env.DB.prepare(
    `INSERT INTO users (id, first_name, last_name, username, language, is_premium, first_seen, last_seen, last_message, last_open, messages, opens)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`
  ).bind(u.id, ...fields, when, when, isMessage ? when : null, isOpen ? when : null, isMessage, isOpen).run();
  if (inserted.meta.changes === 1) return true;
  await env.DB.prepare(
    `UPDATE users SET first_name = ?, last_name = ?, username = ?, language = ?, is_premium = ?, last_seen = MAX(last_seen, ?),
       last_message = CASE WHEN ? THEN ? ELSE last_message END, last_open = CASE WHEN ? THEN ? ELSE last_open END,
       messages = messages + ?, opens = opens + ?, blocked = 0 WHERE id = ?`
  ).bind(...fields, when, isMessage, when, isOpen, when, isMessage, isOpen, u.id).run();
  return false;
}

function appButton(env, text, tab, style) {
  return { text, web_app: { url: `${env.APP_URL}?tab=${tab}&v=${env.APP_VERSION || ''}` }, ...(style ? { style } : {}) };
}

async function notifyAdmin(env, u, what) {
  if (!env.ADMIN_ID) return;
  const nick = u.username ? ` @${esc(u.username)}` : '';
  await tg(env, 'sendMessage', {
    chat_id: env.ADMIN_ID, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
    text: `👋 <b>Новый пользователь</b>\n${esc(fullName(u))}${nick} · id <code>${u.id}</code>\n${what}`,
    reply_markup: { inline_keyboard: [[appButton(env, '🛡 Открыть панель', 'admin', 'primary')]] },
  });
}

async function sendWelcome(env, chatId) {
  const rows = [
    [appButton(env, '📰 Новости', 'news', 'primary'), appButton(env, '📈 Сигналы', 'trade', 'success')],
    [appButton(env, '🧮 Калькулятор', 'calc'), appButton(env, '📒 Дневник', 'journal')],
  ];
  if (isAdmin(env, chatId)) rows.push([appButton(env, '🛡 Админ', 'admin')]);
  await tg(env, 'sendMessage', {
    chat_id: chatId, parse_mode: 'HTML',
    text: '<b>📊 Моя лента</b>\nНовости The New York Times на русском — бесплатно.\n\n'
      + '⭐ <b>Трейдер</b>: сигналы по 12 монетам, калькулятор позиции, дневник сделок и 31 источник новостей. '
      + 'Первые дни — бесплатно.\n\n'
      + '<i>Сигналы — подсказка по индикаторам, а не инвестиционная рекомендация. Условия: /terms</i>',
    reply_markup: { inline_keyboard: rows },
  });
}

const ago = (sec, now = Date.now() / 1000) => {
  const m = Math.floor((now - sec) / 60);
  return m < 1 ? 'только что' : m < 60 ? `${m} мин назад` : m < 1440 ? `${Math.floor(m / 60)} ч назад` : `${Math.floor(m / 1440)} дн назад`;
};

async function sendUserList(env, chatId) {
  const { results } = await env.DB.prepare('SELECT * FROM users ORDER BY last_seen DESC LIMIT 15').all();
  const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  const lines = results.map(u => `• ${esc(fullName(u))}${u.username ? ' @' + esc(u.username) : ''} — ${u.messages} сообщ., ${u.opens} откр., ${ago(u.last_seen)}${u.blocked ? ' · заблокировал' : ''}`);
  await tg(env, 'sendMessage', {
    chat_id: chatId, parse_mode: 'HTML',
    text: `<b>Пользователи: ${total.n}</b>\nПоследние активные:\n${lines.join('\n') || 'пока никого'}`,
    reply_markup: { inline_keyboard: [[appButton(env, '🛡 Вся панель', 'admin', 'primary')]] },
  });
}

async function onUpdate(env, update) {
  if (update.pre_checkout_query) return onPreCheckout(env, update.pre_checkout_query);
  const cm = update.my_chat_member;
  if (cm) {
    if (cm.chat.type === 'private') {
      await env.DB.prepare('UPDATE users SET blocked = ? WHERE id = ?').bind(cm.new_chat_member.status === 'kicked' ? 1 : 0, cm.from.id).run();
    }
    return;
  }
  const m = update.message;
  if (!m || m.chat.type !== 'private' || !m.from || m.from.is_bot) return;
  const text = messageText(m);
  const isNew = await touchUser(env, m.from, 'message', m.date);
  await env.DB.prepare('INSERT INTO messages (user_id, date, text) VALUES (?, ?, ?)').bind(m.from.id, m.date, text.slice(0, 4000)).run();
  if (m.successful_payment) return onPayment(env, m);
  if (isNew && !isAdmin(env, m.from.id)) await notifyAdmin(env, m.from, `написал боту: «${esc(text.slice(0, 300))}»`);
  const cmd = (m.text || '').match(/^\/(\w+)/)?.[1];
  if (cmd === 'start') await sendWelcome(env, m.chat.id);
  else if (cmd === 'users' && isAdmin(env, m.from.id)) await sendUserList(env, m.chat.id);
  else if (cmd === 'terms') await tg(env, 'sendMessage', { chat_id: m.chat.id, parse_mode: 'HTML', text: TERMS });
  else if (cmd === 'paysupport') {
    const rest = (m.text || '').replace(/^\/paysupport(@\w+)?\s*/, '');
    if (rest) await supportToOwner(env, m.from, rest);
    else {
      await env.DB.prepare('UPDATE users SET support_until = ? WHERE id = ?').bind(now() + 3600, m.from.id).run();
      await tg(env, 'sendMessage', { chat_id: m.chat.id, text: 'Опишите проблему с оплатой одним сообщением — я передам её владельцу бота, он ответит здесь.' });
    }
  } else if (!cmd) {
    const u = await env.DB.prepare('SELECT support_until FROM users WHERE id = ?').bind(m.from.id).first();
    if (u?.support_until > now()) {
      await env.DB.prepare('UPDATE users SET support_until = NULL WHERE id = ?').bind(m.from.id).run();
      await supportToOwner(env, m.from, text);
    }
  }
}

async function supportToOwner(env, from, text) {
  const paid = await env.DB.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE user_id = ? AND refunded = 0').bind(from.id).first();
  await notifyOwner(env, `🆘 <b>Вопрос об оплате</b>\n${who(from)} · оплатил ${paid.s} ⭐\n\n«${esc(text.slice(0, 1500))}»`);
  await tg(env, 'sendMessage', { chat_id: from.id, text: 'Передал владельцу. Ответ придёт сюда.' });
}

/* ---------- Paid access ---------- */
const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
const getPlan = (env, id = 'trader') => env.DB.prepare('SELECT * FROM plans WHERE id = ?').bind(id).first();

// What a person may open. The owner always has everything.
async function accessOf(env, userId) {
  const plan = await getPlan(env);
  const row = await env.DB.prepare('SELECT * FROM access WHERE user_id = ?').bind(userId).first();
  const t = now();
  const base = { price: plan.price, trial_days: plan.trial_days, trial_available: !row?.trial_used && plan.trial_days > 0 };
  if (isAdmin(env, userId)) return { ...base, pro: true, admin: true, plan: plan.id, source: 'admin', expires_at: null, trial_available: false };
  if (row && row.expires_at > t) return { ...base, pro: true, admin: false, plan: row.plan, source: row.source, expires_at: row.expires_at, canceled: !!row.canceled, trial_available: false };
  return { ...base, pro: false, admin: false, expired: row ? { source: row.source, at: row.expires_at } : null };
}

// Extends access; never shortens what is already paid for.
async function extendAccess(env, userId, plan, source, until, extra = {}) {
  const row = await env.DB.prepare('SELECT * FROM access WHERE user_id = ?').bind(userId).first();
  const expires = Math.max(until, row && row.expires_at > now() ? row.expires_at : 0);
  await env.DB.prepare(
    `INSERT INTO access (user_id, plan, source, expires_at, sub_charge_id, canceled, trial_used, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET plan = excluded.plan, source = excluded.source, expires_at = ?,
       sub_charge_id = COALESCE(?, sub_charge_id), canceled = 0, trial_used = MAX(trial_used, excluded.trial_used), updated_at = excluded.updated_at`
  ).bind(userId, plan, source, expires, extra.subChargeId ?? null, extra.trial ? 1 : 0, now(), expires, extra.subChargeId ?? null).run();
  return expires;
}

// Invoice payload: who pays for what, signed so a forged payload is refused at checkout.
async function signPayload(env, userId, plan, nonce) {
  return toHex(await hmac('payload:' + env.BOT_TOKEN, `${userId}.${plan}.${nonce}`)).slice(0, 32);
}
async function makePayload(env, userId, plan) {
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(6)));
  return `p1.${userId}.${plan}.${nonce}.${await signPayload(env, userId, plan, nonce)}`;
}
async function readPayload(env, payload) {
  const m = String(payload || '').match(/^p1\.(\d+)\.([a-z]+)\.([0-9a-f]+)\.([0-9a-f]{32})$/);
  if (!m || !sameString(await signPayload(env, m[1], m[2], m[3]), m[4])) return null;
  return { userId: Number(m[1]), plan: m[2] };
}

async function createInvoice(env, userId) {
  const plan = await getPlan(env);
  return tg(env, 'createInvoiceLink', {
    title: `${plan.title}: торговля и дневник`,
    description: 'Сигналы по 12 монетам, график, калькулятор позиции и дневник сделок с синхронизацией. Продлевается каждые 30 дней, отменить можно в любой момент.',
    payload: await makePayload(env, userId, plan.id),
    currency: 'XTR', provider_token: '',
    prices: [{ label: 'Подписка на 30 дней', amount: plan.price }],
    subscription_period: 2592000,
  });
}

async function onPreCheckout(env, q) {
  const p = await readPayload(env, q.invoice_payload);
  const plan = p && await getPlan(env, p.plan);
  const ok = !!(p && plan && p.userId === q.from.id && q.currency === 'XTR' && q.total_amount > 0);
  await tg(env, 'answerPreCheckoutQuery', ok
    ? { pre_checkout_query_id: q.id, ok: true }
    : { pre_checkout_query_id: q.id, ok: false, error_message: 'Этот счёт устарел. Откройте вкладку «Торговля» и нажмите «Открыть» ещё раз.' });
}

async function onPayment(env, m) {
  const sp = m.successful_payment;
  const p = await readPayload(env, sp.invoice_payload);
  if (!p) { console.error('payment with unknown payload', sp.telegram_payment_charge_id); return; }
  const plan = await getPlan(env, p.plan);
  const until = sp.subscription_expiration_date || now() + plan.period;
  const inserted = await env.DB.prepare(
    `INSERT INTO payments (charge_id, user_id, plan, amount, date, recurring, first_recurring, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(charge_id) DO NOTHING`
  ).bind(sp.telegram_payment_charge_id, m.from.id, plan.id, sp.total_amount, m.date, sp.is_recurring ? 1 : 0, sp.is_first_recurring ? 1 : 0, until).run();
  if (inserted.meta.changes !== 1) return; // the same payment again: already counted
  const renewal = sp.is_recurring && !sp.is_first_recurring;
  const expires = await extendAccess(env, m.from.id, plan.id, 'stars', until, { subChargeId: renewal ? null : sp.telegram_payment_charge_id });
  const dateText = new Date(expires * 1000).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });
  if (!renewal) {
    await tg(env, 'sendMessage', {
      chat_id: m.chat.id, parse_mode: 'HTML',
      text: `⭐ <b>Спасибо! «${esc(plan.title)}» открыт до ${dateText}.</b>\nПодписка продлится сама; отменить её можно в любой момент в настройках Telegram.`,
      reply_markup: { inline_keyboard: [[appButton(env, '📈 Сигналы', 'trade', 'success'), appButton(env, '📒 Дневник', 'journal')]] },
    });
  }
  if (!isAdmin(env, m.from.id)) {
    await notifyOwner(env, `⭐ <b>${renewal ? 'Продление' : 'Оплата'}: ${sp.total_amount} ⭐</b>\n${who(m.from)}\nДоступ до ${dateText}`);
  }
}

async function startTrial(env, user) {
  const plan = await getPlan(env);
  const row = await env.DB.prepare('SELECT trial_used, expires_at FROM access WHERE user_id = ?').bind(user.id).first();
  if (row?.trial_used || plan.trial_days <= 0) return false;
  if (row && row.expires_at > now()) return false; // already has access
  await extendAccess(env, user.id, plan.id, 'trial', now() + plan.trial_days * DAY, { trial: true });
  if (!isAdmin(env, user.id)) await notifyOwner(env, `🧪 <b>Пробный период</b> на ${plan.trial_days} дн.\n${who(user)}`);
  return true;
}

const who = u => `${esc(fullName(u))}${u.username ? ' @' + esc(u.username) : ''} · id <code>${u.id}</code>`;
async function notifyOwner(env, html, extra = {}) {
  if (!env.ADMIN_ID) return;
  await tg(env, 'sendMessage', {
    chat_id: env.ADMIN_ID, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, text: html,
    reply_markup: { inline_keyboard: [[appButton(env, '🛡 Открыть панель', 'admin', 'primary')]] }, ...extra,
  });
}

async function getSettings(env) {
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(results.map(r => [r.key, r.value]));
}

/* ---------- Broadcasts ---------- */
const BATCH = 20; // per request: the free plan allows 50 outgoing requests, Telegram ~30 messages a second
const AUDIENCE = {
  all: '1 = 1',
  free: '(a.user_id IS NULL OR a.expires_at <= unixepoch())',
  paid: 'a.expires_at > unixepoch()',
};
const recipientsSql = (audience, extra = '') =>
  `FROM users u LEFT JOIN access a ON a.user_id = u.id WHERE u.blocked = 0 AND u.id != ? AND ${AUDIENCE[audience]} ${extra}`;

async function tgForm(env, method, form) {
  const res = await fetch(`${env.TG_API}/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', body: form });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) console.warn('telegram', method, body.description);
  return body;
}
const broadcastMarkup = (env, b) => b.button ? { inline_keyboard: [[appButton(env, '📊 Открыть приложение', 'news', 'primary')]] } : undefined;
function deliver(env, b, chatId) {
  const markup = broadcastMarkup(env, b);
  return b.photo_file_id
    ? tg(env, 'sendPhoto', { chat_id: chatId, photo: b.photo_file_id, ...(b.text ? { caption: b.text } : {}), ...(markup ? { reply_markup: markup } : {}) })
    : tg(env, 'sendMessage', { chat_id: chatId, text: b.text, ...(markup ? { reply_markup: markup } : {}) });
}
async function broadcastStats(env, id) {
  const r = await env.DB.prepare(
    `SELECT SUM(status = 'sent') AS sent, SUM(status = 'failed') AS failed, SUM(status = 'blocked') AS blocked FROM deliveries WHERE broadcast_id = ?`
  ).bind(id).first();
  return { sent: r.sent || 0, failed: r.failed || 0, blocked: r.blocked || 0 };
}
async function remainingFor(env, b) {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n ${recipientsSql(b.audience, 'AND u.id NOT IN (SELECT user_id FROM deliveries WHERE broadcast_id = ?)')}`)
    .bind(Number(env.ADMIN_ID), b.id).first();
  return r.n;
}

// The owner's draft: saved, and sent to the owner first as a preview. The photo is uploaded once.
async function createBroadcast(env, form, h) {
  const text = String(form.get('text') || '').trim();
  const audience = AUDIENCE[form.get('audience')] ? form.get('audience') : 'all';
  const button = form.get('button') === '1' ? 1 : 0;
  const photo = form.get('photo');
  const hasPhoto = photo && typeof photo !== 'string' && photo.size > 0;
  if (!text && !hasPhoto) return json({ error: 'Напишите текст или добавьте картинку' }, 400, h);
  if (hasPhoto && text.length > 1024) return json({ error: `Подпись к картинке — до 1024 символов, сейчас ${text.length}` }, 400, h);
  if (!hasPhoto && text.length > 4096) return json({ error: `Сообщение — до 4096 символов, сейчас ${text.length}` }, 400, h);
  if (hasPhoto && photo.size > 10 * 1024 * 1024) return json({ error: 'Картинка больше 10 МБ' }, 400, h);

  const draft = { text, button, photo_file_id: null };
  let res;
  if (hasPhoto) {
    const f = new FormData();
    f.append('chat_id', String(env.ADMIN_ID));
    f.append('photo', photo, photo.name || 'image.jpg');
    if (text) f.append('caption', text);
    const markup = broadcastMarkup(env, draft);
    if (markup) f.append('reply_markup', JSON.stringify(markup));
    res = await tgForm(env, 'sendPhoto', f);
    if (res.ok) draft.photo_file_id = res.result.photo.at(-1).file_id;
  } else {
    res = await deliver(env, draft, env.ADMIN_ID);
  }
  if (!res.ok) return json({ error: 'Telegram не принял сообщение: ' + (res.description || 'ошибка') }, 502, h);
  const row = await env.DB.prepare('INSERT INTO broadcasts (text, photo_file_id, audience, button, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *')
    .bind(text, draft.photo_file_id, audience, button, now()).first();
  return json({ id: row.id, recipients: await remainingFor(env, row) }, 200, h);
}

// Sends the next portion. The app calls it again until nothing is left; it can resume after a break.
async function sendBroadcastBatch(env, id, h) {
  const b = await env.DB.prepare('SELECT * FROM broadcasts WHERE id = ?').bind(id).first();
  if (!b) return json({ error: 'Рассылка не найдена' }, 404, h);
  // Claim recipients first, so two tabs sending at once never message someone twice
  const { results: claimed } = await env.DB.prepare(
    `INSERT INTO deliveries (broadcast_id, user_id, status) SELECT ?, u.id, 'pending' ${recipientsSql(b.audience, 'AND u.id NOT IN (SELECT user_id FROM deliveries WHERE broadcast_id = ?)')} LIMIT ${BATCH} RETURNING user_id`
  ).bind(b.id, Number(env.ADMIN_ID), b.id).all();
  let retryAfter = 0;
  const done = [];
  for (const { user_id } of claimed) {
    if (retryAfter) break;
    const res = await deliver(env, b, user_id);
    if (res.ok) done.push([user_id, 'sent']);
    else if (res.error_code === 429) retryAfter = res.parameters?.retry_after || 5;
    else if (res.error_code === 403) done.push([user_id, 'blocked']);
    else done.push([user_id, 'failed']);
    await new Promise(r => setTimeout(r, 40));
  }
  const unsent = claimed.map(c => c.user_id).filter(uid => !done.some(([d]) => d === uid));
  await env.DB.batch([
    ...done.map(([uid, st]) => env.DB.prepare('UPDATE deliveries SET status = ? WHERE broadcast_id = ? AND user_id = ?').bind(st, b.id, uid)),
    ...done.filter(([, st]) => st === 'blocked').map(([uid]) => env.DB.prepare('UPDATE users SET blocked = 1 WHERE id = ?').bind(uid)),
    ...unsent.map(uid => env.DB.prepare('DELETE FROM deliveries WHERE broadcast_id = ? AND user_id = ?').bind(b.id, uid)), // retry later
    env.DB.prepare('SELECT 1'),
  ]);
  const remaining = await remainingFor(env, b);
  if (!remaining && !b.finished_at) await env.DB.prepare('UPDATE broadcasts SET finished_at = ? WHERE id = ?').bind(now(), b.id).run();
  return json({ ...(await broadcastStats(env, b.id)), remaining, retry_after: retryAfter }, 200, h);
}

const TERMS = '<b>Условия</b>\n'
  + '• «Трейдер» открывает вкладки «Торговля» (сигналы, график, калькулятор) и «Дневник». Новости из 31 источника доступны вместе с ним; без него — лента The New York Times.\n'
  + '• Оплата в Telegram Stars, подписка на 30 дней, продлевается автоматически. Отменить можно в любой момент в настройках Telegram (Мои звёзды); доступ остаётся до конца оплаченного срока.\n'
  + '• Сигналы — автоматическая подсказка по индикаторам RSI, MACD и скользящим средним. Это не инвестиционная рекомендация и не обещание дохода; решения о сделках вы принимаете сами.\n'
  + '• Если что-то не работает после оплаты — /paysupport, разберёмся и при необходимости вернём звёзды.';

function cors(env, req) {
  const origin = req.headers.get('Origin');
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
  return allowed.includes(origin)
    ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Vary': 'Origin' }
    : {};
}
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });

async function api(req, env, ctx, url) {
  const h = cors(env, req);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  const auth = (req.headers.get('Authorization') || '').match(/^tma (.+)$/);
  const user = auth ? await verifyInitData(auth[1], env.BOT_TOKEN) : null;
  if (!user) {
    // Why it failed, without secrets: which fields came and how old the signature is
    const p = auth ? new URLSearchParams(auth[1]) : null;
    console.warn('auth failed', url.pathname, auth ? { fields: [...p.keys()].join(','), age: Math.round(Date.now() / 1000 - Number(p.get('auth_date'))) } : 'no Authorization header');
    return json({ error: 'unauthorized' }, 401, h);
  }

  if (url.pathname === '/api/me') {
    ctx.waitUntil(touchUser(env, user, 'open').then(isNew => {
      if (isNew && !isAdmin(env, user.id)) return notifyAdmin(env, user, 'открыл приложение');
    }));
    return json(await accessOf(env, user.id), 200, h);
  }
  if (url.pathname === '/api/wallet' && req.method === 'POST') {
    const body = await req.json().catch(() => ({}));
    let wallet = null;
    if (body.address) { try { wallet = parseWallet(body.address).toString({ bounceable: false }); } catch (e) { return json({ error: e.message }, 400, h); } }
    await touchUser(env, user, 'open');
    await env.DB.prepare('UPDATE users SET wallet = ?, wallet_at = ? WHERE id = ?').bind(wallet, wallet ? now() : null, user.id).run();
    return json({ ok: true }, 200, h);
  }
  if (url.pathname === '/api/swap/tokens') return json({ tokens: tokenList() }, 200, h);
  if (url.pathname === '/api/swap/quote' && req.method === 'POST') {
    const body = await req.json().catch(() => ({}));
    const settings = await getSettings(env);
    try {
      const q = await buildSwap({ ...body, referral: settings.referral_wallet || null, feeBps: Number(settings.swap_fee_bps || 0) });
      return json(q, 200, h);
    } catch (e) {
      if (e instanceof SwapError) return json({ error: e.message }, 400, h);
      console.error('swap quote', e);
      return json({ error: 'Не удалось рассчитать обмен, попробуйте ещё раз' }, 502, h);
    }
  }
  if (url.pathname === '/api/swap/sent' && req.method === 'POST') {
    // What the app sent for signing: for the owner's statistics (the chain is the source of truth)
    const b = await req.json().catch(() => ({}));
    const sym = x => TOKENS.some(t => t.sym === x) ? x : null;
    let wallet;
    try { wallet = parseWallet(b.wallet).toString({ bounceable: false }); } catch { return json({ error: 'bad wallet' }, 400, h); }
    if (!sym(b.offer) || !sym(b.ask) || !/^\d{1,40}$/.test(b.offerUnits || '') || !/^\d{1,40}$/.test(b.askUnits || '')) return json({ error: 'bad swap' }, 400, h);
    const usd = Number(b.usd);
    await env.DB.prepare('INSERT INTO swaps (user_id, wallet, offer, ask, offer_units, ask_units, usd, fee_bps, router, date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(user.id, wallet, b.offer, b.ask, b.offerUnits, b.askUnits, Number.isFinite(usd) && usd >= 0 && usd < 1e9 ? usd : null, Math.min(100, Math.max(0, Number(b.feeBps) | 0)), String(b.router || '').slice(0, 8), now()).run();
    return json({ ok: true }, 200, h);
  }
  if (url.pathname === '/api/invoice' && req.method === 'POST') {
    const res = await createInvoice(env, user.id);
    return res.ok ? json({ url: res.result }, 200, h) : json({ error: 'invoice failed' }, 502, h);
  }
  if (url.pathname === '/api/trial' && req.method === 'POST') {
    const started = await startTrial(env, user);
    return json({ started, ...(await accessOf(env, user.id)) }, started ? 200 : 409, h);
  }
  if (!isAdmin(env, user.id)) return json({ error: 'forbidden' }, 403, h);
  if (url.pathname === '/api/admin/broadcast' && req.method === 'POST') {
    const form = await req.formData().catch(() => null);
    return form ? createBroadcast(env, form, h) : json({ error: 'bad form' }, 400, h);
  }
  if (url.pathname === '/api/admin/broadcasts') {
    const { results } = await env.DB.prepare('SELECT * FROM broadcasts ORDER BY id DESC LIMIT 10').all();
    for (const b of results) Object.assign(b, await broadcastStats(env, b.id), { remaining: await remainingFor(env, b) });
    return json({ broadcasts: results }, 200, h);
  }
  if (req.method === 'POST') return adminAction(env, url.pathname, await req.json().catch(() => ({})), h);

  if (url.pathname === '/api/admin/users') {
    const now = Math.floor(Date.now() / 1000);
    const { results } = await env.DB.prepare(
      `SELECT u.*, (SELECT text FROM messages WHERE user_id = u.id ORDER BY date DESC, id DESC LIMIT 1) AS last_text,
              a.plan, a.source, a.expires_at, a.canceled, a.trial_used, a.sub_charge_id,
              (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE user_id = u.id AND refunded = 0) AS paid
       FROM users u LEFT JOIN access a ON a.user_id = u.id ORDER BY u.last_seen DESC LIMIT 1000`
    ).all();
    const totals = await env.DB.prepare(
      `SELECT COUNT(*) AS users, SUM(last_seen > ?) AS active7, SUM(first_seen > ?) AS new7,
              COALESCE(SUM(messages), 0) AS messages, COALESCE(SUM(opens), 0) AS opens FROM users`
    ).bind(now - 7 * 86400, now - 7 * 86400).first();
    return json({ now, totals, users: results }, 200, h);
  }
  if (url.pathname === '/api/admin/messages') {
    const id = Number(url.searchParams.get('user'));
    if (!Number.isSafeInteger(id)) return json({ error: 'bad user' }, 400, h);
    const { results } = await env.DB.prepare('SELECT date, text FROM messages WHERE user_id = ? ORDER BY date DESC, id DESC LIMIT 300').bind(id).all();
    return json({ messages: results }, 200, h);
  }
  if (url.pathname === '/api/admin/money') {
    const t = now();
    const sum = since => env.DB.prepare('SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS n FROM payments WHERE refunded = 0 AND date > ?').bind(since).first();
    const [d7, d30, all, subs, trials, renewals, conv, recent, plan] = await Promise.all([
      sum(t - 7 * DAY), sum(t - 30 * DAY), sum(0),
      env.DB.prepare("SELECT COUNT(*) AS n, SUM(canceled) AS canceled FROM access WHERE source = 'stars' AND expires_at > ?").bind(t).first(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM access WHERE source = 'trial' AND expires_at > ?").bind(t).first(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM payments WHERE recurring = 1 AND first_recurring = 0 AND refunded = 0 AND date > ?').bind(t - 30 * DAY).first(),
      env.DB.prepare('SELECT COUNT(*) AS trials, SUM(EXISTS (SELECT 1 FROM payments p WHERE p.user_id = a.user_id AND p.refunded = 0)) AS paid FROM access a WHERE trial_used = 1').first(),
      env.DB.prepare(`SELECT p.*, u.first_name, u.last_name, u.username FROM payments p LEFT JOIN users u ON u.id = p.user_id ORDER BY p.date DESC LIMIT 50`).all(),
      getPlan(env),
    ]);
    const bal = await tg(env, 'getMyStarBalance', {});
    const swaps = await env.DB.prepare(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS people, COALESCE(SUM(usd), 0) AS usd, COALESCE(SUM(usd * fee_bps / 10000.0), 0) AS fee
       FROM swaps WHERE date > ?`).bind(t - 30 * DAY).first();
    const wallets = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE wallet IS NOT NULL').first();
    return json({
      revenue7: d7.s, revenue30: d30.s, revenueAll: all.s, payments30: d30.n,
      activeSubs: subs.n || 0, canceledSubs: subs.canceled || 0, activeTrials: trials.n || 0, renewals30: renewals.n || 0,
      trials: conv.trials || 0, trialsPaid: conv.paid || 0,
      balance: bal.ok ? bal.result.amount : null, recent: recent.results, plan,
      swaps30: swaps, wallets: wallets.n, settings: await getSettings(env),
    }, 200, h);
  }
  return json({ error: 'not found' }, 404, h);
}

async function adminAction(env, path, body, h) {
  if (path === '/api/admin/broadcast/send') return sendBroadcastBatch(env, Number(body.id), h);
  const userId = Number(body.user);
  const needUser = () => Number.isSafeInteger(userId) && userId > 0;
  if (path === '/api/admin/settings') {
    const fee = Number(body.swap_fee_bps);
    if (!Number.isInteger(fee) || fee < 0 || fee > 100) return json({ error: 'Комиссия — от 0 до 100 б.п. (1 %)' }, 400, h);
    let wallet = null;
    if (body.referral_wallet) { try { wallet = parseWallet(body.referral_wallet).toString({ bounceable: false }); } catch { return json({ error: 'Неверный адрес кошелька' }, 400, h); } }
    await env.DB.batch([
      env.DB.prepare("INSERT INTO settings (key, value) VALUES ('swap_fee_bps', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(fee)),
      wallet
        ? env.DB.prepare("INSERT INTO settings (key, value) VALUES ('referral_wallet', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(wallet)
        : env.DB.prepare("DELETE FROM settings WHERE key = 'referral_wallet'"),
    ]);
    return json({ settings: await getSettings(env) }, 200, h);
  }
  if (path === '/api/admin/plan') {
    const price = Number(body.price), trial = Number(body.trial_days);
    if (!Number.isInteger(price) || price < 1 || price > 10000) return json({ error: 'Цена — от 1 до 10 000 звёзд' }, 400, h);
    if (!Number.isInteger(trial) || trial < 0 || trial > 30) return json({ error: 'Пробный период — от 0 до 30 дней' }, 400, h);
    await env.DB.prepare("UPDATE plans SET price = ?, trial_days = ? WHERE id = 'trader'").bind(price, trial).run();
    return json({ plan: await getPlan(env) }, 200, h);
  }
  if (path === '/api/admin/grant') {
    const days = Number(body.days);
    if (!needUser() || !Number.isInteger(days) || days < 1 || days > 3650) return json({ error: 'Укажите от 1 до 3650 дней' }, 400, h);
    const row = await env.DB.prepare('SELECT expires_at FROM access WHERE user_id = ?').bind(userId).first();
    const from = row && row.expires_at > now() ? row.expires_at : now();
    const expires = await extendAccess(env, userId, 'trader', 'admin_grant', from + days * DAY);
    const dateText = new Date(expires * 1000).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });
    if (body.notify !== false) await tg(env, 'sendMessage', {
      chat_id: userId, parse_mode: 'HTML', text: `🎁 <b>Вам открыт «Трейдер» до ${dateText}</b> — сигналы, калькулятор и дневник.`,
      reply_markup: { inline_keyboard: [[appButton(env, '📈 Открыть', 'trade', 'success')]] },
    });
    return json({ expires_at: expires }, 200, h);
  }
  if (path === '/api/admin/revoke') {
    if (!needUser()) return json({ error: 'bad user' }, 400, h);
    await env.DB.prepare('UPDATE access SET expires_at = ?, updated_at = ? WHERE user_id = ?').bind(now(), now(), userId).run();
    return json({ ok: true }, 200, h);
  }
  if (path === '/api/admin/cancel') {
    if (!needUser()) return json({ error: 'bad user' }, 400, h);
    const row = await env.DB.prepare('SELECT sub_charge_id FROM access WHERE user_id = ?').bind(userId).first();
    if (!row?.sub_charge_id) return json({ error: 'У этого человека нет подписки' }, 400, h);
    const res = await tg(env, 'editUserStarSubscription', { user_id: userId, telegram_payment_charge_id: row.sub_charge_id, is_canceled: true });
    if (!res.ok) return json({ error: 'Telegram: ' + (res.description || 'ошибка') }, 502, h);
    await env.DB.prepare('UPDATE access SET canceled = 1, updated_at = ? WHERE user_id = ?').bind(now(), userId).run();
    return json({ ok: true }, 200, h);
  }
  if (path === '/api/admin/refund') {
    const pay = await env.DB.prepare('SELECT * FROM payments WHERE charge_id = ?').bind(String(body.charge || '')).first();
    if (!pay) return json({ error: 'Платёж не найден' }, 404, h);
    if (pay.refunded) return json({ error: 'Уже возвращён' }, 409, h);
    const res = await tg(env, 'refundStarPayment', { user_id: pay.user_id, telegram_payment_charge_id: pay.charge_id });
    if (!res.ok) return json({ error: 'Telegram: ' + (res.description || 'ошибка') }, 502, h);
    await env.DB.batch([
      env.DB.prepare('UPDATE payments SET refunded = 1 WHERE charge_id = ?').bind(pay.charge_id),
      // a refund ends the paid access (and Telegram stops that subscription)
      env.DB.prepare("UPDATE access SET expires_at = ?, canceled = 1, updated_at = ? WHERE user_id = ? AND source = 'stars'").bind(now(), now(), pay.user_id),
    ]);
    return json({ ok: true }, 200, h);
  }
  return json({ error: 'not found' }, 404, h);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) return api(req, env, ctx, url);

    if (url.pathname === '/tg' && req.method === 'POST') {
      if (!env.WEBHOOK_SECRET || !sameString(req.headers.get('X-Telegram-Bot-Api-Secret-Token') || '', env.WEBHOOK_SECRET)) return new Response('forbidden', { status: 403 });
      const update = await req.json().catch(() => null);
      // Answer Telegram at once; the work continues in the background
      if (update) ctx.waitUntil(onUpdate(env, update).catch(e => console.error('update', e)));
      return new Response('ok');
    }

    if (url.pathname === '/setup' && req.method === 'POST') {
      if (!env.WEBHOOK_SECRET || !sameString(req.headers.get('X-Setup-Secret') || '', env.WEBHOOK_SECRET)) return new Response('forbidden', { status: 403 });
      const results = {
        setWebhook: await tg(env, 'setWebhook', {
          url: `${url.origin}/tg`, secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ['message', 'my_chat_member', 'pre_checkout_query'], drop_pending_updates: false,
        }),
        menuButton: await tg(env, 'setChatMenuButton', {
          menu_button: { type: 'web_app', text: 'Открыть', web_app: { url: `${env.APP_URL}?v=${env.APP_VERSION || ''}` } },
        }),
        commands: await tg(env, 'setMyCommands', { commands: [
          { command: 'start', description: 'Открыть меню' }, { command: 'terms', description: 'Условия подписки' },
          { command: 'paysupport', description: 'Вопрос об оплате' }] }),
        adminCommands: env.ADMIN_ID ? await tg(env, 'setMyCommands', {
          scope: { type: 'chat', chat_id: Number(env.ADMIN_ID) },
          commands: [{ command: 'start', description: 'Открыть меню' }, { command: 'users', description: 'Кто пишет боту' },
            { command: 'terms', description: 'Условия подписки' }, { command: 'paysupport', description: 'Вопрос об оплате' }],
        }) : 'ADMIN_ID not set',
      };
      return json(results);
    }
    return new Response('Cryptotradr bot server', { status: 200 });
  },
};
