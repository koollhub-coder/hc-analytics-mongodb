'use strict';

const $ = (id) => document.getElementById(id);
const show = (el) => el && el.classList.remove('hidden');
const hide = (el) => el && el.classList.add('hidden');

const state = {
  me: null,
  config: null,
  devUnlocked: false,
  logoClicks: [],
  currentTab: 'reels',
  currentDevTab: 'accounts',
  reel: { jobId: null, poll: null, rows: [], queuedUrls: [], total: 0 },
  profile: { jobId: null, poll: null, rows: [], queuedUrls: [], total: 0 },
  heartbeat: null,
};

function fmtNum(value) {
  if (value == null || value === '') return '0';
  if (typeof value === 'number') return value.toLocaleString();
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString() : String(value);
}

function fmtPct(value) {
  return `${Number(value || 0).toFixed(2)}%`;
}

function fmtElapsed(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function fmtBytes(bytes) {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function setMsg(el, text, kind = 'info') {
  if (!el) return;
  const colors = {
    ok: 'var(--ok)',
    err: 'var(--err)',
    work: 'var(--brand)',
    info: 'var(--muted)',
  };
  el.style.color = colors[kind] || colors.info;
  el.innerHTML = kind === 'work' ? `<span class="spinner" style="margin-right:8px"></span>${text}` : text;
}

function toast(text) {
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = text;
  document.body.appendChild(node);
  setTimeout(() => node.remove(), 2600);
}

async function api(url, options = {}) {
  const response = await fetch(url, options);
  if (response.status === 401) {
    if (!String(url).startsWith('/api/auth/')) logout(true);
    let data = {};
    try { data = await response.json(); } catch { }
    throw new Error(data.error || 'Not authenticated');
  }
  const type = response.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) throw new Error(data.error || data || 'Request failed');
  return data;
}

function applyTheme(mode) {
  document.documentElement.className = mode;
  localStorage.setItem('hc_theme', mode);
  const icon = mode === 'dark' ? '☀️' : '🌙';
  if ($('themeBtn')) $('themeBtn').textContent = icon;
  if ($('liTheme')) $('liTheme').textContent = icon;
}

function toggleTheme() {
  applyTheme(document.documentElement.className === 'dark' ? 'light' : 'dark');
}

function applyDevModeVisibility() {
  document.querySelectorAll('.dev-only').forEach((el) => el.classList.toggle('hidden', !state.devUnlocked));
}

function setWorkspaceStatus(title, text) {
  $('workspaceStatusTitle').textContent = title;
  $('workspaceStatusText').textContent = text;
}

function updateModeChip() {
  $('activeModeChip').textContent = state.currentTab === 'reels' ? 'Reel Analysis' : 'Profile Engagement';
}

function switchTab(tab) {
  state.currentTab = tab;
  $('tabBtnReels').classList.toggle('active', tab === 'reels');
  $('tabBtnProfiles').classList.toggle('active', tab === 'profiles');
  $('tabReels').classList.toggle('hidden', tab !== 'reels');
  $('tabProfiles').classList.toggle('hidden', tab !== 'profiles');
  updateModeChip();
}

/* ---------------- Developer console tabs ---------------- */
const DEV_TABS = ['accounts', 'settings', 'users', 'sessions', 'debug'];
function switchDevTab(tab) {
  state.currentDevTab = tab;
  DEV_TABS.forEach((t) => {
    const btn = $('devTabBtn' + capitalize(t));
    const panel = $('devPanel' + capitalize(t));
    if (btn) btn.classList.toggle('active', t === tab);
    if (panel) panel.classList.toggle('hidden', t !== tab);
  });
}
function capitalize(str) { return str.charAt(0).toUpperCase() + str.slice(1); }

function enterApp() {
  hide($('loginScreen'));
  show($('appScreen'));
  applyDevModeVisibility();
  switchTab('reels');
  loadConfig();

  // Check if there was an active job before the page was refreshed.
  try {
    const saved = JSON.parse(localStorage.getItem('hc_active_job') || 'null');
    if (saved && saved.id && saved.kind) {
      localStorage.removeItem('hc_active_job');
      const kind = saved.kind;
      state[kind].jobId = saved.id;

      // Switch to the correct tab and show the results card.
      switchTab(kind === 'profile' ? 'profiles' : 'reels');
      show($(kind + 'ResultsCard'));

      // Pause the job on the server (it might still be running).
      api(`/api/job/${saved.id}/stop`, { method: 'POST' }).catch(() => { });

      // Fetch the job state from the server and restore the full UI.
      setTimeout(async () => {
        try {
          const job = await api('/api/job/' + saved.id);
          // Force status to paused since we just stopped it.
          if (job.status === 'stopping' || job.status === 'running') job.status = 'paused';
          job.canResume = (job.remaining || 0) > 0;
          updateJobUI(kind, job);
          // Restore the dropzone to show the uploaded file.
          if (saved.file) {
            $(kind + 'FileName').textContent = saved.file.name;
            $(kind + 'FileSize').textContent = fmtBytes(saved.file.size);
            hide($(kind + 'DropzoneEmpty'));
            show($(kind + 'DropzoneFile'));
            $(kind + 'Dropzone').classList.add('has-file');
          }
          // Hide remove button, show Reset button.
          hide($(kind + 'FileRemove'));
          show($(kind + 'ResetBtn'));
          setMsg(
            $(kind + 'Msg'),
            'Page was refreshed — analysis was paused automatically. Click Resume to continue.',
            'work'
          );
        } catch (_) {
          setMsg($(kind + 'Msg'), 'Could not reconnect to the previous job.', 'err');
        }
      }, 600);
    }
  } catch (_) { }

  if (state.heartbeat) clearInterval(state.heartbeat);
  state.heartbeat = setInterval(() => api('/api/heartbeat', { method: 'POST' }).catch(() => { }), 60000);
}

async function logout(silent = false) {
  try { await fetch('/api/auth/logout', { method: 'POST' }); } catch { }
  state.me = null;
  state.devUnlocked = false;
  if (state.reel.poll) clearInterval(state.reel.poll);
  if (state.profile.poll) clearInterval(state.profile.poll);
  if (state.heartbeat) clearInterval(state.heartbeat);
  hide($('devPanel'));
  hide($('appScreen'));
  show($('loginScreen'));
  if (!silent) toast('Signed out');
}

async function doLogin() {
  const email = ($('liEmail').value || '').trim();
  const password = $('liPass').value || '';
  if (!email || !password) return setMsg($('liMsg'), 'Enter your email and password.', 'err');
  setMsg($('liMsg'), 'Signing in…', 'work');
  try {
    await api('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    state.me = await api('/api/auth/me');
    setMsg($('liMsg'), '', 'info');
    enterApp();
  } catch (error) {
    setMsg($('liMsg'), error.message, 'err');
  }
}

async function boot() {
  applyTheme(localStorage.getItem('hc_theme') || 'light');
  try {
    state.me = await api('/api/auth/me');
    state.devUnlocked = !!state.me.developerMode;
    enterApp();
  } catch {
    show($('loginScreen'));
    hide($('appScreen'));
  }
}

function setActionState(kind, { canStart = true, canStop = false, canResume = false }) {
  $(kind + 'StartBtn').disabled = !canStart;
  $(kind + 'StopBtn').disabled = !canStop;
  $(kind + 'ResumeBtn').disabled = !canResume;
  $(kind + 'ResumeBtn').classList.toggle('hidden', !canResume);
}

function ensureAccountsReady(kind) {
  const ready = Number(state.config?.accountsReady || 0);
  if (ready > 0) return true;
  const msg = 'The workspace is temporarily unavailable. Please contact support or your administrator.';
  setMsg($(kind + 'Msg'), msg, 'err');
  return false;
}

async function loadConfig() {
  try {
    const config = await api('/api/config');
    state.config = config;
    state.devUnlocked = !!config.developerUnlocked || state.devUnlocked;
    applyDevModeVisibility();

    $('buildTag').textContent = config.build || '';
    $('setDelay').value = config.scrapeDelayMs;
    $('setSettle').value = config.settleMs;
    $('setFast').checked = !!config.fastMode;
    $('setProxy').checked = !!config.enableProxy;
    $('setDump').checked = !!config.debugDump;
    window.__proxyHasCreds = !!config.proxyHasCreds;

    const active = Number(config.accountsReady || 0);
    const reelLimit = Number(config.reelBatchLimit || 0);
    const profileLimit = Number(config.profileBatchLimit || 0);
    if (!active) {
      setWorkspaceStatus('Workspace temporarily unavailable', 'Analysis is not available right now. Please contact support or your administrator.');
    } else {
      setWorkspaceStatus('Workspace is ready', `Current run limits: up to ${fmtNum(reelLimit)} reels or ${fmtNum(profileLimit)} profiles per cycle.`);
    }

    setActionState('reel', { canStart: active > 0, canStop: false, canResume: false });
    setActionState('profile', { canStart: active > 0, canStop: false, canResume: false });

    $('ownReelJobs').textContent = fmtNum(config.usageStats?.reelJobs || 0);
    $('ownProfileJobs').textContent = fmtNum(config.usageStats?.profileJobs || 0);
    $('ownReelItems').textContent = fmtNum(config.usageStats?.reelItemsCompleted || 0);
    $('ownProfileItems').textContent = fmtNum(config.usageStats?.profileItemsCompleted || 0);

    if (state.devUnlocked) {
      show($('devPanel'));
      loadAccounts();
      loadDashboard();
      if (config.debugDump) {
        show($('devTabBtnDebug'));
        loadDumps();
      } else {
        hide($('devTabBtnDebug'));
        if (state.currentDevTab === 'debug') switchDevTab('accounts');
      }
    }
  } catch (error) {
    setWorkspaceStatus('Could not load workspace', error.message || 'Please refresh and try again.');
  }
}

async function saveSettings() {
  const payload = {
    scrapeDelayMs: Number($('setDelay').value),
    settleMs: Number($('setSettle').value),
    fastMode: $('setFast').checked,
    enableProxy: $('setProxy').checked,
    debugDump: $('setDump').checked,
  };
  if (payload.enableProxy && !window.__proxyHasCreds) {
    return setMsg($('setMsg'), 'Proxy credentials are missing in .env.', 'err');
  }
  setMsg($('setMsg'), 'Saving settings…', 'work');
  try {
    await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    setMsg($('setMsg'), 'Settings saved.', 'ok');
    toast('Settings saved');
    loadConfig();
  } catch (error) {
    setMsg($('setMsg'), error.message, 'err');
  }
}

async function loadAccounts() {
  try {
    const { accounts } = await api('/api/accounts');
    if (!accounts.length) {
      $('accountList').innerHTML = '<div class="empty"><h4>No accounts yet</h4><div>Add an Instagram account to start running jobs.</div></div>';
      return;
    }
    $('accountList').innerHTML = accounts.map((a) => {
      const statusLabel = a.healthStatus === 'cooldown'
        ? `🟠 Cooling down${a.cooldownRemainingSec ? ` · ${Math.ceil(a.cooldownRemainingSec / 60)}m left` : ''}`
        : a.valid
          ? '🟢 Active'
          : '🔴 Attention';
      return `
      <div class="list-card" style="margin-bottom:8px;">
        <div style="display:flex; justify-content:space-between; gap:10px; align-items:flex-start;">
          <div>
            <div style="font-weight:800; font-size:13px;">${statusLabel} · ${a.label}</div>
            <div class="muted" style="font-size:11px; margin-top:4px; line-height:1.5;">${a.cookieCount} cookies · failures ${a.failureCount || 0}${a.lastFailureReason ? `<br/>${a.lastFailureReason}` : ''}</div>
          </div>
          <button class="btn btn-ghost" data-del-acct="${a.label}" style="padding:8px 12px;">Remove</button>
        </div>
      </div>`;
    }).join('');
    document.querySelectorAll('[data-del-acct]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`Remove ${btn.dataset.delAcct}?`)) return;
        await api('/api/accounts/' + encodeURIComponent(btn.dataset.delAcct), { method: 'DELETE' });
        loadAccounts();
        loadConfig();
      });
    });
  } catch (error) {
    $('accountList').textContent = error.message;
  }
}

