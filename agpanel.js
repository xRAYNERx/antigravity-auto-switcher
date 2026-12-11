/* Antigravity account-switcher panel daemon.
 * - injects a small panel into the Antigravity window via CDP
 * - shows Gemini limits for every saved account
 * - switches accounts in place (credential swap + language-server sync), no app restart
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const { execFile, execFileSync, spawn } = require('child_process');

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const AG_DATA = path.join(APPDATA, 'Antigravity');
const SW_DATA = path.join(APPDATA, 'AntigravitySwitcher');
const ACCOUNTS_FILE = path.join(SW_DATA, 'accounts.json');
const CACHE_FILE = path.join(SW_DATA, 'panel_cache.json');
const IMAGE_QUOTA_FILE = path.join(SW_DATA, 'image_quota.json');
const LOG_FILE = path.join(SW_DATA, 'panel.log');
const LOCK_FILE = path.join(SW_DATA, 'panel.pid');
const UI_FILE = path.join(__dirname, 'ui.js');
const CRED_PS1 = path.join(__dirname, 'cred.ps1');
const PS_EXE = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const REPO = 'owl-builds/antigravity-auto-switcher';
const UPDATE_API = process.env.AG_UPDATE_API || 'https://api.github.com/repos/' + REPO + '/releases/latest';
const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;
const VERSION = (readJson(path.join(__dirname, 'version.json'), { version: '0.0.0' }).version) || '0.0.0';

const CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const CLIENT_SECRET = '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';
const QUOTA_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/aicode',
].join(' ');
const POLL_MS = 2500;
const SWITCH_TIMEOUT_MS = 95 * 1000;
const REFRESH_MS = 30 * 1000;
const AUTO_THRESHOLD_5H = 0.10;    // switch away when the 5h limit drops to 10%
const AUTO_THRESHOLD_WEEK = 0.01;  // switch away when the weekly limit drops to 1% (regardless of 5h)
const AUTO_CANDIDATE_MIN = 0.15;   // candidate must have at least 15% on both windows
const AUTO_COOLDOWN_MS = 120 * 1000;
const AUTO_DRY_RUN = false;        // set true to only log the chosen target

const state = {
  active: '',
  switching: null,
  error: '',
  warn: '',
  autoSwitching: '',
  accounts: [],
  update: null,
  updateBusy: false,
  updateProgress: 0,
  updateError: '',
  imageQuota: null,
  switchedAt: 0,
  oauthPending: false,
  pendingSwitch: null,
  promptBusy: false,
};

let cdp = null;
let cdpUrl = null;
let injecting = false;
let busy = false;
let refreshing = false;
let lastSwitchAt = 0;
let quotaCache = null;
let oauthServer = null;
let oauthTimer = null;
let autoSwitchDismissedFor = '';
let imageQuotas = {};   // email -> { model, reset, at, dismissedAt }
let legacyQuota = null; // old single-account image_quota.json, bound to the active account later

// ---------------------------------------------------------------------------
// logging
// ---------------------------------------------------------------------------
function rotateLog() {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size > 512 * 1024) {
      const buf = fs.readFileSync(LOG_FILE);
      fs.writeFileSync(LOG_FILE, buf.slice(-128 * 1024));
    }
  } catch (e) { /* ignore */ }
}

function log(...args) {
  const line = new Date().toISOString() + ' ' + args.map(String).join(' ');
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// storage helpers
// ---------------------------------------------------------------------------
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

function loadCache() {
  if (!quotaCache) {
    quotaCache = readJson(CACHE_FILE, { accounts: {} });
    if (!quotaCache.accounts) quotaCache.accounts = {};
  }
  return quotaCache;
}

function loadImageQuotas() {
  const raw = readJson(IMAGE_QUOTA_FILE, null);
  const out = {};
  if (raw && raw.accounts && typeof raw.accounts === 'object') {
    for (const email of Object.keys(raw.accounts)) {
      const q = raw.accounts[email];
      if (q && q.reset) out[email] = q;
    }
  } else if (raw && raw.reset) {
    legacyQuota = raw; // account unknown: bind to the active one on first use
  }
  return out;
}

function saveImageQuotas() {
  try {
    const accounts = {};
    for (const email of Object.keys(imageQuotas)) accounts[email] = imageQuotas[email];
    if (Object.keys(accounts).length) writeJson(IMAGE_QUOTA_FILE, { accounts: accounts });
    else if (fs.existsSync(IMAGE_QUOTA_FILE)) fs.unlinkSync(IMAGE_QUOTA_FILE);
  } catch (e) { /* ignore */ }
}

/** Drop entries whose window ended long ago, so an old one never nags on start. */
function pruneImageQuotas() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  let changed = false;
  for (const email of Object.keys(imageQuotas)) {
    if (Date.parse(imageQuotas[email].reset) < cutoff) {
      delete imageQuotas[email];
      changed = true;
    }
  }
  if (changed) saveImageQuotas();
}

/** Quota entry for the account Antigravity is currently signed into. */
function activeQuota() {
  const email = state.active;
  if (!email) return null;
  if (!imageQuotas[email] && legacyQuota) {
    imageQuotas[email] = legacyQuota;
    legacyQuota = null;
    saveImageQuotas();
  }
  const q = imageQuotas[email];
  if (!q || !q.reset || q.dismissedAt) return null;
  return { model: q.model || '', reset: q.reset };
}

function saveCache(c) {
  writeJson(CACHE_FILE, c);
}

function loadAccounts() {
  const data = readJson(ACCOUNTS_FILE, { accounts: {} });
  const out = [];
  for (const email of Object.keys(data.accounts || {})) {
    const a = data.accounts[email];
    const tok = (a.cred_blob && a.cred_blob.token) || {};
    if (!tok.refresh_token) continue;
    out.push({
      email,
      label: a.label || email,
      refresh_token: tok.refresh_token,
      access_token: tok.access_token || '',
      expiry: tok.expiry || '',
      auth_method: (a.cred_blob && a.cred_blob.auth_method) || 'consumer',
    });
  }
  return { data, list: out };
}

function saveAccountTokens(email, access_token, expiryMs) {
  const data = readJson(ACCOUNTS_FILE, { accounts: {} });
  const a = data.accounts && data.accounts[email];
  if (!a) return;
  a.cred_blob = a.cred_blob || {};
  a.cred_blob.token = a.cred_blob.token || {};
  a.cred_blob.token.access_token = access_token;
  a.cred_blob.token.expiry = new Date(expiryMs).toISOString().replace('.000Z', 'Z');
  a.cred_blob.token.token_type = 'Bearer';
  a.cred_blob.id_token_email = email;
  writeJson(ACCOUNTS_FILE, data);
}

