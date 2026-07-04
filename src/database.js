'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const config = require('./config');
const logger = require('./logger');

/* ──────────────────────────────────────────────────────────────
 * MongoDB connection singleton
 * ────────────────────────────────────────────────────────────── */

let mongoClient = null;
let mongoDb = null;

/**
 * Create a wrapper around a MongoDB collection that exposes the same
 * async API that the NeDB createStore() wrapper provided:
 *   find(query, sort), findOne(query), insert(doc),
 *   update(query, update, options), remove(query, options), count(query)
 *
 * This means ZERO changes to admin.js, accountManager.js, alerts.js,
 * server.js, or any other consumer.
 */
function wrapCollection(collection) {
  return {
    raw: collection,

    // NeDB's load() loaded the file from disk — a no-op for MongoDB.
    async load() { },

    // NeDB's ensureIndex() — replaced by createIndex() in init().
    async ensureIndex() { },

    async find(query = {}, sort = null) {
      let cursor = collection.find(query);
      if (sort) cursor = cursor.sort(sort);
      return cursor.toArray();
    },

    async findOne(query = {}) {
      return collection.findOne(query);
    },

    async insert(doc) {
      // Generate a string _id if one isn't provided, matching NeDB behaviour.
      const toInsert = doc._id ? { ...doc } : { _id: crypto.randomBytes(12).toString('hex'), ...doc };
      await collection.insertOne(toInsert);
      return toInsert;
    },

    async update(query, updateDoc, options = {}) {
      const result = await collection.updateOne(query, updateDoc, options);
      return { count: result.matchedCount, upsert: result.upsertedCount ? result.upsertedId : undefined };
    },

    async remove(query, options = {}) {
      const result = await collection.deleteOne(query);
      return result.deletedCount;
    },

    async count(query = {}) {
      return collection.countDocuments(query);
    },
  };
}

/* ──────────────────────────────────────────────────────────────
 * Collections  (same keys as the old NeDB stores object)
 * ────────────────────────────────────────────────────────────── */

const stores = {
  users: null,
  accounts: null,
  loginHistory: null,
  usageLogs: null,
  settings: null,
  jobs: null,
};

/* ──────────────────────────────────────────────────────────────
 * Password helpers  (unchanged from original)
 * ────────────────────────────────────────────────────────────── */

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const passwordHash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, passwordHash };
}

function verifyPassword(password, user) {
  if (!user || !user.salt || !user.passwordHash) return false;
  const { passwordHash } = hashPassword(password, user.salt);
  return crypto.timingSafeEqual(Buffer.from(passwordHash, 'hex'), Buffer.from(user.passwordHash, 'hex'));
}

/* ──────────────────────────────────────────────────────────────
 * Settings helpers  (unchanged API from original)
 * ────────────────────────────────────────────────────────────── */

async function getSetting(key, fallback = null) {
  const doc = await stores.settings.findOne({ key });
  return doc ? doc.value : fallback;
}

async function setSetting(key, value) {
  await stores.settings.update({ key }, { $set: { key, value, updatedAt: new Date().toISOString() } }, { upsert: true });
  return value;
}

/* ──────────────────────────────────────────────────────────────
 * Bootstrap default user  (unchanged logic from original)
 * ────────────────────────────────────────────────────────────── */

async function bootstrapDefaultUser() {
  const email = config.auth.appEmail;
  if (!email) return;
  const existing = await stores.users.findOne({ emailLower: email.toLowerCase() });
  if (existing) return existing;
  const { salt, passwordHash } = hashPassword(config.auth.appPassword || 'secure_password');
  const now = new Date().toISOString();
  const user = {
    _id: crypto.randomBytes(12).toString('hex'),
    email,
    emailLower: email.toLowerCase(),
    role: 'client',
    active: true,
    source: 'env-seeded',
    salt,
    passwordHash,
    createdAt: now,
    updatedAt: now,
  };
  await stores.users.insert(user);
  logger.ok(`Seeded default app user from APP_EMAIL: ${email}`);
  return user;
}

/* ──────────────────────────────────────────────────────────────
 * Legacy cookie file migration  (unchanged logic from original)
 * ────────────────────────────────────────────────────────────── */

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

