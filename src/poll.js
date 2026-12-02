// Scheduled job: store ESI's hourly kill counts for every system, refresh sovereignty.
import { ensureSchema, getMeta, setMeta } from './db.js';

const ESI = 'https://esi.evetech.net/latest';
const UA = 'EVE Kill Tracker (https://killtracker.crankyape.space)';
export const RETENTION_DAYS = 90;           // hourly rows kept this long; daily rows kept forever
const SOV_EVERY_MS = 6 * 3600e3;
const UPGRADES_EVERY_MS = 3600e3;
// Published Google Sheet listing sovereignty hub upgrades per system (one tab per region).
// Override with UPGRADES_SHEET in wrangler.toml: the long id after /spreadsheets/d/e/ in the published link.
const DEFAULT_UPGRADES_SHEET = '2PACX-1vSRfVWd5i9zrCo1mxeyPfshLTEOkqm-JX-D6jqjOUIPJp5ovDO5NCCiVMjOy7oK5ftr8IqlUIpPY4Q_';

async function esi(path, init = {}, fetchImpl = fetch) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetchImpl(ESI + path, { ...init, headers: { 'User-Agent': UA, Accept: 'application/json', ...(init.headers || {}) } });
    if (r.ok) return r;
    if (r.status >= 500 || r.status === 420 || r.status === 429) { await new Promise(res => setTimeout(res, 1000 * (attempt + 1))); continue; }
    throw new Error(`ESI ${r.status} on ${path}`);
  }
  throw new Error(`ESI not responding on ${path}`);
}

const iso = d => new Date(d).toISOString().slice(0, 19) + 'Z';

/** Drops trailing zeros: [12,0,0] -> [12]. Readers treat missing values as 0. */
export const trim = a => { let n = a.length; while (n > 1 && !a[n - 1]) n--; return n === a.length ? a : a.slice(0, n); };

/** Fold one hour into that day's running totals: [npcTotal, npcPeak, hoursWithNpc, shipTotal, podTotal]. */
export function addHourToDay(day, hour) {
  for (const [sid, [npc = 0, ship = 0, pod = 0]] of Object.entries(hour)) {
    const d = day[sid] || [];
    for (let i = d.length; i < 5; i++) d[i] = 0;
    d[0] += npc; if (npc > d[1]) d[1] = npc; if (npc > 0) d[2]++;
    d[3] += ship; d[4] += pod;
    day[sid] = d;
  }
  for (const sid in day) day[sid] = trim(day[sid]);
  return day;
}

/** Store the latest ESI hour if it's new. Returns a short status string. */
export async function pollKills(env, fetchImpl = fetch, { force = false } = {}) {
  const db = env.DB;
  await ensureSchema(db);
  const r = await esi('/universe/system_kills/', {}, fetchImpl);
  const lm = r.headers.get('Last-Modified');
  const takenAt = iso(lm ? Date.parse(lm) : Date.now());
  const hour = takenAt.slice(0, 13);
  const last = await getMeta(db, 'last_taken_at');
  if (!force && last === takenAt) return `unchanged (${takenAt})`;
  if (await db.prepare('SELECT 1 FROM hours WHERE hour = ?').bind(hour).first()) {
    await setMeta(db, 'last_taken_at', takenAt).run();
    return `hour ${hour} already stored`;
  }

  const data = {};
  for (const k of await r.json()) {
    if (k.npc_kills || k.ship_kills || k.pod_kills) data[k.system_id] = trim([k.npc_kills || 0, k.ship_kills || 0, k.pod_kills || 0]);
  }
  const dayKey = hour.slice(0, 10);
  const dayRow = await db.prepare('SELECT hours, data FROM days WHERE day = ?').bind(dayKey).first();
  const day = addHourToDay(dayRow ? JSON.parse(dayRow.data) : {}, data);

  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400e3).toISOString().slice(0, 13);
  await db.batch([
    db.prepare('INSERT INTO hours (hour, taken_at, data) VALUES (?, ?, ?)').bind(hour, takenAt, JSON.stringify(data)),
    db.prepare('INSERT INTO days (day, hours, data) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET hours = excluded.hours, data = excluded.data')
      .bind(dayKey, (dayRow?.hours || 0) + 1, JSON.stringify(day)),
    setMeta(db, 'last_taken_at', takenAt),
    db.prepare('DELETE FROM hours WHERE hour < ?').bind(cutoff),
    db.prepare("DELETE FROM sessions WHERE expires < ?").bind(Date.now()),
  ]);
  return `stored ${hour}: ${Object.keys(data).length} systems`;
}