/** Remember the token that is currently live in the credential store (it may be rotated). */
function saveLiveToken(cred) {
  if (!cred || !cred.id_token_email || !cred.token) return;
  const data = readJson(ACCOUNTS_FILE, { accounts: {} });
  const a = data.accounts && data.accounts[cred.id_token_email];
  if (!a) return;
  a.cred_blob = a.cred_blob || {};
  a.cred_blob.token = Object.assign({}, a.cred_blob.token, cred.token);
  a.cred_blob.id_token_email = cred.id_token_email;
  writeJson(ACCOUNTS_FILE, data);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

// Antigravity 2.36 routes its own Google traffic through a local DNS shim
// (`ag_dns` on 127.65.71.x), which makes plain DNS lookups for Google hosts
// point at a socket only the app itself can talk to. Resolve those names over
// DNS-over-HTTPS and connect to the real address instead.
const dnsCache = new Map();

function isLocalHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function needsDoh(host) {
  return /(^|\.)googleapis\.com$/i.test(host) || /(^|\.)google\.com$/i.test(host);
}

async function dohLookup(host) {
  const hit = dnsCache.get(host);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.ip;
  try {
    const url = 'https://dns.google/resolve?name=' + encodeURIComponent(host) + '&type=A';
    const res = await requestJson(url, { doh: false, timeout: 5000 });
    const answers = (res.json && res.json.Answer) || [];
    const a = answers.find((x) => x.type === 1 && x.data);
    if (a) {
      dnsCache.set(host, { ip: a.data, at: Date.now() });
      return a.data;
    }
  } catch (e) { /* fall back to the system resolver */ }
  return '';
}

async function requestJson(url, opts = {}) {
  const u = new URL(url);
  let lookup = opts.lookup;
  if (!lookup && opts.doh !== false && u.protocol === 'https:' && !isLocalHost(u.hostname) && needsDoh(u.hostname)) {
    const ip = await dohLookup(u.hostname);
    if (ip) {
      lookup = function (hostname, o, cb) {
        if (o && o.all) return cb(null, [{ address: ip, family: 4 }]);
        return cb(null, ip, 4);
      };
    }
  }
  return new Promise((resolve, reject) => {
    const body = opts.body != null ? Buffer.from(opts.body) : null;
    const mod = u.protocol === 'http:' ? http : https;
    const reqOpts = {
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers: Object.assign(
        { 'Content-Type': 'application/json' },
        opts.headers || {},
        body ? { 'Content-Length': body.length } : {}
      ),
      rejectUnauthorized: opts.insecure ? false : true,
      timeout: opts.timeout || 12000,
    };
    if (lookup) reqOpts.lookup = lookup;
    const req = mod.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* not json */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// antigravity language server
// ---------------------------------------------------------------------------
function devtoolsPort() {
  try {
    const txt = fs.readFileSync(path.join(AG_DATA, 'DevToolsActivePort'), 'utf8');
    return parseInt(txt.split(/\r?\n/)[0], 10) || 0;
  } catch (e) {
    return 0;
  }
}

async function findPage() {
  const port = devtoolsPort();
  if (!port) return null;
  try {
    const res = await requestJson('http://127.0.0.1:' + port + '/json/list', { timeout: 3000 });
    const list = Array.isArray(res.json) ? res.json : [];
    return list.find((t) => t.type === 'page' && String(t.url).startsWith('https://127.0.0.1')) || null;
  } catch (e) {
    return null;
  }
}

let lsOrigin = '';
let lsCsrf = '';

/** AG 2.36 keeps the CSRF token in the page's localStorage, not in __APP_CONFIG__. */
async function lsSessionToken() {
  try {
    const v = await evaluate("(function(){try{return localStorage.getItem('agy_session_csrf_token')||''}catch(e){return ''}})()");
    return typeof v === 'string' ? v : '';
  } catch (e) {
    return '';
  }
}

async function lsEnsureAuth() {
  if (!lsOrigin) {
    const page = await findPage();
    if (!page) return false;
    lsOrigin = new URL(page.url).origin;
  }
  if (!lsCsrf) {
    lsCsrf = await lsSessionToken();
    if (!lsCsrf) {
      try {
        const res = await requestJson(lsOrigin + '/', { insecure: true, timeout: 4000 });
        const m = /"csrfToken":"([^"]+)"/.exec(res.text || '');
        if (m) lsCsrf = m[1];
      } catch (e) { /* ignore */ }
    }
  }
  return !!(lsOrigin && lsCsrf);
}

async function lsRpc(method, body, timeout) {
  if (!(await lsEnsureAuth())) throw new Error('LS is not running');
  const call = () => requestJson(
    lsOrigin + '/exa.language_server_pb.LanguageServerService/' + method,
    {
      method: 'POST',
      insecure: true,
      timeout: timeout || 12000,
      headers: { 'x-codeium-csrf-token': lsCsrf, 'x-host-client': 'antigravity' },
      body: JSON.stringify(body || {}),
    }
  );
  let res = await call();
  if (res.status === 403 || res.status === 401) {
    // token rotated (page reload / new session): re-read and retry once
    lsCsrf = '';
    if (!(await lsEnsureAuth())) throw new Error('LS auth rejected');
    res = await call();
  }
  if (res.status === 403 || res.status === 401) {
    lsCsrf = '';
    throw new Error('LS auth rejected');
  }
  if (res.status !== 200) throw new Error('LS ' + method + ' HTTP ' + res.status);
  return res.json || {};
}

async function lsEmail() {
  try {
    const r = await lsRpc('GetUserStatus', {});
    return (r.userStatus && r.userStatus.email) || '';
  } catch (e) {
    return '';
  }
}

function parseQuota(obj) {
  const groups = (obj && (obj.groups || (obj.response && obj.response.groups))) || [];
  const out = { fiveh: null, weekly: null, hasGemini: false, claude: null };
  for (const g of groups) {
    const isGeminiGroup = /gemini/i.test(String(g && g.displayName || ''));
    let fiveh = null;
    let weekly = null;
    for (const b of g.buckets || []) {
      const win = String(b.window || '').toLowerCase();
      const bid = String(b.bucketId || '').toLowerCase();
      const is5h = win === '5h' || /(?:^|-)5h$/.test(bid);
      const isWeekly = win === 'weekly' || /(?:^|-)weekly$/.test(bid);
      if (!is5h && !isWeekly) continue;
      const q = {
        pct: typeof b.remainingFraction === 'number' ? b.remainingFraction : null,
        reset: b.resetTime || '',
      };
      if (is5h && !fiveh) fiveh = q;
      else if (isWeekly && !weekly) weekly = q;
    }
    if (isGeminiGroup) {
      if (fiveh && !out.fiveh) out.fiveh = fiveh;
      if (weekly && !out.weekly) out.weekly = weekly;
      if (fiveh || weekly) out.hasGemini = true;
    } else if (fiveh || weekly) {
      if (!out.claude) out.claude = { fiveh, weekly };
    }
  }
  return out;
}

async function lsQuota(attempt) {
  const r = await lsRpc('RetrieveUserQuotaSummary', {});
  return parseQuota(r);
}

// ---------------------------------------------------------------------------
// google direct (works only when the network can reach Google, e.g. VPN on)
// ---------------------------------------------------------------------------
async function refreshAccessToken(acc) {
  const exp = Date.parse(acc.expiry || '') || 0;
  if (acc.access_token && exp - Date.now() > 5 * 60 * 1000) return acc.access_token;
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    refresh_token: acc.refresh_token,
    grant_type: 'refresh_token',
  }).toString();
  const res = await requestJson(TOKEN_URL, {
    method: 'POST',
    timeout: 12000,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (res.status !== 200 || !res.json || !res.json.access_token) {
    throw new Error('token refresh HTTP ' + res.status);
  }
  acc.access_token = res.json.access_token;
  acc.expiry = new Date(Date.now() + (res.json.expires_in || 3600) * 1000).toISOString();
  saveAccountTokens(acc.email, acc.access_token, Date.now() + (res.json.expires_in || 3600) * 1000);
  return acc.access_token;
}

async function directQuota(acc) {
  const token = await refreshAccessToken(acc);
  const res = await requestJson(QUOTA_URL, {
    method: 'POST',
    timeout: 9000,
    headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'antigravity/2.29.0' },
    body: '{}',
  });
  if (res.status !== 200) throw new Error('quota HTTP ' + res.status);
  return parseQuota(res.json || {});
}

// ---------------------------------------------------------------------------
// credential swap
// ---------------------------------------------------------------------------
function runCred(args, timeout) {
  return new Promise((resolve, reject) => {
    const full = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', CRED_PS1].concat(args);
    execFile(PS_EXE, full, { windowsHide: true, timeout: timeout || 30000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message || '').trim().slice(0, 300)));
      const text = String(stdout).replace(/^\uFEFF/, '').trim();
      try {
        resolve(JSON.parse(text));
      } catch (e) {
        reject(new Error('bad credential helper output: ' + text.slice(0, 200)));
      }
    });
  });
}

