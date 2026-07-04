'use strict';

const accountManager = require('./accountManager');
const alerts = require('./alerts');
const config = require('./config');
const logger = require('./logger');
const {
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
} = require('./scraper');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeBasicEntities(text) {
  return String(text || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function extractMarkdownUrl(text) {
  const md = String(text || '').match(/\((https?:\/\/[^)]+)\)/i);
  return md ? md[1] : text;
}

function cleanProfileInput(raw) {
  let text = decodeBasicEntities(extractMarkdownUrl(raw)).trim();
  text = text.replace(/^<|>$/g, '').trim();
  text = text.replace(/[),.;\]]+$/g, '').trim();
  return text;
}

function extractProfileUsername(raw) {
  if (!raw) return null;
  const text = cleanProfileInput(raw);
  if (!text) return null;

  const direct = text.match(/instagram\.com\/([A-Za-z0-9._]+)/i);
  const handle = text.match(/^@?([A-Za-z0-9._]{1,30})$/);
  let username = direct ? direct[1] : handle ? handle[1] : null;

  if (!username && /^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      const parts = url.pathname.split('/').filter(Boolean);
      username = parts[0] || null;
    } catch {
      // ignore and fall through
    }
  }

  if (!username) return null;
  username = username.replace(/\/+$/, '').trim();
  const lowered = username.toLowerCase();
  if (['reel', 'reels', 'p', 'tv', 'explore', 'accounts', 'stories', 'developer'].includes(lowered)) return null;
  if (!/^[A-Za-z0-9._]{1,30}$/.test(username)) return null;
  return username;
}

function normalizeProfileUrl(raw) {
  const username = extractProfileUsername(raw);
  if (!username) return null;
  return `https://www.instagram.com/${username}/`;
}

function postTypeFromNode(node) {
  const mediaType = Number(node.media_type || 0);
  const typename = String(node.__typename || '').toLowerCase();
  const productType = String(node.product_type || '').toLowerCase();
  if (productType === 'clips') return 'reel';
  if (typename.includes('sidecar') || mediaType === 8) return 'carousel';
  if (typename.includes('video') || mediaType === 2) return 'video';
  return 'image';
}

function isPinnedNode(node) {
  if (!node || typeof node !== 'object') return false;
  return !!(
    node.is_pinned ||
    node.is_pinned_for_users ||
    node.pinned_for_users ||
    node.pinned_media_ids ||
    node.pinned_at ||
    node.pin_info ||
    node.pinned_for_user
  );
}

function numberOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function likesFromNode(node) {
  return numberOrZero(node.like_count ?? node.likes ?? node.edge_media_preview_like?.count ?? node.edge_liked_by?.count);
}

function commentsFromNode(node) {
  return numberOrZero(node.comment_count ?? node.comments ?? node.edge_media_to_comment?.count ?? node.edge_media_to_parent_comment?.count);
}

function viewsFromNode(node) {
  return numberOrZero(node.play_count ?? node.video_view_count ?? node.video_play_count ?? node.view_count ?? node.ig_play_count ?? node.reel_play_count);
}

function shortcodeFromNode(node) {
  return node.shortcode || node.code || '';
}

function timestampFromNode(node) {
  return numberOrZero(node.taken_at || node.taken_at_timestamp || node.device_timestamp || 0);
}

function urlFromNode(node) {
  const shortcode = shortcodeFromNode(node);
  if (!shortcode) return '';
  const type = postTypeFromNode(node);
  return `https://www.instagram.com/${type === 'reel' ? 'reel' : 'p'}/${shortcode}/`;
}

function normalizePost(node, username, followers) {
  const shortcode = shortcodeFromNode(node);
  if (!shortcode) return null;
  const likes = likesFromNode(node);
  const comments = commentsFromNode(node);
  const views = viewsFromNode(node);
  const engagementRate = followers > 0 ? Number((((likes + comments) / followers) * 100).toFixed(2)) : 0;
  return {
    shortcode,
    url: urlFromNode(node),
    username: username || '',
    type: postTypeFromNode(node),
    likes,
    views,
    comments,
    isPinned: isPinnedNode(node),
    takenAt: timestampFromNode(node),
    engagementRate,
  };
}

async function fetchProfileBundle(page, username, count) {
  return page.evaluate(async ({ username, count }) => {
    const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1] || '';
    const headers = {
      'x-ig-app-id': '936619743392459',
      'x-csrftoken': csrf,
      'x-requested-with': 'XMLHttpRequest',
    };
    const maxCount = Math.max(Number(count || 10) + 8, 20);

    async function getJson(url) {
      try {
        const res = await fetch(url, { headers, credentials: 'include' });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { }
        return { ok: res.ok, status: res.status, json, text: text.slice(0, 500) };
      } catch (error) {
        return { ok: false, status: 0, error: String((error && error.message) || error) };
      }
    }

    const profileResp = await getJson(`/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`);
    const user = profileResp.json?.data?.user || profileResp.json?.user || null;
    const userId = user?.id || user?.pk || null;

    const pageMeta = {
      title: document.title || '',
      description:
        document.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
        document.querySelector('meta[name="description"]')?.getAttribute('content') || '',
      ogTitle: document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '',
      bodyText: (document.body?.innerText || '').slice(0, 1200),
    };

    const feedResponses = [];
    const endpoints = userId
      ? [
        `/api/v1/feed/user/${userId}/username/?count=${maxCount}`,
        `/api/v1/feed/user/${userId}/?count=${maxCount}`,
      ]
      : [];

    for (const endpoint of endpoints) {
      feedResponses.push({ endpoint, ...(await getJson(endpoint)) });
    }

    return {
      profile: user,
      profileStatus: profileResp.status,
      profileText: profileResp.text || '',
      timelineEdges: user?.edge_owner_to_timeline_media?.edges || [],
      reelEdges: user?.edge_felix_video_timeline?.edges || [],
      feedResponses,
      pageMeta,
    };
  }, { username, count });
}

