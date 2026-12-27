// Ukraine rentals: live feed and local web server.
//
//   node server.mjs          start the live dashboard at http://localhost:4820
//   node server.mjs --publish  the same, and also send a copy to the public page every 5 minutes.
//                            Needs the GitHub command line tool (gh), signed in.
//   node server.mjs --once   refresh once, write public/data/*.json, then exit (for a static host).
//                            Exits with an error, and should not be published, if a source or the
//                            frontline map could not be read.
//
// No packages to install. Needs Node 20 or newer.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { getJson, waitForNetwork } from './lib/http.mjs';
import { parseDeepState, validateThreat, buildThreatIndex, distanceKm } from './lib/geo.mjs';
import { sweepLun, pollLun } from './lib/lun.mjs';
import { sweepRia, pollRia } from './lib/ria.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, 'data');
const PUBLIC_DIR = path.join(ROOT, 'public');
const OUT_DIR = path.join(PUBLIC_DIR, 'data');

const ONCE = process.argv.includes('--once');
const PUBLISH = process.argv.includes('--publish') && !ONCE;
// How often a static copy is rebuilt: the pace of --publish, and what the page is told to expect.
const STATIC_EVERY_SEC = Math.max(5, Number(process.env.REBUILD_EVERY_MIN) || 5) * 60;
const PORT = Number(process.env.PORT || 4820);
const HOST = process.env.HOST || '0.0.0.0';

const CFG = {
  floorKm: 50, // listings closer than this to a danger line are never published
  defaultKm: 100, // the cutoff the page starts with
  maxKm: 400, // distances are measured up to here; farther reads as "400+"
  quickMs: 2 * 60 * 1000, // look for new ads
  fullMs: 60 * 60 * 1000, // re-read everything, drop ads that are gone
  frontMs: 3 * 60 * 60 * 1000, // refresh the frontline map
  frontMaxAgeSec: 48 * 3600, // a map that could not be refreshed for this long is not trusted
  ratesMs: 6 * 60 * 60 * 1000, // refresh exchange rates
  ukraineBox: { minLat: 44.0, maxLat: 52.6, minLon: 22.0, maxLon: 40.5 },
  minPrice: 1500,
  maxPrice: 1500000,
};

const DEEPSTATE_URL = 'https://deepstatemap.live/api/history/last';
// The hosts the reads depend on. If none of them accepts a connection, the network is not up.
const NET_HOSTS = ['flatfy.ua', 'dom.ria.com', 'deepstatemap.live'];
const NBU_URL ='https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?json';

const nowSec = () => Math.floor(Date.now() / 1000);
const log = (...parts) => console.log(new Date().toISOString().slice(11, 19), ...parts);

// ---------------------------------------------------------------- state

const listings = new Map(); // id -> listing record
let rates = { USD: null, EUR: null, date: null, fetchedAt: 0 };
let borderLines = [];
let front = { index: null, polygons: [], mapTime: null, fetchedAt: 0, origin: 'none', problems: ['not loaded yet'] };
let frontVersion = 0;
let bootstrapping = true; // true until the first full refresh on an empty store has finished
let dirty = false; // something changed since the last publish
let unsaved = false; // something changed since the last save to disk
let lastCounts = null;
let version = 0;
let publishedAt = 0;
let published = { listings: null, meta: null, front: null }; // { raw: Buffer, gz: Buffer }

const sourceStatus = {
  lun: { ok: null, lastSuccess: 0, lastTry: 0, lastError: '', partial: false },
  ria: { ok: null, lastSuccess: 0, lastTry: 0, lastError: '', partial: false },
};
const sweep = {
  running: false,
  firstDone: false,
  startedAt: 0,
  finishedAt: 0,
  goodAt: 0, // end of the last full read in which both sources were read completely
  triedAt: 0, // start of the last full read, complete or not
  progress: { lun: [0, 0], ria: [0, 0] },
};

// ---------------------------------------------------------------- validation and distance

function validate(rec) {
  if (rec.rooms !== 2 && rec.rooms !== 3) return 'rooms';
  if (!Number.isFinite(rec.lat) || !Number.isFinite(rec.lon)) return 'noCoords';
  const box = CFG.ukraineBox;
  if (rec.lat < box.minLat || rec.lat > box.maxLat || rec.lon < box.minLon || rec.lon > box.maxLon) return 'outside';
  if (!Number.isFinite(rec.price)) return 'noPrice';
  if (rec.price < CFG.minPrice || rec.price > CFG.maxPrice) return 'price';
  return '';
}

