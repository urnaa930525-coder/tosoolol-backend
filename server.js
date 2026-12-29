const express = require('express');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const cloudinary = require('cloudinary').v2;
const { Pool } = require('pg');
const rateLimit = require('express-rate-limit');

// ---------- Cloudinary (persistent file storage) ----------
// Render's free web services wipe local disk on every redeploy, so video/
// thumbnail/subtitle files can't live there. Cloudinary stores them
// permanently and serves them over its own CDN instead.
// Set CLOUDINARY_URL (format: cloudinary://<api_key>:<api_secret>@<cloud_name>)
// in Render's environment variables — cloudinary configures itself from it.
if (process.env.CLOUDINARY_URL) {
  cloudinary.config(true); // picks up CLOUDINARY_URL automatically
} else {
  console.error('CLOUDINARY_URL тохируулаагүй байна — файл хадгалалт ажиллахгүй.');
}

// ---------- Bunny.net Stream (full-length movies, >100MB) ----------
// Cloudinary's free plan caps video uploads at 100MB, which full-length
// movies routinely exceed. Bunny Stream has no such per-file cap, so all
// video files now go there; thumbnails/subtitles still use Cloudinary.
const BUNNY_LIBRARY_ID = process.env.BUNNY_LIBRARY_ID;
const BUNNY_API_KEY = process.env.BUNNY_API_KEY;
const BUNNY_CDN_HOSTNAME = process.env.BUNNY_CDN_HOSTNAME; // e.g. vz-319a1e80-e2a.b-cdn.net
if (!BUNNY_LIBRARY_ID || !BUNNY_API_KEY || !BUNNY_CDN_HOSTNAME) {
  console.error('BUNNY_LIBRARY_ID / BUNNY_API_KEY / BUNNY_CDN_HOSTNAME тохируулаагүй байна — видео upload ажиллахгүй.');
}

async function createBunnyVideo(title){
  const createRes = await fetch(`https://video.bunnycdn.com/library/${BUNNY_LIBRARY_ID}/videos`, {
    method: 'POST',
    headers: { 'AccessKey': BUNNY_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title })
  });
  if (!createRes.ok) throw new Error('Bunny video үүсгэхэд алдаа гарлаа: ' + (await createRes.text()));
  const created = await createRes.json();
  return created.guid;
}

function bunnyUrls(guid){
  return {
    guid,
    playbackUrl: `https://${BUNNY_CDN_HOSTNAME}/${guid}/playlist.m3u8`,
    thumbnailUrl: `https://${BUNNY_CDN_HOSTNAME}/${guid}/thumbnail.jpg`
  };
}

// Bunny names thumbnails like "thumbnail_da00b351.jpg" (not always
// "thumbnail.jpg"), so ask Bunny for the real file name and the video length.
// Returns { thumbnailUrl, length } (either may be null), or null on failure.
async function lookupBunnyVideo(guid){
  try {
    const r = await fetch(`https://video.bunnycdn.com/library/${BUNNY_LIBRARY_ID}/videos/${guid}`, {
      headers: { 'AccessKey': BUNNY_API_KEY, accept: 'application/json' }
    });
    if (!r.ok) return null;
    const v = await r.json();
    return {
      thumbnailUrl: v.thumbnailFileName ? `https://${BUNNY_CDN_HOSTNAME}/${guid}/${v.thumbnailFileName}` : null,
      length: Number(v.length) > 0 ? Math.round(Number(v.length)) : null
    };
  } catch (e) {
    console.error('Bunny lookup failed:', e.message);
    return null;
  }
}

// TUS (resumable upload protocol) signature, so the BROWSER can upload the
// video file straight to Bunny's servers — never passing through our own
// backend at all. This is what makes multi-GB movies work reliably: no
// relay step, no risk of our small Render instance timing out or running
// out of memory while shuttling gigabytes of video through itself.
function bunnyTusSignature(guid, expire){
  return crypto.createHash('sha256')
    .update(BUNNY_LIBRARY_ID + BUNNY_API_KEY + expire + guid)
    .digest('hex');
}

async function uploadVideoToBunny(localPath, title){
  const guid = await createBunnyVideo(title);

  // Upload the actual file bytes — stream it rather than reading the
  // whole file into memory first. A full-length movie (1-4GB+) read via
  // fs.readFileSync would exceed Render's free-tier 512MB RAM and crash
  // the process outright (which the browser just sees as "Failed to fetch").
  const stat = fs.statSync(localPath);
  const uploadRes = await fetch(`https://video.bunnycdn.com/library/${BUNNY_LIBRARY_ID}/videos/${guid}`, {
    method: 'PUT',
    headers: {
      'AccessKey': BUNNY_API_KEY,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(stat.size)
    },
    body: fs.createReadStream(localPath),
    duplex: 'half'
  });
  if (!uploadRes.ok) throw new Error('Bunny руу видео upload хийхэд алдаа гарлаа: ' + (await uploadRes.text()));

  if (fs.existsSync(localPath)) fs.unlinkSync(localPath);

  return bunnyUrls(guid);
}

function destroyOnBunny(guid){
  if (!guid) return Promise.resolve();
  return fetch(`https://video.bunnycdn.com/library/${BUNNY_LIBRARY_ID}/videos/${guid}`, {
    method: 'DELETE',
    headers: { 'AccessKey': BUNNY_API_KEY }
  }).catch(e => console.error('Bunny устгах алдаа:', e.message));
}

const app = express();

// An async route that throws (e.g. a failed DB query) must answer with an error,
// not crash the whole process. Express 4 does not catch rejected promises itself.
for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
  const original = app[method].bind(app);
  app[method] = (route, ...handlers) => original(route, ...handlers.map(h =>
    (typeof h === 'function' && h.length < 4)
      ? (req, res, next) => Promise.resolve(h(req, res, next)).catch(next)
      : h));
}
process.on('unhandledRejection', err => console.error('Unhandled rejection:', err));
// Render sits behind a reverse proxy, so Express needs to trust its
// X-Forwarded-For header — otherwise express-rate-limit logs a warning
// (and can't tell users apart) on every single request.
app.set('trust proxy', 1);

// Always serve the site over HTTPS (Render terminates TLS at its proxy and
// sets X-Forwarded-Proto). Skips localhost so local testing still works.
app.use((req, res, next) => {
  const host = (req.headers.host || '').split(':')[0];
  if (req.secure || host === 'localhost' || host === '127.0.0.1') return next();
  return res.redirect(301, 'https://' + req.headers.host + req.originalUrl);
});
const PORT = process.env.PORT || 3000;