async function browserLogin() {
  const label = ($('loginLabel').value || '').trim();
  if (!label) return setMsg($('acctMsg'), 'Enter an account label.', 'err');
  setMsg($('acctMsg'), 'Opening login window…', 'work');
  $('loginBtn').disabled = true;
  try {
    const data = await api('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    });
    setMsg($('acctMsg'), `Saved ${data.label}.`, 'ok');
    $('loginLabel').value = '';
    loadAccounts();
    loadConfig();
  } catch (error) {
    setMsg($('acctMsg'), error.message, 'err');
  } finally {
    $('loginBtn').disabled = false;
  }
}

async function saveCookies() {
  const label = ($('cookieLabel').value || '').trim();
  const cookies = ($('cookieText').value || '').trim();
  if (!label) return setMsg($('acctMsg'), 'Enter an account label.', 'err');
  if (!cookies) return setMsg($('acctMsg'), 'Paste cookie data first.', 'err');
  setMsg($('acctMsg'), 'Saving cookies…', 'work');
  try {
    const data = await api('/api/cookies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, cookies }),
    });
    setMsg($('acctMsg'), `Saved ${data.label}.`, 'ok');
    $('cookieLabel').value = '';
    $('cookieText').value = '';
    loadAccounts();
    loadConfig();
  } catch (error) {
    setMsg($('acctMsg'), error.message, 'err');
  }
}