function inferProfileAvailability(bundle, username) {
  const status = Number(bundle?.profileStatus || 0);
  const text = String(bundle?.profileText || '').toLowerCase();
  const meta = bundle?.pageMeta || {};
  const pageText = `${meta.title || ''} ${meta.ogTitle || ''} ${meta.description || ''} ${meta.bodyText || ''}`.toLowerCase();
  const uname = String(username || '').toLowerCase();

  if (status === 404) return { exists: false, reason: 'Profile not found' };
  if (text.includes('user not found') || pageText.includes("sorry, this page isn't available") || pageText.includes("page isn't available")) {
    return { exists: false, reason: 'Profile not found' };
  }
  if (status === 401 || status === 403 || status === 429 || text.includes('please wait a few minutes') || text.includes('login_required') || text.includes('challenge_required') || text.includes('rate limit') || pageText.includes('please wait a few minutes')) {
    return { exists: null, reason: `Profile lookup blocked (${status || 'temporary'})` };
  }
  if (uname && pageText.includes(uname)) {
    return { exists: true, reason: 'Profile page loaded but profile data was incomplete' };
  }
  return { exists: null, reason: status ? `Profile data unavailable (${status})` : 'Profile data unavailable' };
}

function collectPosts(bundle, username, followers) {
  const out = [];
  const seen = new Set();

  function pushNode(node) {
    const normalized = normalizePost(node, username, followers);
    if (!normalized) return;
    if (seen.has(normalized.shortcode)) return;
    seen.add(normalized.shortcode);
    out.push(normalized);
  }

  for (const edge of bundle.timelineEdges || []) pushNode(edge?.node || edge);
  for (const edge of bundle.reelEdges || []) pushNode(edge?.node || edge);
  for (const resp of bundle.feedResponses || []) {
    const items = resp?.json?.items || resp?.json?.feed_items || [];
    for (const item of items) {
      const media = item.media_or_ad || item.media || item;
      pushNode(media);
    }
  }

  return out.sort((a, b) => (b.takenAt || 0) - (a.takenAt || 0));
}

async function enrichMissingPostMetrics(page, post) {
  if (!post || !post.shortcode) return post;
  if (post.likes > 0 || post.comments > 0 || post.views > 0) return post;
  try {
    const mediaId = (() => {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      let id = 0n;
      for (const ch of post.shortcode) {
        const idx = alphabet.indexOf(ch);
        if (idx === -1) return null;
        id = id * 64n + BigInt(idx);
      }
      return id.toString();
    })();
    if (!mediaId) return post;
    const apiData = await page.evaluate(async (mid) => {
      const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1] || '';
      try {
        const res = await fetch(`/api/v1/media/${mid}/info/`, {
          headers: { 'x-ig-app-id': '936619743392459', 'x-csrftoken': csrf, 'x-requested-with': 'XMLHttpRequest' },
          credentials: 'include',
        });
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    }, mediaId);
    const item = apiData?.items?.[0];
    if (item) {
      post.likes = likesFromNode(item);
      post.comments = commentsFromNode(item);
      post.views = viewsFromNode(item);
    }
  } catch { }
  return post;
}

