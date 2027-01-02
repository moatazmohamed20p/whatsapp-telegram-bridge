import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  getContentType,
  useMultiFileAuthState,
  fetchLatestWaWebVersion,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import TelegramBot from 'node-telegram-bot-api';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { ProxyAgent } from 'undici';
import QRCode from 'qrcode';
import http from 'node:http';
import fs from 'node:fs';

const TG_TOKEN = process.env.TG_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
const TG_CHAT_ID = String(process.env.TG_CHAT_ID || '');
const WA_PHONE = (process.env.WA_PHONE || '201144218416').replace(/\D/g, '');
const AUTH_DIR = process.env.AUTH_DIR || './auth';

if (!TG_TOKEN || !TG_CHAT_ID) {
  console.error('Missing environment variables: TG_TOKEN / TG_CHAT_ID');
  process.exit(1);
}

const proxyUrl =
  process.env.HTTPS_PROXY ||
  process.env.https_proxy ||
  process.env.HTTP_PROXY ||
  process.env.http_proxy;

const bot = new TelegramBot(TG_TOKEN, { polling: true });
const logger = pino({ level: 'silent' });

let sock = null;
let waState = 'starting';
let pairingRequested = false;
let reconnectTimer = null;
let lastPairingCode = null;
let pairingCodeAt = 0;
let pairingPromise = null;
let pairingBlockedUntil = 0;
let starting = false;
let connectedAt = null;
let forwardedCount = 0;

const viewOnceStore = new Map();

const truncate = (value, max) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

async function sendText(text, options = {}) {
  for (let i = 0; i < text.length; i += 4000) {
    await bot.sendMessage(TG_CHAT_ID, text.slice(i, i + 4000), options);
  }
}

async function sendPairingCode(code) {
  await sendText(
    [
      `كود ربط واتساب، اضغط عليه للنسخ: \`${code}\``,
      '',
      'واتساب > الأجهزة المرتبطة > ربط جهاز > الربط برقم الهاتف بدلًا من ذلك',
    ].join('\n'),
    { parse_mode: 'Markdown' },
  );
}

async function requestPairingCode(force = false) {
  if (!WA_PHONE || !sock || sock.authState.creds.registered) return null;
  const fresh = lastPairingCode && Date.now() - pairingCodeAt < 50_000;
  if (fresh && !force) return lastPairingCode;
  if (Date.now() < pairingBlockedUntil) {
    throw new Error('rate-overlimit: استنى 10 دقائق من غير ما تطلب كود تاني');
  }
  if (pairingPromise) return pairingPromise;
  pairingPromise = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    let code;
    try {
      code = await sock.requestPairingCode(WA_PHONE);
    } catch (error) {
      if (String(error.message).includes('rate-overlimit')) {
        pairingBlockedUntil = Date.now() + 10 * 60_000;
      }
      throw error;
    }
    lastPairingCode = code;
    pairingCodeAt = Date.now();
    pairingRequested = true;
    console.log(`PAIRING_CODE=${code}`);
    await sendPairingCode(code).catch(() => {});
    return code;
  })();
  try {
    return await pairingPromise;
  } finally {
    pairingPromise = null;
  }
}

function statusText() {
  const lines = [
    'حالة جسر واتساب',
    `الحالة: ${waState}`,
    `الرقم: ${WA_PHONE || 'غير محدد'}`,
    `رسائل اتبعتت: ${forwardedCount}`,
    `عروض محفوظة: ${viewOnceStore.size}`,
  ];
  if (connectedAt) lines.push(`متصل من: ${connectedAt.toLocaleString('ar-EG')}`);
  if (lastPairingCode && waState !== 'connected') {
    lines.push(`آخر كود ربط: ${lastPairingCode}`);
  }
  return lines.join('\n');
}

