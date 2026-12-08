import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createReadStream, existsSync, mkdirSync} from 'node:fs';
import {stat} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve, sep, extname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import worker, {PlayerProfile, PlayerMarket, Rankings, Seasons} from '../worker/index.mjs';
import {namespaces} from './durable.mjs';
import {importIfPresent} from './import.mjs';

const env = {...process.env};
const dataDir = resolve(env.DATA_DIR || 'data');
mkdirSync(dataDir, {recursive: true});
const lock = new DatabaseSync(join(dataDir, 'server-lock.sqlite'));
try { lock.exec('BEGIN EXCLUSIVE'); }
catch { throw Error('Another Avtodvor process is using this data volume'); }
await importIfPresent(dataDir);
const root = join(dataDir, 'state');
const port = Number(env.PORT || 3000);
const origin = new URL(env.PUBLIC_BASE_URL || 'http://localhost:' + port);
if (env.AVTODVOR_ADMIN_ID && !/^\d+$/.test(env.AVTODVOR_ADMIN_ID)) throw Error('Invalid AVTODVOR_ADMIN_ID');
if (env.LEGACY_RESOLVE_URL && !/^[a-f0-9]{64}$/.test(env.MIGRATION_RESOLVE_SECRET ?? '')) {
  throw Error('MIGRATION_RESOLVE_SECRET is required with LEGACY_RESOLVE_URL');
}
if (existsSync(join(root, 'cloudflare-imported')) && !env.LEGACY_RESOLVE_URL) {
  throw Error('LEGACY_RESOLVE_URL is required for imported Cloudflare accounts');
}

const {all, alarmObjects} = namespaces({
  PLAYER_PROFILES: PlayerProfile, PLAYER_MARKET: PlayerMarket, RANKINGS: Rankings, SEASONS: Seasons
}, env, root);
Object.assign(env, all);
env.RANKINGS.getByName('all-time');
env.PLAYER_MARKET.getByName('vip-market');
env.SEASONS.getByName('biweekly');
const mappings = new DatabaseSync(join(root, 'identities.sqlite'));
mappings.exec('CREATE TABLE IF NOT EXISTS identities (name TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE)');
const known = mappings.prepare('SELECT id FROM identities WHERE name = ?');
const remember = mappings.prepare('INSERT OR IGNORE INTO identities VALUES (?, ?)');
env.resolveProfileId = async name => {
  if (!/^telegram:[1-9]\d{0,15}$/.test(name)) throw Error('Invalid Telegram identity');
  if (!env.LEGACY_RESOLVE_URL) return name.replace(':', '-');
  const current = known.get(name);
  if (current) return current.id;
  const endpoint = new URL('/api/migration/resolve', env.LEGACY_RESOLVE_URL);
  const response = await fetch(endpoint, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3500),
    headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + env.MIGRATION_RESOLVE_SECRET},
    body: JSON.stringify({name})});
  if (!response.ok) throw Error('Legacy identity lookup unavailable');
  const {id} = await response.json();
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid legacy profile ID');
  const profileFile = join(root, 'PLAYER_PROFILES', id + '.sqlite');
  const selected = existsSync(profileFile) ? id : name.replace(':', '-');
  remember.run(name, selected);
  const mapped = known.get(name);
  if (!mapped) throw Error('Identity mapping conflict');
  return mapped.id;
};

let checkingAlarms = false;
setInterval(async () => {
  if (checkingAlarms || env.AVTODVOR_MAINTENANCE === '1') return;
  checkingAlarms = true;
  try {
    for (const {object, storage} of alarmObjects) {
      const due = await storage.getAlarm();
      if (due === null || due > Date.now()) continue;
      storage.sql.exec('DELETE FROM local_alarm WHERE id = 1');
      try { await object.alarm(); } catch (error) {
        console.error('Game alarm failed:', error.name);
        if (await storage.getAlarm() === null) await storage.setAlarm(Date.now() + 30000);
      }
    }
  } finally { checkingAlarms = false; }
}, 1000).unref();

const site = fileURLToPath(new URL('../site/', import.meta.url));
const types = {'.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png',
  '.webp':'image/webp', '.svg':'image/svg+xml', '.ico':'image/x-icon'};
env.ASSETS = {async fetch(request) {
  if (!['GET','HEAD'].includes(request.method)) return new Response(null, {status: 405});
  const path = decodeURIComponent(new URL(request.url).pathname);
  const file = resolve(site, '.' + (path === '/' ? '/index.html' : path));
  const type = types[extname(file).toLowerCase()];
  if (!file.startsWith(resolve(site) + sep) || !type) return new Response(null, {status: 404});
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return new Response(null, {status: 404});
  return new Response(request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(file)), {
    headers: {'Content-Type': type, 'Content-Length': String(info.size), 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': type.startsWith('image/') ? 'public, max-age=86400' : 'no-cache'}
  });
}};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(origin);
    const target = new URL(req.url, 'http://localhost');
    url.pathname = target.pathname;
    url.search = target.search;
    if (url.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type':'text/plain'}).end('ok');
      return;
    }
    let body;
    if (!['GET','HEAD'].includes(req.method)) {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks);
    }
    const request = new Request(url, {method: req.method, headers: req.headers, body});
    const response = env.AVTODVOR_MAINTENANCE === '1' && url.pathname.startsWith('/api/')
      ? Response.json({error: 'Автодвор ещё переносится.'}, {status: 503})
      : await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) await pipeline(Readable.fromWeb(response.body), res);
    else res.end();
  } catch (error) {
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('Request failed:', error.name);
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  }
});
server.listen(port, '0.0.0.0', () => console.log('Avtodvor listening on', port));
process.once('SIGTERM', () => server.close(() => process.exit(0)));

// Когда Telegram не может достучаться до сервера (вебхук), сервер сам забирает обновления
// через getUpdates и передаёт их тому же обработчику, что и вебхук.
async function telegramPolling() {
  const pause = ms => new Promise(done => setTimeout(done, ms));
  async function api(method, params, timeout) {
    const response = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/' + method, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(params), signal: AbortSignal.timeout(timeout)});
    const result = await response.json();
    if (!result.ok) throw Error(method + ': ' + result.description);
    return result.result;
  }
  const endpoint = new URL('/api/telegram/payments', origin);
  async function deliver(update) {
    for (let attempt = 1; ; attempt++) {
      const response = await worker.fetch(new Request(endpoint, {method: 'POST', body: JSON.stringify(update),
        headers: {'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': env.TELEGRAM_WEBHOOK_SECRET ?? ''}
      }), env).catch(() => new Response(null, {status: 500}));
      if (response.status < 500 || (attempt >= 5 && response.status !== 503)) {
        if (response.status >= 300) console.error('Telegram update', update.update_id, 'returned', response.status);
        return;
      }
      await pause(Math.min(attempt, 15) * 2000);
    }
  }
  for (;;) {
    try { await api('deleteWebhook', {drop_pending_updates: false}, 15000); break; }
    catch (error) { console.error('Telegram polling: deleteWebhook failed:', error.message); await pause(10000); }
  }
  console.log('Telegram polling started');
  let offset = 0;
  for (;;) {
    let updates;
    try {
      updates = await api('getUpdates', {offset, timeout: 25, allowed_updates: ['message', 'pre_checkout_query']}, 40000);
    } catch (error) {
      console.error('Telegram polling failed:', error.message);
      await pause(5000);
      continue;
    }
    for (const update of updates) {
      await deliver(update);
      offset = update.update_id + 1;
    }
  }
}
if (env.TELEGRAM_POLLING === '1' && env.AVTODVOR_MAINTENANCE !== '1') telegramPolling();