async function migrateLegacyCookieFiles() {
  ensureDir(config.paths.cookies);
  const files = fs.readdirSync(config.paths.cookies).filter((f) => f.endsWith('.json'));
  if (!files.length) return 0;
  let migrated = 0;
  for (const file of files) {
    try {
      const full = path.join(config.paths.cookies, file);
      const payload = JSON.parse(fs.readFileSync(full, 'utf8'));
      const label = String(payload.label || path.basename(file, '.json')).trim().toLowerCase();
      if (!label) continue;
      const exists = await stores.accounts.findOne({ label });
      if (exists) continue;
      const cookies = Array.isArray(payload.cookies) ? payload.cookies : [];
      const valid = cookies.some((c) => c && c.name === 'sessionid' && c.value);
      await stores.accounts.insert({
        _id: crypto.randomBytes(12).toString('hex'),
        label,
        cookies,
        valid,
        savedAt: payload.savedAt || new Date().toISOString(),
        migratedFromFile: true,
        failureCount: 0,
        lastFailureAt: null,
        lastFailureReason: '',
        lastUsedAt: null,
        createdAt: payload.savedAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      migrated += 1;
    } catch (err) {
      logger.warn(`Could not migrate cookie file ${file}: ${err.message}`);
    }
  }
  if (migrated) logger.ok(`Migrated ${migrated} legacy account file(s) into MongoDB`);
  return migrated;
}

/* ──────────────────────────────────────────────────────────────
 * Default settings  (unchanged logic from original)
 * ────────────────────────────────────────────────────────────── */

async function ensureDefaultSettings() {
  const usage = await getSetting('usageStats');
  if (!usage) {
    await setSetting('usageStats', {
      reelJobs: 0,
      profileJobs: 0,
      reelItemsRequested: 0,
      profileItemsRequested: 0,
      reelItemsCompleted: 0,
      profileItemsCompleted: 0,
      reelSuccessItems: 0,
      profileSuccessItems: 0,
      lastResetAt: new Date().toISOString(),
    });
  }
  const alertsMeta = await getSetting('alertsMeta');
  if (!alertsMeta) {
    await setSetting('alertsMeta', { lastDailySummaryDate: null });
  }
}

/* ──────────────────────────────────────────────────────────────
 * NeDB → MongoDB migration
 *
 * Reads legacy .db files (newline-delimited JSON) from data/db/
 * and inserts the documents into MongoDB.  Skips duplicates.
 * After a successful migration the old directory is renamed so
 * it is not re-read on the next startup.
 * ────────────────────────────────────────────────────────────── */

const NEDB_TO_COLLECTION = {
  'users.db': 'users',
  'accounts.db': 'accounts',
  'login-history.db': 'loginHistory',
  'usage-logs.db': 'usageLogs',
  'settings.db': 'settings',
};

async function migrateNeDbFiles() {
  const dbDir = config.paths.db;
  if (!fs.existsSync(dbDir)) return;

  const dbFiles = fs.readdirSync(dbDir).filter((f) => f.endsWith('.db'));
  if (!dbFiles.length) return;

  let totalMigrated = 0;

  for (const filename of dbFiles) {
    const collectionName = NEDB_TO_COLLECTION[filename];
    if (!collectionName || !stores[collectionName]) {
      logger.warn(`Skipping unknown NeDB file: ${filename}`);
      continue;
    }

    const filePath = path.join(dbDir, filename);
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      logger.warn(`Could not read ${filename}: ${err.message}`);
      continue;
    }

    const lines = raw.split('\n').filter((l) => l.trim());
    if (!lines.length) continue;

    const docs = [];
    for (const line of lines) {
      try {
        const doc = JSON.parse(line);
        if (doc && typeof doc === 'object') docs.push(doc);
      } catch {
        // skip malformed lines
      }
    }

    if (!docs.length) continue;

    try {
      // insertMany with ordered:false continues past duplicate-key errors
      const result = await stores[collectionName].raw.insertMany(docs, { ordered: false });
      const inserted = result.insertedCount || 0;
      totalMigrated += inserted;
      logger.ok(`Migrated ${inserted} document(s) from ${filename} → ${collectionName}`);
    } catch (err) {
      // BulkWriteError when some docs already exist — count partial successes
      if (err.insertedCount != null) {
        totalMigrated += err.insertedCount;
        logger.ok(`Migrated ${err.insertedCount} document(s) from ${filename} → ${collectionName} (some duplicates skipped)`);
      } else {
        logger.warn(`Error migrating ${filename}: ${err.message}`);
      }
    }
  }

  if (totalMigrated > 0) {
    // Rename the old directory so we don't re-migrate
    const migratedDir = config.paths.db + '-migrated';
    try {
      if (fs.existsSync(migratedDir)) fs.rmSync(migratedDir, { recursive: true });
      fs.renameSync(dbDir, migratedDir);
      logger.ok(`Renamed data/db/ → data/db-migrated/ (${totalMigrated} total documents migrated)`);
    } catch (err) {
      logger.warn(`Could not rename data/db/: ${err.message} — migration will re-run on next start`);
    }
  }
}

/* ──────────────────────────────────────────────────────────────
 * Graceful shutdown
 * ────────────────────────────────────────────────────────────── */

async function close() {
  if (mongoClient) {
    try {
      await mongoClient.close();
      logger.info('MongoDB connection closed');
    } catch (err) {
      logger.warn(`Error closing MongoDB: ${err.message}`);
    }
    mongoClient = null;
    mongoDb = null;
  }
}

/* ──────────────────────────────────────────────────────────────
 * init()  — connect to MongoDB, create collections + indexes,
 *           run migration, bootstrap data.
 *
 * The return signature is the same as the original: resolves to
 * the stores object.
 * ────────────────────────────────────────────────────────────── */

let initPromise = null;

async function init() {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    // Still need temp directories for uploads, exports, cookies (legacy read), debug
    ensureDir(config.paths.exports);
    ensureDir(config.paths.uploads);
    ensureDir(config.paths.cookies);
    ensureDir(config.paths.debug);

    // ── Connect to MongoDB ──────────────────────────────────
    const uri = config.mongodb.uri;
    if (!uri) {
      throw new Error(
        'MONGODB_URI is not set. Add it to your .env file.\n' +
        'Example: MONGODB_URI=mongodb+srv://user:pass@cluster.mongodb.net/hc-analytics?retryWrites=true&w=majority'
      );
    }

    logger.info(`Connecting to MongoDB Atlas…`);
    mongoClient = new MongoClient(uri, {
      maxPoolSize: 20,
      minPoolSize: 2,
      serverSelectionTimeoutMS: 15000,
      connectTimeoutMS: 15000,
      socketTimeoutMS: 45000,
      tls: true,
      tlsAllowInvalidCertificates: true,  // bypass cert chain issues on Windows
      tlsAllowInvalidHostnames: true,
    });
    await mongoClient.connect();

    // Determine database name: prefer the one in the URI, fall back to config
    const dbName = mongoClient.options?.dbName || config.mongodb.dbName || 'hc-analytics';
    mongoDb = mongoClient.db(dbName);

    logger.ok(`MongoDB connected — database: ${mongoDb.databaseName}`);

    // ── Wrap collections (same store keys as before) ────────
    stores.users = wrapCollection(mongoDb.collection('users'));
    stores.accounts = wrapCollection(mongoDb.collection('accounts'));
    stores.loginHistory = wrapCollection(mongoDb.collection('loginHistory'));
    stores.usageLogs = wrapCollection(mongoDb.collection('usageLogs'));
    stores.settings = wrapCollection(mongoDb.collection('settings'));
    stores.jobs = wrapCollection(mongoDb.collection('jobs'));

    // ── Create indexes ──────────────────────────────────────
    await Promise.all([
      mongoDb.collection('users').createIndex({ emailLower: 1 }, { unique: true, sparse: true }),
      mongoDb.collection('accounts').createIndex({ label: 1 }, { unique: true, sparse: true }),
      mongoDb.collection('loginHistory').createIndex({ at: 1 }),
      mongoDb.collection('usageLogs').createIndex({ createdAt: 1 }),
      mongoDb.collection('settings').createIndex({ key: 1 }, { unique: true, sparse: true }),
      mongoDb.collection('jobs').createIndex({ status: 1 }),
      mongoDb.collection('jobs').createIndex({ ownerEmail: 1 }),
    ]);

    // ── Migrate legacy NeDB files (one-time, if present) ───
    await migrateNeDbFiles();

    // ── Bootstrap ───────────────────────────────────────────
    await bootstrapDefaultUser();
    await migrateLegacyCookieFiles();
    await ensureDefaultSettings();

    logger.ok('MongoDB storage ready');
    return stores;
  })();

  return initPromise;
}

/* ──────────────────────────────────────────────────────────────
 * Exports  (identical to original — all consumers work as-is)
 * ────────────────────────────────────────────────────────────── */

module.exports = {
  init,
  close,
  stores,
  getSetting,
  setSetting,
  hashPassword,
  verifyPassword,
};