/** Sovereignty map + alliance names, refreshed every 6 hours. */
export async function pollSov(env, fetchImpl = fetch, { force = false } = {}) {
  const db = env.DB;
  await ensureSchema(db);
  const last = Number(await getMeta(db, 'sov_updated') || 0);
  if (!force && Date.now() - last < SOV_EVERY_MS) return 'sov fresh';
  const sov = await (await esi('/sovereignty/map/', {}, fetchImpl)).json();
  const systems = {}, ids = new Set();
  for (const s of sov) if (s.alliance_id) { systems[s.system_id] = s.alliance_id; ids.add(s.alliance_id); }
  const names = {};
  const list = [...ids];
  for (let i = 0; i < list.length; i += 1000) {
    try {
      const res = await (await esi('/universe/names/', { method: 'POST', body: JSON.stringify(list.slice(i, i + 1000)), headers: { 'Content-Type': 'application/json' } }, fetchImpl)).json();
      for (const n of res) names[n.id] = n.name;
    } catch { /* names are cosmetic; ids still work */ }
  }
  const now = Date.now();
  await db.batch([
    setMeta(db, 'sov', JSON.stringify({ updated: now, systems, alliances: names })),
    setMeta(db, 'sov_updated', now),
  ]);
  return `sov: ${Object.keys(systems).length} systems, ${list.length} alliances`;
}

/** Minimal CSV parser (handles quoted fields with commas, quotes and newlines). */
export function parseCsv(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    } else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}

/** Major / Minor Threat Detection Array levels per system name, from the published upgrades sheet. */
export function upgradesFromCsv(text, into = {}) {
  const rows = parseCsv(text);
  const head = (rows.shift() || []).map(h => h.trim().toLowerCase());
  const iName = head.indexOf('solarsystemname'), iUp = head.indexOf('upgrades');
  if (iName < 0 || iUp < 0) return into;
  for (const r of rows) {
    const name = (r[iName] || '').trim();
    if (!name) continue;
    const up = r[iUp] || '';
    const major = Number(up.match(/Major Threat Detection Array (\d)/i)?.[1] || 0);
    const minor = Number(up.match(/Minor Threat Detection Array (\d)/i)?.[1] || 0);
    const old = into[name] || [0, 0];
    into[name] = [Math.max(old[0], major), Math.max(old[1], minor)];
  }
  return into;
}

export async function pollUpgrades(env, fetchImpl = fetch, { force = false } = {}) {
  const db = env.DB;
  await ensureSchema(db);
  const last = Number(await getMeta(db, 'upgrades_updated') || 0);
  if (!force && Date.now() - last < UPGRADES_EVERY_MS) return 'upgrades fresh';
  const base = `https://docs.google.com/spreadsheets/d/e/${env.UPGRADES_SHEET || DEFAULT_UPGRADES_SHEET}`;
  const page = await fetchImpl(`${base}/pubhtml`, { headers: { 'User-Agent': UA } });
  if (!page.ok) throw new Error(`sheet ${page.status}`);
  const gids = [...new Set([...(await page.text()).matchAll(/gid=(\d+)/g)].map(m => m[1]))].slice(0, 30);
  if (!gids.length) gids.push('0');
  const systems = {};
  for (const gid of gids) {
    const r = await fetchImpl(`${base}/pub?output=csv&gid=${gid}`, { headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error(`sheet tab ${gid}: ${r.status}`);
    upgradesFromCsv(await r.text(), systems);
  }
  if (!Object.keys(systems).length) throw new Error('sheet had no systems');
  const now = Date.now();
  await db.batch([
    setMeta(db, 'upgrades', JSON.stringify({ updated: now, systems })),
    setMeta(db, 'upgrades_updated', now),
  ]);
  return `upgrades: ${Object.keys(systems).length} systems from ${gids.length} tabs`;
}

export async function scheduled(env, fetchImpl = fetch) {
  const out = [];
  for (const job of [pollKills, pollSov, pollUpgrades]) {
    try { out.push(await job(env, fetchImpl)); }
    catch (e) { out.push(`${job.name} failed: ${e.message}`); console.error(job.name, e); }
  }
  console.log(out.join(' | '));
  try { await setMeta(env.DB, 'last_run', JSON.stringify({ at: new Date().toISOString(), results: out })).run(); } catch { /* best effort */ }
  return out;
}
