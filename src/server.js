'use strict';

const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const config = require('./config');
const logger = require('./logger');
const database = require('./database');
const admin = require('./admin');
const alerts = require('./alerts');
const accountManager = require('./accountManager');
const login = require('./login');
const reelScraper = require('./scraper');
const profileScraper = require('./profileScraper');
const reelFiles = require('./fileUtils');
const profileFiles = require('./profileFileUtils');

const app = express();

// ── Security headers ────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: false,   // inline scripts in index.html
  crossOriginEmbedderPolicy: false,
}));

// ── Basic rate limiting ─────────────────────────────────────────
// Generous limits for a small internal team (2-5 users).
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment and try again.' },
});
app.use('/api/', apiLimiter);

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(
  express.static(path.join(config.root, 'public'), {
    etag: false,
    lastModified: false,
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    },
  })
);

const upload = multer({
  dest: config.paths.uploads,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// ── Health check (unauthenticated) ─────────────────────────────
const startedAt = Date.now();
app.get('/health', (_req, res) => {
  const dbState = database.stores.users ? 'connected' : 'disconnected';
  res.json({
    status: dbState === 'connected' ? 'ok' : 'degraded',
    database: dbState,
    uptime: Math.round((Date.now() - startedAt) / 1000),
    timestamp: new Date().toISOString(),
  });
});

const sessions = new Map();
const jobs = new Map();

function parseCookies(header) {
  const out = {};
  String(header || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .forEach((part) => {
      const idx = part.indexOf('=');
      if (idx === -1) return;
      const key = part.slice(0, idx).trim();
      const value = decodeURIComponent(part.slice(idx + 1));
      out[key] = value;
    });
  return out;
}

function getRequestIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || req.socket?.remoteAddress || '';
  return ip.replace(/^::ffff:/, '');
}

function createSession(user, req) {
  const token = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  const session = {
    token,
    userId: user._id,
    email: user.email,
    role: user.role || 'client',
    ip: getRequestIp(req),
    userAgent: String(req.headers['user-agent'] || ''),
    device: admin.describeUserAgent(req.headers['user-agent']),
    createdAt: now,
    lastSeen: now,
    devUnlocked: false,
  };
  sessions.set(token, session);
  return session;
}

function getSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.hc_session;
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  const ttlMs = Math.max(1, config.auth.sessionTtlHours) * 60 * 60 * 1000;
  if (Date.now() - session.lastSeen > ttlMs) {
    sessions.delete(token);
    return null;
  }
  session.lastSeen = Date.now();
  return session;
}

function authRequired(req, res, next) {
  const session = getSession(req);
  if (!session) return res.status(401).json({ error: 'Not authenticated' });
  req.session = session;
  next();
}

function devRequired(req, res, next) {
  const session = getSession(req);
  if (!session) return res.status(401).json({ error: 'Not authenticated' });
  if (!session.devUnlocked) return res.status(403).json({ error: 'Developer mode locked' });
  req.session = session;
  next();
}

function clearSession(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.hc_session;
  if (token) sessions.delete(token);
  res.clearCookie('hc_session');
}

function getActiveSessions() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  return Array.from(sessions.values())
    .filter((s) => s.lastSeen >= cutoff)
    .map((s) => ({
      email: s.email,
      ip: s.ip,
      device: s.device,
      createdAt: new Date(s.createdAt).toISOString(),
      lastSeen: new Date(s.lastSeen).toISOString(),
      developerMode: !!s.devUnlocked,
    }))
    .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)));
}

function formatDateDDMMYY(date = new Date()) {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yy = String(date.getFullYear()).slice(-2);
  return `${dd}${mm}${yy}`;
}

function publicWorkspaceUnavailableMessage() {
  return 'This workspace is temporarily unavailable. Please contact support or your administrator.';
}

