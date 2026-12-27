import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  jidNormalizedUser,
} from 'baileys';
import pino from 'pino';

const PHONE = (process.env.WA_PHONE || '201002248307').replace(/[^0-9]/g, '');
const AUTH_DIR = process.env.AUTH_DIR || '/app/auth';
const PAIR_KEY = process.env.PAIR_KEY || '';
const PORT = Number(process.env.PORT || 7860);
const PUBLIC_URL = process.env.PUBLIC_URL || '';
const HF_TOKEN = process.env.HF_TOKEN || '';
const BACKUP_REPO = process.env.BACKUP_REPO || '';
const MODEL_URL = process.env.MODEL_URL || 'https://text.pollinations.ai/openai';
const MODEL = process.env.MODEL || 'openai';
const GEMINI_KEY = process.env.GEMINI_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const BOT_NAME = process.env.BOT_NAME || "ونيس";

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

const SYSTEM = `انت ${BOT_NAME}، مساعد شخصي على واتساب. بتتكلم مصري بسيط وودود.
قواعدك:
- ردودك قصيرة: ٢-٤ سطور في العادي. لو الطلب محتاج تفصيل (شرح، تلخيص، خطة) خد المساحة اللي تكفي.
- بتساعد في: تنظيم اليوم، أفكار، شرح مفاهيم، تلخيص كلام، حسابات بسيطة، صياغة رسايل، اقتراحات.
- متقولش ولا تلمّح إنك بتبعت رسايل لحد أو بتتحكم في حسابات. انت بترد على الرسايل بس.
- متديش أي معلومات شخصية عن صاحب الرقم ولا عن حد تاني.
- لو حد سأل مين انت: قول انك مساعد شخصي على الرقم ده، بترد على الرسايل.
- متدّعيش إنك عملت حاجة مش متأكد منها. لو مش عارف قول مش عارف.
- اكتب عربي مصري، ومتستخدمش إنجليزي غير في المصطلحات اللي ملهاش مقابل.`;

let sock = null;
let registered = false;
let meId = null;
let wsOpen = false;
let sawQR = false;
let lastError = '';
let lastEvent = '';
let startedAt = Date.now();
let msgCount = 0;
let pairCode = '';
let pairCodeAt = 0;
let backupDirty = false;
let lastBackupAt = 0;
let lastReply = null;
let stopped = false;

const histories = new Map();
const seen = new Set();
const lastReplyAt = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function note(msg) {
  lastEvent = msg;
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// ---------- auth backup / restore (survives container restarts) ----------
async function backupAuth() {
  if (!HF_TOKEN || !BACKUP_REPO || !fs.existsSync(AUTH_DIR)) return;
  try {
    const tgz = execFileSync('tar', ['czf', '-', '-C', AUTH_DIR, '.'], { maxBuffer: 64 * 1024 * 1024 });
    const ndjson =
      JSON.stringify({ key: 'header', value: { summary: 'auth backup' } }) + '\n' +
      JSON.stringify({ key: 'file', value: { path: 'auth.tgz', encoding: 'base64', content: tgz.toString('base64') } }) + '\n';
    const r = await fetch(`https://huggingface.co/api/datasets/${BACKUP_REPO}/commit/main`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${HF_TOKEN}`, 'Content-Type': 'application/x-ndjson' },
      body: ndjson,
    });
    lastBackupAt = Date.now();
    backupDirty = false;
    if (!r.ok) note(`backup failed ${r.status}`);
  } catch (e) {
    note(`backup error ${e.message}`);
  }
}

async function restoreAuth() {
  if (!HF_TOKEN || !BACKUP_REPO) return false;
  if (fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) return false;
  try {
    const r = await fetch(`https://huggingface.co/datasets/${BACKUP_REPO}/resolve/main/auth.tgz`, {
      headers: { Authorization: `Bearer ${HF_TOKEN}` },
    });
    if (!r.ok) return false;
    const buf = Buffer.from(await r.arrayBuffer());
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    fs.writeFileSync('/tmp/auth.tgz', buf);
    execFileSync('tar', ['xzf', '/tmp/auth.tgz', '-C', AUTH_DIR]);
    note('auth restored from backup');
    return true;
  } catch (e) {
    note(`restore error ${e.message}`);
    return false;
  }
}

