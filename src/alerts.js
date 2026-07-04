'use strict';

const config = require('./config');
const database = require('./database');
const admin = require('./admin');
const logger = require('./logger');

function enabled() {
  return (
    config.alerts.enabled &&
    config.alerts.type === 'telegram' &&
    config.alerts.telegramBotToken &&
    config.alerts.telegramChatId
  );
}

async function sendTelegram(text) {
  if (!enabled()) return false;
  try {
    const url = `https://api.telegram.org/bot${config.alerts.telegramBotToken}/sendMessage`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: config.alerts.telegramChatId,
        text,
        disable_web_page_preview: true,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.description || `HTTP ${res.status}`);
    }
    return true;
  } catch (err) {
    logger.warn(`Telegram alert failed: ${err.message}`);
    return false;
  }
}

function formatLoginAlert({ email, ip, device, ok, reason }) {
  const prefix = ok ? '✅ New login' : '🚨 Failed login';
  const lines = [
    prefix,
    `Email: ${email || 'unknown'}`,
    `IP: ${ip || 'unknown'}`,
    `Device: ${device || 'unknown'}`,
  ];
  if (reason) lines.push(`Reason: ${reason}`);
  lines.push(`Time: ${new Date().toLocaleString('en-IN', { timeZone: config.timezone })}`);
  return lines.join('\n');
}

async function notifyLoginAttempt(payload) {
  return sendTelegram(formatLoginAlert(payload));
}

async function notifyAccountFailure({ accountLabel, targetUrl, reason }) {
  return sendTelegram([
    '⚠️ Instagram account issue detected',
    `Account: ${accountLabel || 'unknown'}`,
    `Target: ${targetUrl || '-'}`,
    `Reason: ${reason || 'unknown'}`,
    `Time: ${new Date().toLocaleString('en-IN', { timeZone: config.timezone })}`,
  ].join('\n'));
}

function zonedNowParts() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: config.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
    minute: Number(get('minute')),
  };
}

async function maybeSendDailySummary() {
  if (!enabled()) return false;
  const now = zonedNowParts();
  if (now.hour !== config.alerts.dailySummaryHour || now.minute !== config.alerts.dailySummaryMinute) {
    return false;
  }
  const meta = (await database.getSetting('alertsMeta', { lastDailySummaryDate: null })) || {};
  if (meta.lastDailySummaryDate === now.date) return false;

  const stats = await admin.getUsageStats();
  const accountsTotal = await database.stores.accounts.count({});
  const accountsActive = await database.stores.accounts.count({ valid: true });
  const history = await admin.getRecentLoginHistory(5);
  const failedToday = history.filter((row) => !row.ok).length;
  const msg = [
    '📊 Daily summary — Hustling Collaborators',
    `Date: ${now.date}`,
    `Reel jobs: ${stats.reelJobs || 0}`,
    `Profile jobs: ${stats.profileJobs || 0}`,
    `Reel items completed: ${stats.reelItemsCompleted || 0}`,
    `Profile items completed: ${stats.profileItemsCompleted || 0}`,
    `Active Instagram accounts: ${accountsActive}/${accountsTotal}`,
    `Recent failed logins logged: ${failedToday}`,
  ].join('\n');

  const sent = await sendTelegram(msg);
  if (sent) {
    await database.setSetting('alertsMeta', { ...meta, lastDailySummaryDate: now.date });
    logger.ok('Sent Telegram daily summary');
  }
  return sent;
}

function initDailySummaryScheduler() {
  setInterval(() => {
    maybeSendDailySummary().catch((err) => logger.warn(`Daily summary check failed: ${err.message}`));
  }, 60 * 1000).unref();
}

module.exports = {
  enabled,
  sendTelegram,
  notifyLoginAttempt,
  notifyAccountFailure,
  maybeSendDailySummary,
  initDailySummaryScheduler,
};