/* ---------------- Link parsing + placeholder rows ---------------- */

function parseLinks(text) {
  return (text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function truncateMiddle(str, max = 34) {
  if (!str || str.length <= max) return str || '';
  const keep = Math.floor((max - 3) / 2);
  return `${str.slice(0, keep)}…${str.slice(str.length - keep)}`;
}

// Build a full-length array of rows for display: real rows first (already
// completed by the server), then placeholders for whatever is still queued
// or in-flight, using the URLs the person typed in (when available) so they
// can see exactly which link is being worked on right now.
function buildDisplayRows(kind, job) {
  const rows = job.rows || [];
  const total = Number(job.total || rows.length || state[kind].total || 0);
  const queued = state[kind].queuedUrls || [];
  // Only show the processing spinner when the job is actively running.
  // Stop the spinner immediately when status is stopping/paused/done/error.
  const isActive = job.status === 'running';
  const out = rows.slice();
  for (let i = rows.length; i < total; i++) {
    out.push({
      isPlaceholder: true,
      current: isActive && i === rows.length,
      url: queued[i] || null,
      index: i,
    });
  }
  return out;
}

function placeholderCells(row, colCount) {
  const isCurrent = row.current;
  const label = row.url
    ? `<div class="row-url-cell">${isCurrent ? '<span class="spinner spinner-sm"></span>' : ''}<span class="row-url-text" title="${(row.url || '').replace(/"/g, '&quot;')}">${truncateMiddle(row.url)}</span></div>`
    : `<div class="row-url-cell">${isCurrent ? '<span class="spinner spinner-sm"></span>' : ''}<span class="muted">Row ${row.index + 1}</span></div>`;
  const badge = isCurrent
    ? '<span class="pill pill-processing"><span class="spinner spinner-sm"></span>processing</span>'
    : '<span class="pill pill-queued">queued</span>';
  const filler = '<span class="muted">—</span>';
  const cells = [label, filler, filler, filler, filler, filler, filler, badge];
  return cells.slice(0, colCount - 1).concat(badge);
}

function renderReelRows(displayRows) {
  const hasAny = displayRows.length > 0;
  $('reelEmptyState').classList.toggle('hidden', hasAny);
  $('reelTableWrap').classList.toggle('hidden', !hasAny);
  $('reelResultsBody').innerHTML = displayRows.map((row) => {
    if (row.isPlaceholder) {
      const devCell = `<td class="dev-only ${state.devUnlocked ? '' : 'hidden'}" data-label="Account"><span class="muted">—</span></td>`;
      const label = row.url
        ? `<div class="row-url-cell">${row.current ? '<span class="spinner spinner-sm"></span>' : ''}<span class="row-url-text" title="${row.url.replace(/"/g, '&quot;')}">${truncateMiddle(row.url)}</span></div>`
        : `<div class="row-url-cell">${row.current ? '<span class="spinner spinner-sm"></span>' : ''}<span class="muted">Row ${row.index + 1}</span></div>`;
      const badge = row.current
        ? '<span class="pill pill-processing"><span class="spinner spinner-sm"></span>processing</span>'
        : '<span class="pill pill-queued">queued</span>';
      return `<tr class="row-placeholder ${row.current ? 'row-current' : ''}">
        <td data-label="Username">${label}</td>
        <td class="muted" data-label="Followers">—</td>
        <td class="muted" data-label="Likes">—</td>
        <td class="muted" data-label="Views">—</td>
        <td class="muted" data-label="Shares">—</td>
        <td class="muted" data-label="Comments">—</td>
        <td class="muted" data-label="Reel">—</td>
        <td data-label="Status">${badge}</td>
        ${devCell}
      </tr>`;
    }
    const badge = row.status === 'ok'
      ? '<span class="pill pill-ok">ok</span>'
      : row.status === 'invalid url'
        ? '<span class="pill pill-warn">invalid url</span>'
        : '<span class="pill pill-err">error</span>';
    const reel = row.url && row.url !== 'invalid url'
      ? `<a href="${row.url}" target="_blank" rel="noopener" style="color:var(--brand)">${row.shortcode || 'Open'}</a>`
      : '<span class="muted">invalid url</span>';
    // Account labels are only ever placed in the DOM when developer mode is
    // actually unlocked — never rendered-then-hidden, since hidden markup is
    // still readable via view-source or devtools.
    const devCell = state.devUnlocked ? `<td class="dev-only" data-label="Account">${row.account || ''}</td>` : '<td class="dev-only hidden" data-label="Account"></td>';
    return `<tr>
      <td data-label="Username">${row.username ? '@' + row.username : '<span class="muted">—</span>'}</td>
      <td data-label="Followers">${fmtNum(row.followers)}</td>
      <td data-label="Likes">${fmtNum(row.likes)}</td>
      <td data-label="Views">${fmtNum(row.views)}</td>
      <td data-label="Shares">${fmtNum(row.shares)}</td>
      <td data-label="Comments">${fmtNum(row.comments)}</td>
      <td data-label="Reel">${reel}</td>
      <td data-label="Status" title="${(row.error || '').replace(/"/g, '&quot;')}">${badge}</td>
      ${devCell}
    </tr>`;
  }).join('');
}

function openPostsModal(row) {
  $('postsModalTitle').textContent = row.username ? `Posts for @${row.username}` : 'Post Breakdown';
  $('postsModalSub').textContent = `${row.postsAnalyzed || 0} posts analyzed · Followers ${fmtNum(row.followers)}`;
  $('postsModalBody').innerHTML = (row.posts || []).map((post) => `
    <tr>
      <td data-label="Post">${post.url ? `<a href="${post.url}" target="_blank" rel="noopener" style="color:var(--brand)">${post.shortcode || 'Open'}</a>` : '—'}</td>
      <td data-label="Type">${post.type || 'post'}</td>
      <td data-label="Likes">${fmtNum(post.likes)}</td>
      <td data-label="Views">${fmtNum(post.views)}</td>
      <td data-label="Comments">${fmtNum(post.comments)}</td>
      <td data-label="ER %">${fmtPct(post.engagementRate)}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="muted">No post breakdown available.</td></tr>';
  show($('postsModal'));
}

function renderProfileRows(displayRows) {
  const hasAny = displayRows.length > 0;
  $('profileEmptyState').classList.toggle('hidden', hasAny);
  $('profileTableWrap').classList.toggle('hidden', !hasAny);
  $('profileResultsBody').innerHTML = displayRows.map((row, index) => {
    if (row.isPlaceholder) {
      const devCell = `<td class="dev-only ${state.devUnlocked ? '' : 'hidden'}" data-label="Account"><span class="muted">—</span></td>`;
      const label = row.url
        ? `<div class="row-url-cell">${row.current ? '<span class="spinner spinner-sm"></span>' : ''}<span class="row-url-text" title="${row.url.replace(/"/g, '&quot;')}">${truncateMiddle(row.url)}</span></div>`
        : `<div class="row-url-cell">${row.current ? '<span class="spinner spinner-sm"></span>' : ''}<span class="muted">Row ${row.index + 1}</span></div>`;
      const badge = row.current
        ? '<span class="pill pill-processing"><span class="spinner spinner-sm"></span>processing</span>'
        : '<span class="pill pill-queued">queued</span>';
      return `<tr class="row-placeholder ${row.current ? 'row-current' : ''}">
        <td data-label="Username">${label}</td>
        <td class="muted" data-label="Followers">—</td>
        <td class="muted" data-label="Total Likes">—</td>
        <td class="muted" data-label="Total Views">—</td>
        <td class="muted" data-label="Total Comments">—</td>
        <td class="muted" data-label="ER %">—</td>
        <td class="muted" data-label="Weighted ER %">—</td>
        <td class="muted" data-label="Posts">—</td>
        <td class="muted" data-label="Breakdown">—</td>
        <td data-label="Status">${badge}</td>
        ${devCell}
      </tr>`;
    }
    const badge = row.status === 'ok'
      ? '<span class="pill pill-ok">ok</span>'
      : row.status === 'invalid url'
        ? '<span class="pill pill-warn">invalid url</span>'
        : '<span class="pill pill-err">error</span>';
    const breakdown = row.posts && row.posts.length
      ? `<button class="btn btn-ghost" data-view-posts="${index}" style="padding:8px 12px;">View Posts</button>`
      : '<span class="muted">—</span>';
    // Same rule as reel rows: no account text in the DOM at all unless
    // developer mode is genuinely unlocked.
    const devCell = state.devUnlocked ? `<td class="dev-only" data-label="Account">${row.account || ''}</td>` : '<td class="dev-only hidden" data-label="Account"></td>';
    return `<tr>
      <td data-label="Username">${row.username ? '@' + row.username : '<span class="muted">—</span>'}</td>
      <td data-label="Followers">${fmtNum(row.followers)}</td>
      <td data-label="Total Likes">${fmtNum(row.totalLikes)}</td>
      <td data-label="Total Views">${fmtNum(row.totalViews)}</td>
      <td data-label="Total Comments">${fmtNum(row.totalComments)}</td>
      <td data-label="ER %">${fmtPct(row.engagementRate)}</td>
      <td data-label="Weighted ER %">${fmtPct(row.weightedEngagement)}</td>
      <td data-label="Posts">${fmtNum(row.postsAnalyzed)}</td>
      <td data-label="Breakdown">${breakdown}</td>
      <td data-label="Status" title="${(row.error || '').replace(/"/g, '&quot;')}">${badge}</td>
      ${devCell}
    </tr>`;
  }).join('');
  document.querySelectorAll('[data-view-posts]').forEach((btn) => {
    const row = displayRows[Number(btn.dataset.viewPosts)];
    if (row && !row.isPlaceholder) btn.addEventListener('click', () => openPostsModal(row));
  });
}

