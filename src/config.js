'use strict';

require('dotenv').config();
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function bool(val, fallback = false) {
  if (val === undefined || val === null || val === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(val).trim().toLowerCase());
}

function num(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function str(val, fallback = '') {
  return val == null || val === '' ? fallback : String(val);
}

const baseDelay = num(process.env.SCRAPE_DELAY_MS, 4000);

const config = {
  root: ROOT,
  build: 'Reelytic',
  timezone: str(process.env.APP_TIMEZONE, 'Asia/Kolkata'),
  port: num(process.env.PORT, 3000),

  auth: {
    appEmail: str(process.env.APP_EMAIL, 'client@company.com').trim().toLowerCase(),
    appPassword: str(process.env.APP_PASSWORD, 'secure_password'),
    debugPassword: str(process.env.DEBUG_PASSWORD, 'dev_password'),
    sessionTtlHours: num(process.env.SESSION_TTL_HOURS, 24),
  },

  browser: {
    loginHeadful: bool(process.env.LOGIN_HEADFUL, true),
    scrapeHeadless: bool(process.env.SCRAPE_HEADLESS, true),
    debugExtract: bool(process.env.DEBUG_EXTRACT, false),
    debugDump: bool(process.env.DEBUG_DUMP, false),
    scrapeDelayMs: baseDelay,
    reelDelayMs: num(process.env.REEL_DELAY_MS, baseDelay),
    profileDelayMs: num(process.env.PROFILE_DELAY_MS, Math.max(baseDelay, 7000)),
    settleMs: num(process.env.SETTLE_MS, 600),
    fastMode: bool(process.env.FAST_MODE, true),
    rotateEvery: num(process.env.ROTATE_EVERY, 8),
  },

  limits: {
    maxReelsPerAccount: num(process.env.MAX_REELS_PER_ACCOUNT, 150),
    maxProfilesPerAccount: num(process.env.MAX_PROFILES_PER_ACCOUNT, 100),
    account429Cooldown1Ms: num(process.env.ACCOUNT_429_COOLDOWN_1_MS, 5 * 60 * 1000),
    account429Cooldown2Ms: num(process.env.ACCOUNT_429_COOLDOWN_2_MS, 15 * 60 * 1000),
    account429Cooldown3Ms: num(process.env.ACCOUNT_429_COOLDOWN_3_MS, 30 * 60 * 1000),
  },

  alerts: {
    enabled: bool(process.env.ALERTS_ENABLED, false),
    type: str(process.env.ALERT_TYPE, 'telegram').toLowerCase(),
    telegramBotToken: str(process.env.TELEGRAM_BOT_TOKEN, ''),
    telegramChatId: str(process.env.TELEGRAM_CHAT_ID, ''),
    dailySummaryHour: num(process.env.DAILY_SUMMARY_HOUR, 23),
    dailySummaryMinute: num(process.env.DAILY_SUMMARY_MINUTE, 0),
  },

  proxy: {
    enableProxy: bool(process.env.ENABLE_PROXY, false),
    host: process.env.PROXY_HOST || '',
    port: process.env.PROXY_PORT || '',
    username: process.env.PROXY_USERNAME || '',
    password: process.env.PROXY_PASSWORD || '',
    protocol: (process.env.PROXY_PROTOCOL || 'http').toLowerCase(),
  },

  graph: {
    token: process.env.GRAPH_API_TOKEN || '',
    version: process.env.GRAPH_API_VERSION || 'v21.0',
    enabled: !!(process.env.GRAPH_API_TOKEN || '').trim(),
  },

  mongodb: {
    uri: str(process.env.MONGODB_URI, ''),
    dbName: str(process.env.MONGODB_DB_NAME, 'hc-analytics'),
  },

  paths: {
    db: path.join(ROOT, 'data', 'db'),
    cookies: path.join(ROOT, 'data', 'cookies'),
    exports: path.join(ROOT, 'data', 'exports'),
    uploads: path.join(ROOT, 'data', 'uploads'),
    debug: path.join(ROOT, 'data', 'debug'),
  },
};

Object.defineProperties(config, {
  loginHeadful: {
    get() { return config.browser.loginHeadful; },
    set(v) { config.browser.loginHeadful = !!v; },
  },
  scrapeHeadless: {
    get() { return config.browser.scrapeHeadless; },
    set(v) { config.browser.scrapeHeadless = !!v; },
  },
  debugExtract: {
    get() { return config.browser.debugExtract; },
    set(v) { config.browser.debugExtract = !!v; },
  },
  debugDump: {
    get() { return config.browser.debugDump; },
    set(v) { config.browser.debugDump = !!v; },
  },
  scrapeDelayMs: {
    get() { return config.browser.scrapeDelayMs; },
    set(v) { config.browser.scrapeDelayMs = num(v, config.browser.scrapeDelayMs); },
  },
  reelDelayMs: {
    get() { return config.browser.reelDelayMs; },
    set(v) { config.browser.reelDelayMs = num(v, config.browser.reelDelayMs); },
  },
  profileDelayMs: {
    get() { return config.browser.profileDelayMs; },
    set(v) { config.browser.profileDelayMs = num(v, config.browser.profileDelayMs); },
  },
  settleMs: {
    get() { return config.browser.settleMs; },
    set(v) { config.browser.settleMs = num(v, config.browser.settleMs); },
  },
  fastMode: {
    get() { return config.browser.fastMode; },
    set(v) { config.browser.fastMode = !!v; },
  },
  rotateEvery: {
    get() { return config.browser.rotateEvery; },
    set(v) { config.browser.rotateEvery = num(v, config.browser.rotateEvery); },
  },
  enableProxy: {
    get() { return config.proxy.enableProxy; },
    set(v) { config.proxy.enableProxy = !!v; },
  },
});

config.getPlaywrightProxy = function getPlaywrightProxy() {
  if (!config.proxy.enableProxy) return null;
  const { host, port, username, password, protocol } = config.proxy;
  if (!host || !port) return null;
  const proxy = { server: `${protocol}://${host}:${port}` };
  if (username) proxy.username = username;
  if (password) proxy.password = password;
  return proxy;
};

module.exports = config;
