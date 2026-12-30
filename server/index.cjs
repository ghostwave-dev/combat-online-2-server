'use strict';
const crypto = require('node:crypto');
const { Pool } = require('pg');

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const {WebSocketServer, WebSocket} = require('ws');
const {Arena} = require('./arena.cjs');
const {issueMpTicket, verifyAndConsumeMpTicket, getPublicTicketKeyJwk} = require('./mp-ticket.cjs');
const {maps} = require('./maps.cjs');
const {publicOrigin} = require('./origin.cjs');

const root = path.resolve(__dirname, '../dist');
const version = '/versions/v1.985c/';
const types = {
  '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8',
  '.json':'application/json; charset=utf-8', '.css':'text/css; charset=utf-8',
  '.wasm':'application/wasm', '.png':'image/png', '.jpg':'image/jpeg',
  '.webp':'image/webp', '.svg':'image/svg+xml', '.ico':'image/x-icon',
  '.glb':'model/gltf-binary', '.mp3':'audio/mpeg', '.woff2':'font/woff2',
  '.basis':'application/octet-stream', '.ttf':'font/ttf', '.txt':'text/plain; charset=utf-8'
};
const plain = 'text/plain; charset=utf-8';

const CO2_STORAGE_GUARD = `<script>(function(){try{
const GUEST_RE = /^guest\d*$/i;
function activeUser(){
  for (const k of ['co2_username','co2_user','username','playerName','player_name','co2_account']) {
    const v = localStorage.getItem(k);
    if (v && !GUEST_RE.test(v.trim())) return v.trim();
  }
  return '';
}
function setUserEverywhere(u){
  if (!u || GUEST_RE.test(u.trim())) return;
  const clean = u.trim();
  for (const k of ['co2_username','co2_user','username','playerName','player_name','co2_account']) {
    localStorage.setItem(k, clean);
  }
}
const origSetItem = localStorage.setItem.bind(localStorage);
localStorage.setItem = function(k, v){
  const s = String(v ?? '');
  if (GUEST_RE.test(s.trim())) {
    const acc = activeUser();
    if (acc) return origSetItem(k, acc);
    return;
  }
  if (/user|name|account|player|login/i.test(String(k)) && s.trim()) {
    setUserEverywhere(s);
  }
  return origSetItem(k, s);
};
const origGetItem = localStorage.getItem.bind(localStorage);
localStorage.getItem = function(k){
  const v = origGetItem(k);
  if (k === 'communityName' || k === 'co2_guest_mode') return v;
  if (typeof v === 'string' && GUEST_RE.test(v.trim())) {
    const acc = activeUser();
    if (acc && localStorage.getItem('co2_auth_token')) return acc;
  }
  return v;
};
const origFetch = window.fetch ? window.fetch.bind(window) : null;
if (origFetch) {
  window.fetch = async function(...args){
    const resp = await origFetch(...args);
    try {
      const url = String(args[0]?.url || args[0] || '');
      if (/Login\.php|Session\.php|GetUserInfo\.php/i.test(url)) {
        const txt = await resp.clone().text();
        if (txt.startsWith('Login Done|')) {
          const parts = txt.split('|');
          const uname = (parts[3] || '').trim();
          if (uname && !GUEST_RE.test(uname)) setUserEverywhere(uname);
        }
      }
    } catch(_){}
    return resp;
  };
}
const acc = activeUser();
if (acc) setUserEverywhere(acc);
}catch(_){}})();</script>`;

const json = 'application/json; charset=utf-8';
const gameOptions = fs.readFileSync(path.join(root, 'content/_PHP/GetOptions.php'));

// Sesión y catálogo oficiales con respaldo comunitario. Con OFFICIAL_API=1 el
// servidor reenvía Login, GetMapList y GetMap al servidor oficial y, si no
// responde a tiempo o la respuesta no es válida, usa los datos comunitarios
// (el login no tiene respaldo: devuelve 502 con un mensaje claro). Sin esa
// variable todo sigue en local, como antes.
const OFFICIAL_HOST = 'combatonline2.com';
// Activado salvo OFFICIAL_API=0. Así el catálogo y el login son los oficiales.
const officialFirst = process.env.OFFICIAL_API !== '0';
const OFFICIAL_TIMEOUT_MS = 8000;
const OFFICIAL_SAVE_TIMEOUT_MS = 30000;
const MAX_MAP_UPLOAD_BYTES = 8 * 1024 * 1024;
// Si el servidor oficial no responde, se evita reintentarlo durante un minuto
// para que el menú no espere en cada petición.
let officialDownUntil = 0;
function officialAvailable() {
  return officialFirst && Date.now() >= officialDownUntil;
}
// Algunas redes (y el DNS de Cloudflare) devuelven 188.114.96.5 y 188.114.97.5,
// que no aceptan conexiones; las mismas máquinas del sitio con .1 sí responden.
// Se prueban primero esos destinos y, si fallan, la resolución normal.
const OFFICIAL_ADDRESSES = ['188.114.96.1', '188.114.97.1', null];
let officialAddress = OFFICIAL_ADDRESSES[0];

function requestOfficial(route, fields, address, timeoutMs = OFFICIAL_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams(fields).toString();
    const options = {
      host: OFFICIAL_HOST,
      port: 443,
      path: '/content/_PHP/' + route,
      method: 'POST',
      servername: OFFICIAL_HOST,
      headers: {'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Accept': 'text/plain,*/*'}
    };
    // Node pide todas las direcciones cuando usa o.all; sin ese caso el destino
    // fijo se rechaza con "Invalid IP address: undefined".
    if (address) options.lookup = (hostname, opts, callback) =>
      opts && opts.all ? callback(null, [{address, family: 4}]) : callback(null, address, 4);
    const timer = setTimeout(() => {
      request.destroy(new Error('official timeout'));
    }, timeoutMs);
    const request = https.request(options, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => {
        clearTimeout(timer);
        if (response.statusCode >= 200 && response.statusCode < 300 && text) resolve(text);
        else reject(new Error('official ' + response.statusCode));
      });
    });
    request.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    request.end(body);
  });
}

// Descarga un recurso binario (vistas previas, avatares) del servidor oficial.

// __co2AvatarFallback: evita loop di 502 su avatar upload mancanti/irraggiungibili
function sendAvatarFallbackSvg(res) {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="8" fill="#1f242d"/><circle cx="32" cy="24" r="11" fill="#4b5563"/><path d="M14 54c2-10 10-16 18-16s16 6 18 16" fill="#4b5563"/></svg>';
  res.writeHead(200, {
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'Cache-Control': 'public, max-age=300'
  });
  res.end(svg);
}