async function readCredential() {
  const r = await runCred(['read']);
  if (r && r.ok === false) throw new Error(r.error || 'cred read failed');
  return r;
}

async function switchAccount(email) {
  const { list } = loadAccounts();
  const acc = list.find((a) => a.email === email);
  if (!acc) throw new Error('Р°РєРєР°СѓРЅС‚ РЅРµ СЃРѕС…СЂР°РЅС‘РЅ');

  await refreshAccessToken(acc);
  const cur = await readCredential();
  saveLiveToken(cur); // keep the outgoing account's freshest refresh token
  const writer = cur.writer_id || '';
  const expiresIn = Math.max(60, Math.round((Date.parse(acc.expiry) - Date.now()) / 1000) || 3600);

  const blob = {
    token: {
      access_token: acc.access_token,
      token_type: 'Bearer',
      refresh_token: acc.refresh_token,
      expiry: new Date(acc.expiry).toISOString().replace('.000Z', 'Z'),
      expires_in: expiresIn,
    },
    auth_method: acc.auth_method || 'consumer',
    id_token_email: email,
    writer_id: writer,
  };
  const tmp = path.join(SW_DATA, 'tmp_blob.json');
  writeJson(tmp, blob);
  const w = await runCred(['write', tmp], 30000);
  if (w && w.ok === false) throw new Error(w.error || 'cred write failed');
  try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }

  // nudge the language server to notice the external token change
  lsRpc('GetAuthStatus', {}, 25000).catch(() => {});

  const deadline = Date.now() + SWITCH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const now = await lsEmail();
    if (now && now.toLowerCase() === email.toLowerCase()) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// state building
// ---------------------------------------------------------------------------
function cacheQuota(email, q, deferSave) {
  const c = loadCache();
  c.accounts[email] = {
    fiveh: q.fiveh,
    weekly: q.weekly,
    hasGemini: !!q.hasGemini,
    claude: q.claude || null,
    updated: Date.now(),
    broken: false,
  };
  if (!deferSave) saveCache(c);
}

/** A saved account can lose its Antigravity licence (HTTP 403): remember that. */
function markAccountBroken(email, broken, deferSave) {
  const c = loadCache();
  if (!c.accounts[email]) c.accounts[email] = {};
  c.accounts[email].broken = !!broken;
  if (!deferSave) saveCache(c);
}

function fromCache(email) {
  const c = loadCache();
  const v = c.accounts[email];
  if (!v) return { fiveh: null, weekly: null, hasGemini: false, claude: null, updated: 0, broken: false, source: 'none' };
  return {
    fiveh: v.hasGemini ? v.fiveh : null,
    weekly: v.hasGemini ? v.weekly : null,
    hasGemini: !!v.hasGemini,
    claude: v.claude || null,
    updated: v.updated,
    broken: !!v.broken,
    source: 'cache',
  };
}

async function buildStateBase() {
  const { list } = loadAccounts();
  let active = (await lsEmail()) || '';
  if (!active) {
    // language server unreachable: the credential blob still names the signed-in account
    try {
      const cred = await readCredential();
      active = (cred && cred.id_token_email) || '';
    } catch (e) { /* ignore */ }
  }
  if (!active) active = state.active || '';
  const activeLower = active.toLowerCase();
  const matchedActive = list.find((a) => a.email.toLowerCase() === activeLower);
  state.active = matchedActive ? matchedActive.email : active;
  let lsOk = false;
  const out = [];
  for (const acc of list) {
    let q = null;
    if (activeLower && acc.email.toLowerCase() === activeLower) {
      try {
        q = await lsQuota();
        cacheQuota(acc.email, q);
        lsOk = true;
      } catch (e) {
        q = null;
      }
    }
    if (!q) {
      const c = fromCache(acc.email);
      q = { fiveh: c.fiveh, weekly: c.weekly, claude: c.claude, updated: c.updated, broken: c.broken };
    }
    out.push({
      email: acc.email,
      fiveh: q.fiveh,
      weekly: q.weekly,
      claude: q.claude || null,
      updated: q.updated || 0,
      broken: !!q.broken,
    });
  }
  state.accounts = out;
  return lsOk;
}

