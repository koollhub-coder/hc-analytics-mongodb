// 'use strict';

// const database = require('./database');
// const config = require('./config');
// const logger = require('./logger');

// function safeLabel(label) {
//   return String(label || '')
//     .trim()
//     .toLowerCase()
//     .replace(/[^a-z0-9_-]/g, '_')
//     .slice(0, 40) || `account_${Date.now()}`;
// }

// function nowIso() {
//   return new Date().toISOString();
// }

// function toMs(val) {
//   if (!val) return 0;
//   const ms = new Date(val).getTime();
//   return Number.isFinite(ms) ? ms : 0;
// }

// function computeCooldownMs(nextCount) {
//   if (nextCount <= 1) return config.limits.account429Cooldown1Ms;
//   if (nextCount === 2) return config.limits.account429Cooldown2Ms;
//   return config.limits.account429Cooldown3Ms;
// }

// function summarizeAccount(data) {
//   const valid = data.valid !== false && (data.cookies || []).some((c) => c.name === 'sessionid' && c.value);
//   const cooldownUntilMs = toMs(data.cooldownUntil);
//   const coolingDown = cooldownUntilMs > Date.now();
//   const healthStatus = !valid ? 'needs_attention' : coolingDown ? 'cooldown' : 'active';
//   return {
//     label: data.label,
//     savedAt: data.savedAt || data.updatedAt || null,
//     cookieCount: (data.cookies || []).length,
//     valid,
//     lastUsedAt: data.lastUsedAt || null,
//     failureCount: Number(data.failureCount || 0),
//     lastFailureAt: data.lastFailureAt || null,
//     lastFailureReason: data.lastFailureReason || '',
//     last429At: data.last429At || null,
//     recent429Count: Number(data.recent429Count || 0),
//     cooldownUntil: data.cooldownUntil || null,
//     cooldownRemainingSec: coolingDown ? Math.max(1, Math.ceil((cooldownUntilMs - Date.now()) / 1000)) : 0,
//     coolingDown,
//     healthStatus,
//     migratedFromFile: !!data.migratedFromFile,
//   };
// }

// async function saveAccount(label, cookies) {
//   const clean = safeLabel(label);
//   const normalized = Array.isArray(cookies) ? cookies.map(normalizeCookie).filter(Boolean) : [];
//   const valid = normalized.some((c) => c.name === 'sessionid' && c.value);
//   const now = nowIso();
//   const existing = await database.stores.accounts.findOne({ label: clean });
//   if (existing) {
//     await database.stores.accounts.update(
//       { label: clean },
//       {
//         $set: {
//           label: clean,
//           cookies: normalized,
//           valid,
//           savedAt: now,
//           updatedAt: now,
//           lastFailureReason: '',
//           cooldownUntil: null,
//           last429At: null,
//           recent429Count: 0,
//           healthStatus: valid ? 'active' : 'needs_attention',
//         },
//       }
//     );
//   } else {
//     await database.stores.accounts.insert({
//       label: clean,
//       cookies: normalized,
//       valid,
//       savedAt: now,
//       updatedAt: now,
//       createdAt: now,
//       failureCount: 0,
//       lastFailureAt: null,
//       lastFailureReason: '',
//       lastUsedAt: null,
//       last429At: null,
//       recent429Count: 0,
//       cooldownUntil: null,
//       healthStatus: valid ? 'active' : 'needs_attention',
//     });
//   }
//   logger.ok(`Saved cookies for account "${clean}" (${normalized.length} cookies)`);
//   return { label: clean, cookies: normalized, valid, savedAt: now };
// }

// async function loadAccount(label) {
//   const doc = await database.stores.accounts.findOne({ label: safeLabel(label) });
//   if (doc && Array.isArray(doc.cookies)) {
//     // Strip null/invalid expires values that break Playwright's addCookies().
//     // This handles cookies saved before the normalizeCookie fix.
//     doc.cookies = doc.cookies.map((c) => {
//       if (c && (c.expires === null || c.expires === undefined || (typeof c.expires === 'number' && c.expires <= 0))) {
//         const { expires, ...rest } = c;
//         return rest;
//       }
//       return c;
//     });
//   }
//   return doc;
// }

// async function listAccounts() {
//   const docs = await database.stores.accounts.find({}, { label: 1 });
//   return docs.map(summarizeAccount).sort((a, b) => a.label.localeCompare(b.label));
// }