bot.onText(/^\/(start|help)(?:@\w+)?$/, async (msg) => {
  if (String(msg.chat.id) !== TG_CHAT_ID) return;
  await sendText(
    [
      'جسر واتساب إلى Telegram شغال.',
      '',
      '/status - حالة الاتصال',
      '/pair - عرض آخر كود ربط',
      '/help - المساعدة',
      '/sent <الرقم> <النص> <العدد> - إرسال رسالة لرقم محدد عدة مرات',
      '',
      'الرسائل العادية والعروض لمرة واحدة هتتبعت هنا تلقائيًا.',
      '',
      'للرد على عرض محفوظ: اعمل reply واكتب .عرض',
    ].join('\n'),
  ).catch(() => {});
});

bot.onText(/^\/status(?:@\w+)?$/, async (msg) => {
  if (String(msg.chat.id) !== TG_CHAT_ID) return;
  await sendText(statusText()).catch(() => {});
});

bot.onText(/^\/pair(?:@\w+)?$/, async (msg) => {
  if (String(msg.chat.id) !== TG_CHAT_ID) return;
  if (waState === 'connected') {
    await sendText('واتساب متصل بالفعل.').catch(() => {});
    return;
  }
  try {
    const code = await requestPairingCode(true);
    if (!code) {
      await sendText('لسه الاتصال بيجهز. استنى ثواني وجرّب /pair تاني.').catch(() => {});
    }
  } catch (error) {
    console.error('Pairing code request failed:', error.message);
    await sendText(`حصل خطأ أثناء إنشاء كود الربط: ${error.message}`).catch(() => {});
  }
});

bot.onText(/^\/sent\s+(\d+)\s+([\s\S]+?)\s+(\d+)$/, async (msg, match) => {
  if (String(msg.chat.id) !== TG_CHAT_ID) return;
  const phone = match[1].replace(/\D/g, '');
  const text = match[2].trim();
  const count = parseInt(match[3], 10);
  if (!phone || !text || !Number.isFinite(count) || count < 1 || count > 500) {
    await sendText('الصيغة: /sent <الرقم> <النص> <العدد> (العدد بين 1 و 500)').catch(() => {});
    return;
  }
  if (!sock || waState !== 'connected') {
    await sendText('واتساب مش متصل.').catch(() => {});
    return;
  }
  const jid = `${phone}@s.whatsapp.net`;
  await sendText(`هبدأ أبعت ${count} رسالة إلى ${phone}...`).catch(() => {});
  for (let i = 0; i < count; i++) {
    try {
      await sock.sendMessage(jid, { text });
      forwardedCount += 1;
      await new Promise((r) => setTimeout(r, 300));
    } catch (error) {
      console.error(`Send ${i + 1}/${count} failed:`, error.message);
      await sendText(`فشل عند الرسالة ${i + 1}: ${error.message}`).catch(() => {});
      break;
    }
  }
  await sendText(`تم إرسال ${count} رسالة إلى ${phone}.`).catch(() => {});
});

bot.onText(/^\.عرض$/, async (msg) => {
  if (String(msg.chat.id) !== TG_CHAT_ID) return;
  const replyTo = msg.reply_to_message;
  if (!replyTo) {
    await sendText('لازم تعمل reply على رسالة العرض اللي عايز تشوفها.').catch(() => {});
    return;
  }
  const key = String(replyTo.message_id);
  const stored = viewOnceStore.get(key);
  if (!stored) {
    await sendText('مفيش عرض محفوظ لهذه الرسالة.').catch(() => {});
    return;
  }
  try {
    if (stored.type === 'image') {
      await bot.sendPhoto(TG_CHAT_ID, stored.buffer, {
        caption: stored.caption || '(عرض لمرة واحدة)',
      });
    } else if (stored.type === 'video') {
      await bot.sendVideo(TG_CHAT_ID, stored.buffer, {
        caption: stored.caption || '(عرض لمرة واحدة)',
      });
    } else if (stored.type === 'audio') {
      await bot.sendAudio(TG_CHAT_ID, stored.buffer, {
        caption: stored.caption || '(عرض لمرة واحدة)',
      });
    }
    forwardedCount += 1;
  } catch (error) {
    console.error('View once resend failed:', error.message);
    await sendText(`فشل إعادة إرسال العرض: ${error.message}`).catch(() => {});
  }
});

