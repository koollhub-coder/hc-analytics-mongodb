'use strict';

const https = require('https');
const config = require('./config');
const logger = require('./logger');

/**
 * Instagram Graph API fallback.
 *
 * IMPORTANT: The Graph API can ONLY return data for media owned by the
 * Creator/Business accounts connected to your access token. It cannot read
 * arbitrary reels by URL. We use it purely as a best-effort fallback to fill
 * private metrics (saves/shares/plays) for OWNED media when web scraping
 * leaves them empty.
 *
 * Strategy:
 *  - On first use we fetch the list of media (id + shortcode + permalink) for
 *    each IG user behind the token, building a shortcode -> media-id map.
 *  - For a given reel shortcode we look up the media id and pull insights.
 */

let _mediaMapPromise = null;

function getJson(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try {
            const json = JSON.parse(body);
            if (json.error) return reject(new Error(json.error.message || 'Graph API error'));
            resolve(json);
          } catch (e) {
            reject(new Error(`Graph API parse error: ${e.message}`));
          }
        });
      })
      .on('error', reject);
  });
}

function base() {
  return `https://graph.facebook.com/${config.graph.version}`;
}

async function getIgUserIds(token) {
  // token -> /me/accounts (pages) -> each page's instagram_business_account
  const url = `${base()}/me/accounts?fields=instagram_business_account&access_token=${encodeURIComponent(token)}`;
  const data = await getJson(url);
  const ids = [];
  for (const page of data.data || []) {
    if (page.instagram_business_account && page.instagram_business_account.id) {
      ids.push(page.instagram_business_account.id);
    }
  }
  return ids;
}

async function buildMediaMap() {
  const token = config.graph.token;
  const map = new Map(); // shortcode -> media id
  const igIds = await getIgUserIds(token);
  logger.debug(`Graph API: found ${igIds.length} connected IG account(s)`);

  for (const igId of igIds) {
    let url = `${base()}/${igId}/media?fields=id,shortcode,permalink,media_type&limit=100&access_token=${encodeURIComponent(token)}`;
    let guard = 0;
    while (url && guard < 20) {
      guard += 1;
      const page = await getJson(url);
      for (const m of page.data || []) {
        if (m.shortcode) map.set(m.shortcode, m.id);
      }
      url = page.paging && page.paging.next ? page.paging.next : null;
    }
  }
  logger.debug(`Graph API: indexed ${map.size} owned media item(s)`);
  return map;
}

function getMediaMap() {
  if (!_mediaMapPromise) _mediaMapPromise = buildMediaMap();
  return _mediaMapPromise;
}

/**
 * Returns { views, likes, comments, shares, saves } where available, else {}.
 * Only works for OWNED media; safely returns {} on any problem.
 */
async function fetchMetricsByShortcode(shortcode) {
  if (!config.graph.enabled || !shortcode) return {};
  try {
    const map = await getMediaMap();
    const mediaId = map.get(shortcode);
    if (!mediaId) {
      logger.debug(`Graph API: shortcode ${shortcode} not owned/found, skipping`);
      return {};
    }
    const token = config.graph.token;

    // Basic counts
    const basic = await getJson(
      `${base()}/${mediaId}?fields=like_count,comments_count,caption,username&access_token=${encodeURIComponent(token)}`
    );

    // Insights (reels): plays/reach/saved/shares/comments/likes
    let insights = {};
    try {
      const ins = await getJson(
        `${base()}/${mediaId}/insights?metric=plays,reach,saved,shares,likes,comments&access_token=${encodeURIComponent(token)}`
      );
      for (const item of ins.data || []) {
        const val = item.values && item.values[0] ? item.values[0].value : undefined;
        insights[item.name] = val;
      }
    } catch (e) {
      logger.debug(`Graph API insights unavailable for ${shortcode}: ${e.message}`);
    }

    const result = {};
    if (insights.plays != null) result.views = insights.plays;
    if (insights.likes != null) result.likes = insights.likes;
    else if (basic.like_count != null) result.likes = basic.like_count;
    if (insights.comments != null) result.comments = insights.comments;
    else if (basic.comments_count != null) result.comments = basic.comments_count;
    if (insights.shares != null) result.shares = insights.shares;
    if (insights.saved != null) result.saves = insights.saved;
    if (basic.caption != null) result.caption = basic.caption;
    if (basic.username != null) result.username = basic.username;

    logger.ok(`Graph API filled metrics for ${shortcode}`);
    return result;
  } catch (e) {
    // If the token itself is bad, warn ONCE and disable further attempts this
    // session (otherwise we'd log the same error for every reel).
    if (/access token|OAuth|session has been invalidated|code: 190/i.test(e.message)) {
      if (!_tokenWarned) {
        _tokenWarned = true;
        config.graph.enabled = false;
        logger.warn(
          `Graph API token is invalid/expired -> disabling Graph API fallback for this session. ` +
          `Fix GRAPH_API_TOKEN in .env, or leave it blank to silence this. (${e.message})`
        );
      }
      return {};
    }
    logger.warn(`Graph API fallback failed for ${shortcode}: ${e.message}`);
    return {};
  }
}

let _tokenWarned = false;

module.exports = { fetchMetricsByShortcode };