function updateResultsState(kind, displayRows) {
  if (kind === 'reel') renderReelRows(displayRows);
  else renderProfileRows(displayRows);
}

function updateJobUI(kind, job) {
  const rows = job.rows || [];
  state[kind].total = job.total || state[kind].total;
  const okCount = rows.filter((row) => row.status === 'ok').length;
  $(kind + 'Total').textContent = fmtNum(job.total || 0);
  $(kind + 'Done').textContent = fmtNum(job.done || 0);
  $(kind + 'Ok').textContent = fmtNum(okCount);
  $(kind + 'Time').textContent = fmtElapsed(job.elapsedSec || 0);
  $(kind + 'ProgressBar').style.width = `${job.total ? Math.round((job.done / job.total) * 100) : 0}%`;
  $(kind + 'ProgressCount').textContent = `${job.done || 0} / ${job.total || 0}`;

  let text = 'Running…';
  if (job.status === 'done') text = 'Completed';
  else if (job.status === 'paused') text = `Paused · ${job.remaining || 0} left`;
  else if (job.status === 'stopping') text = 'Stopping…';
  else if (job.status === 'error') text = 'Stopped with an error';
  $(kind + 'ProgressText').textContent = text;

  updateResultsState(kind, buildDisplayRows(kind, job));

  const canResume = !!job.canResume;
  const isRunning = job.status === 'running' || job.status === 'stopping';
  setActionState(kind, {
    canStart: !isRunning,
    canStop: isRunning,
    canResume,
  });

  const dlReady = rows.length > 0;
  $(kind + 'DlXlsx').disabled = !dlReady;
  $(kind + 'DlCsv').disabled = !dlReady;
  // Hide file remove button while job is active.
  if (isRunning) hide($(kind + 'FileRemove'));
  // Show Reset button when there are results and job is not running.
  if (dlReady && !isRunning) show($(kind + 'ResetBtn'));
}