// async function getReadyAccounts() {
//   return (await listAccounts()).filter((a) => a.valid && !a.coolingDown);
// }

// async function countReadyAccounts() {
//   return (await getReadyAccounts()).length;
// }

// async function getBatchLimit(type) {
//   const ready = await countReadyAccounts();
//   const perAccount = type === 'profile' ? config.limits.maxProfilesPerAccount : config.limits.maxReelsPerAccount;
//   return ready * perAccount;
// }

// async function deleteAccount(label) {
//   const count = await database.stores.accounts.remove({ label: safeLabel(label) }, {});
//   if (count) logger.warn(`Deleted account "${safeLabel(label)}"`);
//   return count > 0;
// }

// async function noteAccountSuccess(label) {
//   if (!label) return;
//   await database.stores.accounts.update(
//     { label: safeLabel(label) },
//     {
//       $set: {
//         valid: true,
//         lastUsedAt: nowIso(),
//         updatedAt: nowIso(),
//         cooldownUntil: null,
//         lastFailureReason: '',
//         recent429Count: 0,
//         healthStatus: 'active',
//       },
//     }
//   );
// }

// async function noteRateLimited(label, reason = '') {
//   if (!label) return;
//   const existing = await loadAccount(label);
//   if (!existing) return;
//   const currentCount = Number(existing.recent429Count || 0);
//   const nextCount = currentCount + 1;
//   const cooldownMs = computeCooldownMs(nextCount);
//   const cooldownUntil = new Date(Date.now() + cooldownMs).toISOString();
//   await database.stores.accounts.update(
//     { label: safeLabel(label) },
//     {
//       $set: {
//         valid: existing.valid !== false,
//         lastFailureAt: nowIso(),
//         lastFailureReason: String(reason || 'Rate limited'),
//         updatedAt: nowIso(),
//         last429At: nowIso(),
//         recent429Count: nextCount,
//         cooldownUntil,
//         healthStatus: 'cooldown',
//       },
//       $inc: { failureCount: 1 },
//     }
//   );
//   logger.warn(`Account "${label}" cooling down for ${Math.round(cooldownMs / 60000)} minute(s)`);
// }

// async function noteAccountFailure(label, reason = '') {
//   if (!label) return;
//   const existing = await loadAccount(label);
//   if (!existing) return;
//   const text = String(reason || '');
//   const shouldInvalidate = /login|checkpoint|challenge|session|cookie/i.test(text);
//   await database.stores.accounts.update(
//     { label: safeLabel(label) },
//     {
//       $set: {
//         valid: shouldInvalidate ? false : existing.valid !== false,
//         lastFailureAt: nowIso(),
//         lastFailureReason: text,
//         updatedAt: nowIso(),
//         healthStatus: shouldInvalidate ? 'needs_attention' : summarizeAccount(existing).healthStatus,
//       },
//       $inc: { failureCount: 1 },
//     }
//   );
// }

// async function createRotator() {
//   let idx = 0;
//   return {
//     async next(excludedLabels = []) {
//       const excluded = new Set((excludedLabels || []).map((x) => safeLabel(x)));
//       let ready = await getReadyAccounts();
//       if (!ready.length) return null;
//       let candidates = ready.filter((a) => !excluded.has(a.label));
//       if (!candidates.length) return null;
//       const acc = candidates[idx % candidates.length];
//       idx += 1;
//       const full = await loadAccount(acc.label);
//       return full ? { label: acc.label, cookies: full.cookies || [], healthStatus: acc.healthStatus } : null;
//     },
//     async countReady() {
//       return countReadyAccounts();
//     },
//     async labels() {
//       return (await getReadyAccounts()).map((a) => a.label);
//     },
//   };
// }

// function parseCookieString(raw) {
//   const text = String(raw || '').trim();
//   if (!text) return [];

//   try {
//     const parsed = JSON.parse(text);
//     if (Array.isArray(parsed)) {
//       return parsed.map(normalizeCookie).filter(Boolean);
//     }
//     if (parsed && Array.isArray(parsed.cookies)) {
//       return parsed.cookies.map(normalizeCookie).filter(Boolean);
//     }
//   } catch {
//     // not JSON
//   }

