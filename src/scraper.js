'use strict';

const { chromium } = require('playwright');
const config = require('./config');
const logger = require('./logger');
const accountManager = require('./accountManager');
const graphApi = require('./graphApi');
const debugDump = require('./debugDump');
const proxyRelay = require('./proxyRelay');
const alerts = require('./alerts');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Adds +/-30% random jitter to a delay so request timing doesn't look like
// a fixed-interval script. A constant delay is itself a detectable pattern.
function withJitter(ms) {
  const base = Number(ms) || 0;
  if (base <= 0) return 0;
  const spread = base * 0.3;
  return Math.round(base - spread + Math.random() * spread * 2);
}

// Deterministic small viewport variation per account label, so each
// "identity" has a stable fingerprint across runs instead of either
// (a) all accounts sharing one identical viewport, or (b) randomizing
// per-request, which looks just as suspicious.
function hashLabel(label) {
  const s = String(label || 'default');
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) >>> 0;
  }
  return h;
}

function viewportForAccount(label) {
  const seed = hashLabel(label);
  const width = 1280 + (seed % 160); // 1280-1439
  const height = 800 + ((seed >> 4) % 160); // 800-959
  return { width, height };
}

function publicItemMessage(kind = 'item') {
  return `This ${kind} could not be completed right now. Please contact support or your administrator.`;
}

function publicInvalidMessage(kind = 'item') {
  return `Please check the ${kind} link and try again.`;
}

function buildWorkspacePauseError() {
  const err = new Error('Workspace protection pause');
  err.code = 'WORKSPACE_PAUSE';
  err.publicMessage = 'This job was paused to protect the workspace. Please contact support or your administrator.';
  return err;
}

function isRateLimitMessage(text) {
  const msg = String(text || '').toLowerCase();
  return /429|rate limit|please wait a few minutes|too many requests|blocked the lookup/.test(msg);
}

function isAccountIssueMessage(text) {
  const msg = String(text || '').toLowerCase();
  return /login|checkpoint|challenge|session|cookie/.test(msg);
}

function extractShortcode(url) {
  if (!url) return null;
  const m = String(url).match(/instagram\.com\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/i);
  return m ? m[1] : null;
}

const IG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function shortcodeToMediaId(sc) {
  if (!sc) return null;
  let id = 0n;
  for (const ch of sc) {
    const idx = IG_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    id = id * 64n + BigInt(idx);
  }
  return id.toString();
}

function normalizeUrl(raw) {
  const code = extractShortcode(raw);
  if (code) return `https://www.instagram.com/reel/${code}/`;
  const t = String(raw || '').trim();
  if (/^https?:\/\//i.test(t) && /instagram\.com\//i.test(t)) return t;
  return null;
}

function toIntCount(text) {
  if (text == null) return null;
  if (typeof text === 'number') return Math.round(text);
  let s = String(text).trim().toLowerCase().replace(/,/g, '');
  const mult = s.endsWith('k') ? 1e3 : s.endsWith('m') ? 1e6 : s.endsWith('b') ? 1e9 : 1;
  s = s.replace(/[kmb]$/, '');
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * mult);
}

function deepFindAllMedia(obj, depth = 0, acc = []) {
  if (!obj || typeof obj !== 'object' || depth > 12) return acc;
  const looksLikeMedia =
    (obj.edge_media_preview_like ||
      obj.like_count != null ||
      obj.play_count != null ||
      obj.video_play_count != null ||
      obj.ig_play_count != null ||
      obj.video_view_count != null) &&
    (obj.shortcode || obj.code || obj.pk || obj.id || obj.media_type != null);
  if (looksLikeMedia) acc.push(obj);
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v && typeof v === 'object') deepFindAllMedia(v, depth + 1, acc);
  }
  return acc;
}

function debugFindViewKeys(obj, path = '$', out = [], depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 14) return out;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    const kl = k.toLowerCase();
    if ((kl.includes('play') || kl.includes('view') || kl.includes('impression')) && (typeof v === 'number' || typeof v === 'string')) {
      out.push(`${path}.${k} = ${v}`);
    }
    if (v && typeof v === 'object') debugFindViewKeys(v, `${path}.${k}`, out, depth + 1);
  }
  return out;
}