function publicBatchLimitMessage(type, limit) {
  return `${type === 'profile' ? 'This profile batch' : 'This reel batch'} is larger than the current workspace limit${limit ? ` (${limit} items)` : ''}. Please split it into smaller parts or contact support or your administrator.`;
}

function newJob(type, ownerEmail, meta = {}) {
  const id = crypto.randomBytes(6).toString('hex');
  const job = {
    id,
    type,
    ownerEmail,
    total: 0,
    done: 0,
    status: 'queued',
    rows: [],
    error: '',
    startedAt: null,
    finishedAt: null,
    elapsedMsAccumulated: 0,
    cancelRequested: false,
    isRunning: false,
    hasFinalized: false,
    allItems: [],
    remainingItems: [],
    meta: { ...meta, canResume: false },
  };
  jobs.set(id, job);
  saveJobToMongo(job).catch(() => { });
  return job;
}

// ── Job persistence to MongoDB ─────────────────────────────────
// Saves a snapshot of the job so it survives page refresh / server restart.
// Only the fields needed to resume are stored (no runtime flags).

function jobSnapshot(job) {
  return {
    _id: job.id,
    type: job.type,
    ownerEmail: job.ownerEmail,
    total: job.total,
    done: job.done,
    status: job.status,
    rows: job.rows,
    allItems: job.allItems,
    remainingItems: job.remainingItems,
    error: job.error,
    meta: job.meta,
    elapsedMsAccumulated: job.elapsedMsAccumulated,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    updatedAt: new Date().toISOString(),
  };
}

async function saveJobToMongo(job) {
  try {
    await database.stores.jobs.update(
      { _id: job.id },
      { $set: jobSnapshot(job) },
      { upsert: true }
    );
  } catch (err) {
    logger.warn(`Failed to persist job ${job.id}: ${err.message}`);
  }
}

async function deleteJobFromMongo(id) {
  try {
    await database.stores.jobs.remove({ _id: id });
  } catch (_) { }
}

async function restoreJobsFromMongo() {
  try {
    const saved = await database.stores.jobs.find({
      status: { $in: ['running', 'stopping', 'paused', 'queued'] },
    });
    for (const doc of saved) {
      // A job that was running when the server stopped is now paused.
      const restoredStatus = doc.status === 'running' || doc.status === 'stopping'
        ? 'paused' : doc.status;
      const job = {
        id: doc._id || doc.id,
        type: doc.type,
        ownerEmail: doc.ownerEmail || '',
        total: doc.total || 0,
        done: doc.done || 0,
        status: restoredStatus,
        rows: doc.rows || [],
        error: doc.error || '',
        startedAt: null,
        finishedAt: doc.finishedAt || null,
        elapsedMsAccumulated: doc.elapsedMsAccumulated || 0,
        cancelRequested: false,
        isRunning: false,
        hasFinalized: false,
        allItems: doc.allItems || [],
        remainingItems: doc.remainingItems || [],
        meta: { ...(doc.meta || {}), canResume: (doc.remainingItems || []).length > 0 },
      };
      jobs.set(job.id, job);
      // Update the status in MongoDB to reflect the restored state.
      await saveJobToMongo(job);
      logger.ok(`Restored ${doc.type} job ${job.id} — ${job.rows.length} rows done, ${job.remainingItems.length} remaining`);
    }
    if (saved.length) logger.ok(`Restored ${saved.length} incomplete job(s) from MongoDB`);
  } catch (err) {
    logger.warn(`Could not restore jobs: ${err.message}`);
  }
}

async function finalizeJob(job) {
  if (job.hasFinalized) return;
  const completed = job.rows.length;
  const success = job.rows.filter((row) => row.status === 'ok').length;
  const invalid = job.rows.filter((row) => row.status === 'invalid url').length;
  await admin.recordUsageJob(job.type, {
    requested: job.total,
    completed,
    success,
    invalid,
    cancelled: job.status === 'cancelled',
    ownerEmail: job.ownerEmail,
  });
  job.hasFinalized = true;
}