async function pollJob(kind) {
  const bag = state[kind];
  if (!bag.jobId) return;
  try {
    const job = await api('/api/job/' + bag.jobId);
    updateJobUI(kind, job);

    if (job.status === 'done') {
      clearInterval(bag.poll); bag.poll = null;
      localStorage.removeItem('hc_active_job');
      setMsg($(kind + 'Msg'), 'Report is ready to download.', 'ok');
      loadConfig();
    } else if (job.status === 'paused') {
      clearInterval(bag.poll); bag.poll = null;
      localStorage.removeItem('hc_active_job');
      setMsg($(kind + 'Msg'), 'Job paused. You can resume whenever you are ready.', 'ok');
    } else if (job.status === 'error') {
      clearInterval(bag.poll); bag.poll = null;
      localStorage.removeItem('hc_active_job');
      setMsg($(kind + 'Msg'), job.error || 'The job failed.', 'err');
      loadConfig();
    }
  } catch (error) {
    clearInterval(bag.poll); bag.poll = null;
    setMsg($(kind + 'Msg'), error.message, 'err');
  }
}

function startPolling(kind) {
  const bag = state[kind];
  if (bag.poll) clearInterval(bag.poll);
  bag.poll = setInterval(() => pollJob(kind), 1200);
  pollJob(kind);
}