function fromMediaNode(node) {
  if (!node) return {};
  const out = {};

  if (node.edge_media_preview_like && node.edge_media_preview_like.count != null) out.likes = node.edge_media_preview_like.count;
  else if (node.edge_liked_by && node.edge_liked_by.count != null) out.likes = node.edge_liked_by.count;
  else if (node.like_count != null) out.likes = node.like_count;

  if (node.edge_media_to_parent_comment && node.edge_media_to_parent_comment.count != null) out.comments = node.edge_media_to_parent_comment.count;
  else if (node.edge_media_to_comment && node.edge_media_to_comment.count != null) out.comments = node.edge_media_to_comment.count;
  else if (node.comment_count != null) out.comments = node.comment_count;

  for (const k of ['play_count', 'ig_play_count', 'video_play_count', 'video_view_count', 'view_count', 'reel_play_count']) {
    if (node[k] != null) {
      out.views = node[k];
      break;
    }
  }

  if (node.media_repost_count != null) out.shares = node.media_repost_count;
  else if (node.reshare_count != null) out.shares = node.reshare_count;
  else if (node.share_count != null) out.shares = node.share_count;

  if (node.save_count != null) out.saves = node.save_count;
  else if (node.saved != null && typeof node.saved === 'number') out.saves = node.saved;
  else if (node.saved_count != null) out.saves = node.saved_count;

  const userObj = node.user || node.owner || null;
  if (userObj && userObj.username) out.username = userObj.username;
  if (userObj) {
    if (userObj.follower_count != null) out.followers = userObj.follower_count;
    else if (userObj.edge_followed_by && userObj.edge_followed_by.count != null) out.followers = userObj.edge_followed_by.count;
  }

  if (node.edge_media_to_caption && node.edge_media_to_caption.edges && node.edge_media_to_caption.edges[0]) {
    out.caption = node.edge_media_to_caption.edges[0].node.text;
  } else if (node.caption && typeof node.caption === 'object' && node.caption.text) {
    out.caption = node.caption.text;
  } else if (typeof node.caption === 'string') {
    out.caption = node.caption;
  }

  return out;
}