function measure(rec) {
  if (!front.index) return null;
  return Math.round(distanceKm(front.index, rec.lon, rec.lat, CFG.maxKm));
}

function upsert(rec) {
  const prev = listings.get(rec.id);
  const now = nowSec();
  rec.drop = validate(rec);
  if (!rec.drop) {
    const sameSpot = prev && prev.frontV === frontVersion && prev.lat === rec.lat && prev.lon === rec.lon && typeof prev.km === 'number';
    rec.km = sameSpot ? prev.km : measure(rec);
    rec.frontV = frontVersion;
  }
  rec.seen = prev?.seen || (bootstrapping ? rec.posted || now : now);
  rec.touch = now;
  if (prev?.fetched && !rec.fetched) rec.fetched = prev.fetched;
  listings.set(rec.id, rec);
  dirty = true;
  unsaved = true;
  return !prev;
}

function remeasureAll() {
  frontVersion++;
  for (const rec of listings.values()) {
    if (rec.drop) continue;
    rec.km = measure(rec);
    rec.frontV = frontVersion;
  }
  dirty = true;
}

// ---------------------------------------------------------------- frontline map and exchange rates

async function loadBorder() {
  const raw = JSON.parse(await fsp.readFile(path.join(DATA_DIR, 'border-ru.json'), 'utf8'));
  borderLines = raw.lines;
  if (!Array.isArray(borderLines) || !borderLines.length) throw new Error('data/border-ru.json has no border lines');
}

function applyFront(polygons, mapTime, fetchedAt, origin) {
  front = { index: buildThreatIndex(polygons, borderLines), polygons, mapTime, fetchedAt, origin, problems: [] };
  remeasureAll();
  published.front = pack({
    t: mapTime,
    polys: polygons.map((p) => ({ kind: p.kind, rings: p.rings.map((ring) => ring.map((c) => [Number(c[1].toFixed(3)), Number(c[0].toFixed(3))])) })),
  });
}

function dropFront(reason) {
  front = { index: null, polygons: [], mapTime: null, fetchedAt: 0, origin: 'none', problems: [reason] };
  published.front = null;
  remeasureAll(); // every distance becomes unknown, so no listing passes
}

async function refreshFront() {
  try {
    const json = await getJson(DEEPSTATE_URL, { timeout: 40000 });
    const polygons = parseDeepState(json);
    const check = validateThreat(polygons);
    if (!check.ok) throw new Error(`frontline map failed checks: ${check.problems.join(', ')}`);
    const mapTime = Number(json.id) > 1600000000 ? Number(json.id) : nowSec();
    applyFront(polygons, mapTime, nowSec(), 'live');
    await writeJson(path.join(DATA_DIR, 'front-cache.json'), { mapTime, fetchedAt: front.fetchedAt, polygons });
    log(`frontline map loaded: ${check.polygons} areas, ${check.vertices} points, map time ${new Date(mapTime * 1000).toISOString()}`);
    return true;
  } catch (err) {
    log('frontline map refresh failed:', err.message);
    if (!front.index) {
      try {
        const saved = JSON.parse(await fsp.readFile(path.join(DATA_DIR, 'front-cache.json'), 'utf8'));
        const check = validateThreat(saved.polygons);
        if (!check.ok) throw new Error(check.problems.join(', '));
        if (nowSec() - saved.fetchedAt > CFG.frontMaxAgeSec) throw new Error('the saved map is too old');
        applyFront(saved.polygons, saved.mapTime, saved.fetchedAt, 'saved');
        log('using the saved frontline map from', new Date(saved.mapTime * 1000).toISOString());
      } catch (inner) {
        front.problems = [`no usable frontline map (${err.message})`];
        log('no saved frontline map either. Nothing will be published until one loads.');
      }
    } else if (nowSec() - front.fetchedAt > CFG.frontMaxAgeSec) {
      dropFront(`the frontline map could not be refreshed for ${CFG.frontMaxAgeSec / 3600} hours`);
      log('the frontline map is too old to trust. Nothing is published until a fresh one loads.');
      return true; // publish the now-empty list
    } else {
      front.origin = 'saved';
    }
    return false;
  }
}