async function startJob(kind) {
  if (!ensureAccountsReady(kind)) return;
  const isProfile = kind === 'profile';
  const linksRaw = ($(kind + 'LinksInput').value || '').trim();
  const file = $(kind + 'FileInput').files?.[0] || null;
  if (!linksRaw && !file) return setMsg($(kind + 'Msg'), isProfile ? 'Add profile links or upload a file first.' : 'Add reel links or upload a file first.', 'err');

  // Capture what was typed so we can show which link is being worked on
  // before the server has reported anything back.
  const queuedUrls = linksRaw ? parseLinks(linksRaw) : [];
  state[kind].queuedUrls = queuedUrls;
  state[kind].total = queuedUrls.length;
  state[kind].rows = [];

  const fd = new FormData();
  if (linksRaw) fd.append('links', linksRaw);
  if (file) fd.append('file', file);
  if (isProfile) fd.append('postCount', $('profilePostCount').value || '10');

  show($(kind + 'ResultsCard'));
  // Optimistic placeholder render so the queue is visible the instant Start is clicked.
  updateResultsState(kind, buildDisplayRows(kind, { total: queuedUrls.length, rows: [] }));
  $(kind + 'Total').textContent = fmtNum(queuedUrls.length);
  $(kind + 'Done').textContent = '0';
  $(kind + 'Ok').textContent = '0';
  $(kind + 'ProgressCount').textContent = `0 / ${queuedUrls.length}`;
  $(kind + 'ProgressBar').style.width = '0%';
  $(kind + 'ProgressText').textContent = 'Starting…';
  setMsg($(kind + 'Msg'), 'Starting analysis…', 'work');
  setActionState(kind, { canStart: false, canStop: false, canResume: false });

  try {
    const url = isProfile ? '/api/profiles/analyze' : '/api/reels/scrape';
    const data = await api(url, { method: 'POST', body: fd });
    state[kind].jobId = data.jobId;
    const fileInfo = file ? { name: file.name, size: file.size } : null;
    localStorage.setItem('hc_active_job', JSON.stringify({ id: data.jobId, kind, file: fileInfo }));
    // Hide the file remove button once a job starts.
    hide($(kind + 'FileRemove'));
    setActionState(kind, { canStart: false, canStop: true, canResume: false });
    setMsg($(kind + 'Msg'), `${isProfile ? 'Profile' : 'Reel'} analysis started. Progress will update here.`, 'work');
    startPolling(kind);
  } catch (error) {
    setActionState(kind, { canStart: true, canStop: false, canResume: false });
    setMsg($(kind + 'Msg'), error.message, 'err');
  }
}

function resetJob(kind) {
  const bag = state[kind];
  // Stop polling if active.
  if (bag.poll) { clearInterval(bag.poll); bag.poll = null; }
  // Tell the server to stop the job if it's running.
  if (bag.jobId) api(`/api/job/${bag.jobId}/stop`, { method: 'POST' }).catch(() => { });
  // Clear all state.
  bag.jobId = null;
  bag.rows = [];
  bag.queuedUrls = [];
  bag.total = 0;
  localStorage.removeItem('hc_active_job');
  // Clear the dropzone — show empty state, restore remove button.
  $(kind + 'FileInput').value = '';
  hide($(kind + 'DropzoneFile'));
  show($(kind + 'DropzoneEmpty'));
  $(kind + 'Dropzone').classList.remove('has-file');
  $(kind + 'FileName').textContent = '';
  $(kind + 'FileSize').textContent = '';
  // Clear the UI.
  hide($(kind + 'ResultsCard'));
  $(kind + 'Total').textContent = '0';
  $(kind + 'Done').textContent = '0';
  $(kind + 'Ok').textContent = '0';
  $(kind + 'Time').textContent = '0s';
  $(kind + 'ProgressCount').textContent = '0 / 0';
  $(kind + 'ProgressBar').style.width = '0%';
  $(kind + 'ProgressText').textContent = '';
  $(kind + 'Msg').textContent = '';
  // Clear the textarea.
  $(kind + 'LinksInput').value = '';
  // Reset buttons.
  hide($(kind + 'ResetBtn'));
  show($(kind + 'FileRemove'));
  setActionState(kind, { canStart: true, canStop: false, canResume: false });
}

async function stopJob(kind) {
  const bag = state[kind];
  if (!bag.jobId) return;
  try {
    await api(`/api/job/${bag.jobId}/stop`, { method: 'POST' });
    setMsg($(kind + 'Msg'), 'Stopping… you can resume later if needed.', 'work');
    // Immediately kill the spinner in the table — don't wait for the next poll.
    bag.status = 'stopping';
    pollJob(kind);
  } catch (error) {
    setMsg($(kind + 'Msg'), error.message, 'err');
  }
}

async function resumeJob(kind) {
  const bag = state[kind];
  if (!bag.jobId) return;
  try {
    await api(`/api/job/${bag.jobId}/resume`, { method: 'POST' });
    setMsg($(kind + 'Msg'), 'Resuming the job…', 'work');
    setActionState(kind, { canStart: false, canStop: true, canResume: false });
    startPolling(kind);
  } catch (error) {
    setMsg($(kind + 'Msg'), error.message, 'err');
  }
}

async function loadDumps() {
  try {
    const data = await api('/api/debug/dumps');
    if (!data.dumps?.length) {
      $('dumpList').innerHTML = '<div class="empty"><h4>No debug files yet</h4><div>Enable debug dumps and run a job to create them.</div></div>';
      return;
    }
    $('dumpList').innerHTML = data.dumps.map((d) => `
      <div class="list-card" style="margin-bottom:8px; display:flex; justify-content:space-between; gap:10px; align-items:center;">
        <div>
          <div style="font-weight:700; font-size:12px;">${d.name}</div>
          <div class="muted" style="font-size:11px;">${(d.size / 1024).toFixed(1)} KB</div>
        </div>
        <a href="/api/debug/dumps/${encodeURIComponent(d.name)}" class="btn btn-ghost" style="text-decoration:none; padding:8px 12px;">Download</a>
      </div>`).join('');
  } catch (error) {
    $('dumpList').textContent = error.message;
  }
}

