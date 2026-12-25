#!/usr/bin/env python3
"""One-time setup of the Telegram bot for «Моя лента» — no server needed.

What it does, through the Bot API:
  1. the menu button next to the message field opens the app;
  2. the bot's description and short description;
  3. sends you a message with buttons (News, Signals, Calculator, Journal) and pins it.

Before running: write /start to the bot in Telegram, so it knows your chat.
Run:  python3 bot/setup.py
The token is asked for without echo (or taken from BOT_TOKEN) and is never saved.
Options: --chat-id N (skip the lookup), --no-pin, --app-url URL.
"""
import argparse, getpass, json, os, sys, urllib.error, urllib.request

APP_URL = 'https://saltprod.github.io/News/'
API_BASE = os.environ.get('TG_API', 'https://api.telegram.org')  # overridable for tests


def call(token, method, payload=None):
    req = urllib.request.Request(f'{API_BASE}/bot{token}/{method}', data=json.dumps(payload or {}).encode(),
                                 headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            body = json.load(r)
    except urllib.error.HTTPError as e:
        body = json.load(e)
    if not body.get('ok'):
        raise SystemExit(f'Ошибка {method}: {body.get("description", body)}')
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
    ap.add_argument('--app-url', default=APP_URL)
    args = ap.parse_args()
    url = args.app_url if args.app_url.endswith('/') else args.app_url + '/'

    token = os.environ.get('BOT_TOKEN') or getpass.getpass('Токен бота от @BotFather (ввод скрыт): ').strip()
    if ':' not in token:
        raise SystemExit('Это не похоже на токен бота: он выглядит как 123456789:AA…')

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
    chat = {'id': args.chat_id, 'first_name': str(args.chat_id)} if args.chat_id else find_chat(token)
    button = lambda text, tab: {'text': text, 'web_app': {'url': f'{url}?tab={tab}'}}
    msg = call(token, 'sendMessage', {
        'chat_id': chat['id'],
        'text': 'Моя лента: новости, сигналы, калькулятор риска и дневник сделок. Кнопки открывают нужный раздел.',
        'disable_notification': True,
        'reply_markup': {'inline_keyboard': [
            [button('📰 Новости', 'news'), button('📈 Сигналы', 'trade')],
            [button('🧮 Калькулятор', 'calc'), button('📒 Дневник', 'journal')],
        ]},
    })
    call(token, 'pinChatMessage', {'chat_id': chat['id'], 'message_id': msg['message_id'], 'disable_notification': True})
    print(f'✓ Сообщение с кнопками закреплено в чате с {chat.get("first_name") or chat["id"]}')


if __name__ == '__main__':
    main()