async function refreshRates() {
  try {
    const rows = await getJson(NBU_URL);
    const usd = rows.find((r) => r.cc === 'USD');
    const eur = rows.find((r) => r.cc === 'EUR');
    if (!usd?.rate || !eur?.rate) throw new Error('USD or EUR missing in the National Bank answer');
    rates = { USD: usd.rate, EUR: eur.rate, date: usd.exchangedate, fetchedAt: nowSec() };
    log(`exchange rates: 1 USD = ${usd.rate} UAH, 1 EUR = ${eur.rate} UAH (${usd.exchangedate})`);
  } catch (err) {
    log('exchange rate refresh failed:', err.message);
  }
}

// ---------------------------------------------------------------- reading the listing sites

const ctx = {
  upsert,
  rates: () => rates,
  has: (id) => listings.has(id),
  cacheGet: (id) => {
    const rec = listings.get(id);
    return rec && rec.src === 'ria' && rec.fetched ? { rec, at: rec.fetched } : null;
  },
  cacheSet: (id, rec) => {
    rec.fetched = nowSec();
  },
  progress: (src, done, total) => {
    sweep.progress[src] = [done, total];
    schedulePublish(5000);
  },
};

function countBySrc(src) {
  let n = 0;
  for (const rec of listings.values()) if (rec.src === src) n++;
  return n;
}

async function sweepSource(src, run) {
  const status = sourceStatus[src];
  const startedAt = nowSec();
  const before = countBySrc(src);
  status.lastTry = startedAt;
  try {
    const result = await run(ctx);
    const allowedErrors = Math.max(3, Math.floor(result.pagesPlanned * 0.02));
    const complete = result.errors <= allowedErrors && !(before > 200 && result.seen.size < before * 0.5);
    if (result.seen.size === 0) throw new Error('the site returned no listings');
    if (complete) {
      // An ad is dropped only after two complete reads in a row fail to find it. Paging on a
      // live site can skip an ad once; it should not vanish from the page and come back.
      let removed = 0;
      let held = 0;
      for (const [id, rec] of listings) {
        if (rec.src !== src) continue;
        if (result.seen.has(id) || rec.touch >= startedAt) {
          if (rec.miss) rec.miss = 0;
          continue;
        }
        rec.miss = (rec.miss || 0) + 1;
        if (rec.miss >= 2) {
          listings.delete(id);
          removed++;
        } else {
          held++;
        }
      }
      if (removed || held) unsaved = true;
      if (removed) dirty = true;
      log(`${src}: full read done. ${result.seen.size} ads seen, ${removed} gone, ${held} not found this time and kept for one more read, ${result.errors} failed requests.`);
    } else {
      log(`${src}: read was incomplete (${result.errors} failed requests). Kept older ads in place.`);
    }
    status.ok = true;
    status.partial = !complete;
    status.lastSuccess = nowSec();
    status.lastError = complete ? '' : `${result.errors} requests failed in the last full read`;
  } catch (err) {
    status.ok = false;
    status.lastError = err.message || String(err);
    log(`${src}: full read failed:`, status.lastError);
  }
}

// Right after a login or a wake-up the network can be a few seconds away. A read started then
// fails for nothing, and the next full read is an hour later, so wait for a connection first.
async function online(what, maxMs) {
  const res = await waitForNetwork(NET_HOSTS, {
    maxMs,
    onWait: () => log(`no network yet. Waiting for a connection before the ${what}.`),
  });
  if (res.waited) log(res.ok ? `network is up. Going on with the ${what}.` : `still no network. Going on with the ${what} anyway.`);
}

async function fullSweep() {
  if (sweep.running) return;
  sweep.running = true;
  sweep.startedAt = nowSec();
  sweep.progress = { lun: [0, 0], ria: [0, 0] };
  try {
    await online('full read');
    sweep.startedAt = nowSec(); // the wait is not part of the read
    sweep.triedAt = sweep.startedAt;
    log('full read started');
    await Promise.all([sweepSource('lun', sweepLun), sweepSource('ria', sweepRia)]);
  } finally {
    sweep.running = false;
    sweep.firstDone = true;
    sweep.finishedAt = nowSec();
    if (Object.values(sourceStatus).every((s) => s.ok && !s.partial)) sweep.goodAt = sweep.finishedAt;
    bootstrapping = false;
    publish();
    await persist();
    log(`full read finished in ${sweep.finishedAt - sweep.startedAt} s. ${listings.size} ads stored.`);
  }
}

