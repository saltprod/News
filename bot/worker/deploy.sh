#!/usr/bin/env bash
# Puts the bot's server on Cloudflare Workers (free plan) and points the bot at it.
# Run it in your own Terminal:   bash bot/worker/deploy.sh
# Safe to run again: it reuses the database, updates the code and the secrets.
set -euo pipefail
cd "$(dirname "$0")"
W="npx --yes wrangler@4"
say(){ printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1/6 Вход в Cloudflare"
if ! $W whoami 2>/dev/null | grep -q "You are logged in"; then
  echo "Откроется браузер: войдите в Cloudflare (или зарегистрируйтесь бесплатно) и нажмите Allow."
  $W login
fi

say "2/6 База данных"
DB_ID=$($W d1 list --json 2>/dev/null | python3 -c "import json,sys; print(next((d['uuid'] for d in json.load(sys.stdin) if d['name']=='cryptotradr-bot'), ''))")
if [ -z "$DB_ID" ]; then
  DB_ID=$($W d1 create cryptotradr-bot 2>&1 | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
fi
[ -n "$DB_ID" ] || { echo "Не удалось создать базу. Запустите скрипт ещё раз."; exit 1; }
sed -i '' -E "s/^database_id = \"[^\"]*\"/database_id = \"$DB_ID\"/" wrangler.toml
$W d1 migrations apply cryptotradr-bot --remote

say "3/6 Токен бота"
read -r -s -p "Вставьте токен от @BotFather (ввод скрыт) и нажмите Enter: " RAW; echo
TOKEN=$(printf '%s' "$RAW" | grep -oE '[0-9]{6,}:[A-Za-z0-9_-]{30,}' | head -1 || true)
[ -n "$TOKEN" ] || { echo "Не нашёл токен во введённом тексте. Он выглядит как 123456789:AAH…"; exit 1; }
curl -s "https://api.telegram.org/bot$TOKEN/getMe" | grep -q '"ok":true' || { echo "Telegram не принял токен. Скопируйте его заново: @BotFather → /mybots → бот → API Token."; exit 1; }

ADMIN_ID=$(cat ../.chat_id 2>/dev/null || true)
if [ -z "$ADMIN_ID" ]; then read -r -p "Ваш Telegram id (пришлёт @userinfobot): " ADMIN_ID; fi
[[ "$ADMIN_ID" =~ ^[0-9]+$ ]] || { echo "id — это число"; exit 1; }
SECRET=$(openssl rand -hex 24)

say "4/6 Публикация сервера"
# `script` keeps the terminal interactive: on a new account Cloudflare asks to pick a workers.dev name
LOG=$(mktemp)
script -q "$LOG" $W deploy || { echo "Публикация не удалась — текст ошибки выше."; exit 1; }
URL=$(tr -d '\r' < "$LOG" | grep -oE 'https://[a-z0-9.-]+\.workers\.dev' | tail -1); rm -f "$LOG"
[ -n "$URL" ] || { echo "Не нашёл адрес сервера в ответе Cloudflare."; exit 1; }

say "5/6 Секреты (хранятся в Cloudflare, не в файлах)"
printf '%s' "$TOKEN"    | $W secret put BOT_TOKEN >/dev/null
printf '%s' "$ADMIN_ID" | $W secret put ADMIN_ID >/dev/null
printf '%s' "$SECRET"   | $W secret put WEBHOOK_SECRET >/dev/null
unset RAW TOKEN
sleep 5 # secrets reach the edge

say "6/6 Подключение бота к серверу"
for i in 1 2 3; do
  RES=$(curl -s -X POST "$URL/setup" -H "X-Setup-Secret: $SECRET") && echo "$RES" | grep -q '"setWebhook":{"ok":true' && break
  sleep 5
done
echo "$RES" | grep -q '"setWebhook":{"ok":true' || { echo "Telegram ответил: $RES"; exit 1; }
printf '%s\n' "$URL" > .deployed-url

say "Готово: $URL"
echo "Напишите боту /start — у вас появится кнопка «🛡 Админ», а команда /users покажет, кто пишет боту."
