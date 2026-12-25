#!/usr/bin/env python3
"""One-time setup of the Telegram bot for «Моя лента» — no server needed.

What it does, through the Bot API:
  1. the menu button next to the message field opens the app;
  2. the bot's description and short description;
  3. sends you a formatted message with coloured buttons (News, Signals, Calculator, Journal,
     copy the bot's link), with a send effect, pins it and removes the bot's previous pinned one.

Before running: write /start to the bot in Telegram, so it knows your chat.
Run:  python3 bot/setup.py
The token is asked for without echo (or taken from BOT_TOKEN) and is never saved.
Options: --chat-id N (skip the lookup), --no-pin, --no-effect, --app-url URL.
"""
import argparse, getpass, json, os, re, sys, time, urllib.error, urllib.request

APP_URL = 'https://saltprod.github.io/News/'
CHAT_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), '.chat_id')  # git-ignored
# Send effect 🎉. Telegram doesn't document effect ids; if this one is refused, the message goes without it.
EFFECT_ID = '5046509860389126442'


def pinned_text(username):
    now = int(time.time())
    return (
        '<b>📊 Моя лента</b>\n'
        'Новости на русском, крипто-сигналы и инструменты трейдера — в одном приложении.\n\n'
        '<blockquote expandable><b>Что внутри</b>\n'
        '📰 <b>Новости</b> — 31 источник, перевод на русский, полный текст статей\n'
        '📈 <b>Сигналы</b> — 12 монет Binance: RSI, MACD, скользящие средние, график\n'
        '🧮 <b>Калькулятор</b> — размер позиции по депозиту, риску и стопу\n'
        '📒 <b>Дневник</b> — сделки, процент прибыльных и итог; виден на всех ваших устройствах'
        '</blockquote>\n\n'
        '<i>Сигналы — подсказка по индикаторам, а не инвестиционная рекомендация.</i>\n'
        f'Обновлено <tg-time unix="{now}" format="D">{time.strftime("%d.%m.%Y", time.localtime(now))}</tg-time>'
    )


def keyboard(url, username):
    button = lambda text, tab, style=None: {'text': text, 'web_app': {'url': f'{url}?tab={tab}'}, **({'style': style} if style else {})}
    return {'inline_keyboard': [
        [button('📰 Новости', 'news', 'primary'), button('📈 Сигналы', 'trade', 'success')],
        [button('🧮 Калькулятор', 'calc'), button('📒 Дневник', 'journal')],
        [{'text': '🔗 Скопировать ссылку на бота', 'copy_text': {'text': f'https://t.me/{username}'}}],
    ]}
API_BASE = os.environ.get('TG_API', 'https://api.telegram.org')  # overridable for tests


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


def call(token, method, payload=None, quiet=False):
    req = urllib.request.Request(f'{API_BASE}/bot{token}/{method}', data=json.dumps(payload or {}).encode(),
                                 headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            body = json.load(r)
    except urllib.error.HTTPError as e:
        body = json.load(e)
    if not body.get('ok'):
        if quiet:
            return None
        raise SystemExit(explain(method, body))
    return body['result']


def find_chat(token):
    try:
        updates = call(token, 'getUpdates', {'limit': 100, 'allowed_updates': ['message']})
    except SystemExit as e:
        if 'webhook' in str(e).lower():
            raise SystemExit('У бота настроен вебхук, поэтому чат не найти автоматически. '
                             'Запустите с --chat-id <ваш id> (узнать: @userinfobot).')
        raise
    chats = [u['message']['chat'] for u in updates if u.get('message', {}).get('chat', {}).get('type') == 'private']
    if not chats:
        raise SystemExit('Не нашёл ваш чат с ботом. Напишите боту /start в Telegram и запустите скрипт снова.')
    return chats[-1]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--chat-id', type=int)
    ap.add_argument('--no-pin', action='store_true', help='не отправлять сообщение с кнопками')
    ap.add_argument('--no-effect', action='store_true', help='без анимации при отправке')
    ap.add_argument('--app-url', default=APP_URL)
    args = ap.parse_args()
    url = args.app_url if args.app_url.endswith('/') else args.app_url + '/'

    token = read_token()

    me = call(token, 'getMe')
    print(f'Бот: @{me["username"]}')

    call(token, 'setChatMenuButton', {'menu_button': {'type': 'web_app', 'text': 'Открыть', 'web_app': {'url': url}}})
    print('✓ Кнопка меню «Открыть»')

    call(token, 'setMyShortDescription', {'short_description': 'Новости на русском, крипто-сигналы, калькулятор риска и дневник сделок.'})
    call(token, 'setMyDescription', {'description':
        'Моя лента — новости с переводом на русский, сигналы по 12 криптовалютам, калькулятор позиции и дневник сделок.\n\n'
        'Нажмите «Открыть» внизу. Сигналы — подсказка по индикаторам, а не инвестиционная рекомендация.'})
    print('✓ Описание бота')

    if args.no_pin:
        return
    if args.chat_id:
        chat = {'id': args.chat_id}
    else:
        try:
            chat = find_chat(token)
        except SystemExit:
            if not os.path.exists(CHAT_FILE):
                raise
            chat = {'id': int(open(CHAT_FILE).read().strip())}  # the chat found on an earlier run
    with open(CHAT_FILE, 'w') as f:
        f.write(str(chat['id']))

    # The bot's own pinned message from an earlier run, to replace
    info = call(token, 'getChat', {'chat_id': chat['id']}, quiet=True) or {}
    old = info.get('pinned_message')
    old_id = old['message_id'] if old and old.get('from', {}).get('id') == me['id'] else None

    payload = {
        'chat_id': chat['id'],
        'text': pinned_text(me['username']),
        'parse_mode': 'HTML',
        'link_preview_options': {'is_disabled': True},
        'reply_markup': keyboard(url, me['username']),
    }
    msg = None if args.no_effect else call(token, 'sendMessage', {**payload, 'message_effect_id': EFFECT_ID}, quiet=True)
    if msg is None:
        if not args.no_effect:
            print('  (эффект не принят — отправляю без него)')
        msg = call(token, 'sendMessage', payload)
    call(token, 'pinChatMessage', {'chat_id': chat['id'], 'message_id': msg['message_id'], 'disable_notification': True})
    print(f'✓ Новое сообщение с кнопками закреплено в чате с {chat.get("first_name") or chat["id"]}')
    if old_id and old_id != msg['message_id']:
        if call(token, 'deleteMessage', {'chat_id': chat['id'], 'message_id': old_id}, quiet=True):
            print('✓ Старое сообщение удалено')
        else:
            call(token, 'unpinChatMessage', {'chat_id': chat['id'], 'message_id': old_id}, quiet=True)
            print('  Старое сообщение откреплено (удалить его Telegram даёт только в течение 48 часов)')


if __name__ == '__main__':
    main()