// ---------- Database ----------
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('localhost')
    ? false
    : { rejectUnauthorized: false }
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      phone TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS videos (
      id BIGINT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT DEFAULT '',
      badge TEXT DEFAULT '',
      filename TEXT NOT NULL,
      url TEXT NOT NULL,
      thumbnail_url TEXT,
      subtitle_url TEXT,
      subtitle_lang TEXT,
      video_public_id TEXT,
      thumbnail_public_id TEXT,
      subtitle_public_id TEXT,
      size BIGINT,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS subscribers (
      user_id TEXT PRIMARY KEY,
      expires_at TIMESTAMPTZ NOT NULL,
      last_paid_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payments (
      invoice_no TEXT PRIMARY KEY,
      invoice_id TEXT,
      amount NUMERIC,
      description TEXT,
      user_id TEXT,
      plan_id TEXT,
      days INTEGER,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      paid_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS manual_requests (
      id BIGINT PRIMARY KEY,
      user_id TEXT NOT NULL,
      amount NUMERIC,
      plan_id TEXT,
      days INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      approved_at TIMESTAMPTZ
    );
  `);
  // Backfill columns for pre-existing tables from before multi-tier plans were added.
  await pool.query(`
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS plan_id TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS days INTEGER;
    ALTER TABLE manual_requests ADD COLUMN IF NOT EXISTS plan_id TEXT;
    ALTER TABLE manual_requests ADD COLUMN IF NOT EXISTS days INTEGER;
    ALTER TABLE videos ADD COLUMN IF NOT EXISTS video_public_id TEXT;
    ALTER TABLE videos ADD COLUMN IF NOT EXISTS thumbnail_public_id TEXT;
    ALTER TABLE videos ADD COLUMN IF NOT EXISTS subtitle_public_id TEXT;
    ALTER TABLE videos ADD COLUMN IF NOT EXISTS bunny_video_id TEXT;
    ALTER TABLE videos ADD COLUMN IF NOT EXISTS video_provider TEXT DEFAULT 'cloudinary';
    ALTER TABLE videos ADD COLUMN IF NOT EXISTS duration INTEGER;
  `);
  // ---------- Agent / referral tables ----------
  // These use referral_* names because the production database already has
  // an unrelated "agents" table with other columns. CREATE TABLE IF NOT EXISTS
  // skipped it, so queries for agents.code / agents.name failed and broke signup.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS referral_agents (
      code TEXT PRIMARY KEY,
      phone TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      bank TEXT DEFAULT '',
      account TEXT DEFAULT '',
      holder TEXT DEFAULT '',
      active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS referral_commissions (
      id BIGSERIAL PRIMARY KEY,
      agent_code TEXT NOT NULL,
      referred_phone TEXT UNIQUE NOT NULL,
      source TEXT,
      source_ref TEXT,
      payment_amount NUMERIC,
      amount NUMERIC NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      paid_at TIMESTAMPTZ
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by TEXT;
  `);
  console.log('DB ready.');
}

function videoRowToJson(r) {
  return {
    id: Number(r.id),
    title: r.title,
    category: r.category,
    description: r.description || '',
    badge: r.badge || '',
    filename: r.filename,
    url: r.url,
    thumbnailUrl: r.thumbnail_url,
    subtitleUrl: r.subtitle_url,
    subtitleLang: r.subtitle_lang,
    size: r.size !== null ? Number(r.size) : null,
    uploadedAt: r.uploaded_at,
    duration: r.duration !== null && r.duration !== undefined ? Number(r.duration) : null
  };
}

// ---------- Admin phone numbers ----------
// Set ADMIN_PHONES as a comma-separated list of phone numbers in Render's
// environment variables, e.g. ADMIN_PHONES=99112233,88001122
const ADMIN_PHONES = new Set(
  String(process.env.ADMIN_PHONES || '')
    .split(',')
    .map(p => p.replace(/\D/g, ''))
    .filter(Boolean)
);
function isAdminPhone(phone) {
  return ADMIN_PHONES.has(String(phone || '').replace(/\D/g, ''));
}

// Scratch space only — multer writes here temporarily during an upload
// request, we push the file to Cloudinary, then delete the local copy.
// It's fine that this directory is wiped on redeploy; nothing here is
// meant to survive past the request that created it.
const UPLOAD_DIR = path.join(os.tmpdir(), 'nextkino-uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const BANK_TRANSFER_INFO = {
  bank: 'Хаан Банк',
  account: '5561217601',
  holder: 'Б. Уранцэцэг'
};

const SUBSCRIPTION_PLANS = {
  '1m': { label: '1 сар', price: 12900, days: 30 },
  '3m': { label: '3 сар', price: 32900, days: 90 },
  '1y': { label: '1 жил', price: 89900, days: 365 }
};
const DEFAULT_PLAN_ID = '1m';
function resolvePlan(planId) {
  return SUBSCRIPTION_PLANS[planId] ? { id: planId, ...SUBSCRIPTION_PLANS[planId] } : { id: DEFAULT_PLAN_ID, ...SUBSCRIPTION_PLANS[DEFAULT_PLAN_ID] };
}

// ---------- Admin token (protects destructive/admin-only endpoints) ----------
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) {
    console.error('ADMIN_TOKEN is not set — refusing admin action.');
    return res.status(503).json({ error: 'Admin тохиргоо дутуу байна.' });
  }
  const supplied = req.get('x-admin-token') || req.query.adminToken;
  if (supplied !== ADMIN_TOKEN) {
    return res.status(401).json({ error: 'Admin эрх шаардлагатай.' });
  }
  next();
}

// ---------- 18+ content: only listed for a signed-in user who confirmed their age ----------
// The pass is signed on the server, tied to one phone number and valid 30 days.
// The age itself is self-declared; this is not an ID check.
const ADULT_PASS_MS = 30 * 24 * 60 * 60 * 1000;
function signAdultPass(payload) {
  return crypto.createHmac('sha256', 'nextkino-adult:' + ADMIN_TOKEN).update(payload).digest('hex');
}
function hasAdultPass(req) {
  if (!ADMIN_TOKEN) return false;
  if (req.get('x-admin-token') === ADMIN_TOKEN) return true;
  const [phone, exp, sig] = String(req.get('x-adult-pass') || '').split('.');
  if (!phone || !exp || !/^[0-9a-f]{64}$/.test(sig || '') || !(Number(exp) > Date.now())) return false;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(signAdultPass(phone + '.' + exp)));
}
function ageFromDob(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || ''));
  if (!m) return NaN;
  const [y, mo, d] = m.slice(1).map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return NaN;
  const now = new Date(Date.now() + 8 * 60 * 60 * 1000); // Ulaanbaatar
  let age = now.getUTCFullYear() - y;
  if (now.getUTCMonth() < mo - 1 || (now.getUTCMonth() === mo - 1 && now.getUTCDate() < d)) age--;
  return age;
}

// ---------- CORS: only allow the site's own origin(s) to call the API ----------
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || 'https://tosoolol-backend.onrender.com,https://nextkino.live,https://www.nextkino.live')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);
app.use(cors({
  origin: (origin, callback) => {
    // Same-origin page loads and server-to-server/curl calls send no Origin header — allow those.
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    callback(new Error('Not allowed by CORS'));
  }
}));

// ---------- Rate limiting ----------
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Хэт олон хүсэлт. 15 минутын дараа дахин оролдоно уу.' }
});
const manualRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Хэт олон хүсэлт илгээсэн байна. Дараа дахин оролдоно уу.' }
});
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Хэт олон хүсэлт. Түр хүлээгээд дахин оролдоно уу.' }
});

app.use('/api/', apiLimiter);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  // HTML files change often (we redeploy frequently) and some in-app
  // browsers (Messenger, etc.) cache pages aggressively — force those to
  // always revalidate so people don't get stuck on a stale UI.
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
}));

// Nice URL for the agent page: nextkino.live/agent
app.get('/agent', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'agent.html'));
});