/** Live Google requests for non-active accounts (and active only if LS failed). Needs working network / VPN. */
async function tryOnlineQuotas(skipEmail) {
  const { list } = loadAccounts();
  let activeFresh = false;
  let cacheDirty = false;
  const skipLower = skipEmail ? skipEmail.toLowerCase() : '';
  await Promise.all(
    list.map(async (acc) => {
      if (skipLower && acc.email.toLowerCase() === skipLower) return;
      try {
        const q = await directQuota(acc);
        const existing = loadCache().accounts[acc.email];
        const merged = {
          fiveh: q.hasGemini ? q.fiveh : (existing && existing.hasGemini ? existing.fiveh : null),
          weekly: q.hasGemini ? q.weekly : (existing && existing.hasGemini ? existing.weekly : null),
          hasGemini: !!(q.hasGemini || (existing && existing.hasGemini)),
          claude: q.claude || (existing && existing.claude) || null,
        };
        cacheQuota(acc.email, merged, true);
        cacheDirty = true;
        const row = state.accounts.find((x) => x.email === acc.email);
        if (row) {
          row.fiveh = merged.fiveh;
          row.weekly = merged.weekly;
          row.claude = merged.claude;
          row.updated = Date.now();
          row.broken = false;
        }
        if (acc.email === state.active) activeFresh = true;
      } catch (e) {
        const msg = String((e && e.message) || e);
        const row = state.accounts.find((x) => x.email === acc.email);
        if (row && /403/.test(msg)) {
          row.broken = true;
          markAccountBroken(acc.email, true, true);
          cacheDirty = true;
        }
        log('quota ' + acc.email + ': ' + msg.slice(0, 120));
      }
    })
  );
  if (cacheDirty) saveCache(loadCache());
  return activeFresh;
}

// ---------------------------------------------------------------------------
// updates (GitHub releases)
// ---------------------------------------------------------------------------
function cmpVersion(a, b) {
  const pa = String(a).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

async function checkUpdates() {
  try {
    const res = await requestJson(UPDATE_API, {
      timeout: 12000,
      headers: { 'User-Agent': 'Antigravity-Switcher', Accept: 'application/vnd.github+json' },
    });
    if (res.status !== 200 || !res.json) {
      log('update check: HTTP', res.status);
      return;
    }
    const remote = String(res.json.tag_name || res.json.name || '').replace(/^v/i, '');
    if (!remote || cmpVersion(remote, VERSION) <= 0) {
      if (state.update) {
        state.update = null;
        await pushState();
      }
      return;
    }
    const assets = res.json.assets || [];
    const asset = assets.find((a) => /\.zip$/i.test(String(a.name))) || assets[0];
    if (!asset) return;
    state.update = {
      version: remote,
      url: asset.browser_download_url,
      size: asset.size || 0,
    };
    log('update available:', remote, 'current', VERSION);
    await pushState();
  } catch (e) {
    log('update check failed:', e.message);
  }
}

function downloadFile(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        headers: { 'User-Agent': 'Antigravity-Switcher' },
        rejectUnauthorized: false,
        timeout: 120000,
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          downloadFile(res.headers.location, dest, onProgress).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error('HTTP ' + res.statusCode));
          return;
        }
        const total = parseInt(res.headers['content-length'] || '0', 10);
        let got = 0;
        const out = fs.createWriteStream(dest);
        res.on('data', (chunk) => {
          got += chunk.length;
          if (total && onProgress) onProgress(Math.min(100, Math.round((got / total) * 100)));
        });
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve(dest)));
        out.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function extractZip(zip, dest) {
  return new Promise((resolve, reject) => {
    const cmd =
      "Expand-Archive -LiteralPath '" + String(zip).replace(/'/g, "''") + "' -DestinationPath '" +
      String(dest).replace(/'/g, "''") + "' -Force";
    execFile(
      PS_EXE,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
      { windowsHide: true, timeout: 180000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message || '').trim().slice(0, 300)));
        else resolve();
      }
    );
  });
}

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

function buildApplyScript(waitPid, target, stage, exe) {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$WaitPid = ' + waitPid,
    '$Target = ' + psQuote(target),
    '$Stage = ' + psQuote(stage),
    '$Exe = ' + psQuote(exe),
    'try { Wait-Process -Id $WaitPid -Timeout 120 } catch { }',
    'Start-Sleep -Milliseconds 900',
    'robocopy $Stage $Target /E /COPY:DAT /R:5 /W:1 /NFL /NDL /NJH /NJS | Out-Null',
    'Start-Sleep -Milliseconds 400',
    'Start-Process -FilePath $Exe -WorkingDirectory $Target',
  ].join('\r\n');
}

/** Starts a fully detached process (survives the daemon exit) via the WMI process service. */
function startDetached(commandLine) {
  return new Promise((resolve, reject) => {
    const psCmd =
      'Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=' +
      psQuote(commandLine) + '} | Out-Null';
    execFile(
      PS_EXE,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
      { windowsHide: true, timeout: 20000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message || '').trim().slice(0, 300)));
        else resolve();
      }
    );
  });
}

async function doUpdate() {
  if (busy || !state.update) return;
  busy = true;
  state.updateBusy = true;
  state.updateProgress = 0;
  state.updateError = '';
  await pushState();
  try {
    const dir = path.join(SW_DATA, 'update');
    fs.mkdirSync(dir, { recursive: true });
    const zip = path.join(dir, 'update.zip');
    const stage = path.join(dir, 'new');
    if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
    log('downloading update', state.update.version, state.update.url);
    let lastPushed = -10;
    await downloadFile(state.update.url, zip, (p) => {
      state.updateProgress = p;
      if (p - lastPushed >= 5 || p === 100) {
        lastPushed = p;
        pushState();
      }
    });
    log('extracting update');
    await extractZip(zip, stage);
    let root = stage;
    const entries = fs.readdirSync(stage);
    if (entries.length === 1 && fs.statSync(path.join(stage, entries[0])).isDirectory()) {
      root = path.join(stage, entries[0]);
    }
    const target = path.resolve(__dirname, '..');
    const exe = path.join(target, 'Antigravity Switcher.exe');
    const script = path.join(dir, 'apply_update.ps1');
    // PowerShell 5.1 reads BOM-less .ps1 as ANSI and breaks Cyrillic paths, so keep the BOM
    fs.writeFileSync(script, '\uFEFF' + buildApplyScript(process.pid, target, root, exe), 'utf8');
    fs.writeFileSync(path.join(SW_DATA, 'updated.flag'), state.update.version, 'utf8');
    log('spawning detached updater, target', target);
    await startDetached(
      'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + script + '"'
    );
    state.updateProgress = 100;
    await pushState();
    await sleep(800);
    process.exit(0);
  } catch (e) {
    state.updateError = 'РќРµ СѓРґР°Р»РѕСЃСЊ РѕР±РЅРѕРІРёС‚СЊ: ' + e.message;
    state.updateBusy = false;
    state.updateProgress = 0;
    busy = false;
    log('update error:', e.message);
    await pushState();
  }
}

