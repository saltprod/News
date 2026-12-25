#!/usr/bin/env python3
"""What Telegram tells a server-less bot about its users — read-only, changes nothing.

Telegram keeps updates nobody has fetched yet for 24 hours. This lists who wrote to the bot
in that window (without marking anything as read), plus the bot's webhook state.
Opening the Mini App from a button or the menu sends the bot nothing, so those visits don't show here.

Run:  python3 bot/stats.py      (asks for the token without echo, or reads BOT_TOKEN)
"""
import collections, datetime, getpass, json, os, re, urllib.error, urllib.request

API_BASE = os.environ.get('TG_API', 'https://api.telegram.org')


def read_token():
    """The token from BOT_TOKEN or a hidden prompt. Accepts a whole pasted BotFather message too."""
    raw = os.environ.get('BOT_TOKEN') or getpass.getpass('Токен бота от @BotFather (ввод скрыт): ')
    m = re.search(r'\d{6,}:[A-Za-z0-9_-]{30,}', raw)
    if not m:
        raise SystemExit('Не нашёл токен во введённом тексте. Он выглядит как 123456789:AAH… — '
                         'скопируйте его в @BotFather: /mybots → бот → API Token.')
    return m.group(0)


def explain(method, body):
    code, desc = body.get('error_code'), body.get('description', body)
    if code == 404:
        return f'Ошибка {method}: Telegram не знает такого токена. Скорее всего, он скопирован не полностью или с лишними символами — скопируйте заново: @BotFather → /mybots → бот → API Token.'
    if code == 401:
        return f'Ошибка {method}: токен отозван. Возьмите актуальный: @BotFather → /mybots → бот → API Token.'
    return f'Ошибка {method}: {desc}'


def call(token, method, payload=None):
    req = urllib.request.Request(f'{API_BASE}/bot{token}/{method}', data=json.dumps(payload or {}).encode(),
                                 headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            body = json.load(r)
    except urllib.error.HTTPError as e:
        body = json.load(e)
    if not body.get('ok'):
        raise SystemExit(explain(method, body))
    return body['result']


def main():
    token = read_token()
    me = call(token, 'getMe')
    print(f'Бот: @{me["username"]}')

    hook = call(token, 'getWebhookInfo')
    if hook.get('url'):
        host = hook['url'].split('/')[2]
        print(f'Вебхук: {host} — сообщения забирает этот сервер, здесь их не видно. Ожидают доставки: {hook.get("pending_update_count", 0)}')
        return

    updates = call(token, 'getUpdates', {'limit': 100, 'timeout': 0})  # no offset: nothing is marked as read
    people = collections.OrderedDict()
    for u in updates:
        m = u.get('message') or u.get('edited_message') or u.get('callback_query') or {}
        who = m.get('from') or {}
        if not who or who.get('is_bot'):
            continue
        p = people.setdefault(who['id'], {'who': who, 'count': 0, 'last': 0, 'texts': []})
        p['count'] += 1
        p['last'] = max(p['last'], m.get('date', 0))
        text = m.get('text') or m.get('data') or ''
        if text and len(p['texts']) < 3:
            p['texts'].append(text[:40])

    if not people:
        print('За последние 24 часа боту никто не писал (или эти сообщения уже кто-то забрал).')
        return
    print(f'Писали боту за последние 24 часа: {len(people)} чел., сообщений: {sum(p["count"] for p in people.values())}\n')
    for p in sorted(people.values(), key=lambda p: -p['last']):
        w = p['who']
        name = ' '.join(filter(None, [w.get('first_name'), w.get('last_name')])) or '—'
        nick = f' @{w["username"]}' if w.get('username') else ''
        when = datetime.datetime.fromtimestamp(p['last']).strftime('%d.%m %H:%M')
        print(f'  {name}{nick} · id {w["id"]} · {p["count"]} сообщ. · последнее {when} · {", ".join(p["texts"])}')


if __name__ == '__main__':
    main()