async function runReelJob(job, items = null) {
  if (job.isRunning) return;
  const batch = Array.isArray(items) ? items.slice() : job.remainingItems.slice();
  if (!job.allItems.length) {
    job.allItems = batch.slice();
    job.total = batch.length;
  }
  if (!batch.length) {
    job.status = 'done';
    job.meta.canResume = false;
    await finalizeJob(job);
    return;
  }

  job.remainingItems = batch.slice();
  job.cancelRequested = false;
  job.status = 'running';
  job.error = '';
  job.isRunning = true;
  job.meta.canResume = false;
  job.startedAt = Date.now();
  logger.info(`Reel job ${job.id}: processing ${batch.length} remaining link(s)`);

  try {
    await reelScraper.scrapeLinks(batch, {
      signal: job,
      onProgress: async (done, total, row) => {
        job.rows.push(row);
        job.done = job.rows.length;
        job.remainingItems = batch.slice(done);
        // Persist every 5 items so progress survives a crash.
        if (job.rows.length % 5 === 0) saveJobToMongo(job).catch(() => { });
      },
    });

    job.elapsedMsAccumulated += Date.now() - job.startedAt;
    job.startedAt = null;
    job.finishedAt = Date.now();

    if (job.cancelRequested && job.remainingItems.length) {
      job.status = 'paused';
      job.meta.canResume = true;
      await saveJobToMongo(job);
      logger.info(`Reel job ${job.id} paused with ${job.remainingItems.length} link(s) remaining`);
      return;
    }

    job.remainingItems = [];
    job.done = job.rows.length;
    job.status = 'done';
    job.meta.canResume = false;
    await finalizeJob(job);
    await saveJobToMongo(job);
    logger.ok(`Reel job ${job.id} complete with status=${job.status}`);
  } catch (error) {
    if (job.startedAt) {
      job.elapsedMsAccumulated += Date.now() - job.startedAt;
      job.startedAt = null;
    }
    job.finishedAt = Date.now();
    if (job.cancelRequested && job.remainingItems.length) {
      job.status = 'paused';
      job.meta.canResume = true;
      await saveJobToMongo(job);
      logger.info(`Reel job ${job.id} paused with ${job.remainingItems.length} link(s) remaining`);
      return;
    }
    if (error.code === 'WORKSPACE_PAUSE') {
      job.status = 'paused';
      job.error = error.publicMessage || publicWorkspaceUnavailableMessage();
      job.meta.canResume = true;
      await saveJobToMongo(job);
      logger.warn(`Reel job ${job.id} auto-paused to protect the workspace`);
      return;
    }
    job.status = 'error';
    job.error = publicWorkspaceUnavailableMessage();
    if (job.rows.length) await finalizeJob(job).catch(() => { });
    await saveJobToMongo(job);
    logger.error(`Reel job ${job.id} failed: ${error.message}`);
  } finally {
    job.isRunning = false;
  }
}

