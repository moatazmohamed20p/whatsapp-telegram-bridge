import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  getContentType,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import TelegramBot from 'node-telegram-bot-api';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { ProxyAgent } from 'undici';
import QRCode from 'qrcode';
import http from 'node:http';
import fs from 'node:fs';

const TG_TOKEN = process.env.TG_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
const TG_CHAT_ID = process.env.TG_CHAT_ID;
const WA_PHONE = (process.env.WA_PHONE || '').replace(/\D/g, '');

if (!TG_TOKEN || !TG_CHAT_ID) {
  console.error('Missing environment variables: TG_TOKEN / TG_CHAT_ID');
  process.exit(1);
}

const AUTH_DIR = process.env.AUTH_DIR || './auth';
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
const bot = new TelegramBot(TG_TOKEN, { polling: false });
const logger = pino({ level: 'silent' });
let pairingRequested = false;
let reconnectTimer = null;

const truncate = (value, max) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

async function sendText(text) {
  for (let i = 0; i < text.length; i += 4000) {
    await bot.sendMessage(TG_CHAT_ID, text.slice(i, i + 4000));
  }
}

function scheduleReconnect(delay = 5000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    start().catch((error) => {
      console.error('Restart failed:', error.message);
      scheduleReconnect(10000);
    });
  }, delay);
}

async function start() {
  fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    autoConnect: false,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    connectTimeoutMs: 60_000,
    keepAliveIntervalMs: 25_000,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    ...(proxyUrl
      ? {
          agent: new HttpsProxyAgent(proxyUrl),
          fetchAgent: new ProxyAgent(proxyUrl),
        }
      : {}),
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !sock.authState.creds.registered) {
      if (WA_PHONE) {
        if (!pairingRequested) {
          pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(WA_PHONE);
            console.log(`PAIRING_CODE=${code}`);
            console.log('Enter it in WhatsApp > Linked devices > Link with phone number instead.');
          } catch (error) {
            pairingRequested = false;
            console.error('Pairing code request failed:', error.message);
          }
        }
      } else {
        await QRCode.toFile('./qr.png', qr, { width: 720, margin: 2 });
        console.log('QR_READY=./qr.png');
      }
    }

    if (connection === 'open') {
      pairingRequested = false;
      console.log('CONNECTED');
      await sendText('WhatsApp bridge connected.').catch(() => {});
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log(`DISCONNECTED status=${statusCode || 'unknown'}`);
      pairingRequested = false;
      if (statusCode === DisconnectReason.loggedOut) {
        console.error('Logged out. Remove ./auth only if you intentionally want to link again.');
        process.exit(2);
      }
      // autoConnect:false lets Baileys reconnect this socket itself,
      // including the restartRequired close right after pairing.
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const message of messages) {
      if (!message.message || message.key.fromMe) continue;
      if (message.key.remoteJid === 'status@broadcast') continue;

      const messageType = getContentType(message.message);
      if (!messageType) continue;

      // Privacy: never extract or forward view-once or disappearing content.
      if (
        messageType === 'viewOnceMessage' ||
        messageType === 'viewOnceMessageV2' ||
        messageType === 'viewOnceMessageV2Extension' ||
        messageType === 'ephemeralMessage'
      ) {
        continue;
      }

      const sender = message.pushName || message.key.participant || message.key.remoteJid || 'Unknown';
      const timestamp = Number(message.messageTimestamp || 0) * 1000;
      const header = [
        `From: ${sender}`,
        `Type: ${messageType}`,
        `Time: ${new Date(timestamp || Date.now()).toLocaleString('ar-EG')}`,
      ].join('\n');

      try {
        if (messageType === 'conversation') {
          await sendText(`${header}\n\n${message.message.conversation || ''}`);
          continue;
        }

        if (messageType === 'extendedTextMessage') {
          await sendText(`${header}\n\n${message.message.extendedTextMessage?.text || ''}`);
          continue;
        }

        if (!['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage'].includes(messageType)) {
          continue;
        }

        const media = message.message[messageType];
        const buffer = await downloadMediaMessage(
          message,
          'buffer',
          {},
          { logger, reuploadRequest: sock.updateMediaMessage },
        );
        const caption = truncate(
          media.caption ? `${header}\n${media.caption}` : header,
          1024,
        );

        if (messageType === 'imageMessage') {
          await bot.sendPhoto(TG_CHAT_ID, buffer, { caption });
        } else if (messageType === 'videoMessage') {
          await bot.sendVideo(TG_CHAT_ID, buffer, { caption });
        } else if (messageType === 'audioMessage') {
          await bot.sendAudio(TG_CHAT_ID, buffer, { caption });
        } else {
          await bot.sendDocument(
            TG_CHAT_ID,
            buffer,
            { caption },
            { filename: media.fileName || 'document', contentType: media.mimetype },
          );
        }
      } catch (error) {
        console.error('Message forwarding failed:', error.message);
      }
    }
  });

  await sock.connect();
}

if (process.env.PORT) {
  http
    .createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'wa-tg-bridge' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    })
    .listen(Number(process.env.PORT), '0.0.0.0');
}

start().catch((error) => {
  console.error('Start failed:', error.message);
  scheduleReconnect(10000);
});