async function quickPoll() {
  if (sweep.running) return;
  for (const [src, run] of [
    ['lun', pollLun],
    ['ria', pollRia],
  ]) {
    const status = sourceStatus[src];
    status.lastTry = nowSec();
    try {
      const result = await run(ctx);
      status.ok = true;
      status.lastSuccess = nowSec();
      if (!status.partial) status.lastError = '';
      if (result.added) log(`${src}: ${result.added} new ads`);
    } catch (err) {
      status.ok = false;
      status.lastError = err.message || String(err);
      log(`${src}: check for new ads failed:`, status.lastError);
    }
  }
  publish();
}

// ---------------------------------------------------------------- publishing

function pack(object) {
  const raw = Buffer.from(JSON.stringify(object));
  return { raw, gz: zlib.gzipSync(raw, { level: 6 }) };
}

const COLS = [
  'id', 'site', 'kind', 'rooms', 'price', 'op', 'oc', 'area', 'floor', 'floors', 'region', 'city',
  'district', 'addr', 'lat', 'lon', 'km', 'img', 'posted', 'flags', 'url', 'districtUk', 'addrUk',
];

function buildPayload() {
  const regions = [];
  const sites = [];
  const cities = [];
  const regionIx = new Map();
  const siteIx = new Map();
  const cityIx = new Map();
  const intern = (list, map, key, value) => {
    let i = map.get(key);
    if (i === undefined) {
      i = list.length;
      list.push(value);
      map.set(key, i);
    }
    return i;
  };

  const counts = { total: 0, belowFloor: 0, noCoords: 0, outside: 0, badPrice: 0, noFrontMap: 0, bySite: {}, floorPlaces: [] };
  const tooClose = new Map(); // place -> [name, ads, nearest km]: named on the page, never listed
  const rows = [];
  for (const r of listings.values()) {
    if (r.drop) {
      if (r.drop === 'noCoords') counts.noCoords++;
      else if (r.drop === 'outside') counts.outside++;
      else if (r.drop === 'price' || r.drop === 'noPrice') counts.badPrice++;
      continue;
    }
    if (typeof r.km !== 'number') {
      counts.noFrontMap++;
      continue;
    }
    if (r.km < CFG.floorKm) {
      counts.belowFloor++;
      const key = `${r.region}|${r.city || ''}`;
      const place = tooClose.get(key);
      if (place) {
        place[1]++;
        if (r.km < place[2]) place[2] = r.km;
      } else {
        tooClose.set(key, [r.city || r.region, 1, r.km, r.cityUk || '']);
      }
      continue;
    }
    const regionI = intern(regions, regionIx, r.region, r.region);
    const cityI = r.city ? intern(cities, cityIx, `${r.region}|${r.city}`, [r.city, r.cityUk || '', regionI]) : -1;
    const siteI = intern(sites, siteIx, r.site, r.site);
    counts.bySite[r.site] = (counts.bySite[r.site] || 0) + 1;
    rows.push([
      r.id, siteI, r.kind === 'house' ? 1 : 0, r.rooms, r.price, r.op ?? null, r.oc || 'UAH', r.area ?? null,
      r.floor ?? null, r.floors ?? null, regionI, cityI, r.district || '', r.addr || '',
      Number(r.lat.toFixed(5)), Number(r.lon.toFixed(5)), r.km, r.img || '', r.posted || r.seen, r.flags || 0, r.url,
      r.districtUk || '', r.addrUk || '',
    ]);
  }
  rows.sort((a, b) => b[18] - a[18]);
  counts.total = rows.length;
  counts.floorPlaces = [...tooClose.values()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  return { payload: { cols: COLS, regions, sites, cities, rows }, counts };
}

function buildMeta(counts, staticCopy = ONCE) {
  const direct = (id, name, url, note) => {
    const s = sourceStatus[id];
    return {
      id, name, url, role: 'direct', note,
      ok: s.ok, partial: s.partial, lastSuccess: s.lastSuccess, lastTry: s.lastTry, lastError: s.lastError,
    };
  };
  const lunOk = sourceStatus.lun.ok;
  const lunAt = sourceStatus.lun.lastSuccess;
  return {
    v: version,
    t: publishedAt,
    mode: staticCopy ? 'static' : 'server',
    everySec: staticCopy ? STATIC_EVERY_SEC : 0,
    pollSec: CFG.quickMs / 1000,
    fullSec: CFG.fullMs / 1000,
    floorKm: CFG.floorKm,
    defaultKm: CFG.defaultKm,
    maxKm: CFG.maxKm,
    counts,
    rates: { USD: rates.USD, EUR: rates.EUR, date: rates.date },
    front: {
      ok: Boolean(front.index),
      mapTime: front.mapTime,
      fetchedAt: front.fetchedAt,
      maxAgeSec: CFG.frontMaxAgeSec,
      origin: front.origin,
      areas: front.polygons.length,
      problems: front.problems,
    },
    sweep: {
      running: sweep.running,
      firstDone: sweep.firstDone,
      startedAt: sweep.startedAt,
      finishedAt: sweep.finishedAt,
      goodAt: sweep.goodAt,
      progress: sweep.progress,
    },
    sources: [
      direct('ria', 'DOM.RIA', 'https://dom.ria.com/uk/', 'Read directly. Carries its own inspection marks.'),
      direct('lun', 'LUN (Flatfy)', 'https://lun.ua/', 'Read directly. The largest aggregator in Ukraine: brings in OLX, Rieltor and its own ads.'),
      { id: 'olx', name: 'OLX', url: 'https://www.olx.ua/', role: 'via', via: 'LUN', site: 'olx.ua', ok: lunOk, lastSuccess: lunAt, note: 'Blocks direct reading (HTTP 403). Its ads arrive through LUN.' },
      { id: 'rieltor', name: 'Rieltor.ua', url: 'https://rieltor.ua/', role: 'via', via: 'LUN', site: 'rieltor.ua', ok: lunOk, lastSuccess: lunAt, note: 'Blocks direct reading (bot check). Its ads arrive through LUN.' },
      { id: 'address', name: 'Address.ua', url: 'https://address.ua/', role: 'none', note: 'Blocks automated reading (HTTP 403). Not included.' },
      { id: 'lviv', name: 'Real-estate.lviv.ua', url: 'https://www.real-estate.lviv.ua/', role: 'none', note: 'Blocks automated reading (HTTP 403). Not included.' },
      { id: 'm2bomber', name: 'M2bomber', url: 'https://www.m2bomber.com/', role: 'none', note: 'No machine-readable feed found. Not included.' },
      { id: 'country', name: 'Country.ua', url: 'https://www.country.ua/', role: 'none', note: 'No machine-readable feed found. Not included.' },
    ],
  };
}

let publishTimer = null;
function schedulePublish(delayMs) {
  if (publishTimer) return;
  publishTimer = setTimeout(() => {
    publishTimer = null;
    publish();
  }, delayMs);
}

let lastSignature = '';
function publish() {
  const { payload, counts } = buildPayload();
  const signature = `${payload.rows.length}|${payload.rows.slice(0, 40).map((r) => r[0] + ':' + r[4]).join(',')}|${frontVersion}|${counts.belowFloor}`;
  if (dirty || signature !== lastSignature || !published.listings) {
    // The clock keeps the number unique across restarts and separate builds, so a page that is
    // already open never mistakes new data for the copy it holds.
    version = Math.max(version + 1, nowSec());
    lastSignature = signature;
    dirty = false;
    publishedAt = nowSec();
    published.listings = pack({ v: version, t: publishedAt, ...payload });
  } else {
    publishedAt = nowSec();
  }
  lastCounts = counts;
  published.meta = pack(buildMeta(counts));
  writeStatic().catch((err) => log('could not write public/data files:', err.message));
}

// Writes run one after another, and a caller that awaits gets the files as they stand after
// its own call: --once exits right after the last write.
let staticQueue = Promise.resolve();
function writeStatic() {
  staticQueue = staticQueue.catch(() => {}).then(async () => {
    await fsp.mkdir(OUT_DIR, { recursive: true });
    const jobs = [];
    if (published.listings) jobs.push(writeBuffer(path.join(OUT_DIR, 'listings.json'), published.listings.raw));
    if (published.meta) jobs.push(writeBuffer(path.join(OUT_DIR, 'meta.json'), published.meta.raw));
    if (published.front) jobs.push(writeBuffer(path.join(OUT_DIR, 'front.json'), published.front.raw));
    await Promise.all(jobs);
  });
  return staticQueue;
}

async function writeBuffer(file, buffer) {
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, buffer);
  await fsp.rename(tmp, file);
}