async function runProfileJob(job, items = null, postCount = null) {
  if (job.isRunning) return;
  const batch = Array.isArray(items) ? items.slice() : job.remainingItems.slice();
  const selectedPostCount = Number(postCount || job.meta.postCount || 10);
  if (!job.allItems.length) {
    job.allItems = batch.slice();
    job.total = batch.length;
  }
  if (!batch.length) {
    job.status = 'done';
    job.meta.canResume = false;
    await finalizeJob(job);
    return;
  }

  job.remainingItems = batch.slice();
  job.cancelRequested = false;
  job.status = 'running';
  job.error = '';
  job.isRunning = true;
  job.meta.postCount = selectedPostCount;
  job.meta.canResume = false;
  job.startedAt = Date.now();
  logger.info(`Profile job ${job.id}: processing ${batch.length} remaining profile(s)`);

  try {
    await profileScraper.analyzeProfiles(batch, {
      postCount: selectedPostCount,
      signal: job,
      onProgress: async (done, total, row) => {
        job.rows.push(row);
        job.done = job.rows.length;
        job.remainingItems = batch.slice(done);
        if (job.rows.length % 5 === 0) saveJobToMongo(job).catch(() => { });
      },
    });

    job.elapsedMsAccumulated += Date.now() - job.startedAt;
    job.startedAt = null;
    job.finishedAt = Date.now();

    if (job.cancelRequested && job.remainingItems.length) {
      job.status = 'paused';
      job.meta.canResume = true;
      await saveJobToMongo(job);
      logger.info(`Profile job ${job.id} paused with ${job.remainingItems.length} profile(s) remaining`);
      return;
    }

    job.remainingItems = [];
    job.done = job.rows.length;
    job.status = 'done';
    job.meta.canResume = false;
    await finalizeJob(job);
    await saveJobToMongo(job);
    logger.ok(`Profile job ${job.id} complete with status=${job.status}`);
  } catch (error) {
    if (job.startedAt) {
      job.elapsedMsAccumulated += Date.now() - job.startedAt;
      job.startedAt = null;
    }
    job.finishedAt = Date.now();
    if (job.cancelRequested && job.remainingItems.length) {
      job.status = 'paused';
      job.meta.canResume = true;
      await saveJobToMongo(job);
      logger.info(`Profile job ${job.id} paused with ${job.remainingItems.length} profile(s) remaining`);
      return;
    }
    if (error.code === 'WORKSPACE_PAUSE') {
      job.status = 'paused';
      job.error = error.publicMessage || publicWorkspaceUnavailableMessage();
      job.meta.canResume = true;
      await saveJobToMongo(job);
      logger.warn(`Profile job ${job.id} auto-paused to protect the workspace`);
      return;
    }
    job.status = 'error';
    job.error = publicWorkspaceUnavailableMessage();
    if (job.rows.length) await finalizeJob(job).catch(() => { });
    await saveJobToMongo(job);
    logger.error(`Profile job ${job.id} failed: ${error.message}`);
  } finally {
    job.isRunning = false;
  }
}

async function collectItemsForReels(req) {
  let items = [];
  const pasted = String(req.body?.links || '').trim();
  if (pasted) {
    items = items.concat(
      pasted
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((url) => ({ url, original: null }))
    );
  }

  if (req.file) {
    try {
      const parsed = reelFiles.parseReelFileToRecords(req.file.path, req.file.originalname);
      items = items.concat(parsed.records);
    } finally {
      fs.unlink(req.file.path, () => { });
    }
  }

  if (!items.length) {
    throw new Error('No reel links provided. Paste links or upload a file.');
  }
  return items;
}

async function collectItemsForProfiles(req) {
  let items = [];
  const pasted = String(req.body?.links || '').trim();
  if (pasted) {
    items = items.concat(
      pasted
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((url) => ({ url: profileScraper.normalizeProfileUrl(url) || url, original: null }))
    );
  }

  if (req.file) {
    try {
      const parsed = profileFiles.parseProfileFileToRecords(req.file.path, req.file.originalname);
      items = items.concat(parsed.records);
    } finally {
      fs.unlink(req.file.path, () => { });
    }
  }

  if (!items.length) {
    throw new Error('No profile links provided. Paste links or upload a file.');
  }
  return items;
}

app.post('/api/auth/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const ip = getRequestIp(req);
  const userAgent = String(req.headers['user-agent'] || '');

  try {
    const user = await database.stores.users.findOne({ emailLower: email });
    if (!user || user.active === false || !database.verifyPassword(password, user)) {
      await admin.recordLoginAttempt({ email, ok: false, ip, userAgent, reason: 'Invalid email or password' });
      await alerts.notifyLoginAttempt({ email, ip, device: admin.describeUserAgent(userAgent), ok: false, reason: 'Invalid email or password' }).catch(() => { });
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const session = createSession(user, req);
    res.cookie('hc_session', session.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: config.auth.sessionTtlHours * 60 * 60 * 1000,
    });
    await admin.recordLoginAttempt({ email, ok: true, ip, userAgent, reason: '' });
    await alerts.notifyLoginAttempt({ email, ip, device: session.device, ok: true, reason: '' }).catch(() => { });
    return res.json({ ok: true, email: user.email });
  } catch (error) {
    logger.error(`Login error: ${error.message}`);
    return res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/auth/logout', authRequired, (req, res) => {
  clearSession(req, res);
  res.json({ ok: true });
});