async function extractFromPage(page) {
  const result = {};

  try {
    const scripts = await page.$$eval('script[type="application/json"], script', (els) =>
      els.map((e) => e.textContent || '').filter((t) => t && t.length > 50 && t.includes('{'))
    );
    const allNodes = [];
    const viewKeyHits = [];
    for (const raw of scripts) {
      let json;
      try { json = JSON.parse(raw); } catch { continue; }
      deepFindAllMedia(json, 0, allNodes);
      if (config.debugExtract) debugFindViewKeys(json, '$', viewKeyHits);
    }

    if (config.debugExtract) {
      logger.debug(`[DEBUG_EXTRACT] media-like nodes found: ${allNodes.length}`);
      allNodes.slice(0, 6).forEach((n, i) => {
        const keys = Object.keys(n).filter((k) => /play|view|like|comment|count/i.test(k));
        logger.debug(`[DEBUG_EXTRACT] node #${i} count-keys: ${JSON.stringify(keys)}`);
      });
      const uniqueViewHits = Array.from(new Set(viewKeyHits)).slice(0, 25);
      logger.debug(`[DEBUG_EXTRACT] ALL view/play/impression keys in page JSON:\n  ${uniqueViewHits.join('\n  ') || '(none found)'}`);
    }

    for (const node of allNodes) {
      const partial = fromMediaNode(node);
      for (const k of Object.keys(partial)) {
        if (result[k] == null && partial[k] != null) result[k] = partial[k];
      }
      if (result.likes != null && result.views != null && result.comments != null) break;
    }
  } catch (e) {
    logger.debug(`JSON extraction skipped: ${e.message}`);
  }

  try {
    const meta = await page.evaluate(() => {
      const get = (sel, attr = 'content') => {
        const el = document.querySelector(sel);
        return el ? el.getAttribute(attr) : null;
      };
      return {
        title: get('meta[property="og:title"]'),
        description: get('meta[property="og:description"]'),
        ogDesc: get('meta[name="description"]'),
      };
    });

    const desc = meta.description || meta.ogDesc || '';
    if (desc) {
      const likeM = desc.match(/([\d.,]+[KMB]?)\s+likes?/i);
      const comM = desc.match(/([\d.,]+[KMB]?)\s+comments?/i);
      const viewM = desc.match(/([\d.,]+[KMB]?)\s+views?/i);
      if (result.likes == null && likeM) result.likes = toIntCount(likeM[1]);
      if (result.comments == null && comM) result.comments = toIntCount(comM[1]);
      if (result.views == null && viewM) result.views = toIntCount(viewM[1]);
    }
    if (result.username == null && meta.title) {
      const uParen = meta.title.match(/\(@([A-Za-z0-9._]+)\)/);
      const uOn = meta.title.match(/@?([A-Za-z0-9._]+)\s+on Instagram/i);
      if (uParen) result.username = uParen[1];
      else if (uOn) result.username = uOn[1];
    }
    if (result.username == null && desc) {
      const uDesc = desc.match(/-\s*([A-Za-z0-9._]+)\s+on\s/i);
      if (uDesc) result.username = uDesc[1];
    }
    if (result.caption == null && meta.title) {
      const cM = meta.title.match(/:\s*"([^"]+)"/);
      if (cM) result.caption = cM[1];
    }
  } catch (e) {
    logger.debug(`Meta extraction skipped: ${e.message}`);
  }

  try {
    const domText = await page.evaluate(() => (document.body ? document.body.innerText : ''));
    if (result.views == null && domText) {
      const vm = domText.match(/([\d.,]+\s*[KMB]?)\s*(?:views|plays)/i);
      if (vm) {
        const parsed = toIntCount(vm[1].replace(/\s+/g, ''));
        if (parsed != null) result.views = parsed;
      }
    }
  } catch { }

  if (result.views == null) {
    try {
      const html = await page.content();
      const m = html.match(/"play_count"\s*:\s*(\d+)/) ||
        html.match(/"ig_play_count"\s*:\s*(\d+)/) ||
        html.match(/"video_play_count"\s*:\s*(\d+)/) ||
        html.match(/"video_view_count"\s*:\s*(\d+)/);
      if (m) result.views = Number(m[1]);
    } catch { }
  }

  return result;
}

async function launchBrowser() {
  const proxy = config.getPlaywrightProxy();
  const launchOpts = {
    headless: config.scrapeHeadless,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
  };

  let relay = null;
  if (proxy) {
    const isSocks = /^socks/i.test(proxy.server);
    const hasAuth = !!(proxy.username || proxy.password);
    if (hasAuth && !isSocks) {
      try {
        relay = await proxyRelay.startRelay(config.proxy);
        launchOpts.proxy = { server: relay.server };
        logger.info(`Proxy ENABLED via local auth-relay -> upstream ${config.proxy.host}:${config.proxy.port}`);
      } catch (e) {
        logger.warn(`[proxyRelay] failed to start (${e.message}); falling back to direct proxy w/ channel:chromium`);
        launchOpts.proxy = proxy;
        launchOpts.channel = 'chromium';
      }
    } else {
      launchOpts.proxy = proxy;
      if (hasAuth) launchOpts.channel = 'chromium';
      logger.info(`Proxy ENABLED -> ${proxy.server}${isSocks ? ' (socks)' : ''}`);
    }
  } else {
    logger.info('Proxy DISABLED (ENABLE_PROXY not true or creds missing)');
  }

  logger.info(`Launching Chromium (headless=${config.scrapeHeadless})`);
  let browser;
  try {
    browser = await chromium.launch(launchOpts);
  } catch (e) {
    if (launchOpts.channel) {
      logger.warn(`Launch with channel:chromium failed (${e.message.split('\n')[0]}). Falling back to default build.`);
      delete launchOpts.channel;
      browser = await chromium.launch(launchOpts);
    } else {
      if (relay) await relay.close().catch(() => { });
      throw e;
    }
  }
  browser.__relay = relay;
  return browser;
}

async function applyFastMode(page) {
  if (!config.fastMode) return;
  await page.route('**/*', (route) => {
    const t = route.request().resourceType();
    if (t === 'image' || t === 'media' || t === 'font' || t === 'stylesheet') return route.abort();
    return route.continue();
  }).catch(() => { });
}