bot.onText(/^\.ارسال\s+([\s\S]+?)\s+(\d+)$/, async (msg, match) => {
  if (String(msg.chat.id) !== TG_CHAT_ID) return;
  const text = match[1].trim();
  const count = parseInt(match[2], 10);
  if (!text || !Number.isFinite(count) || count < 1 || count > 500) {
    await sendText('الصيغة: .ارسال <النص> <العدد> (العدد بين 1 و 500)').catch(() => {});
    return;
  }
  if (!sock || waState !== 'connected') {
    await sendText('واتساب مش متصل.').catch(() => {});
    return;
  }
  const lastEntry = [...viewOnceStore.values()].pop();
  const targetJid = lastEntry?.jid;
  if (!targetJid) {
    await sendText('مش عارف أبعت لمين.').catch(() => {});
    return;
  }
  await sendText(`هبدأ أبعت ${count} رسالة...`).catch(() => {});
  for (let i = 0; i < count; i++) {
    try {
      await sock.sendMessage(targetJid, { text });
      forwardedCount += 1;
      await new Promise((r) => setTimeout(r, 300));
    } catch (error) {
      console.error(`Send ${i + 1}/${count} failed:`, error.message);
      await sendText(`فشل عند الرسالة ${i + 1}: ${error.message}`).catch(() => {});
      break;
    }
  }
  await sendText(`تم إرسال ${count} رسالة.`).catch(() => {});
});

bot.on('polling_error', (error) => {
  if (error.code === 'ETELEGRAM' && error.message.includes('409')) return;
  console.error('Telegram polling error:', error.message);
});

function scheduleReconnect(delay = 5000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    start().catch((error) => {
      console.error('Restart failed:', error.message);
      waState = 'restart_failed';
      scheduleReconnect(10000);
    });
  }, delay);
}