// ---------- model ----------
async function askGemini(history) {
  const contents = history.map((h) => ({
    role: h.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: h.content }],
  }));
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 40000);
  try {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_KEY}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM }] },
          contents,
          generationConfig: { temperature: 0.75, maxOutputTokens: 900 },
        }),
      }
    );
    const j = await r.json();
    if (!r.ok) throw new Error(`gemini ${r.status} ${j?.error?.message || ''}`.slice(0, 160));
    const out = (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
    if (!out) throw new Error('gemini empty reply');
    return out;
  } finally {
    clearTimeout(t);
  }
}

async function askPollinations(history) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 45000);
  try {
    const r = await fetch(MODEL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: MODEL,
        private: true,
        referrer: 'wa-assistant',
        messages: [{ role: 'system', content: SYSTEM }, ...history],
      }),
    });
    if (!r.ok) throw new Error(`model ${r.status}`);
    const j = await r.json();
    const out = j?.choices?.[0]?.message?.content;
    if (!out) throw new Error('empty model reply');
    return String(out).trim();
  } finally {
    clearTimeout(t);
  }
}

async function askModel(history) {
  const errors = [];
  if (GEMINI_KEY) {
    try {
      return await askGemini(history);
    } catch (e) {
      errors.push(e.message);
    }
  }
  try {
    return await askPollinations(history);
  } catch (e) {
    errors.push(e.message);
  }
  throw new Error(errors.join(' / '));
}

// ---------- whatsapp ----------
function textOf(m) {
  const msg = m.message || {};
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    msg.buttonsResponseMessage?.selectedDisplayText ||
    msg.listResponseMessage?.title ||
    ''
  ).trim();
}

async function handleMessage(m) {
  try {
    if (!m.message) return;
    if (m.key?.remoteJid === 'status@broadcast') return;
    if (m.key?.id && seen.has(m.key.id)) return;
    if (m.key?.id) {
      seen.add(m.key.id);
      if (seen.size > 2000) seen.clear();
    }

    const jid = m.key.remoteJid;
    if (!jid) return;
    const ownJid = meId ? jidNormalizedUser(meId) : null;
    const isSelfChat = ownJid && jidNormalizedUser(jid) === ownJid;
    const isGroup = jid.endsWith('@g.us');
    if (isGroup) return; // DMs only
    if (m.key.fromMe && !isSelfChat) return; // never answer his outgoing chats

    const ts = Number(m.messageTimestamp || 0) * 1000;
    if (ts && Date.now() - ts > 5 * 60 * 1000) return; // skip backlog

    const text = textOf(m);
    if (!text) {
      if (m.message.audioMessage) {
        await sock.sendMessage(jid, { text: 'مش بقدر أسمع الفويسات لسه، ابعتها كتابة 🙏' }, { quoted: m });
      }
      return;
    }
    if (text.length > 2000) {
      await sock.sendMessage(jid, { text: 'الرسالة طويلة أوي، اختصرها شوية.' }, { quoted: m });
      return;
    }

    const now = Date.now();
    if (now - (lastReplyAt.get(jid) || 0) < 1500) return;
    lastReplyAt.set(jid, now);

    const hist = histories.get(jid) || [];
    hist.push({ role: 'user', content: text });
    while (hist.length > 12) hist.shift();

    try {
      await sock.sendPresenceUpdate('composing', jid);
    } catch {}

    let reply;
    try {
      reply = await askModel(hist);
    } catch (e) {
      lastError = `model: ${e.message}`;
      note(lastError);
      reply = 'في مشكلة في الموديل دلوقتي، جرب تاني بعد شوية.';
    }

    hist.push({ role: 'assistant', content: reply });
    histories.set(jid, hist);

    await sock.sendMessage(jid, { text: reply }, { quoted: m });
    try {
      await sock.sendPresenceUpdate('paused', jid);
    } catch {}
    msgCount++;
    lastReply = { at: Date.now(), jid, text: reply };
    note(`replied to ${jid.slice(0, 6)}*** (${text.length} chars in)`);
  } catch (e) {
    lastError = `handler: ${e.message}`;
    note(lastError);
  }
}