//   return text
//     .split(';')
//     .map((pair) => {
//       const i = pair.indexOf('=');
//       if (i === -1) return null;
//       const name = pair.slice(0, i).trim();
//       const value = pair.slice(i + 1).trim();
//       if (!name) return null;
//       return normalizeCookie({ name, value });
//     })
//     .filter(Boolean);
// }

// function normalizeCookie(c) {
//   if (!c || !c.name) return null;

//   // Resolve expires: Playwright requires a float (Unix seconds) or the field absent entirely.
//   // Chrome extensions export "expirationDate"; Playwright uses "expires".
//   let expires;
//   const raw = typeof c.expires === 'number' ? c.expires
//     : typeof c.expirationDate === 'number' ? c.expirationDate
//       : 0;
//   if (raw > 0) expires = raw;

//   const out = {
//     name: c.name,
//     value: c.value != null ? String(c.value) : '',
//     domain: c.domain || '.instagram.com',
//     path: c.path || '/',
//     httpOnly: c.httpOnly !== undefined ? !!c.httpOnly : false,
//     secure: c.secure !== undefined ? !!c.secure : true,
//     sameSite: c.sameSite && ['Strict', 'Lax', 'None'].includes(c.sameSite) ? c.sameSite
//       : c.sameSite === 'no_restriction' ? 'None'
//         : 'Lax',
//   };

//   // Only include expires when we have a valid number — omitting it entirely
//   // lets Playwright treat the cookie as a session cookie instead of crashing.
//   if (expires !== undefined) out.expires = expires;

//   return out;
// }

// module.exports = {
//   safeLabel,
//   saveAccount,
//   loadAccount,
//   listAccounts,
//   getReadyAccounts,
//   countReadyAccounts,
//   getBatchLimit,
//   deleteAccount,
//   createRotator,
//   parseCookieString,
//   noteAccountSuccess,
//   noteAccountFailure,
//   noteRateLimited,
// };
'use strict';

const database = require('./database');
const config = require('./config');
const logger = require('./logger');