// ---------------------------------------------------------------------------
// CDP
// ---------------------------------------------------------------------------
class Cdp {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.id = 0;
    this.pending = new Map();
    this.handlers = {};
    this.closed = false;
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const c = new Cdp(url);
      const ws = new WebSocket(url);
      c.ws = ws;
      const timer = setTimeout(() => reject(new Error('cdp connect timeout')), 8000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(c);
      };
      ws.onerror = (e) => {
        clearTimeout(timer);
        reject(new Error('cdp connect error'));
      };
      ws.onclose = () => {
        c.closed = true;
        for (const p of c.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('cdp closed'));
        }
        c.pending.clear();
        if (c.onclose) c.onclose();
      };
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.id && c.pending.has(msg.id)) {
          const p = c.pending.get(msg.id);
          c.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else if (msg.method) {
          const h = c.handlers[msg.method];
          if (h) h(msg.params);
        }
      };
    });
  }

  on(method, fn) {
    this.handlers[method] = fn;
  }

  send(method, params) {
    if (this.closed) return Promise.reject(new Error('cdp closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('cdp timeout ' + method));
        }
      }, 60000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  close() {
    try { this.ws.close(); } catch (e) { /* ignore */ }
    this.closed = true;
  }
}

async function evaluate(expr) {
  if (!cdp || cdp.closed) return null;
  const r = await cdp.send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  });
  return r.result ? r.result.value : null;
}

let uiSource = '';

async function injectPanel() {
  if (injecting || !cdp || cdp.closed) return;
  injecting = true;
  try {
    if (!uiSource) uiSource = fs.readFileSync(UI_FILE, 'utf8');
    await evaluate(uiSource);
    await pushState();
    log('panel injected');
  } catch (e) {
    log('inject failed:', e.message);
  } finally {
    injecting = false;
  }
}

/** The app shows a one-time "Security Notice & Data Use" dialog after an account change. */
async function ensureConsent() {
  for (let i = 0; i < 10; i++) {
    try {
      const clicked = await evaluate(
        "(()=>{const b=[...document.querySelectorAll('button')].find(e=>(e.innerText||'').trim()==='Accept and continue');" +
        "if(b){b.click();return true}return false})()"
      );
      if (clicked) {
        log('accepted security notice');
        return;
      }
    } catch (e) { /* ignore */ }
    await sleep(1500);
  }
}

async function pushState() {
  if (!cdp || cdp.closed) return;
  state.imageQuota = activeQuota();
  try {
    await evaluate('window.__agSwitcher && window.__agSwitcher.update(' + JSON.stringify(state) + ')');
  } catch (e) { /* ignore */ }
}

function saveAddedAccount(email, tokenObj, authMethod) {
  const data = readJson(ACCOUNTS_FILE, { accounts: {} });
  data.accounts = data.accounts || {};
  data.accounts[email] = {
    email: email,
    label: email,
    added_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
    cred_blob: {
      token: tokenObj,
      auth_method: authMethod || 'consumer',
      id_token_email: email,
    },
  };
  writeJson(ACCOUNTS_FILE, data);
}

async function addCurrentAccount() {
  const cred = await readCredential();
  if (!cred || !cred.id_token_email || !cred.token || !cred.token.refresh_token) {
    throw new Error('РЅРµ СѓРґР°Р»РѕСЃСЊ РїСЂРѕС‡РёС‚Р°С‚СЊ С‚РµРєСѓС‰РёР№ С‚РѕРєРµРЅ РёР· С…СЂР°РЅРёР»РёС‰Р°');
  }
  const email = cred.id_token_email;
  saveAddedAccount(email, cred.token, cred.auth_method || 'consumer');
  return email;
}

function decodeJwtEmail(idToken) {
  try {
    const parts = String(idToken || '').split('.');
    if (parts.length < 2) return '';
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload.email || '';
  } catch (e) {
    return '';
  }
}

function openExternalUrl(url) {
  log('opening external url:', String(url).slice(0, 80));
  execFile('explorer.exe', [String(url)], (err) => {
    // explorer.exe С‡Р°СЃС‚Рѕ РІРѕР·РІСЂР°С‰Р°РµС‚ РєРѕРґ 1 РїРѕСЃР»Рµ РїРµСЂРµРґР°С‡Рё URL Р±СЂР°СѓР·РµСЂСѓ, СЌС‚Рѕ РЅРѕСЂРјР°Р»СЊРЅРѕ
    if (err && err.code !== 1) log('openExternalUrl error:', err.message);
  });
}

function oauthHtml(title, body, ok) {
  const color = ok ? '#50FA7B' : '#FF5555';
  return '<!doctype html><html><head><meta charset="utf-8"><title>' + title + '</title>' +
    '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
    'background:#1e1f29;color:#f8f8f2;font-family:system-ui,sans-serif}' +
    '.box{background:#282a36;border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:28px 34px;' +
    'max-width:440px;text-align:center;box-shadow:0 18px 44px rgba(0,0,0,.45)}' +
    'h2{margin:0 0 10px;font-size:18px;color:' + color + '}p{margin:0;font-size:14px;opacity:.85;line-height:1.5}</style>' +
    '</head><body><div class="box"><h2>' + title + '</h2><p>' + body + '</p></div></body></html>';
}

function stopOAuthServer() {
  if (oauthTimer) { clearTimeout(oauthTimer); oauthTimer = null; }
  if (oauthServer) { try { oauthServer.close(); } catch (e) {} oauthServer = null; }
  if (state.oauthPending) {
    state.oauthPending = false;
  }
}