function renderTextList(el, rows, mapper, emptyTitle, emptyText) {
  if (!rows?.length) {
    el.innerHTML = `<div class="empty"><h4>${emptyTitle}</h4><div>${emptyText}</div></div>`;
    return;
  }
  el.innerHTML = rows.map(mapper).join('');
}

function renderUserList(users) {
  if (!users.length) {
    $('userList').innerHTML = '<div class="empty"><h4>No users</h4><div>Add another user if someone else needs access.</div></div>';
    return;
  }
  $('userList').innerHTML = users.map((user) => `
    <div class="list-card" style="margin-bottom:8px;">
      <div style="display:flex; justify-content:space-between; gap:10px; align-items:flex-start;">
        <div>
          <div style="font-weight:800; font-size:13px;">${user.email}</div>
          <div class="muted" style="font-size:11px; margin-top:4px;">${user.role} · ${user.active ? 'active' : 'inactive'}</div>
        </div>
        <div class="inline">
          <button class="btn btn-ghost" data-pw-user="${user.id}" style="padding:8px 12px;">Password</button>
          <button class="btn btn-ghost" data-toggle-user="${user.id}" data-active="${user.active}" style="padding:8px 12px;">${user.active ? 'Disable' : 'Enable'}</button>
          ${user.source === 'env-seeded' ? '' : `<button class="btn btn-ghost" data-del-user="${user.id}" style="padding:8px 12px;">Delete</button>`}
        </div>
      </div>
    </div>`).join('');

  document.querySelectorAll('[data-pw-user]').forEach((btn) => btn.addEventListener('click', async () => {
    const password = prompt('Enter a new password:');
    if (!password) return;
    try {
      await api('/api/admin/users/' + btn.dataset.pwUser + '/password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
      });
      toast('Password updated');
      loadDashboard();
    } catch (error) { toast(error.message); }
  }));

  document.querySelectorAll('[data-toggle-user]').forEach((btn) => btn.addEventListener('click', async () => {
    try {
      await api('/api/admin/users/' + btn.dataset.toggleUser + '/active', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: btn.dataset.active !== 'true' }),
      });
      loadDashboard();
    } catch (error) { toast(error.message); }
  }));

  document.querySelectorAll('[data-del-user]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm('Delete this user?')) return;
    try {
      await api('/api/admin/users/' + btn.dataset.delUser, { method: 'DELETE' });
      loadDashboard();
    } catch (error) { toast(error.message); }
  }));
}

async function loadDashboard() {
  try {
    const data = await api('/api/admin/dashboard');
    $('ownReelJobs').textContent = fmtNum(data.usageStats?.reelJobs || 0);
    $('ownProfileJobs').textContent = fmtNum(data.usageStats?.profileJobs || 0);
    $('ownReelItems').textContent = fmtNum(data.usageStats?.reelItemsCompleted || 0);
    $('ownProfileItems').textContent = fmtNum(data.usageStats?.profileItemsCompleted || 0);

    renderUserList(data.users || []);
    renderTextList(
      $('activeUsers'),
      data.activeSessions,
      (row) => `<div class="list-card" style="margin-bottom:8px;"><div style="font-weight:700; font-size:12px;">${row.email}</div><div class="muted" style="font-size:11px; margin-top:4px; line-height:1.5;">${row.ip} · ${row.device}<br/>Last seen ${row.lastSeen}</div></div>`,
      'No active sessions',
      'Active users will show up here.'
    );
    renderTextList(
      $('loginHistory'),
      data.loginHistory,
      (row) => `<div class="list-card" style="margin-bottom:8px;"><div style="font-weight:700; font-size:12px;">${row.ok ? 'Success' : 'Failed'} · ${row.email || 'unknown'}</div><div class="muted" style="font-size:11px; margin-top:4px; line-height:1.5;">${row.ip} · ${row.device}<br/>${row.at}${row.reason ? `<br/>${row.reason}` : ''}</div></div>`,
      'No login history',
      'Login activity will appear here.'
    );
  } catch (error) {
    $('userList').textContent = error.message;
  }
}

async function addUser() {
  const email = ($('newUserEmail').value || '').trim();
  const password = ($('newUserPassword').value || '').trim();
  if (!email || !password) return setMsg($('userMsg'), 'Enter an email and password.', 'err');
  setMsg($('userMsg'), 'Adding user…', 'work');
  try {
    await api('/api/admin/users', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
    });
    $('newUserEmail').value = '';
    $('newUserPassword').value = '';
    setMsg($('userMsg'), 'User added.', 'ok');
    loadDashboard();
  } catch (error) {
    setMsg($('userMsg'), error.message, 'err');
  }
}

async function resetUsage() {
  if (!confirm('Reset usage totals?')) return;
  try {
    await api('/api/admin/usage/reset', { method: 'POST' });
    toast('Usage reset');
    loadConfig();
    loadDashboard();
  } catch (error) {
    toast(error.message);
  }
}

function handleLogoClick() {
  const now = Date.now();
  state.logoClicks = state.logoClicks.filter((t) => now - t < 2500);
  state.logoClicks.push(now);
  if (state.logoClicks.length >= 5) {
    state.logoClicks = [];
    if (state.devUnlocked) {
      $('devPanel').classList.toggle('hidden');
      return;
    }
    show($('devModal'));
    $('devPass').value = '';
    setMsg($('devMsg'), '', 'info');
    $('devPass').focus();
  }
}