function safeLabel(label) {
  return String(label || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .slice(0, 40) || `account_${Date.now()}`;
}

function nowIso() {
  return new Date().toISOString();
}

function toMs(val) {
  if (!val) return 0;
  const ms = new Date(val).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function computeCooldownMs(nextCount) {
  if (nextCount <= 1) return config.limits.account429Cooldown1Ms;
  if (nextCount === 2) return config.limits.account429Cooldown2Ms;
  return config.limits.account429Cooldown3Ms;
}

// --- Daily usage cap helpers -------------------------------------------
// Keeps per-account velocity in check regardless of how many jobs get queued.
// Falls back to a safe default if config.limits.maxDailyActionsPerAccount
// hasn't been added yet, so this never breaks existing setups.
function getDailyCap() {
  const cap = Number(config.limits && config.limits.maxDailyActionsPerAccount);
  return Number.isFinite(cap) && cap > 0 ? cap : 40;
}

function isNewDay(lastResetIso) {
  if (!lastResetIso) return true;
  const last = new Date(lastResetIso);
  const now = new Date();
  return last.toDateString() !== now.toDateString();
}

function summarizeAccount(data) {
  const valid = data.valid !== false && (data.cookies || []).some((c) => c.name === 'sessionid' && c.value);
  const cooldownUntilMs = toMs(data.cooldownUntil);
  const coolingDown = cooldownUntilMs > Date.now();
  const dailyExhausted = !isNewDay(data.dailyResetAt) && Number(data.dailyUseCount || 0) >= getDailyCap();
  const healthStatus = !valid ? 'needs_attention' : coolingDown ? 'cooldown' : dailyExhausted ? 'daily_limit' : 'active';
  return {
    label: data.label,
    savedAt: data.savedAt || data.updatedAt || null,
    cookieCount: (data.cookies || []).length,
    valid,
    lastUsedAt: data.lastUsedAt || null,
    failureCount: Number(data.failureCount || 0),
    lastFailureAt: data.lastFailureAt || null,
    lastFailureReason: data.lastFailureReason || '',
    last429At: data.last429At || null,
    recent429Count: Number(data.recent429Count || 0),
    cooldownUntil: data.cooldownUntil || null,
    cooldownRemainingSec: coolingDown ? Math.max(1, Math.ceil((cooldownUntilMs - Date.now()) / 1000)) : 0,
    coolingDown,
    dailyUseCount: isNewDay(data.dailyResetAt) ? 0 : Number(data.dailyUseCount || 0),
    dailyCap: getDailyCap(),
    dailyExhausted,
    healthStatus,
    migratedFromFile: !!data.migratedFromFile,
  };
}

async function saveAccount(label, cookies) {
  const clean = safeLabel(label);
  const normalized = Array.isArray(cookies) ? cookies.map(normalizeCookie).filter(Boolean) : [];
  const valid = normalized.some((c) => c.name === 'sessionid' && c.value);
  const now = nowIso();
  const existing = await database.stores.accounts.findOne({ label: clean });
  if (existing) {
    await database.stores.accounts.update(
      { label: clean },
      {
        $set: {
          label: clean,
          cookies: normalized,
          valid,
          savedAt: now,
          updatedAt: now,
          lastFailureReason: '',
          cooldownUntil: null,
          last429At: null,
          recent429Count: 0,
          healthStatus: valid ? 'active' : 'needs_attention',
        },
      }
    );
  } else {
    await database.stores.accounts.insert({
      label: clean,
      cookies: normalized,
      valid,
      savedAt: now,
      updatedAt: now,
      createdAt: now,
      failureCount: 0,
      lastFailureAt: null,
      lastFailureReason: '',
      lastUsedAt: null,
      last429At: null,
      recent429Count: 0,
      cooldownUntil: null,
      dailyUseCount: 0,
      dailyResetAt: null,
      healthStatus: valid ? 'active' : 'needs_attention',
    });
  }
  logger.ok(`Saved cookies for account "${clean}" (${normalized.length} cookies)`);
  return { label: clean, cookies: normalized, valid, savedAt: now };
}

async function loadAccount(label) {
  const doc = await database.stores.accounts.findOne({ label: safeLabel(label) });
  if (doc && Array.isArray(doc.cookies)) {
    // Strip null/invalid expires values that break Playwright's addCookies().
    // This handles cookies saved before the normalizeCookie fix.
    doc.cookies = doc.cookies.map((c) => {
      if (c && (c.expires === null || c.expires === undefined || (typeof c.expires === 'number' && c.expires <= 0))) {
        const { expires, ...rest } = c;
        return rest;
      }
      return c;
    });
  }
  return doc;
}

async function listAccounts() {
  const docs = await database.stores.accounts.find({}, { label: 1 });
  return docs.map(summarizeAccount).sort((a, b) => a.label.localeCompare(b.label));
}

async function getReadyAccounts() {
  return (await listAccounts()).filter((a) => a.valid && !a.coolingDown && !a.dailyExhausted);
}

async function countReadyAccounts() {
  return (await getReadyAccounts()).length;
}

async function getBatchLimit(type) {
  const ready = await countReadyAccounts();
  const perAccount = type === 'profile' ? config.limits.maxProfilesPerAccount : config.limits.maxReelsPerAccount;
  return ready * perAccount;
}

async function deleteAccount(label) {
  const count = await database.stores.accounts.remove({ label: safeLabel(label) }, {});
  if (count) logger.warn(`Deleted account "${safeLabel(label)}"`);
  return count > 0;
}

// Bumps (or resets, on a new day) the daily usage counter for an account.
async function bumpDailyUsage(label) {
  const clean = safeLabel(label);
  const existing = await loadAccount(clean);
  if (!existing) return;
  const resetting = isNewDay(existing.dailyResetAt);
  await database.stores.accounts.update(
    { label: clean },
    {
      $set: {
        dailyUseCount: resetting ? 1 : Number(existing.dailyUseCount || 0) + 1,
        dailyResetAt: resetting ? nowIso() : existing.dailyResetAt,
      },
    }
  );
}

async function noteAccountSuccess(label) {
  if (!label) return;
  await database.stores.accounts.update(
    { label: safeLabel(label) },
    {
      $set: {
        valid: true,
        lastUsedAt: nowIso(),
        updatedAt: nowIso(),
        cooldownUntil: null,
        lastFailureReason: '',
        recent429Count: 0,
        healthStatus: 'active',
      },
    }
  );
  await bumpDailyUsage(label).catch((e) => logger.warn(`bumpDailyUsage failed for "${label}": ${e.message}`));
}

async function noteRateLimited(label, reason = '') {
  if (!label) return;
  const existing = await loadAccount(label);
  if (!existing) return;
  const currentCount = Number(existing.recent429Count || 0);
  const nextCount = currentCount + 1;
  const cooldownMs = computeCooldownMs(nextCount);
  const cooldownUntil = new Date(Date.now() + cooldownMs).toISOString();
  await database.stores.accounts.update(
    { label: safeLabel(label) },
    {
      $set: {
        valid: existing.valid !== false,
        lastFailureAt: nowIso(),
        lastFailureReason: String(reason || 'Rate limited'),
        updatedAt: nowIso(),
        last429At: nowIso(),
        recent429Count: nextCount,
        cooldownUntil,
        healthStatus: 'cooldown',
      },
      $inc: { failureCount: 1 },
    }
  );
  logger.warn(`Account "${label}" cooling down for ${Math.round(cooldownMs / 60000)} minute(s)`);
}

async function noteAccountFailure(label, reason = '') {
  if (!label) return;
  const existing = await loadAccount(label);
  if (!existing) return;
  const text = String(reason || '');
  const shouldInvalidate = /login|checkpoint|challenge|session|cookie/i.test(text);
  await database.stores.accounts.update(
    { label: safeLabel(label) },
    {
      $set: {
        valid: shouldInvalidate ? false : existing.valid !== false,
        lastFailureAt: nowIso(),
        lastFailureReason: text,
        updatedAt: nowIso(),
        healthStatus: shouldInvalidate ? 'needs_attention' : summarizeAccount(existing).healthStatus,
      },
      $inc: { failureCount: 1 },
    }
  );
}

async function createRotator() {
  return {
    // Least-recently-used selection: always pick the ready account that's
    // been idle the longest, so wear spreads evenly across all accounts
    // instead of hammering whichever ones happen to survive filtering first.
    async next(excludedLabels = []) {
      const excluded = new Set((excludedLabels || []).map((x) => safeLabel(x)));
      const ready = await getReadyAccounts();
      if (!ready.length) return null;
      const candidates = ready.filter((a) => !excluded.has(a.label));
      if (!candidates.length) return null;
      candidates.sort((a, b) => toMs(a.lastUsedAt) - toMs(b.lastUsedAt));
      const acc = candidates[0];
      const full = await loadAccount(acc.label);
      return full ? { label: acc.label, cookies: full.cookies || [], healthStatus: acc.healthStatus } : null;
    },
    async countReady() {
      return countReadyAccounts();
    },
    async labels() {
      return (await getReadyAccounts()).map((a) => a.label);
    },
  };
}

function parseCookieString(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];

  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.map(normalizeCookie).filter(Boolean);
    }
    if (parsed && Array.isArray(parsed.cookies)) {
      return parsed.cookies.map(normalizeCookie).filter(Boolean);
    }
  } catch {
    // not JSON
  }

  return text
    .split(';')
    .map((pair) => {
      const i = pair.indexOf('=');
      if (i === -1) return null;
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (!name) return null;
      return normalizeCookie({ name, value });
    })
    .filter(Boolean);
}