async function startOAuthAdd() {
  stopOAuthServer();
  state.error = '';
  state.oauthPending = true;
  await pushState();

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/start') {
        const port = server.address().port;
        const redirectUri = 'http://127.0.0.1:' + port + '/callback';
        const params = new URLSearchParams({
          client_id: CLIENT_ID,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: OAUTH_SCOPES,
          access_type: 'offline',
          prompt: 'consent select_account',
        });
        res.writeHead(302, { Location: OAUTH_AUTH_URL + '?' + params.toString() });
        res.end();
        return;
      }
      if (u.pathname !== '/callback') {
        res.writeHead(404); res.end('Not found'); return;
      }
      const errParam = u.searchParams.get('error');
      const code = u.searchParams.get('code');
      if (errParam || !code) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(oauthHtml('Р’С…РѕРґ РѕС‚РјРµРЅС‘РЅ', 'РђРІС‚РѕСЂРёР·Р°С†РёСЏ РЅРµ Р·Р°РІРµСЂС€РµРЅР° (' + (errParam || 'РЅРµС‚ РєРѕРґР°') + '). РњРѕР¶РµС‚Рµ Р·Р°РєСЂС‹С‚СЊ РІРєР»Р°РґРєСѓ.', false));
        stopOAuthServer();
        state.error = 'РђРІС‚РѕСЂРёР·Р°С†РёСЏ РѕС‚РјРµРЅРµРЅР°: ' + (errParam || 'РЅРµС‚ РєРѕРґР°');
        await pushState();
        return;
      }

      const port = server.address().port;
      const redirectUri = 'http://127.0.0.1:' + port + '/callback';
      const body = new URLSearchParams({
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString();

      const tokRes = await requestJson(TOKEN_URL, {
        method: 'POST',
        timeout: 15000,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });

      if (tokRes.status !== 200 || !tokRes.json || !tokRes.json.refresh_token) {
        const errMsg = (tokRes.json && (tokRes.json.error_description || tokRes.json.error)) || ('HTTP ' + tokRes.status);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(oauthHtml('РћС€РёР±РєР° РІС…РѕРґР°', 'РќРµ СѓРґР°Р»РѕСЃСЊ РїРѕР»СѓС‡РёС‚СЊ refresh_token: ' + errMsg, false));
        stopOAuthServer();
        state.error = 'РћС€РёР±РєР° OAuth: ' + errMsg;
        await pushState();
        return;
      }

      const j = tokRes.json;
      let email = decodeJwtEmail(j.id_token);
      if (!email && j.access_token) {
        try {
          const ui = await requestJson('https://www.googleapis.com/oauth2/v2/userinfo', {
            timeout: 8000,
            headers: { Authorization: 'Bearer ' + j.access_token },
          });
          if (ui.status === 200 && ui.json && ui.json.email) email = ui.json.email;
        } catch (e) { /* ignore */ }
      }
      if (!email) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(oauthHtml('РћС€РёР±РєР° РІС…РѕРґР°', 'РќРµ СѓРґР°Р»РѕСЃСЊ РѕРїСЂРµРґРµР»РёС‚СЊ email Р°РєРєР°СѓРЅС‚Р°.', false));
        stopOAuthServer();
        state.error = 'РќРµ СѓРґР°Р»РѕСЃСЊ РѕРїСЂРµРґРµР»РёС‚СЊ email РЅРѕРІРѕРіРѕ Р°РєРєР°СѓРЅС‚Р°.';
        await pushState();
        return;
      }

      const expiresIn = j.expires_in || 3600;
      const tokenObj = {
        access_token: j.access_token || '',
        token_type: j.token_type || 'Bearer',
        refresh_token: j.refresh_token,
        expiry: new Date(Date.now() + expiresIn * 1000).toISOString().replace('.000Z', 'Z'),
        expires_in: expiresIn,
      };
      saveAddedAccount(email, tokenObj, 'consumer');
      log('added account via OAuth:', email);

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(oauthHtml('РђРєРєР°СѓРЅС‚ РґРѕР±Р°РІР»РµРЅ', 'РђРєРєР°СѓРЅС‚ <b>' + email + '</b> СЃРѕС…СЂР°РЅС‘РЅ РІ Antigravity Switcher.<br>Р­С‚Сѓ РІРєР»Р°РґРєСѓ РјРѕР¶РЅРѕ Р·Р°РєСЂС‹С‚СЊ.', true));
      stopOAuthServer();
      await refreshAll();
    } catch (e) {
      try {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(oauthHtml('РћС€РёР±РєР°', String(e.message || e), false));
      } catch (e2) { /* ignore */ }
      stopOAuthServer();
      state.error = 'РћС€РёР±РєР° OAuth: ' + (e.message || e);
      await pushState();
    }
  });

  oauthServer = server;
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    const startUrl = 'http://127.0.0.1:' + port + '/start';
    log('opening OAuth browser flow on port', port);
    openExternalUrl(startUrl);
  });

  oauthTimer = setTimeout(async () => {
    if (!oauthServer) return;
    stopOAuthServer();
    await pushState();
  }, 3 * 60 * 1000);
}