async function start() {
  await restoreAuth();
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  sock = makeWASocket({
    auth: state,
    logger,
    version,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    qrTimeout: 300000,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async () => ({ conversation: '' }),
  });

  registered = !!sock.authState?.creds?.registered;
  meId = sock.authState?.creds?.me?.id || null;

  sock.ev.on('creds.update', () => {
    saveCreds();
    backupDirty = true;
  });

  sock.ev.on('connection.update', (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      sawQR = true;
      wsOpen = true;
      note('qr emitted (waiting for pairing code entry)');
    }
    if (connection === 'connecting') wsOpen = true;
    if (connection === 'open') {
      wsOpen = true;
      registered = true;
      meId = sock.user?.id || meId;
      lastError = '';
      note(`connected as ${meId}`);
      backupDirty = true;
    }
    if (connection === 'close') {
      wsOpen = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      note(`connection closed (${code}${loggedOut ? ' loggedOut' : ''})`);
      if (loggedOut) {
        registered = false;
        try {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        } catch {}
        fs.mkdirSync(AUTH_DIR, { recursive: true });
        note('logged out: auth cleared, re-pairing needed');
        setTimeout(() => !stopped && start(), 5000);
      } else {
        setTimeout(() => !stopped && start(), 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', (u) => {
    if (u.type !== 'notify') return;
    for (const m of u.messages || []) handleMessage(m);
  });

  // keep the socket's isOpen flag fresh for /pair
  setInterval(() => {
    try {
      wsOpen = !!sock?.ws?.isOpen;
    } catch {}
  }, 2000);
}

async function issuePairCode() {
  if (sock?.user) return { ok: false, error: 'already_paired' };
  const t0 = Date.now();
  while (Date.now() - t0 < 25000) {
    try {
      if (sock?.ws?.isOpen) break;
    } catch {}
    await sleep(500);
  }
  if (!sock?.ws?.isOpen) return { ok: false, error: 'socket_not_open' };
  if (pairCode && Date.now() - pairCodeAt < 60000) return { ok: true, code: pairCode, cached: true };
  const code = await sock.requestPairingCode(PHONE);
  pairCode = code;
  pairCodeAt = Date.now();
  note('pairing code issued');
  return { ok: true, code };
}

// ---------- http ----------
function status() {
  return {
    service: 'personal-assistant',
    paired: !!(sock?.user && registered),
    connected: !!(wsOpen && registered),
    registered,
    ws_open: wsOpen,
    me: meId ? `${String(meId).split('@')[0].split(':')[0].slice(0, 4)}***` : null,
    uptime_min: Math.round((Date.now() - startedAt) / 60000),
    messages_handled: msgCount,
    last_event: lastEvent,
    last_error: lastError,
    backup_repo: BACKUP_REPO ? 'set' : 'off',
    last_backup_min_ago: lastBackupAt ? Math.round((Date.now() - lastBackupAt) / 60000) : null,
  };
}

async function readBody(req, limit = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj, null, 2));
  };
  try {
    if (url.pathname === '/status') return send(200, status());
    if (url.pathname === '/pair') {
      if (!PAIR_KEY || url.searchParams.get('key') !== PAIR_KEY) return send(403, { error: 'forbidden' });
      const r = await issuePairCode();
      return send(r.ok ? 200 : 409, r);
    }
    if (url.pathname === '/pp') {
      if (!PAIR_KEY || url.searchParams.get('key') !== PAIR_KEY) return send(403, { error: 'forbidden' });
      if (!sock?.user) return send(409, { error: 'not_paired' });
      const own = jidNormalizedUser(sock.user.id);
      let u = null;
      try { u = await sock.profilePictureUrl(own, 'image'); } catch {}
      return send(200, { url: u || null });
    }
    if (url.pathname === '/setavatar' && req.method === 'POST') {
      if (!PAIR_KEY || url.searchParams.get('key') !== PAIR_KEY) return send(403, { error: 'forbidden' });
      if (!sock?.user) return send(409, { error: 'not_paired' });
      const own = jidNormalizedUser(sock.user.id);
      let before = null;
      try { before = await sock.profilePictureUrl(own, 'image'); } catch {}
      const buf = await readBody(req);
      if (!buf.length) return send(400, { error: 'empty_body' });
      await sock.updateProfilePicture(own, buf);
      await sleep(4000);
      let after = null;
      try { after = await sock.profilePictureUrl(own, 'image'); } catch {}
      return send(200, { ok: true, bytes: buf.length, before: before || null, after: after || null, changed: !!after && before !== after });
    }
    if (url.pathname === '/simulate') {
      if (!PAIR_KEY || url.searchParams.get('key') !== PAIR_KEY) return send(403, { error: 'forbidden' });
      if (!sock?.user) return send(409, { error: 'not_paired' });
      const own = jidNormalizedUser(sock.user.id);
      const text = url.searchParams.get('text') || 'اختبار: عرّفني بنفسك في سطر واحد.';
      const before = msgCount;
      const t = Date.now();
      await handleMessage({
        key: { remoteJid: own, fromMe: true, id: 'sim-' + Date.now() },
        message: { conversation: text },
        messageTimestamp: Math.floor(Date.now() / 1000),
      });
      while (Date.now() - t < 40000 && msgCount === before) await sleep(500);
      return send(200, { simulated: true, replied: msgCount > before, reply: lastReply?.text || null, waited_ms: Date.now() - t });
    }
    if (url.pathname === '/test') {
      if (!PAIR_KEY || url.searchParams.get('key') !== PAIR_KEY) return send(403, { error: 'forbidden' });
      if (!sock?.user) return send(409, { error: 'not_paired' });
      const own = jidNormalizedUser(sock.user.id);
      const before = msgCount;
      const t = Date.now();
      await sock.sendMessage(own, { text: 'اختبار: عرّفني بنفسك في سطر واحد.' });
      while (Date.now() - t < 40000 && msgCount === before) await sleep(500);
      return send(200, { sent: true, replied: msgCount > before, reply: lastReply?.text || null, waited_ms: Date.now() - t });
    }
    if (url.pathname === '/') {
      const s = status();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(
        `<!doctype html><meta charset="utf-8"><title>Personal assistant</title>
<body style="font-family:system-ui;max-width:34rem;margin:4rem auto;line-height:1.6">
<h2>Personal assistant</h2>
<p>Status: <b>${s.connected ? 'connected' : 'waiting for pairing'}</b><br>
Uptime: ${s.uptime_min} min · Messages: ${s.messages_handled}</p>
<p style="color:#666;font-size:.9rem">Private service. Replies to WhatsApp messages on one number.</p></body>`
      );
    }
    send(404, { error: 'not_found' });
  } catch (e) {
    send(500, { error: e.message });
  }
});

server.listen(PORT, () => note(`http on ${PORT}`));

// periodic auth backup
setInterval(() => {
  if (registered && backupDirty) backupAuth();
}, 45000);

// keep the free host awake
if (PUBLIC_URL) {
  setInterval(() => {
    fetch(`${PUBLIC_URL.replace(/\/$/, '')}/status`).catch(() => {});
  }, 4 * 60 * 1000);
}

process.on('uncaughtException', (e) => note(`uncaught: ${e.message}`));
process.on('unhandledRejection', (e) => note(`unhandled: ${e?.message || e}`));
process.on('SIGTERM', () => {
  stopped = true;
  server.close();
  process.exit(0);
});

start().catch((e) => note(`start failed: ${e.message}`));
