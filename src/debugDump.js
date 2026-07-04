'use strict';

const fs = require('fs');
const path = require('path');
const config = require('./config');
const logger = require('./logger');

/**
 * Debug dumper.
 *
 * When DEBUG_DUMP=true, every scraped reel produces a detailed .txt report in
 * data/debug/. The report contains EVERYTHING we received from Instagram so we
 * can diagnose exactly why a field (e.g. views) is missing:
 *   - the final URL (to detect login walls)
 *   - every captured network/API response that contained media data
 *   - every "media-like" JSON node we found + its count keys
 *   - all view/play/impression keys discovered anywhere in the JSON
 *   - the og:meta tags
 *   - the final extracted result
 *
 * Just send me the generated .txt file and I can pinpoint the issue.
 */

function ensureDir() {
  const dir = path.join(config.root, 'data', 'debug');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safe(name) {
  return String(name || 'reel').replace(/[^a-z0-9_-]/gi, '_').slice(0, 40);
}

/**
 * Create a per-reel collector. Returns an object you push data into during the
 * scrape, then call .write() at the end.
 */
function createDumper(shortcode, url, account) {
  if (!config.debugDump) {
    // No-op dumper when disabled.
    return {
      enabled: false,
      addResponse() {},
      setMeta() {},
      setNodes() {},
      setViewKeys() {},
      setResult() {},
      setError() {},
      setPageUrl() {},
      setPageText() {},
      write() { return null; },
    };
  }

  const data = {
    shortcode,
    url,
    account,
    startedAt: new Date().toISOString(),
    pageUrl: '',
    responses: [], // { url, status, contentType, mediaNodeCount, bodyPreview }
    nodes: [],     // summaries of media-like nodes
    viewKeys: [],  // every play/view key found anywhere
    metaTags: {},
    pageTextSnippet: '',
    result: {},
    error: '',
  };

  return {
    enabled: true,
    setPageUrl(u) { data.pageUrl = u; },
    setMeta(m) { data.metaTags = m || {}; },
    setNodes(nodes) {
      data.nodes = (nodes || []).map((n, i) => {
        const countKeys = Object.keys(n).filter((k) => /play|view|like|comment|count/i.test(k));
        const summary = {};
        for (const k of countKeys) {
          const v = n[k];
          summary[k] = typeof v === 'object' && v ? (v.count != null ? `{count:${v.count}}` : '[object]') : v;
        }
        return {
          index: i,
          shortcode: n.shortcode || n.code || null,
          media_type: n.media_type != null ? n.media_type : null,
          product_type: n.product_type || null,
          countKeys,
          values: summary,
        };
      });
    },
    setViewKeys(keys) { data.viewKeys = keys || []; },
    setResult(r) { data.result = r || {}; },
    setError(e) { data.error = e || ''; },
    setPageText(t) { data.pageTextSnippet = (t || '').slice(0, 1500); },
    addResponse(info) {
      // Keep body preview small but useful.
      data.responses.push({
        url: info.url,
        status: info.status,
        contentType: info.contentType,
        mediaNodeCount: info.mediaNodeCount,
        viewKeysInThis: info.viewKeysInThis || [],
        bodyPreview: (info.body || '').slice(0, 4000),
      });
    },
    write() {
      try {
        const dir = ensureDir();
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = path.join(dir, `${safe(shortcode)}_${stamp}.txt`);
        fs.writeFileSync(file, render(data), 'utf8');
        logger.ok(`Debug dump written -> ${file}`);
        return file;
      } catch (e) {
        logger.error(`Failed to write debug dump: ${e.message}`);
        return null;
      }
    },
  };
}

function line(c = '=', n = 78) {
  return c.repeat(n);
}

function render(d) {
  const out = [];
  out.push(line());
  out.push('REELU POC — DEBUG DUMP');
  out.push(line());
  out.push(`Shortcode    : ${d.shortcode}`);
  out.push(`Input URL    : ${d.url}`);
  out.push(`Final URL    : ${d.pageUrl}`);
  out.push(`Account used : ${d.account}`);
  out.push(`Started at   : ${d.startedAt}`);
  out.push(`Error        : ${d.error || '(none)'}`);
  out.push('');

  out.push(line('-'));
  out.push('FINAL EXTRACTED RESULT');
  out.push(line('-'));
  out.push(JSON.stringify(d.result, null, 2));
  out.push('');

  out.push(line('-'));
  out.push('LOGIN-WALL CHECK');
  out.push(line('-'));
  const wall = /\/accounts\/login/i.test(d.pageUrl) || /\/challenge\//i.test(d.pageUrl) ||
    /Log into Instagram|Log in with Facebook/i.test(d.pageTextSnippet);
  out.push(wall
    ? '⚠️  LOOKS LIKE A LOGIN WALL / CHECKPOINT. The cookies for this account may'
      + ' be invalid or expired — Instagram never served the reel data, so views'
      + ' (and everything else) cannot be read. Re-login this account.'
    : '✓ No obvious login wall detected.');
  out.push('');

  out.push(line('-'));
  out.push(`MEDIA-LIKE JSON NODES FOUND: ${d.nodes.length}`);
  out.push(line('-'));
  if (!d.nodes.length) {
    out.push('(none) — Instagram did not return any recognizable media JSON.');
    out.push('This usually means a login wall, a rate-limit, or a markup change.');
  }
  for (const n of d.nodes) {
    out.push(`Node #${n.index} | shortcode=${n.shortcode} | media_type=${n.media_type} | product_type=${n.product_type}`);
    out.push(`  count keys: ${JSON.stringify(n.countKeys)}`);
    out.push(`  values    : ${JSON.stringify(n.values)}`);
  }
  out.push('');

  out.push(line('-'));
  out.push(`ALL VIEW / PLAY / IMPRESSION KEYS DISCOVERED: ${d.viewKeys.length}`);
  out.push(line('-'));
  out.push(d.viewKeys.length ? d.viewKeys.join('\n') : '(none found anywhere in the JSON)');
  out.push('');

  out.push(line('-'));
  out.push('OG / META TAGS');
  out.push(line('-'));
  out.push(JSON.stringify(d.metaTags, null, 2));
  out.push('');

  out.push(line('-'));
  out.push(`CAPTURED API / NETWORK RESPONSES (with JSON bodies): ${d.responses.length}`);
  out.push(line('-'));
  if (!d.responses.length) {
    out.push('(none) — no JSON API responses were captured. If logged in, IG should');
    out.push('fire /api/v1/... or /graphql calls. None here strongly implies a login');
    out.push('wall or that the request was blocked.');
  }
  d.responses.forEach((r, i) => {
    out.push('');
    out.push(`### Response #${i + 1}`);
    out.push(`URL          : ${r.url}`);
    out.push(`Status       : ${r.status}`);
    out.push(`Content-Type : ${r.contentType}`);
    out.push(`Media nodes  : ${r.mediaNodeCount}`);
    out.push(`View keys    : ${JSON.stringify(r.viewKeysInThis)}`);
    out.push(`Body preview (first 4000 chars):`);
    out.push(r.bodyPreview);
  });
  out.push('');

  out.push(line('-'));
  out.push('VISIBLE PAGE TEXT (first 1500 chars)');
  out.push(line('-'));
  out.push(d.pageTextSnippet || '(empty)');
  out.push('');
  out.push(line());
  out.push('END OF DUMP — send this whole file back for diagnosis.');
  out.push(line());

  return out.join('\n');
}

module.exports = { createDumper };