async function writeJson(file, object) {
  await writeBuffer(file, Buffer.from(JSON.stringify(object)));
}

// Reasons a copy must not go out. A copy with a gap in it never replaces the one already public.
// The one-off build is strict: it also stops when a source failed or was only partly read,
// because it has no later run of its own to put that right. The live server keeps the ads it
// already has through such a read, so its copy goes out with the source marked on the page.
function copyProblems(strict) {
  const problems = [];
  if (!front.index || !published.front) problems.push('no usable frontline map');
  for (const [src, s] of Object.entries(sourceStatus)) {
    if (strict) {
      if (!s.ok) problems.push(`${src}: ${s.lastError || 'could not be read'}`);
      else if (s.partial) problems.push(`${src}: read was incomplete`);
    } else if (s.ok === null) {
      problems.push(`${src}: not read yet`);
    }
  }
  if (nowSec() - sweep.goodAt > 3 * 3600) problems.push('no complete full read in the last 3 hours');
  if (!published.listings || !lastCounts?.total) problems.push('no listings to publish');
  return problems;
}

// ---------------------------------------------------------------- the public copy (--publish)
//
// With --publish this computer also feeds a public page on GitHub Pages. Every few minutes it
// packs the data files into one archive, replaces the archive kept on the repository's
// "page-data" release, and starts the "Publish page" workflow. The workflow puts that archive
// and the page files online. GitHub's own servers never read the listing sites.

