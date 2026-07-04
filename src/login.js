'use strict';

const { chromium } = require('playwright');
const config = require('./config');
const logger = require('./logger');
const accountManager = require('./accountManager');
const proxyRelay = require('./proxyRelay');

const activeLogins = new Set();

async function captureLogin(label) {
  const clean = accountManager.safeLabel(label);
  if (activeLogins.has(clean)) {
    throw new Error(`A login window for "${clean}" is already open.`);
  }
  activeLogins.add(clean);

  const proxy = config.getPlaywrightProxy();
  const launchOpts = {
    headless: !config.loginHeadful,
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
        logger.info(`Login proxy via local auth-relay -> upstream ${config.proxy.host}:${config.proxy.port}`);
      } catch (e) {
        logger.warn(`[proxyRelay] failed (${e.message}); using direct proxy w/ channel:chromium`);
        launchOpts.proxy = proxy;
        launchOpts.channel = 'chromium';
      }
    } else {
      launchOpts.proxy = proxy;
      if (hasAuth) launchOpts.channel = 'chromium';
    }
  }

  logger.info(`Opening login browser for "${clean}" (headful=${config.loginHeadful})`);
  let browser;
  try {
    browser = await chromium.launch(launchOpts);
  } catch (e) {
    if (launchOpts.channel) {
      logger.warn(`Launch with channel:chromium failed (${e.message.split('\n')[0]}). Falling back to default build.`);
      delete launchOpts.channel;
      browser = await chromium.launch(launchOpts);
    } else {
      if (relay) await relay.close().catch(() => {});
      throw e;
    }
  }
  const context = await browser.newContext({
    viewport: { width: 1200, height: 900 },
    locale: 'en-US',
  });
  const page = await context.newPage();

  try {
    await page.goto('https://www.instagram.com/accounts/login/', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    logger.info(`Waiting for "${clean}" to finish logging in (up to 5 minutes)...`);

    const deadline = Date.now() + 5 * 60 * 1000;
    let cookies = [];
    while (Date.now() < deadline) {
      cookies = await context.cookies();
      const hasSession = cookies.some(
        (c) => c.name === 'sessionid' && c.value && /instagram\.com/.test(c.domain)
      );
      if (hasSession) break;
      await page.waitForTimeout(2000).catch(() => {});
      if (page.isClosed()) break;
    }

    cookies = await context.cookies().catch(() => cookies);
    const hasSession = cookies.some((c) => c.name === 'sessionid' && c.value);
    if (!hasSession) {
      throw new Error('Login not completed (no sessionid captured within time limit).');
    }

    const igCookies = cookies.filter((c) => /instagram\.com/.test(c.domain));
    await accountManager.saveAccount(clean, igCookies);
    return { label: clean, cookieCount: igCookies.length };
  } finally {
    await browser.close().catch(() => {});
    if (relay) await relay.close().catch(() => {});
    activeLogins.delete(clean);
    logger.info(`Login browser for "${clean}" closed`);
  }
}

module.exports = { captureLogin };