async function start() {
  if (starting) return;
  starting = true;
  waState = 'connecting';
  fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  let waVersion = undefined;
  try {
    const result = await fetchLatestWaWebVersion();
    if (result && result.version) waVersion = result.version;
  } catch (e) {
    console.error('Version fetch failed, using default:', e.message);
  }

  sock = makeWASocket({
    auth: state,
    version: waVersion,
    autoConnect: false,
    logger,
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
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
      waState = 'waiting_pairing';
      if (WA_PHONE) {
        try {
          await requestPairingCode(false);
        } catch (error) {
          pairingRequested = false;
          console.error('Pairing code request failed:', error.message);
        }
      } else {
        await QRCode.toFile('./qr.png', qr, { width: 720, margin: 2 });
        console.log('QR_READY=./qr.png');
      }
    }

    if (connection === 'open') {
      waState = 'connected';
      connectedAt = new Date();
      pairingRequested = false;
      lastPairingCode = null;
      console.log('CONNECTED');
      await sendText('تم ربط واتساب بنجاح. الرسائل العادية والعروض هتوصل هنا.').catch(() => {});
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log(`DISCONNECTED status=${statusCode || 'unknown'}`);
      pairingRequested = false;

      if (statusCode === DisconnectReason.loggedOut) {
        waState = 'logged_out';
        console.error('Logged out. A fresh pairing is required.');
        await sendText('واتساب فصل الربط. هجهز كود ربط جديد تلقائيًا.').catch(() => {});
        try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch {}
        lastPairingCode = null;
        pairingCodeAt = 0;
        scheduleReconnect(3000);
        return;
      }

      if (statusCode === DisconnectReason.restartRequired) {
        waState = 'restarting';
        scheduleReconnect(1000);
        return;
      }

      waState = 'disconnected';
      scheduleReconnect(5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const message of messages) {
      if (!message.message || message.key.fromMe) continue;
      if (message.key.remoteJid === 'status@broadcast') continue;

      const messageType = getContentType(message.message);
      if (!messageType) continue;

      const sender =
        message.pushName ||
        message.key.participant ||
        message.key.remoteJid ||
        'Unknown';
      const timestamp = Number(message.messageTimestamp || 0) * 1000;
      const jid = message.key.remoteJid;

      if (
        messageType === 'viewOnceMessage' ||
        messageType === 'viewOnceMessageV2' ||
        messageType === 'viewOnceMessageV2Extension'
      ) {
        try {
          const inner =
            message.message[messageType]?.message ||
            message.message[messageType];
          if (!inner) continue;
          const innerType = getContentType(inner);
          if (!innerType) continue;
          const innerMedia = inner[innerType];
          const buffer = await downloadMediaMessage(
            message,
            'buffer',
            {},
            { logger, reuploadRequest: sock.updateMediaMessage },
          );
          const caption = innerMedia?.caption
            ? `من: ${sender}\n${innerMedia.caption}`
            : `من: ${sender}\n(عرض لمرة واحدة)`;
          let sentMsg;
          if (innerType === 'imageMessage') {
            sentMsg = await bot.sendPhoto(TG_CHAT_ID, buffer, { caption });
          } else if (innerType === 'videoMessage') {
            sentMsg = await bot.sendVideo(TG_CHAT_ID, buffer, { caption });
          } else if (innerType === 'audioMessage') {
            sentMsg = await bot.sendAudio(TG_CHAT_ID, buffer, { caption });
          } else {
            continue;
          }
          viewOnceStore.set(String(sentMsg.message_id), {
            type: innerType === 'imageMessage' ? 'image'
              : innerType === 'videoMessage' ? 'video'
              : 'audio',
            buffer,
            caption,
            jid,
            savedAt: Date.now(),
          });
          forwardedCount += 1;
        } catch (error) {
          console.error('View once forward failed:', error.message);
        }
        continue;
      }

      if (messageType === 'ephemeralMessage') {
        continue;
      }

      const header = [
        `من: ${sender}`,
        `النوع: ${messageType}`,
        `الوقت: ${new Date(timestamp || Date.now()).toLocaleString('ar-EG')}`,
      ].join('\n');

      try {
        if (messageType === 'conversation') {
          await sendText(`${header}\n\n${message.message.conversation || ''}`);
          forwardedCount += 1;
          continue;
        }

        if (messageType === 'extendedTextMessage') {
          await sendText(
            `${header}\n\n${message.message.extendedTextMessage?.text || ''}`,
          );
          forwardedCount += 1;
          continue;
        }

        if (messageType === 'locationMessage') {
          const loc = message.message.locationMessage;
          await bot.sendLocation(TG_CHAT_ID, loc.degreesLatitude, loc.degreesLongitude);
          await sendText(header);
          forwardedCount += 1;
          continue;
        }

        if (
          ![
            'imageMessage',
            'videoMessage',
            'audioMessage',
            'documentMessage',
            'stickerMessage',
          ].includes(messageType)
        ) {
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
        } else if (messageType === 'stickerMessage') {
          await bot.sendSticker(TG_CHAT_ID, buffer);
          await sendText(header);
        } else {
          await bot.sendDocument(
            TG_CHAT_ID,
            buffer,
            { caption },
            {
              filename: media.fileName || 'document',
              contentType: media.mimetype,
            },
          );
        }
        forwardedCount += 1;
      } catch (error) {
        console.error('Message forwarding failed:', error.message);
      }
    }
  });

  try {
    await sock.connect();
  } finally {
    starting = false;
  }
}

if (process.env.PORT) {
  http
    .createServer((req, res) => {
      if (req.url === '/health' || req.url === '/') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            service: 'wa-tg-bridge',
            whatsapp: waState,
            forwarded: forwardedCount,
            viewOnceCached: viewOnceStore.size,
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    })
    .listen(Number(process.env.PORT), '0.0.0.0');
}

start().catch((error) => {
  console.error('Start failed:', error.message);
  waState = 'start_failed';
  scheduleReconnect(10000);
});