const PUBLISH_DIR = path.join(DATA_DIR, 'publish');
const PUBLISH_RELEASE = 'page-data';
const PUBLISH_ARCHIVE = 'page-data.tar.gz';
const PUBLISH_WORKFLOW = 'publish.yml';
const PUBLISH_DRY_RUN = process.env.PUBLISH_DRY_RUN === '1'; // pack the archive, send nothing
const pushState = { busy: false, lastAt: 0, nextTryAt: 0, lastNote: '' };

function runTool(cmd, args, timeoutMs) {
  const env = {
    ...process.env,
    PATH: `${process.env.PATH || ''}:/opt/homebrew/bin:/usr/local/bin`,
    COPYFILE_DISABLE: '1', // keeps macOS side files out of the archive
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
  };
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: ROOT, timeout: timeoutMs, env }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const reason = err.killed
        ? `no answer after ${timeoutMs / 1000} s`
        : String(stderr).trim().split('\n')[0] || err.message;
      reject(new Error(`${cmd} ${args.slice(0, 2).join(' ')}: ${reason}`));
    });
  });
}

async function pushPublicCopy() {
  const now = nowSec();
  if (pushState.busy || now < pushState.nextTryAt || now - pushState.lastAt < STATIC_EVERY_SEC) return;
  const problems = copyProblems(false);
  if (problems.length) {
    const note = `public copy not sent: ${problems.join('; ')}. Checking again shortly.`;
    if (note !== pushState.lastNote) log(note);
    pushState.lastNote = note;
    return;
  }
  pushState.busy = true;
  try {
    // Taken in one go, so the three files always describe the same moment.
    const files = {
      'meta.json': Buffer.from(JSON.stringify(buildMeta(lastCounts, true))),
      'listings.json': published.listings.raw,
      'front.json': published.front.raw,
    };
    const sent = `${lastCounts.total} listings, version ${version}`;
    await fsp.mkdir(PUBLISH_DIR, { recursive: true });
    await Promise.all(Object.entries(files).map(([name, buffer]) => writeBuffer(path.join(PUBLISH_DIR, name), buffer)));
    const archive = path.join(PUBLISH_DIR, PUBLISH_ARCHIVE);
    // The archive is public: plain format, no account name, no macOS extras in its headers.
    const plain = ['--format', 'ustar', '--no-xattrs', '--no-mac-metadata', '--uid', '0', '--gid', '0', '--uname', '', '--gname', ''];
    await runTool('tar', ['-czf', archive, ...plain, '-C', PUBLISH_DIR, ...Object.keys(files)], 60000);
    pushState.lastNote = '';
    if (PUBLISH_DRY_RUN) {
      pushState.lastAt = now;
      log(`public copy packed, not sent (dry run): ${sent}.`);
      return;
    }
    await runTool('gh', ['release', 'upload', PUBLISH_RELEASE, archive, '--clobber'], 180000);
    await runTool('gh', ['workflow', 'run', PUBLISH_WORKFLOW, '--ref', 'main'], 60000);
    // Only a send that went through starts the wait again: a failed one is tried sooner. The wait
    // counts from the start of the send, so the pace does not drift by the time a send takes.
    pushState.lastAt = now;
    log(`public copy sent: ${sent}. GitHub puts it online in about a minute.`);
  } catch (err) {
    pushState.nextTryAt = nowSec() + 120;
    log(`public copy could not be sent: ${err.message}. Trying again in 2 minutes.`);
  } finally {
    pushState.busy = false;
  }
}

