// DOM.RIA adapter. The search endpoint returns ad ids only, so every new id needs one
// detail request. Details are cached on disk by the caller and reused between runs.

import { getJson, createLimiter } from './http.mjs';
import { FLAG, regionName, saysTwoBedrooms, cleanNumber, translit, translitStreet } from './normalize.mjs';

const SEARCH = 'https://dom.ria.com/node/searchEngine/v2/';
const detailUrl = (id) => `https://dom.ria.com/realty/data/${id}?lang_id=4`;

const CATEGORIES = [
  { category: 1, realtyType: 2, kind: 'flat' }, // apartments
  { category: 4, realtyType: null, kind: 'house' }, // houses, townhouses, duplexes, parts of houses
];
const ROOMS = [2, 3];
const OPERATION_LONG_TERM_RENT = 3;
const DETAIL_MAX_AGE_SEC = 24 * 3600;

const CURRENCY = { 'грн': 'UAH', '$': 'USD', '€': 'EUR' };

function searchUrl(cat, rooms, page, limit, sort) {
  const params = new URLSearchParams({
    addMoreRealty: 'false',
    excludeSold: '1',
    category: String(cat.category),
    operation: String(OPERATION_LONG_TERM_RENT),
    in_radius: '0',
    with_newbuilds: '0',
    price_cur: '1',
    wo_dupl: '1',
    period: '0',
    limit: String(limit),
    page: String(page),
  });
  if (cat.realtyType) params.set('realty_type', String(cat.realtyType));
  if (sort) params.set('sort', sort);
  params.set('characteristic[209][from]', String(rooms));
  params.set('characteristic[209][to]', String(rooms));
  return `${SEARCH}?${params}`;
}

export function normalizeRia(d, kind) {
  if (!d || !d.realty_id) return null;
  const statuses = d.verified_statuses || {};
  // DOM.RIA uses status 3 for a check that passed (documents, on-site inspection, map position or video).
  const checked = [statuses.inspected, statuses.document_inspected, statuses.geo_inspected, statuses.video_inspected].some(
    (v) => v === 3,
  );
  let flags = 0;
  if (checked) flags |= FLAG.checked;
  if (saysTwoBedrooms(d.description_uk) || saysTwoBedrooms(d.description)) flags |= FLAG.twoBedrooms;

  const priceUah = cleanNumber(d.priceArr?.['3']);
  const photo = typeof d.main_photo === 'string' && /^[\w/.-]+\.jpg$/.test(d.main_photo) ? d.main_photo.slice(0, -4) : '';
  const cityUk = d.city_name_uk || d.city_name || '';
  const street = [d.street_name_uk || d.street_name || '', d.building_number_str || ''].filter(Boolean).join(', ');

  return {
    id: `r${d.realty_id}`,
    src: 'ria',
    site: 'dom.ria.com',
    url: d.beautiful_url ? `https://dom.ria.com/uk/${d.beautiful_url}` : `https://dom.ria.com/uk/realty-${d.realty_id}.html`,
    kind,
    rooms: cleanNumber(d.rooms_count),
    price: priceUah !== null ? Math.round(priceUah) : null,
    op: cleanNumber(d.price),
    oc: CURRENCY[d.currency_type_uk] || CURRENCY[d.currency_type] || 'UAH',
    area: cleanNumber(d.total_square_meters),
    floor: cleanNumber(d.floor),
    floors: cleanNumber(d.floors_count),
    region: regionName(d.state_name_uk || d.state_name),
    city: translit(cityUk),
    cityUk,
    district: translit(d.district_name_uk || d.district_name || ''),
    addr: translitStreet(street),
    districtUk: d.district_name_uk || d.district_name || '',
    addrUk: street,
    lat: cleanNumber(d.latitude),
    lon: cleanNumber(d.longitude),
    img: photo ? `R${photo}` : '',
    posted: cleanNumber(d.publishing_date_ts),
    flags,
  };
}

async function listIds(cat, rooms, limit, maxPages, sort) {
  const ids = [];
  for (let page = 0; page < maxPages; page++) {
    const data = await getJson(searchUrl(cat, rooms, page, limit, sort));
    const items = Array.isArray(data?.items) ? data.items : [];
    ids.push(...items);
    if (items.length < limit || ids.length >= (Number(data?.count) || 0)) break;
  }
  return ids;
}

async function loadDetails(ids, kind, ctx, limit, onDone) {
  let errors = 0;
  await Promise.all(
    ids.map((id) =>
      limit(async () => {
        try {
          const detail = await getJson(detailUrl(id), { retries: 1 });
          const rec = normalizeRia(detail, kind);
          if (rec) {
            ctx.cacheSet(rec.id, rec);
            ctx.upsert(rec);
          }
        } catch (err) {
          errors++;
        } finally {
          onDone();
        }
      }),
    ),
  );
  return errors;
}

/** Reads every 2-room and 3-room long-term rental on DOM.RIA. */
export async function sweepRia(ctx) {
  const limit = createLimiter(5, 60);
  const seen = new Set();
  const stats = { pagesDone: 0, pagesPlanned: 0, errors: 0 };
  const nowSec = Math.floor(Date.now() / 1000);

  const groups = [];
  for (const cat of CATEGORIES) {
    for (const rooms of ROOMS) {
      try {
        const ids = await listIds(cat, rooms, 1000, 30, 'created_at');
        groups.push({ cat, ids });
      } catch (err) {
        stats.errors += 50; // a failed id list means the sweep is not complete
      }
    }
  }

  const toFetch = [];
  for (const group of groups) {
    for (const id of group.ids) {
      const recId = `r${id}`;
      seen.add(recId);
      const cached = ctx.cacheGet(recId);
      // A saved ad without the original-language address predates that field: read it again.
      if (cached && cached.rec.addrUk !== undefined && nowSec - cached.at < DETAIL_MAX_AGE_SEC) {
        ctx.upsert(cached.rec);
      } else {
        toFetch.push({ id, kind: group.cat.kind });
      }
    }
  }

  stats.pagesPlanned = toFetch.length;
  ctx.progress('ria', 0, stats.pagesPlanned);
  const onDone = () => {
    stats.pagesDone++;
    if (stats.pagesDone % 25 === 0 || stats.pagesDone === stats.pagesPlanned) ctx.progress('ria', stats.pagesDone, stats.pagesPlanned);
  };
  for (const kind of ['flat', 'house']) {
    const ids = toFetch.filter((x) => x.kind === kind).map((x) => x.id);
    stats.errors += await loadDetails(ids, kind, ctx, limit, onDone);
  }
  return { seen, ...stats };
}

/** Reads only the newest ads. */
export async function pollRia(ctx) {
  const limit = createLimiter(4, 80);
  let added = 0;
  for (const cat of CATEGORIES) {
    for (const rooms of ROOMS) {
      const ids = await listIds(cat, rooms, 60, 1, 'created_at');
      const fresh = ids.filter((id) => !ctx.has(`r${id}`));
      added += fresh.length;
      await loadDetails(fresh, cat.kind, ctx, limit, () => {});
    }
  }
  return { added };
}
