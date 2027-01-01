# WhatsApp → Telegram Bridge

Links one WhatsApp account as a companion device with Baileys and forwards
ordinary incoming text/media to one Telegram chat.

Privacy behavior:
- View-once and disappearing messages are ignored completely.
- Status broadcasts are ignored.
- The WhatsApp auth directory is a credential. Never commit or share it.

Environment:
- `TG_TOKEN`: Telegram bot token
- `TG_CHAT_ID`: destination Telegram chat ID
- `WA_PHONE`: optional, digits with country code. Set it to request an
  8-character pairing code. Leave it empty to generate `qr.png`.
- `AUTH_DIR`: persistent auth directory, for example `/data/auth` on Render.
- `PORT`: optional health-check HTTP port, supplied by Render.

Render:
- Use a paid Starter web service or background worker with a persistent disk.
- Free web services spin down and cannot attach a persistent disk, so the
  WhatsApp session and connection are not reliable there.