app.get('/api/auth/me', authRequired, (req, res) => {
  res.json({
    email: req.session.email,
    role: req.session.role,
    developerMode: !!req.session.devUnlocked,
  });
});

app.post('/api/auth/debug', authRequired, (req, res) => {
  const password = String(req.body?.password || '');
  if (password !== config.auth.debugPassword) {
    return res.status(401).json({ error: 'Wrong developer password' });
  }
  req.session.devUnlocked = true;
  return res.json({ ok: true });
});

app.post('/api/heartbeat', authRequired, (req, res) => {
  res.json({ ok: true, now: new Date().toISOString() });
});

app.get('/api/config', authRequired, async (req, res) => {
  const accounts = await accountManager.listAccounts();
  const usageStats = await admin.getUsageStats();
  const readyAccounts = accounts.filter((a) => a.valid && !a.coolingDown).length;
  const reelBatchLimit = await accountManager.getBatchLimit('reel');
  const profileBatchLimit = await accountManager.getBatchLimit('profile');
  res.json({
    build: config.build,
    enableProxy: config.enableProxy,
    proxyConfigured: !!config.getPlaywrightProxy(),
    proxyHasCreds: !!(config.proxy.username && config.proxy.password),
    loginHeadful: config.loginHeadful,
    graphEnabled: config.graph.enabled,
    rotateEvery: config.rotateEvery,
    scrapeDelayMs: config.scrapeDelayMs,
    reelDelayMs: config.reelDelayMs,
    profileDelayMs: config.profileDelayMs,
    settleMs: config.settleMs,
    fastMode: config.fastMode,
    debugDump: config.debugDump,
    debugExtract: config.debugExtract,
    alertsEnabled: alerts.enabled(),
    accountsTotal: accounts.length,
    accountsActive: accounts.filter((a) => a.valid).length,
    accountsReady: readyAccounts,
    reelBatchLimit,
    profileBatchLimit,
    usageStats,
    developerUnlocked: !!req.session.devUnlocked,
  });
});

app.post('/api/settings', devRequired, (req, res) => {
  const b = req.body || {};
  const out = {};
  if (b.scrapeDelayMs != null) {
    const n = Number(b.scrapeDelayMs);
    if (Number.isFinite(n) && n >= 0 && n <= 60000) {
      config.scrapeDelayMs = Math.round(n);
      config.reelDelayMs = Math.round(n);
      config.profileDelayMs = Math.round(n);
      out.scrapeDelayMs = config.scrapeDelayMs;
    }
  }
  if (b.settleMs != null) {
    const n = Number(b.settleMs);
    if (Number.isFinite(n) && n >= 0 && n <= 30000) {
      config.settleMs = Math.round(n);
      out.settleMs = config.settleMs;
    }
  }
  if (b.fastMode != null) {
    config.fastMode = !!b.fastMode;
    out.fastMode = config.fastMode;
  }
  if (b.enableProxy != null) {
    const want = !!b.enableProxy;
    if (want && !(config.proxy.host && config.proxy.port)) {
      return res.status(400).json({ error: 'Proxy host/port not configured in .env — cannot enable.' });
    }
    config.enableProxy = want;
    out.enableProxy = config.enableProxy;
  }
  if (b.debugDump != null) {
    config.debugDump = !!b.debugDump;
    out.debugDump = config.debugDump;
  }
  logger.info(`Settings updated via dev mode: ${JSON.stringify(out)}`);
  res.json({ ok: true, applied: out });
});