async function unlockDeveloperMode() {
  const password = $('devPass').value || '';
  if (!password) return setMsg($('devMsg'), 'Enter the developer password.', 'err');
  setMsg($('devMsg'), 'Checking…', 'work');
  try {
    await api('/api/auth/debug', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
    });
    state.devUnlocked = true;
    applyDevModeVisibility();
    hide($('devModal'));
    show($('devPanel'));
    loadConfig();
    toast('Workspace controls unlocked');
  } catch (error) {
    setMsg($('devMsg'), error.message, 'err');
  }
}

/* ---------------- Dropzone (drag & drop file upload) ---------------- */
function setupDropzone(kind) {
  const zone = $(kind + 'Dropzone');
  const input = $(kind + 'FileInput');
  const emptyState = $(kind + 'DropzoneEmpty');
  const fileState = $(kind + 'DropzoneFile');
  const nameEl = $(kind + 'FileName');
  const sizeEl = $(kind + 'FileSize');
  const removeBtn = $(kind + 'FileRemove');
  if (!zone || !input) return;

  function renderFile() {
    const file = input.files?.[0];
    if (file) {
      nameEl.textContent = file.name;
      sizeEl.textContent = fmtBytes(file.size);
      hide(emptyState);
      show(fileState);
      zone.classList.add('has-file');
    } else {
      hide(fileState);
      show(emptyState);
      zone.classList.remove('has-file');
    }
  }

  zone.addEventListener('click', (e) => {
    if (e.target === removeBtn) return;
    if (!input.files?.length) input.click();
  });
  zone.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !input.files?.length) {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', renderFile);

  removeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    input.value = '';
    renderFile();
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      zone.classList.add('drag-over');
    });
  });
  ['dragleave', 'dragend'].forEach((evt) => {
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      zone.classList.remove('drag-over');
    });
  });
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    zone.classList.remove('drag-over');
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      input.files = e.dataTransfer.files;
      renderFile();
    }
  });

  renderFile();
}

function wireEvents() {
  $('liBtn').addEventListener('click', doLogin);
  $('liPass').addEventListener('keydown', (e) => e.key === 'Enter' && doLogin());
  $('liTheme').addEventListener('click', toggleTheme);
  $('themeBtn').addEventListener('click', toggleTheme);
  $('logoutBtn').addEventListener('click', () => logout());

  $('tabBtnReels').addEventListener('click', () => switchTab('reels'));
  $('tabBtnProfiles').addEventListener('click', () => switchTab('profiles'));

  $('reelStartBtn').addEventListener('click', () => startJob('reel'));
  $('profileStartBtn').addEventListener('click', () => startJob('profile'));
  $('reelStopBtn').addEventListener('click', () => stopJob('reel'));
  $('profileStopBtn').addEventListener('click', () => stopJob('profile'));
  $('reelResumeBtn').addEventListener('click', () => resumeJob('reel'));
  $('profileResumeBtn').addEventListener('click', () => resumeJob('profile'));
  $('reelResetBtn').addEventListener('click', () => resetJob('reel'));
  $('profileResetBtn').addEventListener('click', () => resetJob('profile'));

  $('reelDlXlsx').addEventListener('click', () => state.reel.jobId && (window.location = `/api/job/${state.reel.jobId}/download?format=xlsx`));
  $('reelDlCsv').addEventListener('click', () => state.reel.jobId && (window.location = `/api/job/${state.reel.jobId}/download?format=csv`));
  $('profileDlXlsx').addEventListener('click', () => state.profile.jobId && (window.location = `/api/job/${state.profile.jobId}/download?format=xlsx`));
  $('profileDlCsv').addEventListener('click', () => state.profile.jobId && (window.location = `/api/job/${state.profile.jobId}/download?format=csv`));

  $('brandLogo').addEventListener('click', handleLogoClick);
  $('devCancel').addEventListener('click', () => hide($('devModal')));
  $('devUnlock').addEventListener('click', unlockDeveloperMode);
  $('devPass').addEventListener('keydown', (e) => e.key === 'Enter' && unlockDeveloperMode());

  $('postsModalClose').addEventListener('click', () => hide($('postsModal')));
  $('postsModal').addEventListener('click', (e) => { if (e.target === $('postsModal')) hide($('postsModal')); });

  $('loginBtn').addEventListener('click', browserLogin);
  $('cookieBtn').addEventListener('click', saveCookies);
  $('saveSettings').addEventListener('click', saveSettings);
  $('refreshDumps').addEventListener('click', loadDumps);
  $('addUserBtn').addEventListener('click', addUser);
  $('resetUsageBtn').addEventListener('click', resetUsage);

  $('acctTabBrowser').addEventListener('click', () => {
    $('acctTabBrowser').classList.add('active');
    $('acctTabPaste').classList.remove('active');
    show($('acctPanelBrowser'));
    hide($('acctPanelPaste'));
  });
  $('acctTabPaste').addEventListener('click', () => {
    $('acctTabPaste').classList.add('active');
    $('acctTabBrowser').classList.remove('active');
    show($('acctPanelPaste'));
    hide($('acctPanelBrowser'));
  });

  DEV_TABS.forEach((tab) => {
    const btn = $('devTabBtn' + capitalize(tab));
    if (btn) btn.addEventListener('click', () => switchDevTab(tab));
  });

  setupDropzone('reel');
  setupDropzone('profile');
}

wireEvents();
boot();