// ---------------------------------------------------------------- saving between restarts

const STATE_FILE = path.join(DATA_DIR, 'state.json');

async function persist() {
  try {
    await writeJson(STATE_FILE, {
      savedAt: nowSec(), fullGoodAt: sweep.goodAt, fullTriedAt: sweep.triedAt, rates, listings: [...listings.values()],
    });
    unsaved = false;
  } catch (err) {
    log('could not save state:', err.message);
  }
}

async function restore() {
  try {
    const saved = JSON.parse(await fsp.readFile(STATE_FILE, 'utf8'));
    if (saved.rates?.USD) rates = saved.rates;
    sweep.goodAt = Number(saved.fullGoodAt) || 0;
    sweep.triedAt = Number(saved.fullTriedAt) || 0;
    for (const rec of saved.listings || []) {
      // Saved distances are thrown away: they are measured again against the current map,
      // and with no map nothing is published.
      rec.frontV = -1;
      rec.km = null;
      listings.set(rec.id, rec);
    }
    if (listings.size) {
      bootstrapping = false;
      sweep.firstDone = true; // a saved list only exists after one complete read
    }
    log(`restored ${listings.size} ads saved ${Math.round((nowSec() - saved.savedAt) / 60)} min ago`);
  } catch (err) {
    log('no saved ads yet. The first full read fills the list.');
  }
}

// ---------------------------------------------------------------- web server

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' https://cdnjs.cloudflare.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com https://cdnjs.cloudflare.com",
    'font-src https://fonts.gstatic.com https://unpkg.com',
    "img-src 'self' data: https:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; '),
};

function sendPacked(req, res, packed, etag) {
  if (!packed) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
    res.end('{"error":"not ready"}');
    return;
  }
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ...SECURITY_HEADERS };
  if (etag) {
    headers.ETag = etag;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  const gzipOk = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  if (gzipOk) headers['Content-Encoding'] = 'gzip';
  headers.Vary = 'Accept-Encoding';
  res.writeHead(200, headers);
  res.end(gzipOk ? packed.gz : packed.raw);
}

async function serveFile(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, relative));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    res.end('Forbidden');
    return;
  }
  try {
    const body = await fsp.readFile(file);
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', ...SECURITY_HEADERS };
    const compressible = /^(text\/|application\/json|image\/svg)/.test(type);
    if (compressible && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = 'Accept-Encoding';
      res.writeHead(200, headers);
      res.end(zlib.gzipSync(body));
    } else {
      res.writeHead(200, headers);
      res.end(body);
    }
  } catch (err) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('Not found');
  }
}