async function handleCommand(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (e) { return; }
  if (msg.cmd === 'hello') {
    await pushState();
    if (!busy) refreshAll();
  } else if (msg.cmd === 'add') {
    if (busy) return;
    try {
      const email = await addCurrentAccount();
      log('added account', email);
      await refreshAll();
    } catch (e) {
      state.error = 'РќРµ СѓРґР°Р»РѕСЃСЊ РґРѕР±Р°РІРёС‚СЊ Р°РєРєР°СѓРЅС‚: ' + e.message;
      await pushState();
    }
  } else if (msg.cmd === 'addOAuth') {
    if (busy) return;
    await startOAuthAdd();
  } else if (msg.cmd === 'cancelOAuth') {
    stopOAuthServer();
    await pushState();
  } else if (msg.cmd === 'remove' && msg.email) {
    if (busy) return;
    const email = String(msg.email);
    const data = readJson(ACCOUNTS_FILE, { accounts: {} });
    if (data.accounts && data.accounts[email]) {
      delete data.accounts[email];
      writeJson(ACCOUNTS_FILE, data);
    }
    const c = loadCache();
    if (c.accounts && c.accounts[email]) {
      delete c.accounts[email];
      saveCache(c);
    }
    if (imageQuotas[email]) {
      delete imageQuotas[email];
      saveImageQuotas();
    }
    if (state.pendingSwitch && state.pendingSwitch.email === email) {
      state.pendingSwitch = null;
      state.warn = '';
    }
    log('removed account', email);
    await refreshAll();
  } else if (msg.cmd === 'openUrl') {
    const u = String(msg.url || '');
    if (/^https:\/\/github\.com\/xRAYNERx\/antigravity-auto-switcher/i.test(u)) {
      openExternalUrl(u);
    }
  } else if (msg.cmd === 'quit') {
    log('quit requested from UI');
    stopOAuthServer();
    try { await evaluate('window.__agSwitcher && window.__agSwitcher.destroy()'); } catch (e) { /* ignore */ }
    if (cdp) cdp.close();
    try {
      if (parseInt(fs.readFileSync(LOCK_FILE, 'utf8'), 10) === process.pid) fs.unlinkSync(LOCK_FILE);
    } catch (e) { /* ignore */ }
    process.exit(0);
  } else if (msg.cmd === 'promptBusy') {
    state.promptBusy = !!msg.busy;
    if (!state.promptBusy && state.pendingSwitch && !busy && Date.now() - lastSwitchAt >= AUTO_COOLDOWN_MS) {
      const targetEmail = state.pendingSwitch.email;
      const reason = state.pendingSwitch.reason || '';
      if (!(await checkPromptBusy())) {
        log('deferred auto switch executing now (' + reason + '): target', targetEmail);
        await doSwitch(targetEmail, true);
      }
    }
  } else if (msg.cmd === 'switchNow') {
    if (busy || !state.pendingSwitch) return;
    await doSwitch(state.pendingSwitch.email, true);
  } else if (msg.cmd === 'cancelAutoSwitch') {
    autoSwitchDismissedFor = state.active || '';
    state.pendingSwitch = null;
    state.warn = 'РђРІС‚РѕРїРµСЂРµРєР»СЋС‡РµРЅРёРµ РѕС‚РјРµРЅРµРЅРѕ РґР»СЏ С‚РµРєСѓС‰РµРіРѕ Р°РєРєР°СѓРЅС‚Р°.';
    await pushState();
  } else if (msg.cmd === 'refresh') {
    if (busy) return;
    await refreshAll();
  } else if (msg.cmd === 'switch') {
    if (busy || !msg.email) return;
    await doSwitch(msg.email, false);
  } else if (msg.cmd === 'update') {
    await doUpdate();
  } else if (msg.cmd === 'imageQuota') {
    const reset = String(msg.reset || '');
    if (!reset || Date.parse(reset) <= Date.now()) return;
    const email = state.active;
    if (!email) return;
    // the same chat message is still on screen after an account switch:
    // never credit it to the account that was just signed in
    for (const other of Object.keys(imageQuotas)) {
      if (other !== email && imageQuotas[other].reset === reset) return;
    }
    const prev = imageQuotas[email];
    const same = prev && prev.reset === reset;
    imageQuotas[email] = {
      model: String(msg.model || ''),
      reset: reset,
      at: Date.now(),
      dismissedAt: same ? (prev.dismissedAt || 0) : 0,
    };
    saveImageQuotas();
    log('image quota exhausted for', imageQuotas[email].model, 'account', email, 'until', reset);
    await pushState();
  } else if (msg.cmd === 'quotaDismiss' || msg.cmd === 'quotaClear') {
    const email = state.active;
    if (!email) return;
    const q = imageQuotas[email];
    if (msg.cmd === 'quotaClear') {
      if (q && (!msg.reset || String(msg.reset) === q.reset)) {
        delete imageQuotas[email];
        saveImageQuotas();
        log('image quota notice cleared', email);
      }
    } else if (q && (!msg.reset || String(msg.reset) === q.reset)) {
      q.dismissedAt = Date.now();
      saveImageQuotas();
      log('image quota notice dismissed', email);
    }
    await pushState();
  }
}

function quotaScore(a) {
  const f = a.fiveh && a.fiveh.pct != null ? a.fiveh.pct : 0;
  const w = a.weekly && a.weekly.pct != null ? a.weekly.pct : 0;
  return Math.min(f, w);
}

async function checkPromptBusy() {
  try {
    const res = await evaluate('!!(window.__agSwitcher && window.__agSwitcher.isPromptBusy && window.__agSwitcher.isPromptBusy())');
    state.promptBusy = !!res;
  } catch (e) { /* ignore */ }
  return state.promptBusy;
}

/** Switch away before the active account hits zero (5h <= 10% or weekly <= 1%), deferring if prompt is running. */
async function maybeAutoSwitch(activeDataOk) {
  if (busy || !state.active || !activeDataOk) return;
  if (Date.now() - lastSwitchAt < AUTO_COOLDOWN_MS) return;
  const active = state.accounts.find((a) => a.email === state.active);
  if (!active) return;
  const fivehLow = active.fiveh && active.fiveh.pct != null && active.fiveh.pct <= AUTO_THRESHOLD_5H;
  const weekLow = active.weekly && active.weekly.pct != null && active.weekly.pct <= AUTO_THRESHOLD_WEEK;
  if (!fivehLow && !weekLow) {
    if (state.warn || state.pendingSwitch) {
      state.warn = '';
      state.pendingSwitch = null;
      await pushState();
    }
    return;
  }
  const candidates = state.accounts.filter((a) =>
    a.email !== state.active &&
    !a.broken &&
    a.fiveh && a.fiveh.pct != null && a.fiveh.pct > AUTO_CANDIDATE_MIN &&
    a.weekly && a.weekly.pct != null && a.weekly.pct > AUTO_CANDIDATE_MIN
  );
  if (!candidates.length) {
    state.pendingSwitch = null;
    if (!state.warn) {
      state.warn = 'Р›РёРјРёС‚ РЅР° РёСЃС…РѕРґРµ, РЅРѕ Р·Р°РїР°СЃРЅРѕРіРѕ Р°РєРєР°СѓРЅС‚Р° СЃ РЅРѕСЂРјР°Р»СЊРЅС‹Рј РѕСЃС‚Р°С‚РєРѕРј РЅРµС‚.';
      await pushState();
    }
    return;
  }
  if (autoSwitchDismissedFor && autoSwitchDismissedFor === state.active) {
    state.pendingSwitch = null;
    return;
  }
  candidates.sort((a, b) => quotaScore(b) - quotaScore(a));
  const target = candidates[0];
  if (AUTO_DRY_RUN) {
    log('auto switch (dry run): target', target.email, 'score', quotaScore(target).toFixed(3));
    return;
  }
  const reason = weekLow
    ? 'РЅРµРґРµР»СЏ ' + ((active.weekly.pct || 0) * 100).toFixed(1) + '%'
    : '5С‡ ' + ((active.fiveh.pct || 0) * 100).toFixed(1) + '%';

  if (await checkPromptBusy()) {
    const changed = !state.pendingSwitch || state.pendingSwitch.email !== target.email;
    state.pendingSwitch = { email: target.email, reason };
    state.warn = 'Р›РёРјРёС‚ РЅР° РёСЃС…РѕРґРµ (' + reason + ') вЂ” РїРµСЂРµРєР»СЋС‡Сѓ РЅР° ' + target.email + ' РїРѕСЃР»Рµ Р·Р°РІРµСЂС€РµРЅРёСЏ РїСЂРѕРјРїС‚Р°.';
    if (changed) log('auto switch deferred (prompt busy): target', target.email, reason);
    await pushState();
    return;
  }

  log('auto switch (' + reason + ' left): target', target.email, 'score', quotaScore(target).toFixed(3));
  await doSwitch(target.email, true);
}