// ---------- Storage config ----------
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const unique = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, unique + path.extname(file.originalname));
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 3 * 1024 * 1024 * 1024 }, // 3GB max per file
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'subtitle') {
      const ext = path.extname(file.originalname).toLowerCase();
      if (ext === '.srt' || ext === '.vtt') return cb(null, true);
      return cb(new Error('Хадмал файл .srt эсвэл .vtt байх ёстой.'));
    }
    if (file.fieldname === 'thumbnail') {
      const allowedImg = ['image/jpeg', 'image/png', 'image/webp'];
      if (allowedImg.includes(file.mimetype)) return cb(null, true);
      return cb(new Error('Thumbnail зураг jpg, png эсвэл webp байх ёстой.'));
    }
    const allowed = ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Дэмжигдэхгүй файл төрөл. mp4, webm, mov, mkv л зөвшөөрнө.'));
  }
});

// ---------- Cloudinary upload/delete helpers ----------
// Uploads a local (temp) file to Cloudinary and deletes the local copy
// afterwards either way, so scratch space never accumulates.
function uploadToCloudinary(localPath, options) {
  return cloudinary.uploader.upload(localPath, options)
    .finally(() => {
      if (fs.existsSync(localPath)) fs.unlinkSync(localPath);
    });
}

function destroyOnCloudinary(publicId, resourceType) {
  if (!publicId) return Promise.resolve();
  return cloudinary.uploader.destroy(publicId, { resource_type: resourceType }).catch(e => {
    console.error('Cloudinary устгах алдаа:', e.message);
  });
}

async function activateSubscription(userId, days) {
  const now = new Date();
  const { rows } = await pool.query('SELECT expires_at FROM subscribers WHERE user_id = $1', [userId]);
  const current = rows[0] && new Date(rows[0].expires_at) > now ? new Date(rows[0].expires_at) : now;
  current.setDate(current.getDate() + (days || SUBSCRIPTION_PLANS[DEFAULT_PLAN_ID].days));
  await pool.query(
    `INSERT INTO subscribers (user_id, expires_at, last_paid_at) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET expires_at = $2, last_paid_at = $3`,
    [userId, current.toISOString(), now.toISOString()]
  );
}

// ---------- Agent referral commissions ----------
// One-time reward an agent earns when someone who signed up through their
// link makes their FIRST confirmed payment. Override with COMMISSION_AMOUNT.
const COMMISSION_AMOUNT = Number(process.env.COMMISSION_AMOUNT) || 5000;

function normalizeRefCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
}

// Called after any confirmed payment (QPay or approved bank transfer).
// referral_commissions.referred_phone is UNIQUE, so each referred user can only ever
// generate one commission — that's what makes it "first payment only".
async function awardCommission(userId, source, sourceRef, paymentAmount) {
  try {
    const { rows } = await pool.query('SELECT referred_by FROM users WHERE phone = $1', [userId]);
    const code = rows[0] && rows[0].referred_by;
    if (!code) return;
    const agent = await pool.query('SELECT code, phone, active FROM referral_agents WHERE code = $1', [code]);
    if (!agent.rows[0] || !agent.rows[0].active || agent.rows[0].phone === userId) return;
    await pool.query(
      `INSERT INTO referral_commissions (agent_code, referred_phone, source, source_ref, payment_amount, amount)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (referred_phone) DO NOTHING`,
      [code, userId, source, sourceRef, paymentAmount || null, COMMISSION_AMOUNT]
    );
  } catch (e) {
    console.error('awardCommission failed:', e.message);
  }
}

// ---------- QPay integration ----------
let qpayTokenCache = { token: null, expiresAt: 0 };

async function getQpayToken() {
  if (qpayTokenCache.token && Date.now() < qpayTokenCache.expiresAt) {
    return qpayTokenCache.token;
  }
  const basicAuth = Buffer.from(`${process.env.QPAY_CLIENT_ID}:${process.env.QPAY_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(process.env.QPAY_AUTH_URL, {
    method: 'POST',
    headers: { 'Authorization': `Basic ${basicAuth}`, 'Content-Type': 'application/json' }
  });
  if (!res.ok) {
    const errText = await res.text();
    console.error('QPay auth error:', res.status, errText);
    throw new Error('QPay auth failed: ' + res.status + ' ' + errText);
  }
  const data = await res.json();
  qpayTokenCache.token = data.access_token;
  const expiresIn = (data.expires_in || 3600) - 60;
  qpayTokenCache.expiresAt = Date.now() + expiresIn * 1000;
  return qpayTokenCache.token;
}

async function createQpayInvoice({ invoiceNo, amount, description, req }) {
  const token = await getQpayToken();
  const qpayRes = await fetch('https://merchant.qpay.mn/v2/invoice', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      invoice_code: process.env.QPAY_INVOICE_CODE,
      sender_invoice_no: invoiceNo,
      invoice_receiver_code: 'terminal',
      invoice_description: description,
      amount: amount,
      callback_url: `${req.protocol}://${req.get('host')}/api/qpay/callback?invoice_no=${invoiceNo}`
    })
  });
  const data = await qpayRes.json();
  if (!qpayRes.ok) {
    console.error('QPay invoice error:', qpayRes.status, JSON.stringify(data));
    const err = new Error('QPay invoice үүсгэхэд алдаа гарлаа.');
    err.detail = data;
    throw err;
  }
  return data;
}

app.post('/api/qpay/create-invoice', async (req, res) => {
  try {
    const { amount, description, senderInvoiceNo } = req.body;
    if (!amount || !description) return res.status(400).json({ error: 'amount, description шаардлагатай.' });

    const invoiceNo = senderInvoiceNo || ('INV-' + Date.now());
    const data = await createQpayInvoice({ invoiceNo, amount, description, req });

    await pool.query(
      `INSERT INTO payments (invoice_no, invoice_id, amount, description, status)
       VALUES ($1, $2, $3, $4, 'PENDING')`,
      [invoiceNo, data.invoice_id, amount, description]
    );

    res.status(201).json({
      invoice_id: data.invoice_id,
      sender_invoice_no: invoiceNo,
      qr_text: data.qr_text,
      qr_image: data.qr_image,
      urls: data.urls || []
    });
  } catch (err) {
    res.status(400).json({ error: err.message, detail: err.detail });
  }
});

// Ask QPay itself whether an invoice was really paid. The callback URL is
// public, so without this anyone could call it and get a free subscription
// (and, now, a fake agent commission).
async function isInvoicePaidOnQpay(invoiceId, expectedAmount) {
  const token = await getQpayToken();
  const r = await fetch('https://merchant.qpay.mn/v2/payment/check', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ object_type: 'INVOICE', object_id: invoiceId, offset: { page_number: 1, page_limit: 100 } })
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error('QPay payment/check error:', r.status, JSON.stringify(data));
    return false;
  }
  const paidRow = (data.rows || []).some(p => String(p.payment_status).toUpperCase() === 'PAID');
  if (!paidRow) return false;
  if (data.paid_amount !== undefined && expectedAmount && Number(data.paid_amount) < Number(expectedAmount)) {
    console.error('QPay paid amount too low for invoice', invoiceId, data.paid_amount, '<', expectedAmount);
    return false;
  }
  return true;
}