function startServer() {
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', ...SECURITY_HEADERS });
      res.end();
      return;
    }
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch (err) {
      res.writeHead(400, SECURITY_HEADERS);
      res.end();
      return;
    }
    if (pathname === '/data/listings.json') return sendPacked(req, res, published.listings, `"v${version}"`);
    if (pathname === '/data/meta.json') {
      // meta is rebuilt on request so the progress and status lines are always current
      return sendPacked(req, res, lastCounts ? pack(buildMeta(lastCounts)) : null, null);
    }
    if (pathname === '/data/front.json') return sendPacked(req, res, published.front, `"f${frontVersion}"`);
    serveFile(req, res, pathname);
  });
  server.listen(PORT, HOST, () => {
    log(`dashboard: http://localhost:${PORT}`);
    if (HOST === '0.0.0.0') {
      for (const addresses of Object.values(os.networkInterfaces())) {
        for (const a of addresses || []) {
          if (a.family === 'IPv4' && !a.internal) log(`on the same Wi-Fi: http://${a.address}:${PORT}`);
        }
      }
    }
  });
  server.on('error', (err) => {
    log('web server error:', err.message);
    process.exit(1);
  });
}

// ---------------------------------------------------------------- start

process.on('unhandledRejection', (err) => log('unhandled error:', err?.message || err));
process.on('uncaughtException', (err) => log('uncaught error:', err?.message || err));

/** True when nothing is listening on the port yet. */
function portFree(port, host) {
  return new Promise((resolve) => {
    const probe = http.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

async function main() {
  // Checked before anything is read, so a second copy stops at once and sends the sites nothing.
  if (!ONCE && !(await portFree(PORT, HOST))) {
    log(`port ${PORT} is in use: another copy of the dashboard is probably running. This one stops.`);
    process.exit(1);
  }
  if (!fs.existsSync(DATA_DIR)) await fsp.mkdir(DATA_DIR, { recursive: true });
  await loadBorder();
  await restore();
  await online('first read', 3 * 60 * 1000);
  await Promise.all([refreshRates(), refreshFront()]);
  publish();

  if (ONCE) {
    // A static host runs this every few minutes. The full read happens about once an hour, as on
    // the live server; the runs in between only look for new ads, so the sites see the same load.
    const now = nowSec();
    const fullDue = !listings.size || now - sweep.goodAt > CFG.fullMs / 1000 - 600;
    const triedLately = listings.size > 0 && now - sweep.triedAt < 25 * 60;
    if (fullDue && !triedLately) {
      await fullSweep();
    } else {
      log(`last complete full read was ${Math.round((now - sweep.goodAt) / 60)} min ago. Looking for new ads only.`);
      await quickPoll();
      await persist();
    }
    publish();
    await writeStatic();

    // Fail closed: a copy with a gap in it must not replace the one already published.
    const problems = copyProblems(true);
    if (problems.length) {
      log('one-off refresh FAILED. Do not publish this copy:', problems.join('; '));
      process.exit(1);
    }
    log(`one-off refresh done. ${lastCounts.total} listings ready to publish.`);
    process.exit(0);
  }

  startServer();
  // A restart soon after a complete full read does not read every page again: it waits for the
  // hour to be up and only looks for new ads now.
  const sinceFull = nowSec() - sweep.goodAt;
  const fullIn = listings.size && sinceFull < CFG.fullMs / 1000 - 600 ? CFG.fullMs - sinceFull * 1000 : 0;
  if (fullIn) {
    log(`last complete full read was ${Math.round(sinceFull / 60)} min ago. Next one in ${Math.round(fullIn / 60000)} min.`);
    quickPoll();
  }
  setTimeout(() => {
    fullSweep();
    setInterval(fullSweep, CFG.fullMs);
  }, fullIn);
  setInterval(quickPoll, CFG.quickMs);
  // These two also wait for the network: after a wake-up their timers fire before the Wi-Fi is back.
  setInterval(() => online('frontline map refresh').then(refreshFront).then((changed) => changed && publish()), CFG.frontMs);
  setInterval(() => online('exchange rate refresh').then(refreshRates), CFG.ratesMs);
  setInterval(() => unsaved && !sweep.running && persist(), 10 * 60 * 1000);
  if (PUBLISH) {
    log(`public copy: on. Sent every ${STATIC_EVERY_SEC / 60} min while this runs.`);
    setTimeout(pushPublicCopy, 20 * 1000);
    setInterval(pushPublicCopy, 15 * 1000);
  }
}

main().catch((err) => {
  log('could not start:', err.message);
  process.exit(1);
});
