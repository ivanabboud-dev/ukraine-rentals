// LUN / Flatfy adapter. LUN is Ukraine's largest listing aggregator: its feed carries
// ads from OLX, Rieltor.ua and LUN itself. The public search endpoint returns 24 ads a
// page and refuses pages past 99, so large areas are split into price bands.

import { getJson, createLimiter } from './http.mjs';
import { FLAG, regionName, saysTwoBedrooms, cleanNumber, toUah, translit, translitStreet } from './normalize.mjs';

const API = 'https://flatfy.ua/api/realties';
const PAGE_SIZE = 24;
const MAX_PAGES = 99;
const SAFE_TOTAL = PAGE_SIZE * MAX_PAGES - PAGE_SIZE * 2; // leave room for ads posted while paging

// Region ids on LUN run from Vinnytsia (10000002) to Chernihiv (10000025).
const REGION_IDS = Array.from({ length: 24 }, (_, i) => 10000002 + i);
const SECTIONS = [
  { id: 2, kind: 'flat' },
  { id: 4, kind: 'house' },
];
const ROOMS = [2, 3];

function buildUrl(query) {
  const params = new URLSearchParams({ currency: 'UAH', lang: 'uk' });
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.set(name, String(value));
  }
  return `${API}?${params}`;
}

function entity(item, type) {
  return (item.geo_entities || []).find((g) => g.type === type);
}

export function normalizeLun(item, kind, rates) {
  if (!item || !item.id) return null;
  const location = Array.isArray(item.location) ? item.location : null;
  const amount = cleanNumber(item.price);
  const currency = item.currency || 'UAH';
  const city = entity(item, 'city');
  const region = entity(item, 'region');
  const district = entity(item, 'district') || entity(item, 'microdistrict') || entity(item, 'region_district');
  const street = entity(item, 'street');
  const house = entity(item, 'house');
  const geoParts = typeof item.geo === 'string' ? item.geo.split(',').map((s) => s.trim()) : [];
  const regionRaw = region?.name || geoParts[geoParts.length - 1] || '';
  const cityUk = city?.name || '';
  const firstImage = Array.isArray(item.images) && item.images.length ? item.images[0].image_id : null;

  let flags = 0;
  if (item.is_owner === true) flags |= FLAG.owner;
  if (saysTwoBedrooms(item.text)) flags |= FLAG.twoBedrooms;
  if (item.autonomy_power === true) flags |= FLAG.backupPower;
  if (item.pets_allowed === true) flags |= FLAG.pets;

  const addressUk = street ? [street.name, house?.name].filter(Boolean).join(', ') : '';

  return {
    id: `l${item.id}`,
    src: 'lun',
    site: item.site?.name || 'lun.ua',
    url: typeof item.url_raw === 'string' && item.url_raw.startsWith('http') ? item.url_raw : `https://lun.ua/uk/realty/${item.id}`,
    kind,
    rooms: cleanNumber(item.room_count),
    price: toUah(amount, currency, rates),
    op: amount,
    oc: currency,
    area: cleanNumber(item.area_total),
    floor: cleanNumber(item.floor),
    floors: cleanNumber(item.floor_count),
    region: regionName(regionRaw),
    city: translit(cityUk),
    cityUk,
    district: district ? translit(district.name) : '',
    addr: translitStreet(addressUk),
    districtUk: district ? String(district.name || '') : '',
    addrUk: addressUk,
    lat: location ? cleanNumber(location[1]) : null,
    lon: location ? cleanNumber(location[0]) : null,
    img: firstImage && /^[\w/.-]+$/.test(String(firstImage)) ? `L${firstImage}` : '',
    posted: item.insert_time ? Math.floor(Date.parse(item.insert_time) / 1000) : null,
    flags,
  };
}

/**
 * Reads every 2-room and 3-room long-term rental on LUN. Calls ctx.upsert for each ad
 * and returns the set of ids it saw, so the caller can drop ads that are gone.
 */
export async function sweepLun(ctx) {
  const limit = createLimiter(4, 160);
  const seen = new Set();
  const stats = { pagesDone: 0, pagesPlanned: 0, errors: 0 };

  const fetchPage = (query, page) => limit(() => getJson(buildUrl({ ...query, page })));

  const takeItems = (data, kind) => {
    for (const item of data?.data || []) {
      const rec = normalizeLun(item, kind, ctx.rates());
      if (!rec) continue;
      seen.add(rec.id);
      ctx.upsert(rec);
    }
  };

  async function runBand(base, kind, lo, hi, depth) {
    const query = { ...base };
    if (lo > 0) query.price_min = lo;
    if (hi !== null) query.price_max = hi;

    stats.pagesPlanned++;
    let first;
    try {
      first = await fetchPage(query, 1);
    } catch (err) {
      stats.errors++;
      stats.pagesDone++;
      ctx.progress('lun', stats.pagesDone, stats.pagesPlanned);
      return;
    }
    stats.pagesDone++;
    const total = Number(first.total_objects_count) || 0;

    const canSplit = depth < 9 && (hi === null || hi - lo > 300);
    if (total > SAFE_TOTAL && canSplit) {
      const mid = hi === null ? (lo === 0 ? 14000 : lo * 2) : Math.floor((lo + hi) / 2);
      await Promise.all([runBand(base, kind, lo, mid, depth + 1), runBand(base, kind, mid + 1, hi, depth + 1)]);
      return;
    }

    takeItems(first, kind);
    const pages = Math.min(Math.ceil(total / PAGE_SIZE), MAX_PAGES);
    stats.pagesPlanned += Math.max(0, pages - 1);
    ctx.progress('lun', stats.pagesDone, stats.pagesPlanned);

    const jobs = [];
    for (let page = 2; page <= pages; page++) {
      jobs.push(
        fetchPage(query, page)
          .then((data) => takeItems(data, kind))
          .catch(() => {
            stats.errors++;
          })
          .finally(() => {
            stats.pagesDone++;
            ctx.progress('lun', stats.pagesDone, stats.pagesPlanned);
          }),
      );
    }
    await Promise.all(jobs);
  }

  const tasks = [];
  for (const section of SECTIONS) {
    for (const rooms of ROOMS) {
      for (const geoId of REGION_IDS) {
        // A fixed order matters: with the site's default order ads shuffle between pages and
        // about 3% are missed on each pass. Newest-first keeps paging stable.
        tasks.push(runBand({ section_id: section.id, room_count: rooms, geo_id: geoId, sort: 'insert_time' }, section.kind, 0, null, 0));
      }
    }
  }
  await Promise.all(tasks);
  return { seen, ...stats };
}

/** Reads only the newest ads. Cheap enough to run every couple of minutes. */
export async function pollLun(ctx) {
  const limit = createLimiter(3, 200);
  let added = 0;
  const jobs = [];
  for (const section of SECTIONS) {
    for (const rooms of ROOMS) {
      for (const page of [1, 2]) {
        jobs.push(
          limit(() => getJson(buildUrl({ section_id: section.id, room_count: rooms, sort: 'insert_time', page }))).then((data) => {
            for (const item of data?.data || []) {
              const rec = normalizeLun(item, section.kind, ctx.rates());
              if (rec && ctx.upsert(rec)) added++;
            }
          }),
        );
      }
    }
  }
  await Promise.all(jobs);
  return { added };
}