async function scrapeOneWithAccount(browser, account, link) {
  const url = normalizeUrl(link);
  const shortcode = extractShortcode(url || link);
  const row = {
    input: link,
    url: url || 'invalid url',
    shortcode: shortcode || '',
    username: '',
    followers: 0,
    caption: '',
    views: 0,
    likes: 0,
    comments: 0,
    shares: 0,
    saves: 0,
    account: account?.label || '',
    source: '',
    status: 'pending',
    error: '',
    adminError: '',
  };

  if (!url || !shortcode) {
    row.status = 'invalid url';
    row.error = publicInvalidMessage('reel');
    logger.warn(`Invalid link kept in results: ${link}`);
    return row;
  }

  if (!account) {
    row.status = 'error';
    row.error = publicItemMessage('reel');
    row.adminError = 'No ready account available';
    return row;
  }

  const dumper = debugDump.createDumper(shortcode, url, account.label);
  const allViewKeyHits = [];
  let context;
  try {
    context = await browser.newContext({
      userAgent: USER_AGENT,
      viewport: viewportForAccount(account.label),
      locale: 'en-US',
    });
    if (account.cookies && account.cookies.length) await context.addCookies(account.cookies);
    const page = await context.newPage();
    await applyFastMode(page);

    const netNodes = [];
    page.on('response', async (response) => {
      try {
        const ct = (response.headers()['content-type'] || '').toLowerCase();
        const rurl = response.url();
        const interesting = ct.includes('application/json') || /\/api\/v1\/|\/graphql|polaris|web_info|media\//i.test(rurl);
        if (!interesting) return;
        const text = await response.text();
        if (!text || text.length < 30 || !text.includes('{')) return;
        let json;
        try { json = JSON.parse(text); } catch { return; }
        const before = netNodes.length;
        deepFindAllMedia(json, 0, netNodes);
        if (dumper.enabled) {
          const viewKeysInThis = debugFindViewKeys(json, '$');
          for (const k of viewKeysInThis) allViewKeyHits.push(k);
          dumper.addResponse({ url: rurl, status: response.status(), contentType: ct, mediaNodeCount: netNodes.length - before, viewKeysInThis, body: text });
        }
      } catch { }
    });

    logger.info(`Scraping ${shortcode} using account "${account.label}"`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (config.settleMs > 0) await page.waitForTimeout(config.settleMs).catch(() => { });

    const pageUrl = page.url();
    dumper.setPageUrl(pageUrl);
    if (dumper.enabled) {
      try {
        const dbgMeta = await page.evaluate(() => {
          const g = (s, a = 'content') => {
            const el = document.querySelector(s);
            return el ? el.getAttribute(a) : null;
          };
          return {
            'og:title': g('meta[property="og:title"]'),
            'og:description': g('meta[property="og:description"]'),
            'meta description': g('meta[name="description"]'),
            documentTitle: document.title,
          };
        });
        dumper.setMeta(dbgMeta);
        const dbgText = await page.evaluate(() => (document.body ? document.body.innerText : ''));
        dumper.setPageText(dbgText);
      } catch { }
      dumper.setNodes(netNodes);
      dumper.setViewKeys(Array.from(new Set(allViewKeyHits)));
    }

    if (/\/accounts\/login/i.test(pageUrl) || /\/challenge\//i.test(pageUrl)) {
      throw new Error('Redirected to login/checkpoint (cookies may be invalid for this account)');
    }

    const scraped = {};
    let missingLikes = true;
    let missingViews = true;
    let missingComments = true;
    let missingShares = true;
    let missingSaves = true;

    try {
      const mediaId = shortcodeToMediaId(shortcode);
      if (mediaId) {
        const apiData = await page.evaluate(async (mid) => {
          const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1] || '';
          try {
            const res = await fetch(`/api/v1/media/${mid}/info/`, {
              headers: { 'x-ig-app-id': '936619743392459', 'x-csrftoken': csrf, 'x-requested-with': 'XMLHttpRequest' },
              credentials: 'include',
            });
            if (!res.ok) return { __status: res.status };
            return await res.json();
          } catch (e) {
            return { __error: String((e && e.message) || e) };
          }
        }, mediaId);
        const item = apiData && apiData.items && apiData.items[0];
        if (item) Object.assign(scraped, fromMediaNode(item));
      }
    } catch (e) {
      logger.debug(`media-info API fetch failed: ${e.message}`);
    }

    if (netNodes.length) {
      const ordered = [
        ...netNodes.filter((n) => n.shortcode === shortcode || n.code === shortcode),
        ...netNodes,
      ];
      for (const node of ordered) {
        const partial = fromMediaNode(node);
        for (const k of Object.keys(partial)) {
          if (scraped[k] == null && partial[k] != null) scraped[k] = partial[k];
        }
        if (scraped.likes != null && scraped.views != null && scraped.comments != null) break;
      }
    }

    const pageScraped = await extractFromPage(page);
    for (const k of Object.keys(pageScraped)) {
      if (scraped[k] == null && pageScraped[k] != null) scraped[k] = pageScraped[k];
    }

    if (scraped.username && scraped.followers == null) {
      try {
        const prof = await page.evaluate(async (uname) => {
          const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1] || '';
          try {
            const res = await fetch(`/api/v1/users/web_profile_info/?username=${encodeURIComponent(uname)}`,
              {
                headers: { 'x-ig-app-id': '936619743392459', 'x-csrftoken': csrf, 'x-requested-with': 'XMLHttpRequest' },
                credentials: 'include',
              });
            if (!res.ok) return { __status: res.status };
            return await res.json();
          } catch (e) {
            return { __error: String((e && e.message) || e) };
          }
        }, scraped.username);
        const u = prof && prof.data && prof.data.user;
        const fc = u ? (u.edge_followed_by ? u.edge_followed_by.count : u.follower_count) : null;
        if (fc != null) scraped.followers = fc;
      } catch (e) {
        logger.debug(`Follower fetch failed: ${e.message}`);
      }
    }

    if (scraped.username) row.username = scraped.username;
    if (scraped.followers != null) row.followers = Number(scraped.followers) || 0;
    if (scraped.caption) row.caption = scraped.caption;
    if (scraped.views != null) { row.views = Number(scraped.views) || 0; missingViews = false; }
    if (scraped.likes != null) { row.likes = Number(scraped.likes) || 0; missingLikes = false; }
    if (scraped.comments != null) { row.comments = Number(scraped.comments) || 0; missingComments = false; }
    if (scraped.shares != null) { row.shares = Number(scraped.shares) || 0; missingShares = false; }
    if (scraped.saves != null) { row.saves = Number(scraped.saves) || 0; missingSaves = false; }
    row.source = 'playwright';

    if ((missingViews || missingLikes || missingComments || missingShares || missingSaves) && config.graph.enabled && shortcode) {
      const g = await graphApi.fetchMetricsByShortcode(shortcode);
      let used = false;
      for (const key of ['views', 'likes', 'comments', 'shares', 'saves', 'caption', 'username']) {
        if ((row[key] === 0 || row[key] === '') && g[key] != null) {
          row[key] = g[key];
          used = true;
        }
      }
      if (used) row.source = row.source ? `${row.source}+graph` : 'graph';
    }

    row.status = 'ok';
    row.error = '';
    await accountManager.noteAccountSuccess(account.label);
    if (dumper.enabled) {
      dumper.setNodes(netNodes);
      dumper.setViewKeys(Array.from(new Set(allViewKeyHits)));
    }
    logger.ok(`Done ${shortcode} | @${row.username || '?'} | views=${row.views} likes=${row.likes} comments=${row.comments}`);
  } catch (e) {
    const technical = e.message || 'Unknown scrape error';
    row.status = 'error';
    row.adminError = technical;
    row.error = publicItemMessage('reel');
    if (isRateLimitMessage(technical)) {
      await accountManager.noteRateLimited(account.label, technical).catch(() => { });
    } else {
      await accountManager.noteAccountFailure(account.label, technical).catch(() => { });
    }
    await alerts.notifyAccountFailure({ accountLabel: account.label, targetUrl: url, reason: technical }).catch(() => { });
    dumper.setError(technical);
    logger.error(`Failed ${shortcode || link}: ${technical}`);

    if (config.graph.enabled && shortcode) {
      const g = await graphApi.fetchMetricsByShortcode(shortcode);
      if (Object.keys(g).length) {
        for (const key of ['views', 'likes', 'comments', 'shares', 'saves', 'caption', 'username']) {
          if (g[key] != null) row[key] = g[key];
        }
        row.source = 'graph';
        row.status = 'ok';
        row.error = '';
        row.adminError = `(scrape failed, graph used) ${technical}`;
        logger.ok(`Recovered ${shortcode} via Graph API`);
      }
    }
  } finally {
    try {
      dumper.setResult({ username: row.username, followers: row.followers, caption: row.caption ? row.caption.slice(0, 200) : '', views: row.views, likes: row.likes, comments: row.comments, shares: row.shares, saves: row.saves, source: row.source, status: row.status });
      const dumpFile = dumper.write();
      if (dumpFile) row.dumpFile = dumpFile;
    } catch (e) {
      logger.warn(`Debug dump error: ${e.message}`);
    }
    if (context) await context.close().catch(() => { });
  }

  return row;
}