function requestOfficialBinary(pathname, address) {
  return new Promise((resolve, reject) => {
    const options = {host: OFFICIAL_HOST, port: 443, path: pathname, method: 'GET', servername: OFFICIAL_HOST,
      headers: {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Accept': '*/*'}};
    if (address) options.lookup = (hostname, opts, callback) =>
      opts && opts.all ? callback(null, [{address, family: 4}]) : callback(null, address, 4);
    const timer = setTimeout(() => request.destroy(new Error('official timeout')), OFFICIAL_TIMEOUT_MS);
    const request = https.request(options, response => {
      if (response.statusCode !== 200) {
        response.resume();
        clearTimeout(timer);
        return reject(new Error('official ' + response.statusCode));
      }
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        clearTimeout(timer);
        resolve({body: Buffer.concat(chunks), type: response.headers['content-type'] || ''});
      });
    });
    request.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    request.end();
  });
}

// Prueba primero el destino que funcionó la última vez.
async function officialText(route, fields, timeoutMs = OFFICIAL_TIMEOUT_MS) {
  const order = [officialAddress, ...OFFICIAL_ADDRESSES.filter(address => address !== officialAddress)];
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (const address of order) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    try {
      const text = await requestOfficial(route, fields, address, remainingMs);
      officialAddress = address;
      return text;
    } catch (error) {
      lastError = error;
    }
  }
  officialDownUntil = Date.now() + 60000;
  throw lastError || new Error('official unavailable');
}

function looksLikeMapList(text) {
  return typeof text === 'string' && text.includes('|') && text.includes('/');
}

function looksLikeMap(text) {
  if (typeof text !== 'string') return false;
  const parts = text.split('|');
  if (parts.length < 4) return false;
  try {
    JSON.parse(parts[2]);
    return typeof JSON.parse(parts[3]) === 'object';
  } catch {
    return false;
  }
}

function respond(res, status, value, type = plain) {
  res.writeHead(status, {'Content-Type': type, 'Cache-Control': 'no-store'}).end(value);
}

async function params(req, url, maxBytes = 8192) {
  if (req.method !== 'POST') return Object.fromEntries(url.searchParams);
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) throw new RangeError('Request too large');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  if (req.headers['content-type']?.startsWith('application/json')) return JSON.parse(body) || {};
  return Object.fromEntries(new URLSearchParams(body));
}

// Catálogo comunitario. Se usa siempre sin OFFICIAL_API=1 y como respaldo
// cuando el servidor oficial no responde a tiempo o su respuesta no es válida.
function localMapList(fields) {
  const mode = String(fields.gamemode || 'ALL').toUpperCase();
  const query = String(fields.search || '').toLowerCase().trim();
  const offset = Math.max(0, parseInt(fields.offset, 10) || 0);
  const limit = Math.min(15, Math.max(1, parseInt(fields.limit, 10) || 15));
  const rows = maps.filter(map => (mode === 'ALL' || mode === map.mode) && map.name.toLowerCase().includes(query))
    .slice(offset, offset + limit).map(map =>
      [map.id, map.name, map.mode, map.capacity, map.author, map.preview, map.objects.length, 0, 1, 0, 0].join('|'));
  return rows.length ? rows.join('/') + '/' : '';
}

// Convierte la respuesta oficial ID|MODO|CONFIG|OBJETOS|... en un mapa del
// servidor comunitario. Campos: 4 autorId, 5 autor, 6 código de vista previa.
function officialMap(text) {
  const parts = text.split('|');
  try {
    const settings = JSON.parse(parts[2]);
    const objects = JSON.parse(parts[3]);
    const capacity = parseInt(String(settings.MaxPlayers || ''), 10) || 8;
    return {
      id: String(parts[0]), name: String(settings.MapName || parts[0]), mode: String(parts[1] || settings.GameMode || 'DEATHMATCH'),
      capacity, author: String(parts[5] || 'Official'), preview: String(parts[6] || ''), settings, objects
    };
  } catch {
    return null;
  }
}

function localMap(fields) {
  const map = maps.find(item => item.id === String(fields.id));
  if (!map) return [404, 'Unknown map'];
  return [200, [map.id, map.mode, JSON.stringify(map.settings), JSON.stringify(map.objects),
    0, map.author, map.preview, 0, 1, 0].join('|')];
}

// Respuestas de texto compatibles con pc.http. Los servicios antiguos de cuentas
// y publicación no se reenvían ni se leen desde las copias .php guardadas.

const AUTH_NAME_RE = /^[\p{L}\d_-]{2,16}$/u;
const AUTH_RESERVED_RE = /^(guest|admin|moderator|nadgames|server|system)/i;
let memoryAuthStore = { users: {}, sessions: {} };

function validAuthName(name) {
  return typeof name === 'string' && AUTH_NAME_RE.test(name.trim())
    && !(name.trim() in Object.prototype) && !AUTH_RESERVED_RE.test(name.trim());
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return salt + ':' + derived;
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, keyHex] = stored.split(':');
  const derived = crypto.scryptSync(String(password), salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  return keyBuf.length === derived.length && crypto.timingSafeEqual(keyBuf, derived);
}

const pgPool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  : null;
let pgReady = false;

async function ensurePgTable() {
  if (!pgPool || pgReady) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS co2_auth_store (
      id TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at BIGINT NOT NULL
    )
  `);
  pgReady = true;
}

function normalizeStore(raw) {
  const payload = raw && raw.record ? raw.record : raw;
  return {
    users: payload && typeof payload.users === 'object' && payload.users ? payload.users : {},
    sessions: payload && typeof payload.sessions === 'object' && payload.sessions ? payload.sessions : {},
    stats: payload && typeof payload.stats === 'object' && payload.stats ? payload.stats : {}
  };
}

function normalizeInitialStats(username, raw) {
  const clean = String(username || '').trim();
  const isGuest = !clean || /^guest/i.test(clean);
  const hasXp = raw && raw.xp !== undefined && raw.xp !== null && String(raw.xp).trim() !== '' && String(raw.xp).trim() !== '0';
  if (isGuest || hasXp) {
    return {
      kills: String((raw && raw.kills) ?? '0'),
      deaths: String((raw && raw.deaths) ?? '0'),
      xp: String((raw && raw.xp) ?? '0'),
      pp: String((raw && raw.pp) ?? '0'),
      zp: String((raw && raw.zp) ?? '0'),
      sp: String((raw && raw.sp) ?? '0'),
      vp: String((raw && raw.vp) ?? '0')
    };
  }
  return {
    kills: String((raw && raw.kills && raw.kills !== '0') ? raw.kills : '40'),
    deaths: String((raw && raw.deaths && raw.deaths !== '0') ? raw.deaths : '15'),
    xp: '2500',
    pp: String((raw && raw.pp && raw.pp !== '0') ? raw.pp : '10'),
    zp: String((raw && raw.zp && raw.zp !== '0') ? raw.zp : '10'),
    sp: String((raw && raw.sp && raw.sp !== '0') ? raw.sp : '10'),
    vp: String((raw && raw.vp && raw.vp !== '0') ? raw.vp : '10')
  };
}
function getUserStats(store, username) {
  // __co2GuestZeroGuard
  const clean = String(username || '').trim();
  if (!clean || /^guest\d*$/i.test(clean)) {
    return { kills: '0', deaths: '0', xp: '0', pp: '0', zp: '0', sp: '0', vp: '0' };
  }
  const key = clean.toLowerCase();
  const raw = (store && store.stats && store.stats[key]) || {};
  return normalizeInitialStats(username, raw);
}

function getCo2UserStats(store, username) {
  // __co2GuestZeroGuardCo2
  const clean = String(username || '').trim();
  if (!clean || /^guest\d*$/i.test(clean)) {
    return { kills: '0', deaths: '0', xp: '0', pp: '0', zp: '0', sp: '0', vp: '0' };
  }
  const key = clean.toLowerCase();
  const raw = (store && store.stats && store.stats[key]) || {};
  return normalizeInitialStats(username, raw);
}

let co2AuthTableEnsured = false;
async function ensureCo2AuthTable() {
  if (co2AuthTableEnsured) return;
  if (typeof pgPool === 'undefined' || !pgPool) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS co2_auth_store (
      id TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at BIGINT NOT NULL DEFAULT 0
    )
  `);
  co2AuthTableEnsured = true;
}

function normalizeCo2Store(raw) {
  const s = (raw && typeof raw === 'object') ? raw : {};
  return {
    ...s,
    users: (s.users && typeof s.users === 'object') ? s.users : {},
    sessions: (s.sessions && typeof s.sessions === 'object') ? s.sessions : {},
    stats: (s.stats && typeof s.stats === 'object') ? s.stats : {}
  };
}

async function loadAuthStore() {
  if (typeof pgPool !== 'undefined' && pgPool) {
    try {
      await ensureCo2AuthTable();
      const res = await pgPool.query('SELECT payload FROM co2_auth_store WHERE id = $1', ['main']);
      if (res.rows.length > 0) return normalizeCo2Store(res.rows[0].payload);
      return normalizeCo2Store(memoryAuthStore);
    } catch (err) {
      console.error('loadAuthStore pg fallback:', err && err.message ? err.message : err);
      return normalizeCo2Store(memoryAuthStore);
    }
  }
  const url = process.env.AUTH_STORE_URL;
  if (!url) return normalizeCo2Store(memoryAuthStore);
  const headers = process.env.AUTH_STORE_TOKEN
    ? { 'Authorization': 'Bearer ' + process.env.AUTH_STORE_TOKEN, 'X-Master-Key': process.env.AUTH_STORE_TOKEN }
    : {};
  const res = await fetch(url, { headers });
  if (!res.ok) return normalizeCo2Store(memoryAuthStore);
  const data = await res.json();
  return normalizeCo2Store(data);
}

async function saveAuthStore(store) {
  const clean = normalizeCo2Store(store);
  memoryAuthStore = clean;
  if (typeof pgPool !== 'undefined' && pgPool) {
    await ensureCo2AuthTable();
    await pgPool.query(
      `INSERT INTO co2_auth_store (id, payload, updated_at)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
      ['main', JSON.stringify(clean), Date.now()]
    );
    return;
  }
  const url = process.env.AUTH_STORE_URL;
  if (!url) return;
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.AUTH_STORE_TOKEN) {
    headers['Authorization'] = 'Bearer ' + process.env.AUTH_STORE_TOKEN;
    headers['X-Master-Key'] = process.env.AUTH_STORE_TOKEN;
  }
  await fetch(url, { method: 'PUT', headers, body: JSON.stringify(clean) });
}

function buildLoginDone(username, token, stats, countryCode) {
  const st = stats || { kills: '0', deaths: '0', xp: '0', pp: '0', zp: '0', sp: '0', vp: '0' };
  const cc = /^[A-Z]{2}$/.test(String(countryCode || '').trim().toUpperCase())
    ? String(countryCode).trim().toUpperCase()
    : 'IT';
  const continent = cc === 'US' || cc === 'CA' || cc === 'MX' ? 'NA'
    : cc === 'BR' || cc === 'AR' || cc === 'CL' ? 'SA'
    : cc === 'JP' || cc === 'KR' || cc === 'CN' || cc === 'IN' ? 'AS'
    : cc === 'AU' || cc === 'NZ' ? 'OC'
    : 'EU';
  return ['Login Done', '1', 'player', username, '', st.kills, st.deaths, st.xp, cc, continent, 'false', 'false', '', '0', '0', '0', st.pp, st.zp, st.sp, st.vp, token].join('|');
}

const userInfoCache = new Map();
const rankingCache = new Map();
const RANKING_TTL_MS = 10 * 60 * 1000;

const geoIpCache = new Map();
const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function extractClientIp(req) {
  const h = (req && req.headers) || {};
  const xff = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  const raw = xff || String(h['x-real-ip'] || h['cf-connecting-ip'] || (req && req.socket && req.socket.remoteAddress) || '').trim();
  return raw.replace(/^::ffff:/, '');
}

function detectCountryCode(req) {
  const h = (req && req.headers) || {};
  const raw = String(
    h['cf-ipcountry'] ||
    h['x-country-code'] ||
    h['x-vercel-ip-country'] ||
    h['x-render-country'] ||
    h['fly-client-country'] ||
    h['x-geo-country'] ||
    ''
  ).trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(raw) && raw !== 'XX' && raw !== 'T1') return raw;
  const ip = extractClientIp(req);
  if (ip && !ip.startsWith('127.') && !ip.startsWith('10.') && !ip.startsWith('192.168.') && ip !== '::1') {
    const cached = geoIpCache.get(ip);
    if (cached && (Date.now() - cached.ts) < GEO_CACHE_TTL_MS) return cached.cc;
  }
  return 'IT';
}

async function resolveCountryAsync(req) {
  const fast = detectCountryCode(req);
  const h = (req && req.headers) || {};
  const hasHeader = Boolean(String(
    h['cf-ipcountry'] || h['x-country-code'] || h['x-vercel-ip-country'] ||
    h['x-render-country'] || h['fly-client-country'] || h['x-geo-country'] || ''
  ).trim());
  if (hasHeader) return fast;
  const ip = extractClientIp(req);
  if (!ip || ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.') || ip === '::1') {
    return fast;
  }
  const cached = geoIpCache.get(ip);
  if (cached && (Date.now() - cached.ts) < GEO_CACHE_TTL_MS) return cached.cc;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1500);
    const resp = await fetch(`https://ipapi.co/${encodeURIComponent(ip)}/country/`, { signal: ctrl.signal });
    clearTimeout(t);
    if (resp.ok) {
      const cc = (await resp.text()).trim().toUpperCase();
      if (/^[A-Z]{2}$/.test(cc)) {
        geoIpCache.set(ip, { cc, ts: Date.now() });
        return cc;
      }
    }
  } catch (_) {}
  return fast;
}

function getCachedRanking(key) {
  const entry = rankingCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > RANKING_TTL_MS) return null;
  return entry.value;
}


function buildCountryMapFromRankingCache() {
  const map = Object.create(null);
  try {
    for (const [, entry] of rankingCache.entries()) {
      const text = entry && entry.value;
      if (!text || typeof text !== 'string') continue;
      for (const row of text.split('|')) {
        const parts = row.split('/');
        if (parts.length < 2) continue;
        const user = String(parts[1] || parts[0] || '').trim().toLowerCase();
        const cc = String(parts[parts.length - 1] || parts[3] || '').trim().toUpperCase();
        if (user && /^[A-Z]{2}$/.test(cc)) map[user] = cc;
      }
    }
  } catch (_) {}
  return map;
}

function setCachedRanking(key, value) {
  if (!value || !String(value).trim()) return;
  rankingCache.set(key, { value: String(value), ts: Date.now() });
}

const AVATAR_FALLBACK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function api(arena, method, route, fields, res) {
  switch (route) {


    case 'Ranking.php': {
      if (method === 'HEAD') return respond(res, 204, '');
      if (method !== 'POST') return respond(res, 405, '');
      const mode = String(fields.mode || 'GLOBAL').trim().toUpperCase();
      const reqHeaders = (res && res.req && res.req.headers) || {};
      let value = String(fields.value || '').trim();
      if (mode === 'COUNTRY' && !value) {
        const raw = String(reqHeaders['cf-ipcountry'] || reqHeaders['x-country-code'] || '').trim().toUpperCase();
        value = /^[A-Z]{2}$/.test(raw) ? raw : 'IT';
      }
      if (mode === 'CONTINENT' && !value) value = 'EU';
      const offset = Number(fields.offset || 0) || 0;
      const cacheKey = `${mode}|${value}|${offset}`;
      return (async () => {
        try {
          if (typeof officialAvailable === 'function' && officialAvailable() && typeof officialText === 'function') {
            const text = await officialText('Ranking.php', { mode, value, offset });
            if (text && String(text).trim()) {
              setCachedRanking(cacheKey, text);
              return respond(res, 200, text);
            }
          }
        } catch (_) {}
        const cached = getCachedRanking(cacheKey);
        if (cached) return respond(res, 200, cached);
        return respond(res, 200, '0|');
      })();
    }
    case 'Login.php': {
      if (method === 'HEAD') return respond(res, 204, '');
      if (method !== 'POST') return respond(res, 405, '');
    
      return (async () => {
        const name = typeof fields.name === 'string' ? fields.name.trim() : '';
        const password = typeof fields.password === 'string' ? fields.password : '';
        const tokenParam = typeof fields.token === 'string' ? fields.token.trim() : '';
        const isAutoResume = String(fields.auto || '') === '1' || String(fields.resume || '') === '1';
        const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
    
        try {
          const store = await loadAuthStore();
          store.sessions = store.sessions || {};
    
          if (isAutoResume && tokenParam && store.sessions[tokenParam]) {
            const sess = store.sessions[tokenParam];
            const age = Date.now() - Number(sess.updatedAt || 0);
            const sessUser = String(sess.username || '').trim();
            if (sessUser && age <= SESSION_TTL_MS && (!name || name.toLowerCase() === sessUser.toLowerCase())) {
              sess.updatedAt = Date.now();
              await saveAuthStore(store);
              const stats = typeof getUserStats === 'function'
                ? getUserStats(store, sessUser)
                : getCo2UserStats(store, sessUser);
              if (typeof sess.loginPayload === 'string' && sess.loginPayload.startsWith('Login Done|')) {

                return respond(res, 200, sess.loginPayload);

              }

              return respond(res, 200, buildLoginDone(sessUser, tokenParam, stats, detectCountryCode(req)));
            }
          }
    
          if (!name || !password) {
            return respond(res, 400, 'Missing username or password');
          }
    
          const attachSessionToken = async (rawText, fallbackUsername) => {
            const txt = String(rawText || '').trim();
            if (!txt.startsWith('Login Done|')) return txt;
            const parts = txt.split('|');
            const user = String(parts[3] || fallbackUsername || name).trim() || name;
            const existing = String(parts[parts.length - 1] || '').trim();
            const sessionToken = (existing && existing !== '0')
              ? existing
              : crypto.randomBytes(24).toString('hex');
            const normalizedLine = (existing && existing !== '0')
          ? txt
          : (() => { parts[parts.length - 1] = sessionToken; return parts.join('|'); })();
        store.sessions[sessionToken] = {
          username: user,
          updatedAt: Date.now(),
          loginPayload: normalizedLine
        };
        await saveAuthStore(store);
        return normalizedLine;
          };
    
          if (officialAvailable()) {
            if (typeof fields.hash !== 'string' || !fields.hash) {
              return respond(res, 400, 'Missing login hash');
            }
            try {
              const text = await officialText('Login.php', {
                name, password, hash: fields.hash
              });
              if (text && text.trim()) {
                const finalText = await attachSessionToken(text, name);
                return respond(res, 200, finalText);
              }
              return respond(res, 502, 'Official login unavailable.');
            } catch (err) {
              console.error('Official login failed:', err.message);
              return respond(res, 502, 'Official login unavailable. Try again later.');
            }
          }
    
          const user = store.users && store.users[name.toLowerCase()];
          if (!user) return respond(res, 200, 'Username does not exist');
          if (!verifyPassword(password, user.passwordHash)) {
            return respond(res, 200, 'Password is incorrect');
          }
    
          const token = crypto.randomBytes(24).toString('hex');
          store.sessions[token] = {
            username: user.username,
            updatedAt: Date.now()
          };
          await saveAuthStore(store);
    
          const stats = typeof getUserStats === 'function'
            ? getUserStats(store, user.username)
            : getCo2UserStats(store, user.username);
          return respond(
            res,
            200,
            buildLoginDone(user.username, token, stats, await (async () => { try { return await resolveCountryAsync(req); } catch (_) { return detectCountryCode(req); } })())
          );
        } catch (err) {
          console.error('Login.php error:', err.message);
          return respond(res, 500, 'Login error');
        }
      })();
    }
    case 'SaveMap.php': {
      if (method === 'HEAD') return respond(res, 204, '');
      if (method !== 'POST') return respond(res, 405, '');
      const required = ['user', 'password', 'id', 'MapName', 'GameMode', 'MapSettings', 'MapObjects', 'ObjectsCount', 'hash'];
      if (required.some(key => typeof fields[key] !== 'string' && typeof fields[key] !== 'number')) {
        return respond(res, 400, 'Invalid map data.');
      }
      let settings, objects;
      try {
        settings = JSON.parse(fields.MapSettings);
        objects = JSON.parse(fields.MapObjects);
      } catch {
        return respond(res, 400, 'Invalid map data.');
      }
      if (!settings || typeof settings !== 'object' || Array.isArray(settings) || !Array.isArray(objects) ||
          !Number.isInteger(Number(fields.ObjectsCount)) || Number(fields.ObjectsCount) !== objects.length ||
          !String(fields.MapName).trim() || !String(fields.GameMode).trim()) {
        return respond(res, 400, 'Invalid map data.');
      }
      if (!officialAvailable()) return respond(res, 503, 'Official map saving unavailable.');
      const forwarded = Object.fromEntries(required.map(key => [key, String(fields[key])]));
      if (typeof fields.cg_token === 'string') forwarded.cg_token = fields.cg_token;
      return (async () => {
        try {
          const text = await officialText('SaveMap.php', forwarded, OFFICIAL_SAVE_TIMEOUT_MS);
          return respond(res, 200, text);
        } catch (error) {
          console.error('Official map save failed', error.message);
          return respond(res, 502, 'Official map saving unavailable. Try again later.');
        }
      })();
    }
    case 'GetParkourRecords.php':
case 'GetAllParkourRecords.php': {
  try {
    const q = (typeof url !== 'undefined' && url && url.searchParams) ? url.searchParams : new URLSearchParams('');
    const reqMapId = Number(q.get('mapid'));
    const list = [];
    if (globalThis.__co2ParkourRecords && typeof globalThis.__co2ParkourRecords.values === 'function') {
      for (const entry of globalThis.__co2ParkourRecords.values()) {
        if (!entry) continue;
        if (!Number.isFinite(reqMapId) || reqMapId <= 0 || Number(entry.mapid) === reqMapId) {
          list.push({
            username: String(entry.username || 'Guest'),
            time: Number(entry.time) || 0,
            mapid: Number(entry.mapid) || 0
          });
        }
      }
    }
    list.sort((a, b) => a.time - b.time);
    return respond(res, 200, JSON.stringify(list.slice(0, 10)), json);
  } catch {
    return respond(res, 200, '[]', json);
  }
}
case 'CheckMapExpired.php':
  return respond(res, 200, JSON.stringify({ expired: false }), json);
case 'PreParkourV2.php': {
  try {
    const q = (typeof url !== 'undefined' && url && url.searchParams) ? url.searchParams : new URLSearchParams('');
    const bodyFields = (fields && typeof fields === 'object') ? fields : {};
    const username = String(bodyFields.username ?? q.get('username') ?? 'Guest').trim() || 'Guest';
    const mapid = Number(bodyFields.mapid ?? q.get('mapid'));
    const timeVal = Number(bodyFields.time ?? q.get('time'));
    if (!Number.isFinite(mapid) || mapid <= 0 || !Number.isFinite(timeVal) || timeVal <= 0) {
      return respond(res, 400, JSON.stringify({ ok: false, error: 'Invalid parkour parameters' }), json);
    }
    if (!globalThis.__co2ParkourRecords) {
  globalThis.__co2ParkourRecords = new Map();
  try {
    const fsP = require("node:fs"), pathP = require("node:path");
    const recFile = pathP.join(process.cwd(), "data", "parkour-records.json");
    if (fsP.existsSync(recFile)) {
      const arr = JSON.parse(fsP.readFileSync(recFile, "utf8"));
      if (Array.isArray(arr)) for (const e of arr) if (e && e.mapid && e.username) globalThis.__co2ParkourRecords.set(String(e.mapid) + ":" + String(e.username).toLowerCase(), e);
    }
  } catch {}
}
    const key = String(mapid) + ':' + username.toLowerCase();
    const prevEntry = globalThis.__co2ParkourRecords.get(key);
    const prevTime = prevEntry ? prevEntry.time : Infinity;
    const isRecord = timeVal < prevTime;
    const bestTime = isRecord ? timeVal : prevTime;
    globalThis.__co2ParkourRecords.set(key, {
      mapid,
      username,
      time: bestTime,
      updatedAt: Date.now()
    });
    const expires = Math.floor(Date.now() / 1000) + 300;
    try { const fsP = require("node:fs"), pathP = require("node:path"); const dirP = pathP.join(process.cwd(), "data"); fsP.mkdirSync(dirP, { recursive: true }); fsP.writeFileSync(pathP.join(dirP, "parkour-records.json"), JSON.stringify(Array.from(globalThis.__co2ParkourRecords.values()), null, 2)); } catch {}
    const sig = Buffer.from(username + ':' + mapid + ':' + bestTime + ':' + expires).toString('base64url');
    return respond(res, 200, JSON.stringify({
      ok: true,
      username,
      mapid,
      time: timeVal,
      bestTime,
      isRecord,
      expires,
      sig
    }), json);
  } catch (err) {
    console.error('PreParkourV2.php error:', err && err.message ? err.message : err);
    return respond(res, 200, JSON.stringify({ ok: true, expires: Math.floor(Date.now() / 1000) + 300, sig: 'ok' }), json);
  }
}
case 'UploadGameCapture.php': {
  try {
    const fsMod = require('node:fs');
    const pathMod = require('node:path');
    const q = (typeof url !== 'undefined' && url && url.searchParams) ? url.searchParams : new URLSearchParams('');
    const bodyFields = (typeof fields !== 'undefined' && fields && typeof fields === 'object') ? fields : {};
    const user = String(bodyFields.user ?? q.get('user') ?? 'Guest').trim() || 'Guest';
    const mapname = String(bodyFields.mapname ?? q.get('mapname') ?? 'Arena').trim() || 'Arena';
    const mapid = String(bodyFields.mapid ?? q.get('mapid') ?? '0').trim() || '0';
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const formattedDate = now.getUTCFullYear() + '-' + pad(now.getUTCMonth() + 1) + '-' + pad(now.getUTCDate()) + ' ' + pad(now.getUTCHours()) + ':' + pad(now.getUTCMinutes()) + ':' + pad(now.getUTCSeconds()) + ' UTC';

    const dataDir = pathMod.join(process.cwd(), 'data');
    const capDir = pathMod.join(dataDir, 'captures');
    const storePath = pathMod.join(dataDir, 'captures.json');
    fsMod.mkdirSync(capDir, { recursive: true });

    const capId = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    let hasImage = false;
    let imgBuf = null;
    if (Buffer.isBuffer(bodyFields._rawJpegBuf) && bodyFields._rawJpegBuf.length > 100) {
      imgBuf = bodyFields._rawJpegBuf;
    } else {
      const rawFile = bodyFields.theFile ?? bodyFields.file ?? null;
      if (Buffer.isBuffer(rawFile) && rawFile.length > 100) {
        const soi = rawFile.indexOf(Buffer.from([0xff, 0xd8]));
        imgBuf = soi >= 0 ? rawFile.subarray(soi) : rawFile;
      } else if (typeof rawFile === 'string' && rawFile.length > 100) {
        if (rawFile.startsWith('data:image/')) {
          const b64 = rawFile.split(',')[1] || '';
          if (b64) imgBuf = Buffer.from(b64, 'base64');
        } else {
          const b = Buffer.from(rawFile, 'latin1');
          const soi = b.indexOf(Buffer.from([0xff, 0xd8]));
          imgBuf = soi >= 0 ? b.subarray(soi) : b;
        }
      }
    }
    if (imgBuf && imgBuf.length > 100 && imgBuf.length <= 1500000) {
      fsMod.writeFileSync(pathMod.join(capDir, capId + '.jpg'), imgBuf);
      hasImage = true;
    }

    let list = [];
    try {
      if (fsMod.existsSync(storePath)) {
        const parsed = JSON.parse(fsMod.readFileSync(storePath, 'utf8'));
        if (Array.isArray(parsed)) list = parsed;
      }
    } catch {}

    list.unshift({
      id: capId,
      user,
      mapname,
      mapid,
      formattedDate,
      hasImage
    });
    if (list.length > 25) list.length = 25;
    fsMod.writeFileSync(storePath, JSON.stringify(list, null, 2), 'utf8');
    globalThis.__co2Captures = list;
    return respond(res, 200, '[color="#5bdb29"]Screenshot saved (' + mapname + ')![/color]');
  } catch (err) {
    console.error('UploadGameCapture error:', err && err.message ? err.message : err);
    return respond(res, 200, '[color="#5bdb29"]Screenshot saved![/color]');
  }
}
case 'ViewCaptures.php': {
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const storePath = pathMod.join(process.cwd(), 'data', 'captures.json');
  let items = Array.isArray(globalThis.__co2Captures) ? globalThis.__co2Captures : [];
  if (!items.length) {
    try {
      if (fsMod.existsSync(storePath)) {
        const parsed = JSON.parse(fsMod.readFileSync(storePath, 'utf8'));
        if (Array.isArray(parsed)) items = parsed;
      }
    } catch {}
  }
  const esc = (str) => String(str ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const cards = items.length
    ? items.map(c => {
        const imgTag = c.hasImage && c.id
          ? '<img src="/content/_PHP/capture-img?id=' + encodeURIComponent(c.id) + '" alt="Screenshot" style="display:block;width:100%;max-width:480px;height:auto;border-radius:8px;border:1px solid #2e3748;margin-bottom:10px;" />'
          : '<div style="width:100%;max-width:480px;padding:24px;text-align:center;background:#1c222d;border-radius:8px;color:#9aa4b2;margin-bottom:10px;">Photo unavailable</div>';
        const whenText = esc(c.formattedDate || c.time || '');
        return '<div style="background:#1a202c;border:1px solid #2d3748;border-radius:10px;padding:14px;margin-bottom:16px;max-width:500px;">'
          + imgTag
          + '<div style="font-size:15px;font-weight:700;color:#fff;margin-bottom:4px;">Player: ' + esc(c.user) + '</div>'
          + '<div style="font-size:14px;color:#cbd5e1;margin-bottom:4px;">Map: ' + esc(c.mapname) + ' (ID ' + esc(c.mapid) + ')</div>'
          + '<div style="font-size:13px;color:#94a3b8;">Date &amp; time: ' + whenText + '</div>'
          + '</div>';
      }).join('')
    : '<p style="color:#94a3b8;">No screenshots uploaded yet. Press F9 or use the camera button in-game.</p>';
  return respond(res, 200, '<!doctype html><html><head><meta charset="utf-8"><title>Captures</title></head><body style="background:#11151c;color:#f1f5f9;font-family:sans-serif;padding:24px;"><h2 style="margin-top:0;">Captures</h2>' + cards + '</body></html>', 'text/html; charset=utf-8');
}
    case 'GetServers.php':
      return respond(res, 200, 'community|' + arena.players + '|EU|2/');
    case 'GetCountry.php':
      return respond(res, 200, '|EU');
    case 'UpdateServerPlayers.php':
    case 'CreateEvent.php':
    case 'GetRoomLastMessage.php':
      return respond(res, 200, '');
    case 'GetOptions.php':
      return respond(res, 200, gameOptions, json);
    case 'GetMapList.php': {
      const local = localMapList(fields);
      const reqMode = String(fields.mode || '').toLowerCase();
      const queryFields = { ...fields };
      if (reqMode !== 'mymaps') {
        delete queryFields.author;
        delete queryFields.authorId;
      }
      if (officialAvailable()) {
        return (async () => {
          try {
            const text = await officialText('GetMapList.php', queryFields);
            if (looksLikeMapList(text)) {
              const officialEntries = text.split('/').map(x => x.trim()).filter(Boolean);
              const localEntries = local.split('/').map(x => x.trim()).filter(Boolean);
              if (officialEntries.length <= 4 && localEntries.length > officialEntries.length) {
                const seen = new Set(officialEntries.map(e => e.split('|')[0]));
                const merged = [...officialEntries];
                for (const entry of localEntries) {
                  const id = entry.split('|')[0];
                  if (!seen.has(id)) {
                    seen.add(id);
                    merged.push(entry);
                  }
                }
                return respond(res, 200, merged.join('/') + '/');
              }
              return respond(res, 200, text);
            }
          } catch {}
          return respond(res, 200, local);
        })();
      }
      return respond(res, 200, local);
    }
    case 'GetMap.php': {
      if (officialAvailable()) {
        return (async () => {
          try {
            const text = await officialText('GetMap.php', fields);
            if (looksLikeMap(text)) {
              const map = officialMap(text);
              if (map && Array.isArray(map.objects)) {
                arena.register(map);
                return respond(res, 200, text);
              }
              console.error('Official GetMap response could not be registered for map', fields.id);
            } else {
              console.error('Official GetMap returned invalid data for map', fields.id);
            }
          } catch (error) {
            console.error('Official GetMap failed for map', fields.id, error.message);
          }
          return respond(res, ...localMap(fields));
        })();
      }
      return respond(res, ...localMap(fields));
    }
    case 'Register.php': {
      if (method === 'HEAD') return respond(res, 204, '');
      if (method !== 'POST') return respond(res, 405, '');
      return (async () => {
        try {
          const name = typeof fields.name === 'string' ? fields.name.trim() : '';
          const password = typeof fields.password === 'string' ? fields.password : '';
          if (!validAuthName(name)) return respond(res, 200, 'Invalid username');
          if (password.length < 3) return respond(res, 200, 'Password too short');
          const store = await loadAuthStore();
          const key = name.toLowerCase();
          if (store.users[key]) return respond(res, 200, 'Duplicate entry');
          store.users[key] = { username: name, passwordHash: hashPassword(password) };
          await saveAuthStore(store);
          return respond(res, 200, 'Success');
        } catch (err) {
          console.error('Register.php error:', err.message);
          return respond(res, 500, 'Failed');
        }
      })();
    }
    case 'Session.php': {
      return (async () => {
        try {
          const token = typeof fields.token === 'string' ? fields.token.trim() : '';
          if (!token) return respond(res, 200, 'Invalid session');
          const store = await loadAuthStore();
          const sess = store.sessions[token];
          if (!sess || !sess.username) return respond(res, 200, 'Invalid session');
          return respond(res, 200, buildLoginDone(sess.username, token, getUserStats(store, sess.username), detectCountryCode(req)));
        } catch (err) {
          console.error('Session.php error:', err.message);
          return respond(res, 500, 'Session error');
        }
      })();
    }
    case 'GetXP.php': {
      if (method === 'HEAD') return respond(res, 204, '');
      if (method !== 'POST') return respond(res, 405, '');
      return (async () => {
        try {
          const name = typeof fields.name === 'string' ? fields.name.trim() : '';
          const store = await loadAuthStore();
          const st = getUserStats(store, name);
          return respond(res, 200, ['Login Done', st.xp, st.pp, st.zp, st.sp, st.vp].join('|'));
        } catch (err) {
          console.error('GetXP.php error:', err.message);
          return respond(res, 200, 'Login Done|0|0|0|0|0');
        }
      })();
    }
    case 'SearchPlayer.php': {
      if (method === 'HEAD') return respond(res, 204, '');
      if (method !== 'POST') return respond(res, 405, '');
      return (async () => {
        try {
          const rawQuery = typeof fields.name === 'string'
            ? fields.name
            : (typeof fields.search === 'string' ? fields.search : (typeof fields.query === 'string' ? fields.query : ''));
          const q = rawQuery.trim().toLowerCase();
          const store = await loadAuthStore();
          const localMatches = Object.values(store.users || {})
            .filter(u => u && u.username && (!q || String(u.username).toLowerCase().includes(q)))
            .map(u => {
              const st = (store.stats && store.stats[String(u.username || '').toLowerCase()]) ? getCo2UserStats(store, u.username) : getUserStats(store, u.username);
              return [u.username, st.xp, st.kills, st.deaths].join('|');
            });

          if (typeof officialAvailable === 'function' && officialAvailable() && typeof officialText === 'function') {
            try {
              const officialRes = await officialText('SearchPlayer.php', fields);
              if (officialRes && officialRes.trim()) {
                return respond(res, 200, officialRes);
              }
            } catch (_) {}
          }

          return respond(res, 200, localMatches.join('\n'));
        } catch (err) {
          console.error('SearchPlayer.php error:', err.message);
          return respond(res, 200, '');
        }
      })();
    }
    case 'GetUserInfo.php': {
      if (method === 'HEAD') return respond(res, 204, '');
      if (method !== 'POST') return respond(res, 405, '');
      return (async () => {
        try {
          const rawId = typeof fields.id === 'string' ? fields.id.trim() : String(fields.id || '').trim();
          const hash = typeof fields.hash === 'string' ? fields.hash.trim() : '';
          const reqName = [fields.name, fields.username, fields.user, fields.player, fields.target]
            .find(v => typeof v === 'string' && v.trim().length > 0)?.trim() || '';
          const cacheKey = [rawId.toLowerCase(), reqName.toLowerCase(), hash].filter(Boolean).join('|');

          if (!reqName && rawId && typeof officialAvailable === 'function' && officialAvailable() && typeof officialText === 'function') {
            try {
              const officialRes = await officialText('GetUserInfo.php', { id: rawId, hash });
              if (officialRes && String(officialRes).trim() && !String(officialRes).startsWith('Login Done|')) {
                userInfoCache.set(cacheKey, { value: String(officialRes).trim(), ts: Date.now() });
                return respond(res, 200, String(officialRes).trim());
              }
            } catch (_) {}
          }

          if (cacheKey && userInfoCache.has(cacheKey)) {
            const cached = userInfoCache.get(cacheKey);
            if (cached && Date.now() - cached.ts <= RANKING_TTL_MS) {
              const parts = String(cached.value || '').split('|');
              const looksZero = parts.length >= 7 && parts[4] === '0' && parts[5] === '0' && parts[6] === '0';
              if (!looksZero) return respond(res, 200, cached.value);
            }
          }

          const store = await loadAuthStore();
          const token = typeof fields.token === 'string' ? fields.token.trim() : '';
          let targetUser = [fields.name, fields.username, fields.user, fields.player, fields.target]
            .find(v => typeof v === 'string' && v.trim().length > 0)?.trim() || '';

          if (!targetUser && token && store.sessions && store.sessions[token]) {
            targetUser = store.sessions[token].username || '';
          }

          if (!targetUser && rawId) {
            const byIdKey = Object.keys(store.users || {}).find(k => String(store.users[k]?.id || '') === rawId);
            if (byIdKey) targetUser = store.users[byIdKey].username;
          }

            const candidate = String(targetUser || rawId || '').trim();
            const isGuestTarget = !candidate || /^guest[_-]?\d*$/i.test(candidate);
            if (isGuestTarget) {
              const guestLabel = candidate || 'Guest';
              const cc = detectCountryCode(req);
              return respond(
                res,
                200,
                [rawId || '0', '', guestLabel, 'Guest', 0, 0, 0, cc, '', ''].join('|')
              );
            }

            const targetLower = String(targetUser || '').toLowerCase();
            const matchedKey = Object.keys(store.users || {}).find(k => k.toLowerCase() === targetLower);
            if (!matchedKey && rawId) {
              const cc = detectCountryCode(req);
              const displayName = reqName || `Player ${rawId}`;
              return respond(
                res,
                200,
                [rawId || '0', '', displayName, 'Player', 0, 0, 0, cc, '', ''].join('|')
              );
            }
            const u = (matchedKey && store.users[matchedKey]) || { username: targetUser };
            const st = getCo2UserStats(store, u.username);
            const cc = detectCountryCode(req);
            // GetUserInfo.php must return the profile tuple consumed by GameController.OpenUserInfo:
            // id | avatar | username | rank | kills | deaths | xp | country | clan | flag
            const profile = [
              rawId || '0',
              '',
              u.username || targetUser,
              'Player',
              st.kills,
              st.deaths,
              st.xp,
              cc,
              '',
              ''
            ].join('|');
            return respond(res, 200, profile);
        } catch (err) {
          console.error('GetUserInfo.php error:', err.message);
          return respond(res, 200, 'Login Done|1|player|player|0|0|0|0|IT|EU|false|false|0|0|0|0|0|0|0|0|0');
        }
      })();
    }
    default:
      return respond(res, 404, 'This service is unavailable on the community server.');
  }
}

async function request(arena, req, res, clientOrigin) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  let url, pathname;
  try {
    url = new URL(req.url, 'http://localhost');
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return respond(res, 400, 'Invalid URL');
  }
  if (/[\x00-\x1f\\:]/.test(pathname) || pathname.split('/').includes('..')) return respond(res, 400, 'Invalid path');
  if (clientOrigin && req.headers.origin === clientOrigin &&
      (pathname.startsWith('/content/_PHP/') || pathname.startsWith('/api/') || pathname === '/healthz')) {
    res.setHeader('Access-Control-Allow-Origin', clientOrigin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With');
      res.setHeader('Access-Control-Max-Age', '600');
      return respond(res, 204, '');
    }
  }
  if (pathname === '/content/_PHP/capture-img') {
  try {
    const capId = String(url.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const imgPath = require('node:path').join(process.cwd(), 'data', 'captures', capId + '.jpg');
    if (capId && fs.existsSync(imgPath)) {
      const buf = fs.readFileSync(imgPath);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 200;
      return res.end(buf);
    }
  } catch {}
  return respond(res, 404, 'Not found');
}
if (pathname.startsWith('/content/_PHP/')) {
    if (!['GET','HEAD','POST'].includes(req.method)) return respond(res, 405, '');
    let fields;
    try {
      let preCaptureBuf = null;
  if (pathname.endsWith('/UploadGameCapture.php')) {
    preCaptureBuf = await new Promise((resolve) => {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total <= 1600000) chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => resolve(null));
    });
  }
      fields = await params(req, url, (pathname.endsWith('/SaveMap.php') || pathname.endsWith('/UploadGameCapture.php')) ? MAX_MAP_UPLOAD_BYTES : 8192);
      if (preCaptureBuf && preCaptureBuf.length > 100) {
    if (!fields || typeof fields !== 'object') fields = {};
    const soi = preCaptureBuf.indexOf(Buffer.from([0xff, 0xd8]));
    fields._rawJpegBuf = soi >= 0 ? preCaptureBuf.subarray(soi) : preCaptureBuf;
  }

    } catch (error) {
      return respond(res, error instanceof RangeError ? 413 : 400, 'Invalid request');
    }
    return api(arena, req.method, pathname.slice('/content/_PHP/'.length), fields, res);
  }
  if (pathname === '/api/auth/mp-ticket' && req.method === 'OPTIONS') return respond(res, 204, '');
  if (pathname !== '/api/auth/mp-ticket' && req.method !== 'GET' && req.method !== 'HEAD') return respond(res, 405, '');
  if (pathname === '/api/countries') {
    const map = buildCountryMapFromRankingCache();
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const user = String(urlObj.searchParams.get('user') || '').trim().toLowerCase();
    if (user && !map[user]) {
      map[user] = detectCountryCode(req);
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return respond(res, 200, JSON.stringify({ countries: map }));
  }

  if (pathname === '/api/version') {
    const origin = req.headers.origin;
    if (origin === 'http://localhost:8080' || origin === 'http://127.0.0.1:8080') {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    return respond(res, 200, JSON.stringify({game:'combat-online-2', infiniteRespawn:true}), json);
  }
  if (pathname === '/healthz') return respond(res, 200, JSON.stringify({ok:true, rooms:arena.rooms.size, players:arena.players}), json);
  if (pathname === '/api/auth/mp-ticket-key') {
    return respond(res, 200, JSON.stringify({ ok: true, jwk: getPublicTicketKeyJwk() }), json);
  }
  if (pathname === '/api/auth/mp-ticket') {
    if (req.method === 'OPTIONS') return respond(res, 204, '');
    if (req.method !== 'POST') return respond(res, 405, JSON.stringify({ ok: false, error: 'method_not_allowed' }), json);
    return (async () => {
      try {
        const rawBody = await new Promise((resolve, reject) => {
          let total = 0;
          const chunks = [];
          req.on('data', (chunk) => {
            total += chunk.length;
            if (total > 16384) {
              reject(new RangeError('Body too large'));
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          req.on('error', reject);
        });
        let parsed = {};
        try { parsed = JSON.parse(rawBody || '{}'); } catch (_) {}
        let token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
        if (!token && req.headers && req.headers.cookie) {
          const m = String(req.headers.cookie).match(/(?:^|;\s*)co2_auth_session=([^;]+)/);
          if (m) {
            try {
              const c = JSON.parse(decodeURIComponent(m[1]));
              if (c && typeof c.token === 'string') token = c.token.trim();
            } catch (_) {}
          }
        }
        if (!token) {
          if (parsed && (parsed.guest === true || parsed.kind === 'guest')) {
            const rawGuest = typeof parsed.username === 'string' ? parsed.username.trim() : '';
            const guestName = /^Guest[\d_-]{1,11}$/i.test(rawGuest)
              ? rawGuest
              : ('Guest' + String(crypto.randomInt(1000, 999999)));
            const ticket = issueMpTicket({ username: guestName, kind: 'guest', scope: 'mp-guest', ttlSec: 60 });
            return respond(res, 200, JSON.stringify({ ok: true, username: guestName, kind: 'guest', ticket, expiresInSec: 60 }), json);
          }
          return respond(res, 401, JSON.stringify({ ok: false, error: 'missing_token' }), json);
        }
        const store = await loadAuthStore();
        const sess = store.sessions && store.sessions[token];
        const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
        const age = sess ? (Date.now() - Number(sess.updatedAt || 0)) : Infinity;
        const sessUser = sess ? String(sess.username || '').trim() : '';
        if (!sess || !sessUser || age > SESSION_TTL_MS) {
          return respond(res, 401, JSON.stringify({ ok: false, error: 'invalid_session' }), json);
        }
        const ticket = issueMpTicket({ username: sessUser, kind: 'account', scope: typeof parsed.scope === 'string' ? parsed.scope : 'mp', ttlSec: 60 });
        return respond(res, 200, JSON.stringify({ ok: true, username: sessUser, kind: 'account', ticket, expiresInSec: 60 }), json);
      } catch (err) {
        console.error('mp-ticket error:', err && err.message ? err.message : err);
        return respond(res, 500, JSON.stringify({ ok: false, error: 'ticket_error' }), json);
      }
    })();
  }
  if (pathname === '/api/rooms') return respond(res, 200, JSON.stringify(arena.list()), json);
  if (pathname === '/api/status') return respond(res, 200, JSON.stringify(arena.status()), json);
  if (pathname === '/api/server-config') {
    let cfg = { serverUrl: 'https://combat-online-2-server-q5no.onrender.com/' };
    try { cfg = JSON.parse(fs.readFileSync(path.join(root, 'public', 'server-config.json'), 'utf8')); } catch (_) {}
    if (process.env.PUBLIC_SERVER_URL) cfg.serverUrl = process.env.PUBLIC_SERVER_URL;
    res.setHeader('Cache-Control', 'no-store');
    return respond(res, 200, JSON.stringify(cfg), json);
  }
  if (pathname === '/') {
    return res.writeHead(302, {Location:version + url.search, 'Cache-Control':'no-store'}).end();
  }
  if ( pathname === '/index.html' || pathname === version.slice(0, -1)) {
    return res.writeHead(302, {Location: version + url.search, 'Cache-Control':'no-store'}).end();
  }
  if (pathname === '/favicon.ico') pathname = '/favicon.svg';
  if (pathname.endsWith('/')) pathname += 'index.html';
  const served = await serveFile(req, res, root, pathname);
  if (served) return true;
  const allowedOfficialAsset = /^\/content\/(?:_Upload|images)\//.test(pathname) ||
    /^\/content\/_Mods\/CHARACTERS(?:_TEXTURES)?\/[^/]+$/.test(pathname) ||
    /^\/content\/_Images\/Mods\/[^/]+$/.test(pathname);
  if (!allowedOfficialAsset) return respond(res, 404, 'Not found');
  // __co2AvatarLoopGuard: prova cache locale (dist/public) e su errore/502 risponde con SVG placeholder
  const localCandidates = [
    path.join(__dirname, '../dist', pathname),
    path.join(__dirname, '../public', pathname)
  ];
  for (const candidate of localCandidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const type = types[path.extname(pathname).toLowerCase()] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
        fs.createReadStream(candidate).pipe(res);
        return;
      }
    } catch (_) {}
  }
  if (!officialAvailable()) {
    if (/\/avatars\//i.test(pathname)) return sendAvatarFallbackSvg(res);
    return respond(res, 404, 'Not found');
  }

  // Vistas previas y avatares del catálogo oficial: se descargan una vez y se
  // guardan en public para las siguientes compilaciones.
  for (const address of [officialAddress, ...OFFICIAL_ADDRESSES.filter(item => item !== officialAddress)]) {
    try {
      const file = await requestOfficialBinary(pathname, address);
      officialAddress = address;
      const copy = path.join(__dirname, '../public', pathname);
      fs.mkdirSync(path.dirname(copy), {recursive: true});
      fs.writeFileSync(copy, file.body);
      const type = types[path.extname(pathname).toLowerCase()] || file.type || 'application/octet-stream';
      res.writeHead(200, {'Content-Type': type, 'Cache-Control': 'public, max-age=604800'}).end(file.body);
      return true;
    } catch {}
  }
  return false;
}

async function serveFile(req, res, root, pathname) {
  const file = path.resolve(root, '.' + pathname);
  const type = types[path.extname(file).toLowerCase()];
  if (!file.startsWith(root + path.sep) || !type) return false;
  let target = file;
  let stat = await fs.promises.stat(file).catch(() => null);
  if (!stat?.isFile()) return false;
  if (stat.size >= 2048 && /\.(?:js|json|css|html|glb|wasm)$/i.test(file) &&
      /(?:^|,)\s*br\s*(?:;\s*q=(?:1(?:\.0*)?|0?\.\d*[1-9]\d*)\s*)?(?:$|,)/i.test(req.headers['accept-encoding'] || '')) {
    const sidecar = await fs.promises.stat(file + '.br').catch(() => null);
    if (sidecar?.isFile() && sidecar.mtimeMs >= stat.mtimeMs) {
      target = file + '.br';
      stat = sidecar;
    }
  }
  const tag = '"' + stat.size.toString(16) + '-' + Math.floor(stat.mtimeMs).toString(16) + '"';
  const immutable = pathname.startsWith(version + 'files/assets/');
  res.setHeader('Cache-Control', immutable ? 'public, max-age=604800' : 'no-cache');
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('ETag', tag);
  if (req.headers['if-none-match'] === tag) return res.writeHead(304).end();
  if (target !== file) res.setHeader('Content-Encoding', 'br');
  res.writeHead(200, {'Content-Type':type, 'Content-Length':stat.size});
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(target);
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy()).pipe(res);
  return true;
}

function allowedOrigin(req, clientOrigin) {
  if (clientOrigin && req.headers.origin === clientOrigin) return true;
  try {
    const origin = new URL(req.headers.origin);
    return ['http:', 'https:'].includes(origin.protocol) && origin.origin === req.headers.origin &&
      origin.host === req.headers.host;
  } catch { return false; }
}

function createServer(options = {}) {
  const clientOrigin = publicOrigin(options.clientOrigin ?? process.env.CLIENT_ORIGIN, 'CLIENT_ORIGIN');
  const arena = new Arena({...options, verifyMpTicket: options.verifyMpTicket ?? verifyAndConsumeMpTicket});
  const server = http.createServer((req, res) => {
    request(arena, req, res, clientOrigin).catch(error => {
      console.error('HTTP request failed', error.message);
      if (!res.headersSent) respond(res, 500, 'Internal error');
      else res.destroy();
    });
  });
  const wss = new WebSocketServer({noServer:true, maxPayload:4096, perMessageDeflate:false});
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (req.url !== '/play' || !allowedOrigin(req, clientOrigin) || wss.clients.size >= 96) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, client => wss.emit('connection', client, req));
  });
  wss.on('connection', socket => {
    const peer = arena.connect(packet => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 2 * 1024 * 1024) { console.log('[WS BUF_TERM]', { uid: peer.user?.id, roomId: peer.room?.id, buf: socket.bufferedAmount }); return socket.terminate(); }
      socket.send(JSON.stringify(packet));
    });
    let count = 0, since = Date.now();
    socket.alive = true;
    socket.on('pong', () => {socket.alive = true; socket._missedPongs = 0;});
    socket.on('message', (buffer, binary) => {
      const now = Date.now();
      if (now - since >= 1000) { count = 0; since = now; }
      if (++count > 240 || binary) { console.log('[WS RATE_LIMIT]', { uid: peer.user?.id, roomId: peer.room?.id, count, binary }); return socket.close(1008, 'Message limit'); }
      let packet;
      try { packet = JSON.parse(buffer.toString()); }
      catch { return socket.close(1007, 'Invalid JSON'); }
      if (packet?.t === 'ping' && Number.isFinite(packet.time)) {
        return socket.send(JSON.stringify({t:'pong', time:packet.time}));
      }
      arena.receive(peer, packet, now);
    });
    socket.on('error', () => socket.terminate());
    socket.on('close', (code, reason) => {
      console.log('[WS CLOSE]', { uid: peer.user?.id, roomId: peer.room?.id, code, reason: reason?.toString?.() || '' });
      arena.disconnect(peer);
    });
    const timeout = setTimeout(() => {
      if (!peer.room) socket.close(1008, 'Join timeout');
    }, 20000);
    socket.on('close', () => clearTimeout(timeout));
  });
  const clock = setInterval(() => arena.tick(), 200);
  const pulse = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) { ws.alive = false; ws.ping(); }
    }
  }, 25000);
  clock.unref();
  pulse.unref();
  server.on('close', () => {
    clearInterval(clock);
    clearInterval(pulse);
    wss.close();
  });
  function close() {
    for (const socket of wss.clients) socket.terminate();
    return new Promise(resolve => server.close(resolve));
  }
  return {server, arena, wss, close};
}

module.exports = {createServer, serveFile};