app.all('/api/qpay/callback', async (req, res) => {
  const invoiceNo = req.query.invoice_no;
  try {
    if (invoiceNo) {
      const { rows } = await pool.query('SELECT * FROM payments WHERE invoice_no = $1', [invoiceNo]);
      const payment = rows[0];
      if (payment && payment.status !== 'PAID' && payment.invoice_id) {
        const paid = await isInvoicePaidOnQpay(payment.invoice_id, payment.amount);
        if (paid) {
          // Conditional update so a repeated callback can't extend the
          // subscription (or award a commission) twice.
          const upd = await pool.query(
            `UPDATE payments SET status = 'PAID', paid_at = now() WHERE invoice_no = $1 AND status <> 'PAID' RETURNING invoice_no`,
            [invoiceNo]
          );
          if (upd.rowCount && invoiceNo.startsWith('SUB-') && payment.user_id) {
            await activateSubscription(payment.user_id, payment.days);
            await awardCommission(payment.user_id, 'qpay', invoiceNo, payment.amount);
          }
        }
      }
    }
  } catch (e) {
    console.error('QPay callback failed:', e.message);
  }
  res.status(200).json({ ok: true });
});

app.get('/api/qpay/status/:senderInvoiceNo', async (req, res) => {
  const { rows } = await pool.query('SELECT status FROM payments WHERE invoice_no = $1', [req.params.senderInvoiceNo]);
  if (!rows[0]) return res.status(404).json({ error: 'Олдсонгүй.' });
  res.json({ status: rows[0].status });
});

app.post('/api/subscribe/create-invoice', async (req, res) => {
  try {
    const { userId, planId } = req.body;
    if (!userId) return res.status(400).json({ error: 'userId шаардлагатай.' });
    const plan = resolvePlan(planId);

    const invoiceNo = `SUB-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const data = await createQpayInvoice({
      invoiceNo,
      amount: plan.price,
      description: `Гишүүнчлэл - ${plan.label}`,
      req
    });

    await pool.query(
      `INSERT INTO payments (invoice_no, invoice_id, amount, description, user_id, plan_id, days, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING')`,
      [invoiceNo, data.invoice_id, plan.price, `Гишүүнчлэл - ${plan.label}`, userId, plan.id, plan.days]
    );

    res.status(201).json({
      invoice_id: data.invoice_id,
      sender_invoice_no: invoiceNo,
      qr_text: data.qr_text,
      qr_image: data.qr_image,
      urls: data.urls || []
    });
  } catch (err) {
    res.status(400).json({ error: err.message, detail: err.detail });
  }
});

app.get('/api/subscribe/status/:userId', async (req, res) => {
  if (isAdminPhone(req.params.userId)) {
    return res.json({ active: true, isAdmin: true, expiresAt: null, plans: SUBSCRIPTION_PLANS });
  }
  const { rows } = await pool.query('SELECT expires_at FROM subscribers WHERE user_id = $1', [req.params.userId]);
  const record = rows[0];
  const active = !!record && new Date(record.expires_at) > new Date();
  res.json({ active, expiresAt: record ? record.expires_at : null, plans: SUBSCRIPTION_PLANS });
});

app.get('/api/subscribe/bank-info', (req, res) => {
  res.json({ ...BANK_TRANSFER_INFO, plans: SUBSCRIPTION_PLANS });
});

app.post('/api/subscribe/manual-request', manualRequestLimiter, async (req, res) => {
  const { userId, planId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId шаардлагатай.' });
  const plan = resolvePlan(planId);
  const id = Date.now();
  await pool.query(
    `INSERT INTO manual_requests (id, user_id, amount, plan_id, days, status) VALUES ($1, $2, $3, $4, $5, 'pending')`,
    [id, userId, plan.price, plan.id, plan.days]
  );
  res.status(201).json({ id, userId, amount: plan.price, planId: plan.id, status: 'pending' });
});

app.get('/api/admin/manual-requests', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM manual_requests ORDER BY created_at ASC');
  res.json(rows.map(r => ({
    id: Number(r.id),
    userId: r.user_id,
    amount: Number(r.amount),
    planId: r.plan_id,
    days: r.days,
    status: r.status,
    createdAt: r.created_at,
    approvedAt: r.approved_at
  })));
});

app.post('/api/admin/manual-requests/:id/approve', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM manual_requests WHERE id = $1', [req.params.id]);
  const record = rows[0];
  if (!record) return res.status(404).json({ error: 'Хүсэлт олдсонгүй.' });
  if (record.status === 'approved') return res.status(400).json({ error: 'Аль хэдийн баталгаажсан.' });
  const upd = await pool.query(`UPDATE manual_requests SET status = 'approved', approved_at = now() WHERE id = $1 AND status <> 'approved'`, [req.params.id]);
  if (!upd.rowCount) return res.status(400).json({ error: 'Аль хэдийн баталгаажсан.' });
  await activateSubscription(record.user_id, record.days);
  await awardCommission(record.user_id, 'bank', String(record.id), record.amount);
  res.json({ ok: true });
});

app.post('/api/admin/manual-requests/:id/reject', requireAdmin, async (req, res) => {
  const { rowCount } = await pool.query(`UPDATE manual_requests SET status = 'rejected' WHERE id = $1`, [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Хүсэлт олдсонгүй.' });
  res.json({ ok: true });
});

// ---------- Simple phone-based auth (no SMS verification) ----------
function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

app.post('/api/auth/register', authLimiter, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const { name } = req.body;
  if (phone.length < 8) return res.status(400).json({ error: 'Утасны дугаар буруу байна.' });
  if (!name || !name.trim()) return res.status(400).json({ error: 'Нэрээ оруулна уу.' });

  const existing = await pool.query('SELECT phone FROM users WHERE phone = $1', [phone]);
  if (existing.rows[0]) return res.status(409).json({ error: 'Энэ дугаар аль хэдийн бүртгэлтэй байна. Нэвтэрнэ үү.' });

  // Optional referral code from an agent's link (?ref=CODE) or typed in.
  // An unknown code is silently ignored so it never blocks a signup; an
  // agent can't refer their own phone number.
  let referredBy = null;
  const refCode = normalizeRefCode(req.body.refCode);
  if (refCode) {
    const a = await pool.query('SELECT code, phone FROM referral_agents WHERE code = $1 AND active = true', [refCode]);
    if (a.rows[0] && a.rows[0].phone !== phone) referredBy = a.rows[0].code;
  }

  const { rows } = await pool.query(
    'INSERT INTO users (phone, name, referred_by) VALUES ($1, $2, $3) RETURNING phone, name, created_at',
    [phone, name.trim(), referredBy]
  );
  res.status(201).json({ phone: rows[0].phone, name: rows[0].name, createdAt: rows[0].created_at, isAdmin: isAdminPhone(phone) });
});

app.post('/api/adult/verify', authLimiter, async (req, res) => {
  if (!ADMIN_TOKEN) return res.status(503).json({ error: 'Тохиргоо дутуу байна.' });
  const phone = normalizePhone(req.body.phone);
  const { rows } = await pool.query('SELECT phone FROM users WHERE phone = $1', [phone]);
  if (!rows[0]) return res.status(401).json({ error: 'Эхлээд нэвтэрнэ үү.' });
  const age = ageFromDob(req.body.dob);
  if (!(age >= 0 && age <= 120)) return res.status(400).json({ error: 'Огноо буруу байна.' });
  if (age < 18) return res.status(403).json({ error: 'Уучлаарай, энэ хэсэг 18 нас хүрсэн хүмүүст зориулагдсан.' });
  const expiresAt = Date.now() + ADULT_PASS_MS;
  const payload = phone + '.' + expiresAt;
  res.json({ pass: payload + '.' + signAdultPass(payload), expiresAt });
});
app.post('/api/auth/login', authLimiter, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (phone.length < 8) return res.status(400).json({ error: 'Утасны дугаар буруу байна.' });

  const { rows } = await pool.query('SELECT phone, name, created_at FROM users WHERE phone = $1', [phone]);
  if (!rows[0]) return res.status(404).json({ error: 'Энэ дугаар бүртгэлгүй байна. Эхлээд бүртгүүлнэ үү.' });
  res.json({ phone: rows[0].phone, name: rows[0].name, createdAt: rows[0].created_at, isAdmin: isAdminPhone(phone) });
});