app.get('/api/accounts', devRequired, async (req, res) => {
  res.json({ accounts: await accountManager.listAccounts() });
});

app.post('/api/login', devRequired, async (req, res) => {
  const label = String(req.body?.label || '');
  if (!label.trim()) return res.status(400).json({ error: 'label is required' });
  try {
    const result = await login.captureLogin(label);
    res.json({ ok: true, ...result });
  } catch (error) {
    logger.error(`Instagram login error: ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/cookies', devRequired, async (req, res) => {
  const { label, cookies } = req.body || {};
  if (!label || !String(label).trim()) return res.status(400).json({ error: 'label is required' });
  if (!cookies || !String(cookies).trim()) return res.status(400).json({ error: 'cookies are required' });
  try {
    const parsed = accountManager.parseCookieString(cookies);
    const hasSession = parsed.some((c) => c.name === 'sessionid' && c.value);
    if (!hasSession) {
      return res.status(400).json({ error: 'No sessionid cookie found. Export a logged-in Instagram session.' });
    }
    const saved = await accountManager.saveAccount(label, parsed);
    res.json({ ok: true, label: saved.label, cookieCount: saved.cookies.length });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/accounts/:label', devRequired, async (req, res) => {
  const ok = await accountManager.deleteAccount(req.params.label);
  res.json({ ok });
});

app.post('/api/reels/scrape', authRequired, upload.single('file'), async (req, res) => {
  try {
    const items = await collectItemsForReels(req);
    const readyCount = await accountManager.countReadyAccounts();
    const limit = await accountManager.getBatchLimit('reel');
    if (!readyCount) {
      return res.status(400).json({ error: publicWorkspaceUnavailableMessage() });
    }
    if (items.length > limit) {
      return res.status(400).json({ error: publicBatchLimitMessage('reel', limit) });
    }
    const job = newJob('reel', req.session.email);
    job.allItems = items.slice();
    job.remainingItems = items.slice();
    job.total = items.length;
    res.json({ jobId: job.id, total: items.length, limit });
    runReelJob(job, items);
  } catch (error) {
    logger.error(`/api/reels/scrape error: ${error.message}`);
    res.status(400).json({ error: error.publicMessage || error.message });
  }
});

app.post('/api/scrape', authRequired, upload.single('file'), async (req, res) => {
  req.url = '/api/reels/scrape';
  try {
    const items = await collectItemsForReels(req);
    const readyCount = await accountManager.countReadyAccounts();
    const limit = await accountManager.getBatchLimit('reel');
    if (!readyCount) {
      return res.status(400).json({ error: publicWorkspaceUnavailableMessage() });
    }
    if (items.length > limit) {
      return res.status(400).json({ error: publicBatchLimitMessage('reel', limit) });
    }
    const job = newJob('reel', req.session.email);
    job.allItems = items.slice();
    job.remainingItems = items.slice();
    job.total = items.length;
    res.json({ jobId: job.id, total: items.length, limit });
    runReelJob(job, items);
  } catch (error) {
    logger.error(`/api/scrape error: ${error.message}`);
    res.status(400).json({ error: error.publicMessage || error.message });
  }
});

app.post('/api/profiles/analyze', authRequired, upload.single('file'), async (req, res) => {
  try {
    const items = await collectItemsForProfiles(req);
    const postCount = Number(req.body?.postCount || 10);
    const readyCount = await accountManager.countReadyAccounts();
    const limit = await accountManager.getBatchLimit('profile');
    if (!readyCount) {
      return res.status(400).json({ error: publicWorkspaceUnavailableMessage() });
    }
    if (items.length > limit) {
      return res.status(400).json({ error: publicBatchLimitMessage('profile', limit) });
    }
    const job = newJob('profile', req.session.email, { postCount });
    job.allItems = items.slice();
    job.remainingItems = items.slice();
    job.total = items.length;
    res.json({ jobId: job.id, total: items.length, limit });
    runProfileJob(job, items, postCount);
  } catch (error) {
    logger.error(`/api/profiles/analyze error: ${error.message}`);
    res.status(400).json({ error: error.publicMessage || error.message });
  }
});

app.get('/api/job/:id', authRequired, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const elapsedMs = job.elapsedMsAccumulated + (job.startedAt ? Date.now() - job.startedAt : 0);
  res.json({
    id: job.id,
    type: job.type,
    status: job.status,
    total: job.total,
    done: job.done,
    remaining: job.remainingItems.length,
    canResume: job.status === 'paused' && job.remainingItems.length > 0,
    error: job.error,
    rows: job.rows,
    meta: job.meta,
    elapsedMs,
    elapsedSec: Math.round(elapsedMs / 1000),
  });
});

app.post('/api/job/:id/stop', authRequired, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status !== 'running') return res.json({ ok: true, status: job.status });
  job.cancelRequested = true;
  job.status = 'stopping';
  return res.json({ ok: true, status: 'stopping' });
});

app.post('/api/job/:id/resume', authRequired, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.isRunning) return res.status(400).json({ error: 'This job is already running.' });
  if (job.status !== 'paused' || !job.remainingItems.length) {
    return res.status(400).json({ error: 'This job cannot be resumed right now.' });
  }
  const readyCount = await accountManager.countReadyAccounts();
  if (!readyCount) {
    return res.status(400).json({ error: publicWorkspaceUnavailableMessage() });
  }
  res.json({ ok: true, status: 'running', remaining: job.remainingItems.length });
  if (job.type === 'profile') runProfileJob(job, job.remainingItems, job.meta.postCount);
  else runReelJob(job, job.remainingItems);
});

app.get('/api/job/:id/download', authRequired, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (!job.rows || !job.rows.length) return res.status(400).json({ error: 'No results to download yet' });

  const format = String(req.query.format || 'xlsx').toLowerCase();
  const downloadBase = job.type === 'profile'
    ? `profile_report_${formatDateDDMMYY()}`
    : `reel-report-${formatDateDDMMYY()}`;
  const diskBase = `${downloadBase}_${job.id}`;
  try {
    let file;
    if (job.type === 'profile') {
      file = format === 'csv'
        ? profileFiles.exportProfileCsv(job.rows, diskBase)
        : profileFiles.exportProfileXlsx(job.rows, diskBase);
    } else {
      file = format === 'csv'
        ? reelFiles.exportReelCsv(job.rows, diskBase)
        : reelFiles.exportReelXlsx(job.rows, diskBase);
    }
    res.download(file, `${downloadBase}.${format === 'csv' ? 'csv' : 'xlsx'}`, () => {
      // Delete the generated export file after the download completes (or errors).
      fs.unlink(file, () => { });
    });
  } catch (error) {
    logger.error(`Download error: ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/debug/dumps', devRequired, (req, res) => {
  const dir = config.paths.debug;
  if (!fs.existsSync(dir)) return res.json({ enabled: config.debugDump, dumps: [] });
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.txt'))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { name: f, size: st.size, mtime: st.mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  res.json({ enabled: config.debugDump, dumps: files });
});

app.get('/api/debug/dumps/:name', devRequired, (req, res) => {
  const name = path.basename(req.params.name);
  const file = path.join(config.paths.debug, name);
  if (!file.endsWith('.txt') || !fs.existsSync(file)) {
    return res.status(404).json({ error: 'Dump not found' });
  }
  res.download(file, name);
});

app.get('/api/admin/dashboard', devRequired, async (req, res) => {
  res.json(await admin.getDashboardData(getActiveSessions()));
});

app.post('/api/admin/users', devRequired, async (req, res) => {
  try {
    const user = await admin.createUser(req.body?.email, req.body?.password, req.body?.role || 'client');
    res.json({ ok: true, user: { id: user._id, email: user.email, role: user.role } });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/admin/users/:id/password', devRequired, async (req, res) => {
  try {
    await admin.changeUserPassword(req.params.id, req.body?.password);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/admin/users/:id/active', devRequired, async (req, res) => {
  try {
    await admin.setUserActive(req.params.id, req.body?.active);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/admin/users/:id', devRequired, async (req, res) => {
  try {
    await admin.deleteUser(req.params.id);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/admin/usage/reset', devRequired, async (req, res) => {
  res.json({ ok: true, usageStats: await admin.resetUsageStats() });
});

// ── Recoverable jobs (for page refresh survival) ───────────────
app.get('/api/jobs/recoverable', authRequired, (req, res) => {
  const recoverable = [];
  for (const job of jobs.values()) {
    if (['paused', 'done', 'error'].includes(job.status) && job.rows.length > 0) {
      recoverable.push({
        id: job.id,
        type: job.type,
        status: job.status,
        total: job.total,
        done: job.done,
        remaining: job.remainingItems.length,
        canResume: job.status === 'paused' && job.remainingItems.length > 0,
        error: job.error,
        rows: job.rows,
        meta: job.meta,
        elapsedMs: job.elapsedMsAccumulated,
        elapsedSec: Math.round(job.elapsedMsAccumulated / 1000),
      });
    }
  }
  // Also include running jobs (the user might have refreshed mid-scrape).
  for (const job of jobs.values()) {
    if (job.status === 'running' || job.status === 'stopping') {
      const elapsedMs = job.elapsedMsAccumulated + (job.startedAt ? Date.now() - job.startedAt : 0);
      recoverable.push({
        id: job.id,
        type: job.type,
        status: job.status,
        total: job.total,
        done: job.done,
        remaining: job.remainingItems.length,
        canResume: false,
        error: job.error,
        rows: job.rows,
        meta: job.meta,
        elapsedMs,
        elapsedSec: Math.round(elapsedMs / 1000),
      });
    }
  }
  res.json({ jobs: recoverable });
});

async function start() {
  await database.init();
  await restoreJobsFromMongo();
  alerts.initDailySummaryScheduler();

  setInterval(() => {
    const ttlMs = Math.max(1, config.auth.sessionTtlHours) * 60 * 60 * 1000;
    for (const [token, session] of sessions.entries()) {
      if (Date.now() - session.lastSeen > ttlMs) sessions.delete(token);
    }
  }, 5 * 60 * 1000).unref();

  app.listen(config.port, () => {
    logger.ok(`Hustling Collaborators running at http://localhost:${config.port} [${config.build}]`);
    logger.info(`Proxy: ${config.enableProxy ? 'ENABLED' : 'disabled'} | Graph API fallback: ${config.graph.enabled ? 'enabled' : 'disabled'}`);
    logger.info(`Login mode: ${config.loginHeadful ? 'headful' : 'headless'} | Scrape headless: ${config.scrapeHeadless}`);
    logger.info(`Alerts: ${alerts.enabled() ? 'enabled' : 'disabled'} | Timezone: ${config.timezone}`);
    if (config.loginHeadful && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      logger.warn('LOGIN_HEADFUL=true but no display server detected (DISPLAY/WAYLAND_DISPLAY not set).');
      logger.warn('Browser Login will not work on this headless server. Use Paste Cookies instead, or set LOGIN_HEADFUL=false.');
      logger.warn('For Instagram login: run the app locally with LOGIN_HEADFUL=true, log in, then both local and cloud share the same MongoDB Atlas database.');
    }
  });
}

start().catch((error) => {
  logger.error(`Startup failed: ${error.message}`);
  process.exit(1);
});

// ── Graceful shutdown ──────────────────────────────────────────
// Close the MongoDB connection cleanly so in-flight writes are not lost
// and the driver can release its socket pool.
async function shutdown(signal) {
  logger.info(`${signal} received — shutting down…`);
  try {
    await database.close();
  } catch (_) { /* already logged inside close() */ }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
