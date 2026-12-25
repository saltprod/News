// Cloudflare Worker for @Cryptotradr_bot.
//   POST /tg            Telegram webhook (checked by X-Telegram-Bot-Api-Secret-Token)
//   POST /setup         points the webhook here and sets admin commands (X-Setup-Secret)
//   GET  /api/me        called by the Mini App on open: records the visit, says if you're the admin
//   GET  /api/admin/users, /api/admin/messages?user=ID   admin panel data
// The Mini App proves who it is with Telegram's signed initData ("Authorization: tma <initData>").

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
    text: '<b>📊 Моя лента</b>\nНовости на русском, крипто-сигналы, калькулятор риска и дневник сделок.\n\n'
      + '<i>Сигналы — подсказка по индикаторам, а не инвестиционная рекомендация.</i>',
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
  if (isNew && !isAdmin(env, m.from.id)) await notifyAdmin(env, m.from, `написал боту: «${esc(text.slice(0, 300))}»`);
  if (/^\/start\b/.test(m.text || '')) await sendWelcome(env, m.chat.id);
  else if (isAdmin(env, m.from.id) && /^\/users\b/.test(m.text || '')) await sendUserList(env, m.chat.id);
}

function cors(env, req) {
  const origin = req.headers.get('Origin');
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
  return allowed.includes(origin)
    ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Vary': 'Origin' }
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
    return json({ admin: isAdmin(env, user.id) }, 200, h);
  }
  if (!isAdmin(env, user.id)) return json({ error: 'forbidden' }, 403, h);

  if (url.pathname === '/api/admin/users') {
    const now = Math.floor(Date.now() / 1000);
    const { results } = await env.DB.prepare(
      `SELECT u.*, (SELECT text FROM messages WHERE user_id = u.id ORDER BY date DESC, id DESC LIMIT 1) AS last_text
       FROM users u ORDER BY last_seen DESC LIMIT 1000`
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
          allowed_updates: ['message', 'my_chat_member'], drop_pending_updates: false,
        }),
        menuButton: await tg(env, 'setChatMenuButton', {
          menu_button: { type: 'web_app', text: 'Открыть', web_app: { url: `${env.APP_URL}?v=${env.APP_VERSION || ''}` } },
        }),
        commands: await tg(env, 'setMyCommands', { commands: [{ command: 'start', description: 'Открыть меню' }] }),
        adminCommands: env.ADMIN_ID ? await tg(env, 'setMyCommands', {
          scope: { type: 'chat', chat_id: Number(env.ADMIN_ID) },
          commands: [{ command: 'start', description: 'Открыть меню' }, { command: 'users', description: 'Кто пишет боту' }],
        }) : 'ADMIN_ID not set',
      };
      return json(results);
    }
    return new Response('Cryptotradr bot server', { status: 200 });
  },
};