app.get('/api/health', (req, res) => res.json({ ok: true }));

// ---------- Agents (referral program) ----------
// Anyone can sign up as an agent, gets a personal code + link, and earns
// COMMISSION_AMOUNT for every referred user's first confirmed payment.
const AGENT_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
function randomAgentCode(len = 6) {
  let s = '';
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) s += AGENT_CODE_CHARS[bytes[i] % AGENT_CODE_CHARS.length];
  return s;
}
function maskPhone(p) {
  p = String(p || '');
  return p.length > 4 ? p.slice(0, 2) + '****' + p.slice(-2) : p;
}
function maskAccount(a) {
  a = String(a || '');
  return a.length > 4 ? '****' + a.slice(-4) : a;
}

async function agentStats(code) {
  const signups = await pool.query('SELECT COUNT(*)::int AS n FROM users WHERE referred_by = $1', [code]);
  const sums = await pool.query(
    `SELECT
       COUNT(*)::int AS paid_users,
       COALESCE(SUM(amount) FILTER (WHERE status = 'pending'), 0)::numeric AS pending,
       COALESCE(SUM(amount) FILTER (WHERE status = 'paid'), 0)::numeric AS paid_out
     FROM referral_commissions WHERE agent_code = $1 AND status <> 'cancelled'`,
    [code]
  );
  const s = sums.rows[0];
  return {
    signups: signups.rows[0].n,
    paidUsers: s.paid_users,
    pending: Number(s.pending),
    paidOut: Number(s.paid_out),
    total: Number(s.pending) + Number(s.paid_out)
  };
}

function agentPublicJson(a) {
  return {
    code: a.code, name: a.name, phone: a.phone,
    bank: a.bank, account: maskAccount(a.account), holder: a.holder,
    createdAt: a.created_at
  };
}

app.get('/api/agents/config', (req, res) => {
  res.json({ commission: COMMISSION_AMOUNT });
});

// Used by the signup form to show "Урьсан: <name>" for a ?ref= link.
app.get('/api/ref/:code', async (req, res) => {
  const code = normalizeRefCode(req.params.code);
  const { rows } = await pool.query('SELECT name FROM referral_agents WHERE code = $1 AND active = true', [code]);
  if (!rows[0]) return res.json({ valid: false });
  res.json({ valid: true, code, name: rows[0].name.split(' ')[0] });
});

app.post('/api/agents/register', authLimiter, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const name = String(req.body.name || '').trim();
  const bank = String(req.body.bank || '').trim().slice(0, 60);
  const account = String(req.body.account || '').replace(/[^\d]/g, '').slice(0, 30);
  const holder = String(req.body.holder || '').trim().slice(0, 80);
  if (phone.length < 8) return res.status(400).json({ error: 'Утасны дугаар буруу байна.' });
  if (!name) return res.status(400).json({ error: 'Нэрээ оруулна уу.' });
  if (!bank || account.length < 6 || !holder) return res.status(400).json({ error: 'Шагнал авах банкны мэдээллээ бүрэн оруулна уу.' });

  const existing = await pool.query('SELECT code FROM referral_agents WHERE phone = $1', [phone]);
  if (existing.rows[0]) return res.status(409).json({ error: 'Энэ дугаар агентаар бүртгэлтэй байна. "Нэвтрэх" дээр дарна уу.' });

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomAgentCode();
    try {
      const { rows } = await pool.query(
        `INSERT INTO referral_agents (code, phone, name, bank, account, holder) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [code, phone, name.slice(0, 80), bank, account, holder]
      );
      return res.status(201).json({ agent: agentPublicJson(rows[0]), stats: await agentStats(code), commission: COMMISSION_AMOUNT, recent: [] });
    } catch (e) {
      if (e.code === '23505' && /referral_agents_pkey/.test(e.constraint || '')) continue; // code collision, retry
      if (e.code === '23505') return res.status(409).json({ error: 'Энэ дугаар агентаар бүртгэлтэй байна.' });
      console.error('agent register failed:', e.message);
      return res.status(500).json({ error: 'Алдаа гарлаа.' });
    }
  }
  res.status(500).json({ error: 'Код үүсгэж чадсангүй, дахин оролдоно уу.' });
});

app.post('/api/agents/login', authLimiter, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const { rows } = await pool.query('SELECT * FROM referral_agents WHERE phone = $1', [phone]);
  if (!rows[0]) return res.status(404).json({ error: 'Энэ дугаар агентаар бүртгэлгүй байна. Эхлээд бүртгүүлнэ үү.' });
  const agent = rows[0];
  const recent = await pool.query(
    `SELECT u.phone, u.created_at, c.amount, c.status, c.created_at AS paid_at
       FROM users u LEFT JOIN referral_commissions c ON c.referred_phone = u.phone
      WHERE u.referred_by = $1 ORDER BY u.created_at DESC LIMIT 50`,
    [agent.code]
  );
  res.json({
    agent: agentPublicJson(agent),
    stats: await agentStats(agent.code),
    commission: COMMISSION_AMOUNT,
    recent: recent.rows.map(r => ({
      phone: maskPhone(r.phone),
      joinedAt: r.created_at,
      reward: r.amount !== null ? Number(r.amount) : null,
      rewardStatus: r.status || null,
      paidAt: r.paid_at
    }))
  });
});

// ----- Admin: agents & payouts -----
app.get('/api/admin/agents', requireAdmin, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT a.*,
      (SELECT COUNT(*) FROM users u WHERE u.referred_by = a.code)::int AS signups,
      (SELECT COUNT(*) FROM referral_commissions c WHERE c.agent_code = a.code AND c.status <> 'cancelled')::int AS paid_users,
      (SELECT COALESCE(SUM(amount),0) FROM referral_commissions c WHERE c.agent_code = a.code AND c.status = 'pending')::numeric AS pending,
      (SELECT COALESCE(SUM(amount),0) FROM referral_commissions c WHERE c.agent_code = a.code AND c.status = 'paid')::numeric AS paid_out
    FROM referral_agents a ORDER BY pending DESC, a.created_at ASC`);
  res.json(rows.map(a => ({
    code: a.code, name: a.name, phone: a.phone,
    bank: a.bank, account: a.account, holder: a.holder, active: a.active,
    createdAt: a.created_at,
    signups: a.signups, paidUsers: a.paid_users,
    pending: Number(a.pending), paidOut: Number(a.paid_out)
  })));
});

