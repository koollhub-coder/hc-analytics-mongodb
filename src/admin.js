'use strict';

const database = require('./database');
const logger = require('./logger');

function describeUserAgent(ua) {
  const text = String(ua || '').toLowerCase();
  const browser =
    text.includes('edg/') ? 'Edge' :
      text.includes('chrome/') ? 'Chrome' :
        text.includes('firefox/') ? 'Firefox' :
          text.includes('safari/') && !text.includes('chrome/') ? 'Safari' : 'Unknown browser';
  const os =
    text.includes('windows') ? 'Windows' :
      text.includes('mac os') ? 'macOS' :
        text.includes('android') ? 'Android' :
          text.includes('iphone') || text.includes('ipad') ? 'iOS' :
            text.includes('linux') ? 'Linux' : 'Unknown OS';
  return `${browser} • ${os}`;
}

async function recordLoginAttempt({ email, ok, ip, userAgent, reason = '' }) {
  await database.stores.loginHistory.insert({
    email: String(email || '').trim().toLowerCase(),
    ok: !!ok,
    ip: String(ip || ''),
    userAgent: String(userAgent || ''),
    device: describeUserAgent(userAgent),
    reason: String(reason || ''),
    at: new Date().toISOString(),
  });
}

async function listUsers() {
  const docs = await database.stores.users.find({}, { emailLower: 1 });
  return docs.map((u) => ({
    id: u._id,
    email: u.email,
    role: u.role || 'client',
    active: u.active !== false,
    source: u.source || 'db',
    createdAt: u.createdAt || null,
    updatedAt: u.updatedAt || null,
  }));
}

async function createUser(email, password, role = 'client') {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) throw new Error('Email is required');
  if (!password || String(password).length < 4) throw new Error('Password must be at least 4 characters');
  const existing = await database.stores.users.findOne({ emailLower: cleanEmail });
  if (existing) throw new Error('User already exists');
  const { salt, passwordHash } = database.hashPassword(password);
  const now = new Date().toISOString();
  const user = await database.stores.users.insert({
    email: cleanEmail,
    emailLower: cleanEmail,
    role,
    active: true,
    source: 'dashboard',
    salt,
    passwordHash,
    createdAt: now,
    updatedAt: now,
  });
  logger.ok(`Created app user ${cleanEmail}`);
  return user;
}

async function changeUserPassword(userId, password) {
  if (!password || String(password).length < 4) throw new Error('Password must be at least 4 characters');
  const user = await database.stores.users.findOne({ _id: userId });
  if (!user) throw new Error('User not found');
  const { salt, passwordHash } = database.hashPassword(password);
  await database.stores.users.update(
    { _id: userId },
    { $set: { salt, passwordHash, updatedAt: new Date().toISOString() } }
  );
  logger.ok(`Updated password for ${user.email}`);
}

async function setUserActive(userId, active) {
  const user = await database.stores.users.findOne({ _id: userId });
  if (!user) throw new Error('User not found');
  await database.stores.users.update(
    { _id: userId },
    { $set: { active: !!active, updatedAt: new Date().toISOString() } }
  );
}

async function deleteUser(userId) {
  const user = await database.stores.users.findOne({ _id: userId });
  if (!user) throw new Error('User not found');
  if (user.source === 'env-seeded') {
    throw new Error('The default env-seeded user cannot be deleted. You can change its password instead.');
  }
  await database.stores.users.remove({ _id: userId }, {});
}

async function getUsageStats() {
  return (await database.getSetting('usageStats', {
    reelJobs: 0,
    profileJobs: 0,
    reelItemsRequested: 0,
    profileItemsRequested: 0,
    reelItemsCompleted: 0,
    profileItemsCompleted: 0,
    reelSuccessItems: 0,
    profileSuccessItems: 0,
    lastResetAt: new Date().toISOString(),
  })) || {};
}

async function recordUsageJob(type, summary) {
  const stats = await getUsageStats();
  const next = { ...stats };
  const requested = Number(summary.requested || 0);
  const completed = Number(summary.completed || 0);
  const success = Number(summary.success || 0);
  const invalid = Number(summary.invalid || 0);
  if (type === 'reel') {
    next.reelJobs += 1;
    next.reelItemsRequested += requested;
    next.reelItemsCompleted += completed;
    next.reelSuccessItems += success;
  } else {
    next.profileJobs += 1;
    next.profileItemsRequested += requested;
    next.profileItemsCompleted += completed;
    next.profileSuccessItems += success;
  }
  next.lastUpdatedAt = new Date().toISOString();
  await database.setSetting('usageStats', next);
  await database.stores.usageLogs.insert({
    type,
    requested,
    completed,
    success,
    invalid,
    cancelled: !!summary.cancelled,
    ownerEmail: summary.ownerEmail || '',
    createdAt: new Date().toISOString(),
  });
  return next;
}

async function resetUsageStats() {
  const value = {
    reelJobs: 0,
    profileJobs: 0,
    reelItemsRequested: 0,
    profileItemsRequested: 0,
    reelItemsCompleted: 0,
    profileItemsCompleted: 0,
    reelSuccessItems: 0,
    profileSuccessItems: 0,
    lastResetAt: new Date().toISOString(),
  };
  await database.setSetting('usageStats', value);
  return value;
}

async function getRecentLoginHistory(limit = 25) {
  const docs = await database.stores.loginHistory.find({}, { at: -1 });
  return docs.slice(0, limit).map((row) => ({
    email: row.email,
    ok: !!row.ok,
    ip: row.ip,
    device: row.device || describeUserAgent(row.userAgent),
    userAgent: row.userAgent || '',
    reason: row.reason || '',
    at: row.at,
  }));
}

async function getRecentUsageLogs(limit = 20) {
  const docs = await database.stores.usageLogs.find({}, { createdAt: -1 });
  return docs.slice(0, limit);
}

async function getDashboardData(activeSessions = []) {
  const [users, usageStats, loginHistory, usageLogs, accountCount, validAccountCount] = await Promise.all([
    listUsers(),
    getUsageStats(),
    getRecentLoginHistory(20),
    getRecentUsageLogs(15),
    database.stores.accounts.count({}),
    database.stores.accounts.count({ valid: true }),
  ]);

  return {
    users,
    usageStats,
    loginHistory,
    usageLogs,
    activeSessions,
    accounts: {
      total: accountCount,
      active: validAccountCount,
    },
  };
}

module.exports = {
  describeUserAgent,
  recordLoginAttempt,
  listUsers,
  createUser,
  changeUserPassword,
  setUserActive,
  deleteUser,
  getUsageStats,
  recordUsageJob,
  resetUsageStats,
  getRecentLoginHistory,
  getDashboardData,
};