async function doSwitch(email, auto) {
  if (busy) return;
  busy = true;
  state.switching = email;
  state.autoSwitching = auto ? email : '';
  state.pendingSwitch = null;
  state.error = '';
  state.warn = '';
  autoSwitchDismissedFor = '';
  await pushState();
  log(auto ? 'auto switch ->' : 'switch ->', email);
  try {
    const ok = await switchAccount(email);
    if (!ok) {
      state.error = 'РђР“ РЅРµ РїРѕРґС…РІР°С‚РёР» Р°РєРєР°СѓРЅС‚ Р·Р° 95 СЃРµРєСѓРЅРґ. РџРѕРїСЂРѕР±СѓР№ РµС‰С‘ СЂР°Р· РёР»Рё РїРµСЂРµР·Р°РїСѓСЃС‚Рё РђР“.';
      log('switch timeout');
    } else {
      state.active = email;
      state.switchedAt = Date.now();
      lastSwitchAt = Date.now();
      log('switched to', email);
      await buildStateBase();
      await pushState();
      await sleep(700);
      try { await cdp.send('Page.reload', { ignoreCache: true }); } catch (e) { /* ignore */ }
      return;
    }
  } catch (e) {
    let msg = e.message || 'РЅРµРёР·РІРµСЃС‚РЅР°СЏ РѕС€РёР±РєР°';
    if (/token refresh HTTP 400/.test(msg)) {
      msg = 'С‚РѕРєРµРЅ СЌС‚РѕРіРѕ Р°РєРєР°СѓРЅС‚Р° СѓСЃС‚Р°СЂРµР». Р—Р°Р№РґРё РІ РЅРµРіРѕ РІСЂСѓС‡РЅСѓСЋ РІ РђР“ (РќР°СЃС‚СЂРѕР№РєРё в†’ Р°РєРєР°СѓРЅС‚) Рё РїРѕРїСЂРѕР±СѓР№ СЃРЅРѕРІР°.';
    }
    state.error = 'РћС€РёР±РєР°: ' + msg;
    log('switch error:', e.message);
  } finally {
    state.switching = null;
    state.autoSwitching = '';
    busy = false;
    await pushState();
  }
}

async function refreshAll() {
  if (busy || refreshing) return;
  refreshing = true;
  try {
    if (state.imageQuota && Date.parse(state.imageQuota.reset) <= Date.now()) {
      pruneImageQuotas();
      await pushState();
    }
    const lsOk = await buildStateBase();
    await pushState();
    const onlineOk = await tryOnlineQuotas(lsOk ? state.active : '');
    await pushState();
    await maybeAutoSwitch(lsOk || onlineOk);
  } catch (e) {
    log('refresh error:', e.message);
  } finally {
    refreshing = false;
  }
}

// ---------------------------------------------------------------------------
// main loop: attach, inject, survive reloads
// ---------------------------------------------------------------------------
async function attach() {
  const page = await findPage();
  if (!page) return false;
  const origin = new URL(page.url).origin;
  if (origin !== lsOrigin) {
    lsOrigin = origin;
    lsCsrf = '';
  }
  if (cdp && !cdp.closed && cdpUrl === page.webSocketDebuggerUrl) return true;
  if (cdp) cdp.close();
  cdp = await Cdp.connect(page.webSocketDebuggerUrl);
  cdpUrl = page.webSocketDebuggerUrl;
  cdp.onclose = () => { log('cdp closed'); cdp = null; cdpUrl = null; };
  cdp.on('Runtime.bindingCalled', (p) => {
    if (p.name === '__agSwitcherSend') handleCommand(p.payload);
  });
  cdp.on('Page.loadEventFired', () => {
    setTimeout(async () => {
      if (!cdp || cdp.closed) return;
      try {
        await cdp.send('Runtime.addBinding', { name: '__agSwitcherSend' });
      } catch (e) { /* ignore */ }
      await injectPanel();
      ensureConsent();
    }, 1200);
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Runtime.addBinding', { name: '__agSwitcherSend' });
  log('attached to', page.url.slice(0, 60));
  return true;
}

async function tick() {
  try {
    if (!(await attach())) return;
    const ok = await evaluate('!!window.__agSwitcher');
    if (!ok) await injectPanel();
  } catch (e) {
    log('tick error:', e.message);
  }
}

/** True when the given pid is a live node.exe process (used to validate the pid file). */
function isNodeProcess(pid) {
  try {
    const out = execFileSync('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], {
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    });
    return /node\.exe/i.test(String(out));
  } catch (e) {
    return false;
  }
}

async function main() {
  try {
    fs.mkdirSync(SW_DATA, { recursive: true });
  } catch (e) { /* ignore */ }
  // single instance: ignore a stale pid file left by a crash / reused pid
  try {
    const pid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8'), 10);
    if (pid && pid !== process.pid && isNodeProcess(pid)) {
      log('already running as', pid);
      return;
    }
  } catch (e) { /* no lock or stale */ }
  fs.writeFileSync(LOCK_FILE, String(process.pid));
  process.on('exit', () => {
    try {
      if (parseInt(fs.readFileSync(LOCK_FILE, 'utf8'), 10) === process.pid) fs.unlinkSync(LOCK_FILE);
    } catch (e) { /* ignore */ }
  });

  rotateLog();
  log('daemon start');
  imageQuotas = loadImageQuotas();
  pruneImageQuotas();
  await tick();
  refreshAll();

  // after a self-update the window still runs the old UI; reload it once
  const flag = path.join(SW_DATA, 'updated.flag');
  if (fs.existsSync(flag)) {
    try { fs.unlinkSync(flag); } catch (e) { /* ignore */ }
    setTimeout(async () => {
      try { await cdp.send('Page.reload', { ignoreCache: true }); } catch (e) { /* ignore */ }
    }, 2000);
  }

  setTimeout(checkUpdates, 4000);
  setInterval(checkUpdates, UPDATE_CHECK_MS);
  setInterval(tick, 5000);
  setInterval(() => { if (!busy) refreshAll(); }, REFRESH_MS);
}

main().catch((e) => log('fatal:', e.message));