// Mark every pending commission of one agent as paid (after you transfer the money).
app.post('/api/admin/agents/:code/payout', requireAdmin, async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE referral_commissions SET status = 'paid', paid_at = now()
      WHERE agent_code = $1 AND status = 'pending' RETURNING amount`,
    [normalizeRefCode(req.params.code)]
  );
  res.json({ ok: true, count: rows.length, amount: rows.reduce((s, r) => s + Number(r.amount), 0) });
});

app.post('/api/admin/agents/:code/toggle', requireAdmin, async (req, res) => {
  const { rows } = await pool.query(
    'UPDATE referral_agents SET active = NOT active WHERE code = $1 RETURNING active',
    [normalizeRefCode(req.params.code)]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Агент олдсонгүй.' });
  res.json({ ok: true, active: rows[0].active });
});

// ---------- One-time recovery: rebuild the videos table from Bunny ----------
// Use after the database was lost. Reads every finished video in the Bunny
// library (the Bunny keys stay on the server, never in the browser) and adds
// the ones missing from the DB. Titles come from Bunny; category defaults to
// "movie" (override with ?category=series|movie|show|ai|adult).
// Call:  POST /api/admin/restore-from-bunny?adminToken=YOUR_TOKEN
app.post('/api/admin/restore-from-bunny', requireAdmin, async (req, res) => {
  if (!BUNNY_LIBRARY_ID || !BUNNY_API_KEY || !BUNNY_CDN_HOSTNAME) {
    return res.status(503).json({ error: 'BUNNY_* тохиргоо дутуу байна.' });
  }
  const allowed = ['series', 'movie', 'show', 'ai', 'adult'];
  const category = allowed.includes(req.query.category) ? req.query.category : 'movie';
  try {
    let page = 1, added = 0, skipped = 0, notReady = 0, total = 0;
    const titles = [];
    for (;;) {
      const r = await fetch(`https://video.bunnycdn.com/library/${BUNNY_LIBRARY_ID}/videos?page=${page}&itemsPerPage=100&orderBy=date`, {
        headers: { 'AccessKey': BUNNY_API_KEY, accept: 'application/json' }
      });
      if (!r.ok) throw new Error('Bunny жагсаалт авахад алдаа: ' + (await r.text()));
      const data = await r.json();
      const items = data.items || [];
      total = data.totalItems || total;
      for (const v of items) {
        if (v.status !== 4 && v.status !== 3) { notReady++; continue; } // 3 = transcoded, 4 = finished
        const exists = await pool.query('SELECT 1 FROM videos WHERE bunny_video_id = $1', [v.guid]);
        if (exists.rowCount) { skipped++; continue; }
        const b = bunnyUrls(v.guid);
        const title = v.title || 'Нэргүй';
        const id = Date.now() * 1000 + added; // unique, stays within BIGINT
        const uploadedAt = v.dateUploaded ? new Date(v.dateUploaded) : new Date();
        await pool.query(
          `INSERT INTO videos (id, title, category, description, badge, filename, url, thumbnail_url, size, bunny_video_id, video_provider, uploaded_at)
           VALUES ($1,$2,$3,'','',$4,$5,$6,$7,$8,'bunny',$9)`,
          [id, title, category, title, b.playbackUrl, b.thumbnailUrl, Number(v.storageSize) || 0, v.guid, uploadedAt]
        );
        titles.push(title);
        added++;
      }
      if (page * 100 >= total || !items.length) break;
      page++;
    }
    res.json({ ok: true, totalInBunny: total, added, alreadyInDb: skipped, notReady, titles });
  } catch (e) {
    console.error('restore-from-bunny failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});


const bunnyChecked = new Map(); // bunny guid -> last time we re-checked its thumbnail name
app.get('/api/videos', async (req, res) => {
  const { rows } = await pool.query(hasAdultPass(req)
    ? 'SELECT * FROM videos ORDER BY uploaded_at ASC'
    : "SELECT * FROM videos WHERE category <> 'adult' ORDER BY uploaded_at ASC");
  res.set('Cache-Control', 'private, no-store');
  // Self-heal: Bunny videos still pointing at the guessed ".../thumbnail.jpg"
  // (and with no custom thumbnail) get the real file name from Bunny, and
  // videos without a stored duration get it too.
  if (BUNNY_LIBRARY_ID && BUNNY_API_KEY && BUNNY_CDN_HOSTNAME) {
    await Promise.all(rows.map(async (r) => {
      if (r.video_provider !== 'bunny' || !r.bunny_video_id) return;
      const stale = !r.thumbnail_public_id && (!bunnyChecked.has(r.bunny_video_id) || Date.now() - bunnyChecked.get(r.bunny_video_id) > 10 * 60 * 1000);
      const badThumb = !r.thumbnail_public_id && (!r.thumbnail_url || /\/thumbnail\.jpg$/.test(r.thumbnail_url) || stale);
      if (stale) bunnyChecked.set(r.bunny_video_id, Date.now());
      const noDuration = r.duration === null || r.duration === undefined;
      if (!badThumb && !noDuration) return;
      const info = await lookupBunnyVideo(r.bunny_video_id);
      if (!info) return;
      const sets = [], vals = [];
      if (badThumb && info.thumbnailUrl && info.thumbnailUrl !== r.thumbnail_url) { r.thumbnail_url = info.thumbnailUrl; vals.push(info.thumbnailUrl); sets.push('thumbnail_url = $' + vals.length); }
      if (noDuration && info.length) { r.duration = info.length; vals.push(info.length); sets.push('duration = $' + vals.length); }
      if (!sets.length) return;
      vals.push(r.id);
      pool.query('UPDATE videos SET ' + sets.join(', ') + ' WHERE id = $' + vals.length, vals)
        .catch(e => console.error('video repair failed:', e.message));
    }));
  }
  res.json(rows.map(videoRowToJson));
});

// ---------- Direct-to-Bunny upload (recommended for large movies) ----------
// Step 1: the browser asks us to create a Bunny video entry and gets back a
// short-lived signed token that lets it push the file straight to Bunny's
// TUS endpoint — our server is never in the data path for the big upload.
app.post('/api/upload/init', requireAdmin, async (req, res) => {
  try {
    const title = (req.body && req.body.title) || 'Untitled';
    const guid = await createBunnyVideo(title);
    const expire = Math.floor(Date.now() / 1000) + 24 * 3600; // 24h to finish uploading
    const signature = bunnyTusSignature(guid, expire);
    res.json({
      videoId: guid,
      libraryId: BUNNY_LIBRARY_ID,
      expire,
      signature,
      tusEndpoint: 'https://video.bunnycdn.com/tusupload'
    });
  } catch (e) {
    console.error('upload/init failed:', e.message);
    res.status(500).json({ error: 'Bunny video эхлүүлэхэд алдаа гарлаа: ' + e.message });
  }
});

// Step 2: once the browser's direct TUS upload to Bunny finishes, it calls
// this to save the video's metadata (title/category/etc.) plus any
// thumbnail/subtitle files, which are small enough to go through us as usual.
app.post('/api/upload/finalize', requireAdmin, upload.fields([{ name: 'subtitle', maxCount: 1 }, { name: 'thumbnail', maxCount: 1 }]), async (req, res) => {
  const subtitleFile = req.files && req.files.subtitle && req.files.subtitle[0];
  const thumbnailFile = req.files && req.files.thumbnail && req.files.thumbnail[0];
  const { title, category, description, badge, subtitleLang, bunnyVideoId, size } = req.body;

  if (!title || !category || !bunnyVideoId) {
    if (subtitleFile && fs.existsSync(subtitleFile.path)) fs.unlinkSync(subtitleFile.path);
    if (thumbnailFile && fs.existsSync(thumbnailFile.path)) fs.unlinkSync(thumbnailFile.path);
    return res.status(400).json({ error: 'title, category, bunnyVideoId заавал шаардлагатай.' });
  }

  try {
    const bunny = bunnyUrls(bunnyVideoId);

    let subtitleUrl = null;
    let subtitlePublicId = null;
    if (subtitleFile) {
      const ext = path.extname(subtitleFile.originalname).toLowerCase();
      let vttPath = subtitleFile.path;
      if (ext !== '.vtt') {
        const srtContent = fs.readFileSync(subtitleFile.path, 'utf-8');
        const vttContent = 'WEBVTT\n\n' + srtContent
          .replace(/\r\n/g, '\n')
          .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
          .replace(/^(\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3})\s*$/gm, '$1 line:75%');
        vttPath = subtitleFile.path + '.vtt';
        fs.writeFileSync(vttPath, vttContent, 'utf-8');
        fs.unlinkSync(subtitleFile.path);
      }
      const subUpload = await uploadToCloudinary(vttPath, { resource_type: 'raw', folder: 'nextkino/subtitles', format: 'vtt' });
      subtitleUrl = subUpload.secure_url;
      subtitlePublicId = subUpload.public_id;
    }

    let thumbnailUrl = bunny.thumbnailUrl;
    let thumbnailPublicId = null;
    if (thumbnailFile) {
      const thumbUpload = await uploadToCloudinary(thumbnailFile.path, { resource_type: 'image', folder: 'nextkino/thumbnails' });
      thumbnailUrl = thumbUpload.secure_url;
      thumbnailPublicId = thumbUpload.public_id;
    }

    const id = Date.now();
    const { rows } = await pool.query(
      `INSERT INTO videos (id, title, category, description, badge, filename, url, thumbnail_url, subtitle_url, subtitle_lang, size, thumbnail_public_id, subtitle_public_id, bunny_video_id, video_provider)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [
        id, title, category, description || '', badge || '',
        title, bunny.playbackUrl,
        thumbnailUrl, subtitleUrl, subtitleUrl ? (subtitleLang || 'mn') : null,
        Number(size) || 0, thumbnailPublicId, subtitlePublicId, bunnyVideoId, 'bunny'
      ]
    );
    res.status(201).json(videoRowToJson(rows[0]));
  } catch (e) {
    console.error('finalize failed:', e.message);
    res.status(500).json({ error: 'Дуусгахад алдаа гарлаа: ' + e.message });
  }
});

app.post('/api/upload', requireAdmin, upload.fields([{ name: 'video', maxCount: 1 }, { name: 'subtitle', maxCount: 1 }, { name: 'thumbnail', maxCount: 1 }]), async (req, res) => {
  const videoFile = req.files && req.files.video && req.files.video[0];
  const subtitleFile = req.files && req.files.subtitle && req.files.subtitle[0];
  const thumbnailFile = req.files && req.files.thumbnail && req.files.thumbnail[0];

  if (!videoFile) return res.status(400).json({ error: 'Видео файл олдсонгүй.' });

  const { title, category, description, badge, subtitleLang } = req.body;
  if (!title || !category) {
    if (fs.existsSync(videoFile.path)) fs.unlinkSync(videoFile.path);
    if (subtitleFile && fs.existsSync(subtitleFile.path)) fs.unlinkSync(subtitleFile.path);
    if (thumbnailFile && fs.existsSync(thumbnailFile.path)) fs.unlinkSync(thumbnailFile.path);
    return res.status(400).json({ error: 'title болон category заавал шаардлагатай.' });
  }

  try {
    // Video -> Bunny Stream (no per-file size cap, unlike Cloudinary's free plan)
    const bunnyUpload = await uploadVideoToBunny(videoFile.path, title);

    // Subtitle -> convert SRT to WebVTT if needed, then upload as a raw asset
    let subtitleUrl = null;
    let subtitlePublicId = null;
    if (subtitleFile) {
      const ext = path.extname(subtitleFile.originalname).toLowerCase();
      let vttPath = subtitleFile.path;
      if (ext !== '.vtt') {
        const srtContent = fs.readFileSync(subtitleFile.path, 'utf-8');
        const vttContent = 'WEBVTT\n\n' + srtContent
          .replace(/\r\n/g, '\n')
          .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
          .replace(/^(\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3})\s*$/gm, '$1 line:75%');
        vttPath = subtitleFile.path + '.vtt';
        fs.writeFileSync(vttPath, vttContent, 'utf-8');
        fs.unlinkSync(subtitleFile.path);
      }
      const subUpload = await uploadToCloudinary(vttPath, {
        resource_type: 'raw',
        folder: 'nextkino/subtitles',
        format: 'vtt'
      });
      subtitleUrl = subUpload.secure_url;
      subtitlePublicId = subUpload.public_id;
    }

    // Thumbnail -> use the uploaded image if given, otherwise Bunny's own
    // auto-generated frame (ready a little after encoding finishes).
    let thumbnailUrl;
    let thumbnailPublicId = null;
    if (thumbnailFile) {
      const thumbUpload = await uploadToCloudinary(thumbnailFile.path, {
        resource_type: 'image',
        folder: 'nextkino/thumbnails'
      });
      thumbnailUrl = thumbUpload.secure_url;
      thumbnailPublicId = thumbUpload.public_id;
    } else {
      thumbnailUrl = bunnyUpload.thumbnailUrl;
    }

    const id = Date.now();
    const { rows } = await pool.query(
      `INSERT INTO videos (id, title, category, description, badge, filename, url, thumbnail_url, subtitle_url, subtitle_lang, size, thumbnail_public_id, subtitle_public_id, bunny_video_id, video_provider)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [
        id, title, category, description || '', badge || '',
        videoFile.originalname, bunnyUpload.playbackUrl,
        thumbnailUrl, subtitleUrl, subtitleUrl ? (subtitleLang || 'mn') : null,
        videoFile.size, thumbnailPublicId, subtitlePublicId, bunnyUpload.guid, 'bunny'
      ]
    );
    res.status(201).json(videoRowToJson(rows[0]));
  } catch (e) {
    console.error('Upload failed:', e.message);
    res.status(500).json({ error: 'Видео байршуулахад алдаа гарлаа: ' + e.message });
  }
});

// Change a video's category (admin only).
app.patch('/api/videos/:id/category', requireAdmin, express.json(), async (req, res) => {
  const allowed = ['series', 'movie', 'show', 'ai', 'adult'];
  const category = req.body && req.body.category;
  if (!allowed.includes(category)) return res.status(400).json({ error: 'Ангилал буруу байна.' });
  try {
    const { rows } = await pool.query('UPDATE videos SET category = $1 WHERE id = $2 RETURNING *', [category, req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Видео олдсонгүй.' });
    res.json(videoRowToJson(rows[0]));
  } catch (e) {
    console.error('Category update failed:', e.message);
    res.status(500).json({ error: 'Ангилал солиход алдаа гарлаа: ' + e.message });
  }
});

// Edit a video's details after upload (admin only). Any field left out is kept.
app.patch('/api/videos/:id', requireAdmin, express.json(), async (req, res) => {
  const b = req.body || {};
  const sets = [], vals = [];
  const add = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };
  if (b.title !== undefined) {
    const title = String(b.title).trim().slice(0, 200);
    if (!title) return res.status(400).json({ error: 'Нэр хоосон байж болохгүй.' });
    add('title', title);
  }
  if (b.description !== undefined) add('description', String(b.description).trim().slice(0, 3000));
  if (b.badge !== undefined) add('badge', String(b.badge).trim().slice(0, 60));
  if (b.category !== undefined) {
    if (!['series', 'movie', 'show', 'ai', 'adult'].includes(b.category)) return res.status(400).json({ error: 'Ангилал буруу байна.' });
    add('category', b.category);
  }
  if (b.subtitleLang !== undefined) {
    if (!['mn', 'en'].includes(b.subtitleLang)) return res.status(400).json({ error: 'Хадмалын хэл буруу байна.' });
    add('subtitle_lang', b.subtitleLang);
  }
  if (!sets.length) return res.status(400).json({ error: 'Өөрчлөх зүйл алга.' });
  try {
    vals.push(req.params.id);
    const { rows } = await pool.query(`UPDATE videos SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
    if (!rows[0]) return res.status(404).json({ error: 'Видео олдсонгүй.' });
    res.json(videoRowToJson(rows[0]));
  } catch (e) {
    console.error('Video update failed:', e.message);
    res.status(500).json({ error: 'Хадгалахад алдаа гарлаа: ' + e.message });
  }
});

// Add or replace a video's subtitle file (.srt or .vtt).
app.post('/api/videos/:id/subtitle', requireAdmin, upload.single('subtitle'), async (req, res) => {
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'Хадмал файл олдсонгүй.' });
  const cleanup = (p) => { try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {} };
  const { rows } = await pool.query('SELECT * FROM videos WHERE id = $1', [req.params.id]);
  const video = rows[0];
  if (!video) { cleanup(file.path); return res.status(404).json({ error: 'Видео олдсонгүй.' }); }
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (!['.srt', '.vtt'].includes(ext)) { cleanup(file.path); return res.status(400).json({ error: 'Зөвхөн .srt эсвэл .vtt файл оруулна уу.' }); }
  let vttPath = file.path;
  try {
    if (ext !== '.vtt') {
      const srtContent = fs.readFileSync(file.path, 'utf-8');
      const vttContent = 'WEBVTT\n\n' + srtContent
        .replace(/\r\n/g, '\n')
        .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
        .replace(/^(\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3})\s*$/gm, '$1 line:75%');
      vttPath = file.path + '.vtt';
      fs.writeFileSync(vttPath, vttContent, 'utf-8');
      cleanup(file.path);
    }
    const subUpload = await uploadToCloudinary(vttPath, { resource_type: 'raw', folder: 'nextkino/subtitles', format: 'vtt' });
    if (video.subtitle_public_id) await destroyOnCloudinary(video.subtitle_public_id, 'raw');
    const lang = ['mn', 'en'].includes(req.body && req.body.subtitleLang) ? req.body.subtitleLang : (video.subtitle_lang || 'mn');
    const { rows: updated } = await pool.query(
      'UPDATE videos SET subtitle_url = $1, subtitle_public_id = $2, subtitle_lang = $3 WHERE id = $4 RETURNING *',
      [subUpload.secure_url, subUpload.public_id, lang, req.params.id]
    );
    res.json(videoRowToJson(updated[0]));
  } catch (e) {
    console.error('Subtitle upload failed:', e.message);
    res.status(500).json({ error: 'Хадмал байршуулахад алдаа гарлаа: ' + e.message });
  } finally {
    cleanup(vttPath);
  }
});

app.delete('/api/videos/:id/subtitle', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM videos WHERE id = $1', [req.params.id]);
  const video = rows[0];
  if (!video) return res.status(404).json({ error: 'Видео олдсонгүй.' });
  if (video.subtitle_public_id) await destroyOnCloudinary(video.subtitle_public_id, 'raw');
  const { rows: updated } = await pool.query(
    'UPDATE videos SET subtitle_url = NULL, subtitle_public_id = NULL, subtitle_lang = NULL WHERE id = $1 RETURNING *', [req.params.id]);
  res.json(videoRowToJson(updated[0]));
});

app.post('/api/videos/:id/thumbnail', requireAdmin, upload.single('thumbnail'), async (req, res) => {
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'Thumbnail зураг олдсонгүй.' });

  const { rows } = await pool.query('SELECT * FROM videos WHERE id = $1', [req.params.id]);
  const video = rows[0];
  if (!video) {
    if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    return res.status(404).json({ error: 'Видео олдсонгүй.' });
  }

  try {
    const thumbUpload = await uploadToCloudinary(file.path, {
      resource_type: 'image',
      folder: 'nextkino/thumbnails'
    });
    // Only remove the old Cloudinary thumbnail if it was a real uploaded
    // image (not an auto-generated video-frame URL, which has no owned id).
    if (video.thumbnail_public_id) {
      await destroyOnCloudinary(video.thumbnail_public_id, 'image');
    }
    const { rows: updated } = await pool.query(
      'UPDATE videos SET thumbnail_url = $1, thumbnail_public_id = $2 WHERE id = $3 RETURNING *',
      [thumbUpload.secure_url, thumbUpload.public_id, req.params.id]
    );
    res.json(videoRowToJson(updated[0]));
  } catch (e) {
    console.error('Thumbnail upload failed:', e.message);
    res.status(500).json({ error: 'Thumbnail байршуулахад алдаа гарлаа: ' + e.message });
  }
});

app.delete('/api/videos/:id', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('DELETE FROM videos WHERE id = $1 RETURNING *', [req.params.id]);
  const removed = rows[0];
  if (!removed) return res.status(404).json({ error: 'Видео олдсонгүй.' });
  if (removed.video_provider === 'bunny') {
    await destroyOnBunny(removed.bunny_video_id);
  } else if (removed.video_public_id) {
    await destroyOnCloudinary(removed.video_public_id, 'video');
  }
  if (removed.thumbnail_public_id) await destroyOnCloudinary(removed.thumbnail_public_id, 'image');
  if (removed.subtitle_public_id) await destroyOnCloudinary(removed.subtitle_public_id, 'raw');
  res.json({ ok: true });
});

// ---------- Error handling ----------
app.use((err, req, res, next) => {
  console.error(req.method, req.path, err);
  if (res.headersSent) return next(err);
  res.status(400).json({ error: err.message || 'Алдаа гарлаа.' });
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Tosoolol backend listening on port ${PORT}`);
    });
  })
  .catch(err => {
    console.error('DB init failed:', err);
    process.exit(1);
  });