async function scrapeOneProfileWithAccount(browser, account, rawUrl, postCount) {
  const normalizedUrl = normalizeProfileUrl(rawUrl);
  const usernameHint = extractProfileUsername(rawUrl);
  const row = {
    input: rawUrl,
    profileUrl: normalizedUrl || 'invalid url',
    username: '',
    followers: 0,
    totalLikes: 0,
    totalViews: 0,
    totalComments: 0,
    engagementRate: 0,
    weightedEngagement: 0,
    postsAnalyzed: 0,
    posts: [],
    account: account?.label || '',
    status: 'pending',
    error: '',
    adminError: '',
  };

  if (!normalizedUrl || !usernameHint) {
    row.status = 'invalid url';
    row.error = publicInvalidMessage('profile');
    return row;
  }

  if (!account) {
    row.status = 'error';
    row.error = publicItemMessage('profile');
    row.adminError = 'No ready account available';
    return row;
  }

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

    logger.info(`Analyzing profile @${usernameHint} using account "${account.label}"`);
    await page.goto(normalizedUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (config.settleMs > 0) await page.waitForTimeout(config.settleMs).catch(() => { });

    const pageUrl = page.url();
    if (/\/accounts\/login/i.test(pageUrl) || /\/challenge\//i.test(pageUrl)) {
      throw new Error('Redirected to login/checkpoint (cookies may be invalid for this account)');
    }

    let bundle = await fetchProfileBundle(page, usernameHint, postCount);
    let user = bundle.profile;
    if (!user && bundle.profileStatus !== 404) {
      await page.waitForTimeout(1500).catch(() => { });
      bundle = await fetchProfileBundle(page, usernameHint, postCount);
      user = bundle.profile;
    }

    if (!user) {
      const availability = inferProfileAvailability(bundle, usernameHint);
      if (availability.exists === false) {
        row.profileUrl = 'invalid url';
        row.status = 'invalid url';
        row.error = publicInvalidMessage('profile');
        row.adminError = availability.reason;
        return row;
      }
      throw new Error(availability.reason || 'Profile data unavailable');
    }

    row.username = user.username || usernameHint;
    row.followers = numberOrZero(user.edge_followed_by?.count ?? user.follower_count);

    let posts = collectPosts(bundle, row.username, row.followers);
    posts = posts.filter((post) => !post.isPinned).slice(0, postCount);

    for (let i = 0; i < posts.length; i++) {
      posts[i] = await enrichMissingPostMetrics(page, posts[i]);
      posts[i].engagementRate = row.followers > 0 ? Number((((posts[i].likes + posts[i].comments) / row.followers) * 100).toFixed(2)) : 0;
      posts[i].wasPinned = false;
    }

    row.posts = posts;
    row.postsAnalyzed = posts.length;
    row.totalLikes = posts.reduce((sum, post) => sum + numberOrZero(post.likes), 0);
    row.totalViews = posts.reduce((sum, post) => sum + numberOrZero(post.views), 0);
    row.totalComments = posts.reduce((sum, post) => sum + numberOrZero(post.comments), 0);
    row.engagementRate = posts.length ? Number((posts.reduce((sum, post) => sum + numberOrZero(post.engagementRate), 0) / posts.length).toFixed(2)) : 0;
    row.weightedEngagement = row.followers > 0 && posts.length ? Number((((row.totalLikes + row.totalComments) / (row.followers * posts.length)) * 100).toFixed(2)) : 0;

    row.status = 'ok';
    row.error = '';
    await accountManager.noteAccountSuccess(account.label);
    logger.ok(`Profile @${row.username} done | posts=${row.postsAnalyzed} ER=${row.engagementRate}% weighted=${row.weightedEngagement}%`);
  } catch (error) {
    const technical = error.message || 'Unknown profile scrape error';
    row.status = 'error';
    row.error = publicItemMessage('profile');
    row.adminError = technical;
    if (isRateLimitMessage(technical)) {
      await accountManager.noteRateLimited(account.label, technical).catch(() => { });
    } else {
      await accountManager.noteAccountFailure(account.label, technical).catch(() => { });
    }
    await alerts.notifyAccountFailure({ accountLabel: account.label, targetUrl: normalizedUrl, reason: technical }).catch(() => { });
    logger.error(`Profile scrape failed for ${rawUrl}: ${technical}`);
  } finally {
    if (context) await context.close().catch(() => { });
  }

  return row;
}

async function scrapeOneProfile(browser, rotator, rawUrl, postCount) {
  const normalized = normalizeProfileUrl(rawUrl);
  if (!normalized || !extractProfileUsername(rawUrl)) {
    return scrapeOneProfileWithAccount(browser, null, rawUrl, postCount);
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
      throw buildWorkspacePauseError();
    }
    tried.add(account.label);
    const row = await scrapeOneProfileWithAccount(browser, account, rawUrl, postCount);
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

async function analyzeProfiles(items, opts = {}) {
  const allowedCounts = new Set([5, 10, 15, 20]);
  const postCount = allowedCounts.has(Number(opts.postCount)) ? Number(opts.postCount) : 10;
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
  logger.info(`Starting profile analysis of ${list.length} profile(s) across ${readyCount} ready account(s)`);

  const browser = await launchBrowser();
  const rows = [];
  try {
    for (let i = 0; i < list.length; i++) {
      if (opts.signal && opts.signal.cancelRequested) break;
      const { url, original } = list[i];
      const row = await scrapeOneProfile(browser, rotator, url, postCount);
      if (original) row.original = original;
      rows.push(row);
      if (typeof opts.onProgress === 'function') await opts.onProgress(i + 1, list.length, row);
      if (row.pauseJob) throw buildWorkspacePauseError();
      if (i < list.length - 1 && row.status !== 'invalid url' && !(opts.signal && opts.signal.cancelRequested)) {
        await sleep(withJitter(config.profileDelayMs));
      }
    }
  } finally {
    await browser.close().catch(() => { });
    if (browser.__relay) {
      await browser.__relay.close().catch(() => { });
      logger.info('[proxyRelay] stopped');
    }
    logger.info('Browser closed, profile analysis session complete');
  }
  return rows;
}

module.exports = {
  analyzeProfiles,
  normalizeProfileUrl,
  extractProfileUsername,
};