function normalizeCookie(c) {
  if (!c || !c.name) return null;

  // Resolve expires: Playwright requires a float (Unix seconds) or the field absent entirely.
  // Chrome extensions export "expirationDate"; Playwright uses "expires".
  let expires;
  const raw = typeof c.expires === 'number' ? c.expires
    : typeof c.expirationDate === 'number' ? c.expirationDate
      : 0;
  if (raw > 0) expires = raw;

  const out = {
    name: c.name,
    value: c.value != null ? String(c.value) : '',
    domain: c.domain || '.instagram.com',
    path: c.path || '/',
    httpOnly: c.httpOnly !== undefined ? !!c.httpOnly : false,
    secure: c.secure !== undefined ? !!c.secure : true,
    sameSite: c.sameSite && ['Strict', 'Lax', 'None'].includes(c.sameSite) ? c.sameSite
      : c.sameSite === 'no_restriction' ? 'None'
        : 'Lax',
  };

  // Only include expires when we have a valid number — omitting it entirely
  // lets Playwright treat the cookie as a session cookie instead of crashing.
  if (expires !== undefined) out.expires = expires;

  return out;
}

module.exports = {
  safeLabel,
  saveAccount,
  loadAccount,
  listAccounts,
  getReadyAccounts,
  countReadyAccounts,
  getBatchLimit,
  deleteAccount,
  createRotator,
  parseCookieString,
  noteAccountSuccess,
  noteAccountFailure,
  noteRateLimited,
  getDailyCap,
};