async function scrapeOne(browser, rotator, link) {
  const normalized = normalizeUrl(link);
  if (!normalized || !extractShortcode(normalized || link)) {
    return scrapeOneWithAccount(browser, null, link);
  }

  const tried = new Set();
  let lastRow = null;
  while (true) {
    const account = await rotator.next([...tried]);
    if (!account) {
      if (lastRow) {
        const readyCount = await rotator.countReady();
        if (readyCount === 0) lastRow.pauseJob = true;
        return lastRow;
      }
      const err = buildWorkspacePauseError();
      throw err;
    }
    tried.add(account.label);
    const row = await scrapeOneWithAccount(browser, account, link);
    if (row.status === 'ok' || row.status === 'invalid url') return row;
    lastRow = row;

    const technical = row.adminError || '';
    if (!isRateLimitMessage(technical) && !isAccountIssueMessage(technical)) {
      return row;
    }
    const readyCount = await rotator.countReady();
    if (readyCount === 0) {
      row.pauseJob = true;
      return row;
    }
  }
}

async function scrapeLinks(items, opts = {}) {
  const list = (items || []).map((it) => {
    if (it && typeof it === 'object') return { url: String(it.url || '').trim(), original: it.original || null };
    return { url: String(it || '').trim(), original: null };
  }).filter((r) => r.url || r.original);

  const rotator = await accountManager.createRotator();
  const readyCount = await rotator.countReady();
  if (readyCount === 0) {
    const err = buildWorkspacePauseError();
    err.publicMessage = 'This workspace is temporarily unavailable. Please contact support or your administrator.';
    throw err;
  }
  logger.info(`Starting reel scrape of ${list.length} link(s) across ${readyCount} ready account(s)`);

  const browser = await launchBrowser();
  const rows = [];
  try {
    for (let i = 0; i < list.length; i++) {
      if (opts.signal && opts.signal.cancelRequested) break;
      const { url: link, original } = list[i];
      const row = await scrapeOne(browser, rotator, link);
      if (original) row.original = original;
      rows.push(row);
      if (typeof opts.onProgress === 'function') await opts.onProgress(i + 1, list.length, row);
      if (row.pauseJob) throw buildWorkspacePauseError();
      if (i < list.length - 1 && row.status !== 'invalid url' && !(opts.signal && opts.signal.cancelRequested)) {
        await sleep(withJitter(config.reelDelayMs));
      }
    }
  } finally {
    await browser.close().catch(() => { });
    if (browser.__relay) {
      await browser.__relay.close().catch(() => { });
      logger.info('[proxyRelay] stopped');
    }
    logger.info('Browser closed, reel scrape session complete');
  }
  return rows;
}

module.exports = {
  scrapeLinks,
  extractShortcode,
  normalizeUrl,
  toIntCount,
  launchBrowser,
  applyFastMode,
  USER_AGENT,
  isRateLimitMessage,
  isAccountIssueMessage,
  publicItemMessage,
  publicInvalidMessage,
  buildWorkspacePauseError,
  withJitter,
  viewportForAccount,
};