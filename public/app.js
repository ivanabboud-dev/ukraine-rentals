/* Ukraine rentals dashboard: reads data/meta.json and data/listings.json, filters in the browser,
   and keeps polling so new ads show up without a reload.
   Everything that comes from a listing site is treated as untrusted text: it only ever reaches the
   page through textContent, and links and photos are rebuilt from checked parts. */
(() => {
  'use strict';

  const FLAG = { owner: 1, checked: 2, twoBedrooms: 4, backupPower: 8, pets: 16 };
  const PAGE = 48;
  const MAP_CAP = 4000;
  const DAY = 86400;
  // The live server is asked every 20 seconds. A static copy changes only when it is rebuilt.
  // A static copy is checked five times per rebuild, between every 30 seconds and every 2 minutes.
  const pollMs = () => (S.meta && S.meta.mode === 'static'
    ? Math.min(120000, Math.max(30000, (S.meta.everySec || 900) * 200))
    : 20000);
  const SYMBOL = { UAH: '₴', USD: '$', EUR: '€' };
  const SITE_NAMES = {
    'olx.ua': 'OLX',
    'rieltor.ua': 'Rieltor',
    'lun.ua': 'LUN',
    'dom.ria.com': 'DOM.RIA',
  };
  const LEAFLET = {
    js: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
    jsHash: 'sha384-NElt3Op+9NBMCYaef5HxeJmU4Xeard/Lku8ek6hoPTvYkQPh3zLIrJP7KiRocsxO',
    css: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css',
    cssHash: 'sha384-c6Rcwz4e4CITMbu/NBmnNS8yN2sC3cUElMEMfP3vqqKFp7GOYaaBBCqmaWBjmkjb',
  };

  const DEFAULTS = {
    q: '', r2: true, r3: false, b2: false, flat: true, house: true, region: '', city: '',
    pmin: '', pmax: '', amin: '', km: 100, owner: false, checked: false, power: false, pets: false,
    photo: false, age: '', off: [], sort: 'new', cur: 'UAH', view: 'list',
  };
  const SORTS = ['new', 'cheap', 'dear', 'big', 'sqm', 'far'];
  const AGES = ['', '1', '3', '7', '30'];

  const $ = (id) => document.getElementById(id);
  const el = {
    live: $('live'), liveState: $('liveState'), liveAge: $('liveAge'), lede: $('lede'),
    filtersCount: $('filtersCount'), form: $('filters'), curLabel: $('curLabel'), kmOut: $('kmOut'),
    kmHint: $('kmHint'), siteChecks: $('siteChecks'), resetBtn: $('resetBtn'), results: $('results'),
    cityStrip: $('cityStrip'), countNum: $('countNum'), countWord: $('countWord'), sort: $('sort'),
    newBar: $('newBar'), newBarText: $('newBarText'), newBarBtn: $('newBarBtn'), notice: $('notice'),
    grid: $('grid'), sentinel: $('sentinel'), endNote: $('endNote'), mapWrap: $('mapWrap'),
    mapNote: $('mapNote'), map: $('map'), marketBody: document.querySelector('#marketTable tbody'),
    frontText: $('frontText'), frontHidden: $('frontHidden'), frontSource: $('frontSource'),
    sourcesList: $('sourcesList'), ratesNote: $('ratesNote'),
  };

  const f = { ...DEFAULTS, off: [] };
  const S = {
    meta: null, items: [], ids: new Set(), sites: [], version: -1, rates: { USD: 0, EUR: 0 },
    defaultKm: DEFAULTS.km, userKm: false, filtered: [], shown: 0, justIn: new Set(), pending: null,
    places: [], regionCounts: new Map(), siteCounts: new Map(), flagCounts: {}, underCut: 0, merged: 0,
    hiddenPlaces: [], atCut: 0, failures: 0, notReady: false, ticking: false, timer: 0, lastTick: 0,
    leaflet: null, map: null, markers: null, frontLayer: null, frontT: -1, fitNext: true,
    popupOpen: false, pickedName: '', zoom: null,
  };

  // ------------------------------------------------------------------ language

  const I18N = window.UR_I18N || { en: {}, ru: {}, regionsRu: {}, regionsUk: {}, citiesRu: {} };
  const LANGS = ['en', 'ru'];
  const LOCALE = { en: 'en-GB', ru: 'ru-RU' };
  const LANG_KEY = 'ur-lang';
  let lang = 'en';
  let nf;
  let pluralRule;
  let relTime;

  // The page address wins (a shared link keeps its language), then the last choice on this
  // device, then the browser language.
  function pickLang() {
    const fromHash = new URLSearchParams(location.hash.slice(1)).get('lang');
    if (LANGS.includes(fromHash)) return fromHash;
    try {
      const saved = localStorage.getItem(LANG_KEY);
      if (LANGS.includes(saved)) return saved;
    } catch {
      /* Storage can be switched off. The page then follows the browser language. */
    }
    return /^ru\b/i.test(navigator.language || '') ? 'ru' : 'en';
  }

  function setIntl() {
    nf = new Intl.NumberFormat(lang === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 0 });
    pluralRule = new Intl.PluralRules(LOCALE[lang]);
    relTime = new Intl.RelativeTimeFormat(LOCALE[lang], { numeric: 'always', style: 'short' });
  }
  setIntl();

  const num = (n) => nf.format(n);

  // t('key', { name: value }) fills {name}. An entry with one/few/many/other forms is picked by
  // vars.count, which Russian needs: 1 объявление, 2 объявления, 5 объявлений.
  function t(key, vars) {
    let s = I18N[lang] ? I18N[lang][key] : undefined;
    if (s === undefined) s = I18N.en ? I18N.en[key] : undefined;
    if (s === undefined) return key;
    if (typeof s === 'object') s = s[pluralRule.select(vars && vars.count ? vars.count : 0)] || s.other || '';
    if (!vars) return s;
    return s.replace(/\{(\w+)\}/g, (whole, name) => (vars[name] === undefined ? whole : vars[name]));
  }
  const tn = (key, n, vars) => t(key, { ...vars, count: n, n: num(n) });
  const hasText = (key) => Boolean(I18N.en && I18N.en[key] !== undefined);

  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function icon(name) {
    const i = h('i', `ph-bold ${name}`);
    i.setAttribute('aria-hidden', 'true');
    return i;
  }

  function link(href, text) {
    const a = h('a', '', text);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  }

  const norm = (s) => String(s || '').toLowerCase().replace(/[’'ʼ`"]/g, '').replace(/\s+/g, ' ').trim();
  const siteLabel = (s) => (s === 'realty_agencies_rieltor' ? t('site.agencies') : SITE_NAMES[s] || String(s).replace(/_/g, ' '));
  const regionLabel = (r) => (lang === 'ru' ? I18N.regionsRu[r] || r : t('region.name', { name: r }));
  // Short form for "City, Region" lists: English drops the word "region".
  const regionShort = (r) => (lang === 'ru' ? I18N.regionsRu[r] || r : r);
  const cityRu = (uk) => I18N.citiesRu[uk] || uk || '';

  // Place and street names. English shows the Latin spelling. Russian shows Cyrillic: the Russian
  // name for regions and the larger cities, and the ad's own (Ukrainian) spelling for the rest.
  function placeName(it) {
    if (lang === 'ru') return cityRu(it.cityUk) || it.city || regionLabel(it.region);
    return it.city || it.region;
  }

  function streetOf(it) {
    const parts = lang === 'ru' ? [it.addrUk || it.addr, it.districtUk || it.district] : [it.addr, it.district];
    return parts.filter(Boolean).join(', ');
  }

  function safeUrl(u) {
    try {
      const x = new URL(u);
      return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : '';
    } catch {
      return '';
    }
  }

  function imgUrl(code) {
    if (!code || typeof code !== 'string') return '';
    const rest = code.slice(1);
    if (!rest || rest.includes('..')) return '';
    if (code[0] === 'L' && /^[A-Za-z0-9_\-/]+$/.test(rest)) {
      return `https://market-images.lunstatic.net/lun-ua/414/336/images/${rest}.webp`;
    }
    if (code[0] === 'R' && /^[A-Za-z0-9_\-/.]+$/.test(rest)) {
      return `https://cdn.riastatic.com/photos/${rest}fl.jpg`;
    }
    return '';
  }

  function ago(sec) {
    const d = Math.max(0, Date.now() / 1000 - sec);
    if (d < 90) return t('time.now');
    if (d >= 45 * DAY) {
      return new Date(sec * 1000).toLocaleDateString(LOCALE[lang], { day: 'numeric', month: 'short', year: 'numeric' });
    }
    let value = Math.round(d / DAY);
    let unit = 'day';
    if (d < 3600) {
      value = Math.round(d / 60);
      unit = 'minute';
    } else if (d < DAY) {
      value = Math.round(d / 3600);
      unit = 'hour';
    }
    if (lang === 'ru') return relTime.format(-value, unit);
    if (unit === 'minute') return `${value} min ago`;
    if (unit === 'hour') return `${value} h ago`;
    return value === 1 ? '1 day ago' : `${value} days ago`;
  }

  function clock(sec) {
    return new Date(sec * 1000).toLocaleString(LOCALE[lang], {
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  }

  const NB = '\u00a0'; // keeps a number and its unit on one line
  const kmText = (km) => `${num(km)}${km >= (S.meta ? S.meta.maxKm : 400) ? '+' : ''}${NB}${t('unit.km')}`;

  // English puts the sign first (₴20,000). Russian puts it after the number (20 000 ₴).
  const cash = (amount, cur) => (lang === 'ru' ? `${num(amount)}${NB}${SYMBOL[cur]}` : SYMBOL[cur] + num(amount));

  function money(uah, cur = f.cur) {
    if (cur === 'UAH' || !S.rates[cur]) return cash(Math.round(uah), 'UAH');
    return cash(Math.round(uah / S.rates[cur]), cur);
  }

  function median(sorted) {
    const n = sorted.length;
    if (!n) return 0;
    return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  }

  // ------------------------------------------------------------------ data

  function decode(payload) {
    const ix = {};
    payload.cols.forEach((c, i) => { ix[c] = i; });
    const out = [];
    const rawIds = new Set();
    const twins = new Map();
    let merged = 0;
    for (let n = 0; n < payload.rows.length; n++) {
      const r = payload.rows[n];
      const site = payload.sites[r[ix.site]] || '';
      const area = r[ix.area];
      const price = r[ix.price];
      rawIds.add(r[ix.id]);
      // The same home is often posted on two sites. Same building, floor, size and rent is treated
      // as one home: the newest ad is kept and the other site is named on its card.
      const twinKey = area && r[ix.floor]
        ? `${r[ix.lat]}|${r[ix.lon]}|${price}|${area}|${r[ix.rooms]}|${r[ix.floor]}|${r[ix.kind]}`
        : '';
      if (twinKey) {
        const first = twins.get(twinKey);
        if (first) {
          if (site !== first.site && !first.also.includes(site)) first.also.push(site);
          first.flags |= r[ix.flags] & (FLAG.checked | FLAG.twoBedrooms | FLAG.backupPower | FLAG.pets);
          merged++;
          continue;
        }
      }
      const region = payload.regions[r[ix.region]] || '';
      const c = payload.cities[r[ix.city]];
      const city = c ? c[0] : '';
      const cityUk = c ? c[1] : '';
      const districtUk = r[ix.districtUk] || '';
      const addrUk = r[ix.addrUk] || '';
      const item = {
        id: r[ix.id], site, also: [], kind: r[ix.kind], rooms: r[ix.rooms],
        price, op: r[ix.op], oc: r[ix.oc], area, floor: r[ix.floor], floors: r[ix.floors], region,
        city, cityUk, cityKey: `${region}|${city}`, district: r[ix.district], addr: r[ix.addr],
        districtUk, addrUk,
        lat: r[ix.lat], lon: r[ix.lon], km: r[ix.km], img: r[ix.img], posted: r[ix.posted],
        flags: r[ix.flags], url: r[ix.url],
        ppm: area > 5 ? price / area : Number.MAX_VALUE,
        // Search takes a place typed in Latin, Ukrainian or Russian letters: Lviv, Львів, Львов.
        hay: norm(`${city} ${cityUk} ${cityRu(cityUk)} ${region} ${I18N.regionsUk[region] || ''} ${I18N.regionsRu[region] || ''} ${r[ix.district]} ${r[ix.addr]} ${districtUk} ${addrUk}`),
      };
      if (twinKey) twins.set(twinKey, item);
      out.push(item);
    }
    return { items: out, rawIds, merged };
  }

  // A redraw would pull the page out from under someone who is reading down the list, has a
  // listing link in focus or has a map popup open. New data then waits for their next action.
  function isBusyReading() {
    return window.scrollY > 600 || S.shown > PAGE || el.grid.contains(document.activeElement)
      || (f.view === 'map' && S.popupOpen);
  }

  function onData(payload) {
    const { items, rawIds, merged } = decode(payload);
    S.version = payload.v;
    S.notReady = false;
    const first = S.items.length === 0;
    const settled = Boolean(S.meta && S.meta.sweep && S.meta.sweep.firstDone);
    let fresh = [];
    if (!first && settled) {
      // Everything that was not on the page at the last redraw counts as new, as long as the ad
      // itself is recent: an old ad that one read happened to miss is not news.
      const recent = Date.now() / 1000 - 3 * DAY;
      fresh = items.filter((it) => !S.ids.has(it.id) && it.posted >= recent);
      if (fresh.length > 400) fresh = [];
    }
    if (first || !isBusyReading()) {
      commit({ items, rawIds, merged, sites: payload.sites, fresh });
      return;
    }
    S.pending = { items, rawIds, merged, sites: payload.sites, fresh };
    const test = makeTest();
    const count = fresh.filter(test).length;
    if (count > 0) {
      el.newBarText.textContent = tn('newbar.text', count);
      el.newBar.hidden = false;
      announce(el.newBarText.textContent);
    }
  }

  function commit(next) {
    S.pending = null;
    el.newBar.hidden = true;
    S.items = next.items;
    S.sites = next.sites;
    S.ids = next.rawIds;
    S.merged = next.merged;
    if (next.fresh.length) S.justIn = new Set(next.fresh.map((it) => it.id));
    const flagCounts = { owner: 0, checked: 0, power: 0, pets: 0 };
    for (const it of S.items) {
      if (it.flags & FLAG.owner) flagCounts.owner++;
      if (it.flags & FLAG.checked) flagCounts.checked++;
      if (it.flags & FLAG.backupPower) flagCounts.power++;
      if (it.flags & FLAG.pets) flagCounts.pets++;
    }
    S.flagCounts = flagCounts;
    buildSiteChecks();
    apply({ live: true });
  }

  // ------------------------------------------------------------------ filters

  function ctl(name) {
    return el.form.elements.namedItem(name);
  }

  function numOrEmpty(v) {
    if (v === '' || v === null) return '';
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : '';
  }

  function readForm() {
    f.q = ctl('q').value.trim();
    for (const k of ['r2', 'r3', 'b2', 'flat', 'house', 'owner', 'checked', 'power', 'pets', 'photo']) {
      f[k] = ctl(k).checked;
    }
    const region = ctl('region').value;
    if (region !== f.region) {
      f.region = region;
      if (f.city && region && !f.city.startsWith(`${region}|`)) ctl('city').value = '';
    }
    f.city = ctl('city').value;
    f.pmin = numOrEmpty(ctl('pmin').value);
    f.pmax = numOrEmpty(ctl('pmax').value);
    f.amin = numOrEmpty(ctl('amin').value);
    f.km = Number(ctl('km').value);
    f.age = ctl('age').value;
    f.off = [...el.siteChecks.querySelectorAll('input[type="checkbox"]')].filter((i) => !i.checked).map((i) => i.dataset.site);
  }

  function writeForm() {
    ctl('q').value = f.q;
    for (const k of ['r2', 'r3', 'b2', 'flat', 'house', 'owner', 'checked', 'power', 'pets', 'photo']) {
      ctl(k).checked = f[k];
    }
    ctl('pmin').value = f.pmin;
    ctl('pmax').value = f.pmax;
    ctl('amin').value = f.amin;
    ctl('km').value = f.km;
    el.kmOut.textContent = f.km;
    ctl('age').value = f.age;
    el.sort.value = f.sort;
    for (const b of document.querySelectorAll('[data-cur]')) b.setAttribute('aria-pressed', String(b.dataset.cur === f.cur));
    for (const b of document.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === f.view));
    for (const i of el.siteChecks.querySelectorAll('input[type="checkbox"]')) i.checked = !f.off.includes(i.dataset.site);
    el.curLabel.textContent = f.cur;
    const step = f.cur === 'UAH' ? 500 : 10;
    ctl('pmin').step = step;
    ctl('pmax').step = step;
  }

  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    for (const [k, v] of p) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULTS, k)) continue;
      const d = DEFAULTS[k];
      if (typeof d === 'boolean') f[k] = v === '1';
      else if (Array.isArray(d)) f[k] = v ? v.split(',').slice(0, 20) : [];
      else if (k === 'km') {
        const n = Number(v);
        if (Number.isFinite(n)) {
          f.km = Math.min(300, Math.max(50, Math.round(n / 10) * 10));
          S.userKm = true;
        }
      } else if (k === 'pmin' || k === 'pmax' || k === 'amin') f[k] = numOrEmpty(v);
      else f[k] = v.slice(0, 120);
    }
    if (!SORTS.includes(f.sort)) f.sort = 'new';
    if (!SYMBOL[f.cur]) f.cur = 'UAH';
    if (f.view !== 'map') f.view = 'list';
    if (!AGES.includes(f.age)) f.age = '';
  }

  function writeHash() {
    const p = new URLSearchParams();
    for (const k of Object.keys(DEFAULTS)) {
      const d = k === 'km' ? S.defaultKm : DEFAULTS[k];
      const v = f[k];
      if (Array.isArray(d)) {
        if (v.length) p.set(k, v.join(','));
      } else if (v !== d) {
        p.set(k, typeof d === 'boolean' ? (v ? '1' : '0') : String(v));
      }
    }
    if (lang !== 'en') p.set('lang', lang);
    const s = p.toString();
    try {
      history.replaceState(null, '', s ? `#${s}` : location.pathname + location.search);
    } catch {
      /* file: pages and sandboxed frames refuse replaceState. The filters still work. */
    }
  }

  function activeFilterCount() {
    let n = 0;
    for (const k of Object.keys(DEFAULTS)) {
      if (k === 'sort' || k === 'cur' || k === 'view') continue;
      const d = k === 'km' ? S.defaultKm : DEFAULTS[k];
      if (Array.isArray(d) ? f[k].length : f[k] !== d) n++;
    }
    return n;
  }

  // One listing passes when every chosen filter agrees. `skipPlace` leaves out region and city
  // so the place lists can show what else is on offer.
  function makeTest(skipPlace) {
    const now = Date.now() / 1000;
    const tokens = norm(f.q).split(' ').filter(Boolean);
    const rate = f.cur === 'UAH' ? 1 : S.rates[f.cur] || 1;
    const pmin = f.pmin === '' ? null : f.pmin * rate * 0.9995;
    const pmax = f.pmax === '' ? null : f.pmax * rate * 1.0005;
    const amin = f.amin === '' ? null : f.amin;
    const minPosted = f.age ? now - Number(f.age) * DAY : 0;
    const off = new Set(f.off);
    return (it) => {
      if (it.km < f.km) return false;
      if (off.has(it.site) && !it.also.some((s) => !off.has(s))) return false;
      if (it.rooms === 3 ? !f.r3 : !f.r2) return false;
      if (it.kind ? !f.house : !f.flat) return false;
      if (f.b2 && !(it.flags & FLAG.twoBedrooms)) return false;
      if (f.owner && !(it.flags & FLAG.owner)) return false;
      if (f.checked && !(it.flags & FLAG.checked)) return false;
      if (f.power && !(it.flags & FLAG.backupPower)) return false;
      if (f.pets && !(it.flags & FLAG.pets)) return false;
      if (f.photo && !it.img) return false;
      if (pmin !== null && it.price < pmin) return false;
      if (pmax !== null && it.price > pmax) return false;
      if (amin !== null && !(it.area >= amin)) return false;
      if (minPosted && it.posted < minPosted) return false;
      for (const tok of tokens) if (!it.hay.includes(tok)) return false;
      if (skipPlace) return true;
      if (f.region && it.region !== f.region) return false;
      if (f.city && it.cityKey !== f.city) return false;
      return true;
    };
  }

  function compute() {
    const test = makeTest(true);
    const filtered = [];
    const places = new Map();
    const regionCounts = new Map();
    const siteCounts = new Map();
    const hidden = new Map();
    let underCut = 0;
    let atCut = 0;
    let pickedName = '';
    for (const it of S.items) {
      if (!pickedName && f.city && it.cityKey === f.city) pickedName = placeName(it);
      if (it.km < f.km) {
        underCut++;
        let hp = hidden.get(it.cityKey);
        if (!hp) {
          hp = { city: placeName(it), n: 0, km: it.km };
          hidden.set(it.cityKey, hp);
        }
        hp.n++;
        if (it.km < hp.km) hp.km = it.km;
        continue;
      }
      atCut++;
      siteCounts.set(it.site, (siteCounts.get(it.site) || 0) + 1);
      if (!test(it)) continue;
      regionCounts.set(it.region, (regionCounts.get(it.region) || 0) + 1);
      if (f.region && it.region !== f.region) continue;
      let p = places.get(it.cityKey);
      if (!p) {
        p = { key: it.cityKey, city: placeName(it), region: it.region, prices: [], km: it.km };
        places.set(it.cityKey, p);
      }
      p.prices.push(it.price);
      if (it.km < p.km) p.km = it.km;
      if (f.city && it.cityKey !== f.city) continue;
      filtered.push(it);
    }
    const sorters = {
      cheap: (a, b) => a.price - b.price || b.posted - a.posted,
      dear: (a, b) => b.price - a.price || b.posted - a.posted,
      big: (a, b) => (b.area || 0) - (a.area || 0) || a.price - b.price,
      sqm: (a, b) => a.ppm - b.ppm || b.posted - a.posted,
      far: (a, b) => b.km - a.km || b.posted - a.posted,
    };
    if (sorters[f.sort]) filtered.sort(sorters[f.sort]);
    const placeList = [];
    for (const p of places.values()) {
      p.prices.sort((a, b) => a - b);
      placeList.push({ key: p.key, city: p.city, region: p.region, n: p.prices.length, mid: median(p.prices), min: p.prices[0], km: p.km });
    }
    placeList.sort((a, b) => b.n - a.n || a.city.localeCompare(b.city, LOCALE[lang]));
    S.filtered = filtered;
    S.places = placeList;
    S.regionCounts = regionCounts;
    S.siteCounts = siteCounts;
    S.underCut = underCut;
    S.atCut = atCut;
    S.pickedName = pickedName;
    S.hiddenPlaces = [...hidden.values()].sort((a, b) => b.n - a.n).slice(0, 6);
  }

  // ------------------------------------------------------------------ rendering: facets

  function fillSelect(select, firstLabel, options, value) {
    const frag = document.createDocumentFragment();
    const first = h('option', '', firstLabel);
    first.value = '';
    frag.appendChild(first);
    for (const o of options) {
      const opt = h('option', '', o.label);
      opt.value = o.value;
      frag.appendChild(opt);
    }
    select.textContent = '';
    select.appendChild(frag);
    select.value = value;
    if (select.value !== value) {
      const name = value.includes('|') ? S.pickedName || value.split('|')[1] : regionLabel(value);
      const keep = h('option', '', t('select.zero', { name }));
      keep.value = value;
      select.appendChild(keep);
      select.value = value;
    }
  }

  function buildSiteChecks() {
    const want = S.sites.slice().sort((a, b) => siteLabel(a).localeCompare(siteLabel(b)));
    const have = [...el.siteChecks.querySelectorAll('input')].map((i) => i.dataset.site);
    if (want.length === have.length && want.every((s, i) => s === have[i])) return;
    el.siteChecks.textContent = '';
    for (const s of want) {
      const label = h('label', 'check');
      const input = h('input');
      input.type = 'checkbox';
      input.name = 'site';
      input.dataset.site = s;
      input.checked = !f.off.includes(s);
      label.appendChild(input);
      label.appendChild(h('span', '', siteLabel(s)));
      label.appendChild(h('span', 'n', ''));
      el.siteChecks.appendChild(label);
    }
  }

  function renderFacets(live) {
    // A live update must not rebuild a list the person has open.
    const busy = live ? document.activeElement : null;
    if (busy !== ctl('region')) {
      const regions = [...S.regionCounts.entries()]
        .map(([r, n]) => ({ value: r, name: regionLabel(r), label: `${regionLabel(r)} (${num(n)})` }))
        .sort((a, b) => a.name.localeCompare(b.name, LOCALE[lang]));
      fillSelect(ctl('region'), t('region.all'), regions, f.region);
    }
    if (busy !== ctl('city')) {
      const cities = S.places.slice().sort((a, b) => a.city.localeCompare(b.city, LOCALE[lang]))
        .map((p) => ({ value: p.key, label: f.region ? `${p.city} (${num(p.n)})` : `${p.city}, ${regionShort(p.region)} (${num(p.n)})` }));
      fillSelect(ctl('city'), f.region ? t('city.allOf', { region: regionLabel(f.region) }) : t('city.all'), cities, f.city);
    }

    for (const label of el.siteChecks.querySelectorAll('label')) {
      const site = label.querySelector('input').dataset.site;
      label.querySelector('.n').textContent = num(S.siteCounts.get(site) || 0);
    }
    for (const k of ['owner', 'checked', 'power', 'pets']) {
      const box = ctl(k);
      box.closest('label').hidden = !S.flagCounts[k] && !box.checked;
    }

    // Strip of the biggest places: a fast way into one city.
    const hadFocus = el.cityStrip.contains(document.activeElement) ? document.activeElement.dataset.place : null;
    el.cityStrip.textContent = '';
    for (const p of S.places.slice(0, 14)) {
      const b = h('button', 'city-chip');
      b.type = 'button';
      b.dataset.place = p.key;
      b.setAttribute('aria-pressed', String(f.city === p.key));
      b.appendChild(h('span', 'name', p.city));
      b.appendChild(h('span', 'sub', tn('strip.sub', p.n, { price: money(p.mid) })));
      el.cityStrip.appendChild(b);
      if (hadFocus === p.key) b.focus({ preventScroll: true });
    }

    el.marketBody.textContent = '';
    if (!S.places.length) {
      const tr = h('tr');
      const td = h('td', 'empty', S.items.length ? t('market.none') : t('market.wait'));
      td.colSpan = 6;
      tr.appendChild(td);
      el.marketBody.appendChild(tr);
    }
    for (const p of S.places.slice(0, 15)) {
      const tr = h('tr');
      const th = h('th');
      th.scope = 'row';
      const b = h('button', 'place-btn', p.city);
      b.type = 'button';
      b.dataset.place = p.key;
      th.appendChild(b);
      tr.appendChild(th);
      tr.appendChild(h('td', '', regionLabel(p.region)));
      tr.appendChild(h('td', 'num', num(p.n)));
      tr.appendChild(h('td', 'num', money(p.mid)));
      tr.appendChild(h('td', 'num', money(p.min)));
      tr.appendChild(h('td', 'num', kmText(p.km)));
      el.marketBody.appendChild(tr);
    }
  }

  // ------------------------------------------------------------------ rendering: cards

  function titleOf(it) {
    let title = t(it.kind ? 'card.house' : 'card.flat', { rooms: it.rooms });
    if (it.area) title += t('card.area', { area: num(it.area) });
    if (it.kind) {
      if (it.floors) title += tn('card.floors', it.floors);
    } else if (it.floor) {
      title += it.floors ? t('card.floorOf', { f: it.floor, n: it.floors }) : t('card.floor', { f: it.floor });
    }
    return title;
  }

  function placeOf(it) {
    if (!it.city) return regionLabel(it.region);
    return it.city === it.region ? placeName(it) : `${placeName(it)}, ${regionLabel(it.region)}`;
  }

  function priceParts(it) {
    if (f.cur === 'UAH') {
      const alt = it.oc !== 'UAH' && it.op && SYMBOL[it.oc]
        ? t('price.listed', { price: cash(it.op, it.oc) })
        : S.rates.USD ? t('price.about', { price: money(it.price, 'USD') }) : '';
      return [cash(it.price, 'UAH'), alt];
    }
    const exact = it.oc === f.cur && it.op;
    return [exact ? cash(it.op, f.cur) : money(it.price), cash(it.price, 'UAH')];
  }

  function tagsOf(it) {
    const now = Date.now() / 1000;
    const tags = [];
    if (S.justIn.has(it.id)) tags.push([t('tag.justin'), 'tag-yellow']);
    else if (now - it.posted < DAY) tags.push([t('tag.new'), 'tag-green']);
    if (it.km < 100) tags.push([t('tag.near'), 'tag-red']);
    if (it.flags & FLAG.checked) tags.push([t('tag.checked'), 'tag-blue']);
    if (it.flags & FLAG.twoBedrooms) tags.push([t('tag.b2'), '']);
    if (it.flags & FLAG.owner) tags.push([t('tag.owner'), '']);
    if (it.flags & FLAG.backupPower) tags.push([t('tag.power'), '']);
    if (it.flags & FLAG.pets) tags.push([t('tag.pets'), '']);
    return tags.slice(0, 4);
  }

  function card(it) {
    const art = h('article', S.justIn.has(it.id) ? 'card just-in' : 'card');

    const media = h('div', 'card-media');
    const src = imgUrl(it.img);
    if (src) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.alt = '';
      img.width = 414;
      img.height = 336;
      img.addEventListener('error', () => {
        media.textContent = '';
        media.appendChild(icon('ph-image-broken'));
      }, { once: true });
      img.src = src;
      media.appendChild(img);
    } else {
      media.appendChild(icon('ph-house-line'));
    }
    art.appendChild(media);

    const body = h('div', 'card-body');
    const [main, alt] = priceParts(it);
    const price = h('p', 'price', main);
    price.appendChild(document.createTextNode(' '));
    price.appendChild(h('span', 'alt', alt ? `${t('price.month')}, ${alt}` : t('price.month')));
    body.appendChild(price);

    const h3 = h('h3');
    const href = safeUrl(it.url);
    if (href) {
      const a = link(href, titleOf(it));
      a.appendChild(h('span', 'visually-hidden', t('card.opens', { place: placeOf(it), site: siteLabel(it.site) })));
      h3.appendChild(a);
    } else {
      h3.textContent = titleOf(it);
    }
    body.appendChild(h3);

    const where = h('p', 'where', placeOf(it));
    const street = streetOf(it);
    if (street) {
      where.appendChild(document.createTextNode(' '));
      where.appendChild(h('span', 'street', street));
    }
    body.appendChild(where);

    const tags = h('div', 'tags');
    for (const [text, cls] of tagsOf(it)) tags.appendChild(h('span', cls ? `tag ${cls}` : 'tag', text));
    body.appendChild(tags);

    const meta = h('p', 'meta');
    const site = h('span', 'site', siteLabel(it.site));
    site.translate = false;
    meta.appendChild(site);
    if (it.also.length) meta.appendChild(h('span', '', t('meta.also', { sites: it.also.map(siteLabel).join(', ') })));
    meta.appendChild(h('span', '', ago(it.posted)));
    meta.appendChild(h('span', '', t('meta.km', { km: kmText(it.km) })));
    body.appendChild(meta);

    art.appendChild(body);
    return art;
  }

  function skeletons(n) {
    el.grid.textContent = '';
    for (let i = 0; i < n; i++) {
      const art = h('div', 'card skeleton');
      art.setAttribute('aria-hidden', 'true');
      art.appendChild(h('div', 'card-media'));
      const body = h('div', 'card-body');
      body.appendChild(h('div', 'bar w40'));
      body.appendChild(h('div', 'bar w80'));
      body.appendChild(h('div', 'bar w60'));
      art.appendChild(body);
      el.grid.appendChild(art);
    }
  }

  let moreBtn = null;
  function ensureMoreBtn() {
    if (moreBtn) return moreBtn;
    moreBtn = h('button', 'btn btn-quiet more-btn');
    moreBtn.type = 'button';
    moreBtn.addEventListener('click', () => more(true));
    el.sentinel.replaceWith(moreBtn);
    return moreBtn;
  }

  function more(byUser) {
    const start = S.shown;
    const end = Math.min(S.filtered.length, start + PAGE);
    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i++) frag.appendChild(card(S.filtered[i]));
    el.grid.appendChild(frag);
    S.shown = end;
    const left = S.filtered.length - end;
    const btn = ensureMoreBtn();
    btn.hidden = left <= 0 || f.view !== 'list';
    btn.textContent = t('more.btn', { n: num(Math.min(PAGE, left)) });
    el.endNote.hidden = f.view !== 'list' || !S.filtered.length;
    el.endNote.textContent = left > 0
      ? t('more.some', { a: num(end), b: num(S.filtered.length) })
      : tn('more.all', S.filtered.length);
    if (byUser && end > start) {
      const firstNew = el.grid.children[start];
      const a = firstNew && firstNew.querySelector('a');
      if (a) a.focus({ preventScroll: true });
    }
  }

  function renderList() {
    el.grid.textContent = '';
    el.grid.setAttribute('aria-busy', 'false');
    S.shown = 0;
    more(false);
  }

  function renderNotice() {
    const n = el.notice;
    n.textContent = '';
    let title = '';
    let text = '';
    let action = null;
    if (!S.items.length) {
      if (S.meta && !S.meta.front.ok) {
        const old = S.meta.front.expired;
        title = t(old ? 'notice.oldmap.title' : 'notice.nomap.title');
        text = old ? t('notice.oldmap.text', { ago: ago(S.meta.t) }) : t('notice.nomap.text');
        el.grid.textContent = '';
      } else if (S.failures) {
        title = t('notice.fail.title');
        text = t('notice.fail.text');
        action = [t('notice.retry'), 'retry'];
        el.grid.textContent = '';
      } else if (S.notReady || (S.meta && !S.meta.sweep.firstDone)) {
        title = t('notice.first.title');
        text = t('notice.first.text');
      } else if (S.version >= 0) {
        title = t('notice.none.title');
        text = t('notice.none.text');
        el.grid.textContent = '';
      }
    } else if (!S.filtered.length) {
      title = t('notice.empty.title');
      if (!f.r2 && !f.r3) text = t('notice.empty.rooms');
      else if (!f.flat && !f.house) text = t('notice.empty.type');
      else if (S.sites.length && f.off.length >= S.sites.length) text = t('notice.empty.sites');
      else text = tn('notice.empty.other', S.atCut, { km: f.km });
      action = [t('reset'), 'reset'];
    }
    if (!title) {
      n.hidden = true;
      return;
    }
    n.appendChild(h('h3', '', title));
    n.appendChild(h('p', '', text));
    if (action) {
      const b = h('button', 'btn', action[0]);
      b.type = 'button';
      b.dataset.act = action[1];
      n.appendChild(b);
    }
    n.hidden = false;
  }

  // ------------------------------------------------------------------ rendering: text panels

  function renderLede() {
    const m = S.meta;
    if (!S.items.length) {
      if (m && !m.front.ok) el.lede.textContent = t(m.front.expired ? 'notice.oldmap.title' : 'notice.nomap.title');
      else el.lede.textContent = m && !m.sweep.firstDone ? t('lede.first') : t('lede.loading');
      return;
    }
    const placeCount = new Set();
    for (const it of S.items) if (it.km >= f.km) placeCount.add(it.cityKey);
    let pace = '';
    if (m) {
      pace = m.mode === 'static'
        ? t('lede.static', { n: Math.max(1, Math.round((m.everySec || 900) / 60)) })
        : t('lede.pace', { n: Math.max(1, Math.round(m.pollSec / 60)) });
      if (!m.sweep.firstDone) pace = t('lede.growing');
    }
    el.lede.textContent = t('lede.main', {
      homes: tn('lede.homes', S.atCut), places: tn('lede.places', placeCount.size), km: f.km,
    }) + pace;
  }

  function renderFront() {
    const m = S.meta;
    if (!m) return;
    const fr = m.front;
    el.kmHint.textContent = t('km.hint') + (S.items.length ? tn('km.hidden', S.underCut) : '');
    if (!fr.ok) {
      el.frontText.textContent = t('front.nomap');
      el.frontHidden.textContent = '';
    } else {
      el.frontText.textContent = t('front.text', { time: clock(fr.mapTime), km: f.km, floor: m.floorKm });
      const parts = [];
      if (S.underCut) {
        let s = tn('front.hides', S.underCut, { km: f.km });
        if (S.hiddenPlaces.length) {
          const list = S.hiddenPlaces.map((p) => t('front.place', { city: p.city, n: num(p.n), km: num(p.km) })).join(', ');
          s += t('front.largest', { list });
        }
        parts.push(s);
      }
      const c = m.counts || {};
      if (c.belowFloor) {
        let s = tn('front.floor', c.belowFloor, { floor: m.floorKm });
        if (Array.isArray(c.floorPlaces) && c.floorPlaces.length) {
          // Each entry is [Latin name, ads, nearest km, name as the ads spell it].
          const list = c.floorPlaces
            .map((p) => t('front.floorPlace', { city: lang === 'ru' ? cityRu(p[3]) || p[0] : p[0], km: num(p[2]) }))
            .join(', ');
          s += t('front.mostly', { list });
        }
        parts.push(`${s}.`);
      }
      if (c.noCoords) parts.push(tn('front.nocoords', c.noCoords));
      el.frontHidden.textContent = parts.join(' ');
    }
    el.frontSource.textContent = '';
    el.frontSource.appendChild(document.createTextNode(t('front.src.a')));
    el.frontSource.appendChild(link('https://deepstatemap.live/', t('front.src.map')));
    el.frontSource.appendChild(document.createTextNode(
      (fr.fetchedAt ? t('front.src.read', { ago: ago(fr.fetchedAt) }) : '')
        + (fr.origin === 'cache' ? t('front.src.cache') : '') + t('front.src.b'),
    ));
    el.frontSource.appendChild(link('https://www.naturalearthdata.com/', 'Natural Earth'));
    el.frontSource.appendChild(document.createTextNode(t('front.src.c')));
  }

  function renderSources() {
    const m = S.meta;
    if (!m) return;
    el.sourcesList.textContent = '';
    const bySite = (m.counts && m.counts.bySite) || {};
    const siteOf = { ria: 'dom.ria.com', lun: 'lun.ua', olx: 'olx.ua', rieltor: 'rieltor.ua' };
    for (const s of m.sources) {
      const li = h('li');
      const row = h('div', 'row');
      const href = safeUrl(s.url);
      const name = href ? link(href, s.name) : h('span', '', s.name);
      name.className = 'name';
      row.appendChild(name);
      let tag;
      if (s.role === 'none') tag = [t('src.tag.none'), ''];
      else if (s.role === 'via') tag = s.ok === false ? [t('src.tag.down'), 'tag-red'] : [t('src.tag.via', { via: s.via }), 'tag-blue'];
      else if (s.ok === null || s.ok === undefined) tag = [t('src.tag.reading'), 'tag-yellow'];
      else if (!s.ok) tag = [t('src.tag.down'), 'tag-red'];
      else if (s.partial) tag = [t('src.tag.partial'), 'tag-yellow'];
      else tag = [t('src.tag.live'), 'tag-green'];
      row.appendChild(h('span', tag[1] ? `tag ${tag[1]}` : 'tag', tag[0]));
      li.appendChild(row);
      // The server sends each note in English. The page has its own wording per language.
      let note = hasText(`src.note.${s.id}`) ? t(`src.note.${s.id}`) : s.note || '';
      const shown = S.items.length ? S.siteCounts.get(siteOf[s.id]) : bySite[siteOf[s.id]];
      if (shown) note += tn('src.shown', shown);
      const fullAt = (S.meta.sweep && S.meta.sweep.goodAt) || s.lastSuccess;
      if (s.role === 'direct' && fullAt) note += t('src.last', { ago: ago(fullAt) });
      if (s.role === 'direct' && s.ok === false && s.lastError) note += t('src.problem', { err: String(s.lastError).slice(0, 120) });
      li.appendChild(h('p', 'note', note));
      el.sourcesList.appendChild(li);
    }
    const r = m.rates || {};
    const repeats = S.merged ? tn('rates.repeats', S.merged) : '';
    el.ratesNote.textContent = (r.USD
      ? t('rates.ok', { date: r.date, usd: r.USD.toFixed(2), eur: Number(r.EUR || 0).toFixed(2) })
      : t('rates.none')) + repeats;
  }

  function renderLive() {
    const m = S.meta;
    let state = 'loading';
    let text = t('live.connecting');
    let age = '';
    if (!m) {
      if (S.failures) {
        state = 'error';
        text = t('live.unreachable');
      }
    } else {
      const ageSec = Math.max(0, Date.now() / 1000 - m.t);
      const staleAfter = m.mode === 'static' ? Math.max(1200, (m.everySec || 900) * 4) : Math.max(600, m.pollSec * 4);
      age = m.t ? t('live.updated', { ago: ago(m.t) }) : '';
      if (S.failures >= 2) {
        state = 'error';
        text = t('live.unreachable');
      } else if (!m.front.ok) {
        state = 'error';
        text = t(m.front.expired ? 'live.behind' : 'live.nomap');
      } else if (!m.sweep.firstDone) {
        state = 'syncing';
        text = t('live.first');
        const p = m.sweep.progress || {};
        let done = 0;
        let total = 0;
        for (const k of Object.keys(p)) {
          done += p[k][0] || 0;
          total += p[k][1] || 0;
        }
        age = total ? t('live.pct', { p: Math.min(99, Math.floor((done / total) * 100)) }) : '';
      } else if (ageSec > staleAfter) {
        state = 'stale';
        text = t('live.behind');
      } else {
        state = 'ok';
        text = t('live.ok');
      }
    }
    el.live.dataset.state = state;
    if (el.liveState.textContent !== text) el.liveState.textContent = text;
    if (el.liveAge.textContent !== age) el.liveAge.textContent = age;
  }

  let announcer = null;
  let announceTimer = 0;
  function announce(text) {
    if (!announcer) {
      announcer = h('p', 'visually-hidden');
      announcer.setAttribute('role', 'status');
      announcer.setAttribute('aria-live', 'polite');
      document.body.appendChild(announcer);
    }
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => { announcer.textContent = text; }, 400);
  }

  // ------------------------------------------------------------------ map

  function loadLeaflet() {
    if (S.leaflet) return S.leaflet;
    S.leaflet = new Promise((resolve, reject) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = LEAFLET.css;
      css.integrity = LEAFLET.cssHash;
      css.crossOrigin = 'anonymous';
      document.head.appendChild(css);
      const js = document.createElement('script');
      js.src = LEAFLET.js;
      js.integrity = LEAFLET.jsHash;
      js.crossOrigin = 'anonymous';
      js.onload = () => (window.L ? resolve(window.L) : reject(new Error('map library did not start')));
      js.onerror = () => {
        S.leaflet = null;
        reject(new Error('map library did not load'));
      };
      document.head.appendChild(js);
    });
    return S.leaflet;
  }

  function popup(it) {
    const box = h('div', 'pop');
    const [main, alt] = priceParts(it);
    box.appendChild(h('strong', '', t('pop.price', { price: main })));
    if (alt) box.appendChild(h('span', '', alt));
    box.appendChild(h('span', '', titleOf(it)));
    box.appendChild(h('span', '', [placeOf(it), lang === 'ru' ? it.addrUk || it.addr : it.addr].filter(Boolean).join(', ')));
    box.appendChild(h('span', '', t('pop.meta', { km: kmText(it.km), ago: ago(it.posted) })));
    const href = safeUrl(it.url);
    if (href) box.appendChild(link(href, t('pop.open', { site: siteLabel(it.site) })));
    return box;
  }

  async function drawFront(L) {
    const stamp = S.meta && S.meta.front ? S.meta.front.mapTime : 0;
    if (S.frontLayer && stamp === S.frontT) return;
    try {
      const data = await getJson('data/front.json');
      if (S.frontLayer) S.frontLayer.remove();
      const layer = L.layerGroup();
      for (const p of data.polys || []) {
        L.polygon(p.rings, { color: '#b3372f', weight: 1, opacity: 0.7, fillColor: '#b3372f', fillOpacity: 0.16, interactive: false }).addTo(layer);
      }
      layer.addTo(S.map);
      S.frontLayer = layer;
      S.frontT = stamp;
    } catch {
      /* The map still works without the red areas. The note under it says so. */
      S.frontT = -1;
    }
  }

  // The zoom buttons belong to the map library, so their names are set by hand per language.
  function labelZoom() {
    if (!S.zoom) return;
    const box = S.zoom.getContainer();
    for (const [sel, key] of [['.leaflet-control-zoom-in', 'map.zoomIn'], ['.leaflet-control-zoom-out', 'map.zoomOut']]) {
      const a = box.querySelector(sel);
      if (!a) continue;
      a.title = t(key);
      a.setAttribute('aria-label', t(key));
    }
  }

  async function renderMap() {
    if (!S.map) el.mapNote.textContent = t('map.loading');
    let L;
    try {
      L = await loadLeaflet();
    } catch {
      el.mapNote.textContent = t('map.fail');
      return;
    }
    if (f.view !== 'map') return;
    if (!S.map) {
      S.map = L.map(el.map, { preferCanvas: true, minZoom: 5, maxZoom: 17, zoomControl: false }).setView([49.0, 31.4], 6);
      S.zoom = L.control.zoom({ position: 'topright' }).addTo(S.map);
      labelZoom();
      S.map.on('popupopen', () => { S.popupOpen = true; });
      S.map.on('popupclose', () => { S.popupOpen = false; });
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        referrerPolicy: 'origin',
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
      }).addTo(S.map);
      S.markers = L.layerGroup().addTo(S.map);
    }
    S.map.invalidateSize();
    await drawFront(L);
    S.markers.clearLayers();
    const ink = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim() || '#1f2326';
    const list = S.filtered.slice(0, MAP_CAP);
    const points = [];
    for (const it of list) {
      const m = L.circleMarker([it.lat, it.lon], { radius: 5, weight: 1, color: ink, fillColor: ink, fillOpacity: 0.55 });
      m.bindPopup(() => popup(it), { maxWidth: 260, autoPanPadding: [24, 24] });
      m.addTo(S.markers);
      points.push([it.lat, it.lon]);
    }
    if (S.fitNext && points.length) {
      S.map.fitBounds(points, { padding: [28, 28], maxZoom: 13 });
      S.fitNext = false;
    }
    const red = S.frontLayer ? t('map.red') : t('map.nored');
    el.mapNote.textContent = (list.length < S.filtered.length
      ? t('map.capped', { a: num(list.length), b: num(S.filtered.length) })
      : tn('map.all', list.length)) + red;
  }

  // ------------------------------------------------------------------ apply

  function apply(opts = {}) {
    if (S.pending && !opts.live) {
      commit(S.pending);
      return;
    }
    compute();
    renderFacets(Boolean(opts.live));
    el.countNum.textContent = num(S.filtered.length);
    el.countWord.textContent = t('count.word', { count: S.filtered.length });
    const active = activeFilterCount();
    el.filtersCount.textContent = active ? t('filters.active', { n: active }) : '';
    renderNotice();
    const isMap = f.view === 'map';
    el.grid.hidden = isMap;
    el.mapWrap.hidden = !isMap;
    if (isMap) {
      if (moreBtn) moreBtn.hidden = true;
      el.endNote.hidden = true;
      renderMap();
    } else if (S.items.length) {
      renderList();
    } else if (S.version >= 0) {
      el.grid.textContent = '';
      if (moreBtn) moreBtn.hidden = true;
      el.endNote.hidden = true;
    }
    renderLede();
    renderFront();
    renderSources();
    writeHash();
    if (!opts.live && S.items.length) {
      announce(tn('announce', S.filtered.length));
    }
  }

  let debounce = 0;
  function filtersChanged(fit) {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      readForm();
      if (fit) S.fitNext = true;
      apply();
    }, 140);
  }

  function pickPlace(key, scroll) {
    f.city = f.city === key ? '' : key;
    if (f.city && f.region && !f.city.startsWith(`${f.region}|`)) f.region = '';
    S.fitNext = true;
    apply();
    if (scroll) {
      el.results.scrollIntoView({ block: 'start' });
      el.results.focus({ preventScroll: true });
    }
  }

  // Fixed page text carries data-i18n attributes in index.html. Everything else is drawn by the
  // render functions, which run again after a language change.
  function applyStatic() {
    document.documentElement.lang = lang;
    document.title = t('doc.title');
    const desc = document.querySelector('meta[name="description"]');
    if (desc) desc.setAttribute('content', t('doc.desc'));
    for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
    for (const node of document.querySelectorAll('[data-i18n-ph]')) node.placeholder = t(node.dataset.i18nPh);
    for (const node of document.querySelectorAll('[data-i18n-aria]')) node.setAttribute('aria-label', t(node.dataset.i18nAria));
    for (const b of document.querySelectorAll('[data-lang]')) b.setAttribute('aria-pressed', String(b.dataset.lang === lang));
    labelZoom();
  }

  function setLang(next) {
    if (!LANGS.includes(next) || next === lang) return;
    lang = next;
    setIntl();
    try {
      localStorage.setItem(LANG_KEY, lang);
    } catch {
      /* Without storage the choice still holds for this visit and stays in the page address. */
    }
    applyStatic();
    if (S.map) S.map.closePopup();
    el.siteChecks.textContent = ''; // site names are drawn once, so draw them again in the new language
    buildSiteChecks();
    renderLive();
    apply();
  }

  function setCurrency(cur) {
    if (cur === f.cur || !SYMBOL[cur]) return;
    if (cur !== 'UAH' && !S.rates[cur]) return;
    const from = f.cur === 'UAH' ? 1 : S.rates[f.cur];
    const to = cur === 'UAH' ? 1 : S.rates[cur];
    const step = cur === 'UAH' ? 500 : 10;
    for (const k of ['pmin', 'pmax']) {
      if (f[k] !== '') f[k] = Math.max(0, Math.round((f[k] * from) / to / step) * step);
    }
    f.cur = cur;
    writeForm();
    apply();
  }

  function bind() {
    el.form.addEventListener('submit', (e) => e.preventDefault());
    el.form.addEventListener('input', (e) => {
      if (e.target === ctl('km')) el.kmOut.textContent = e.target.value;
      filtersChanged(true);
    });
    el.form.addEventListener('change', () => filtersChanged(true));
    el.resetBtn.addEventListener('click', resetFilters);
    el.sort.addEventListener('change', () => {
      f.sort = SORTS.includes(el.sort.value) ? el.sort.value : 'new';
      apply();
    });
    for (const b of document.querySelectorAll('[data-cur]')) b.addEventListener('click', () => setCurrency(b.dataset.cur));
    for (const b of document.querySelectorAll('[data-lang]')) b.addEventListener('click', () => setLang(b.dataset.lang));
    for (const b of document.querySelectorAll('[data-view]')) {
      b.addEventListener('click', () => {
        if (f.view === b.dataset.view) return;
        f.view = b.dataset.view === 'map' ? 'map' : 'list';
        S.fitNext = true;
        writeForm();
        apply();
      });
    }
    el.cityStrip.addEventListener('click', (e) => {
      const b = e.target.closest('[data-place]');
      if (b) pickPlace(b.dataset.place, false);
    });
    el.marketBody.addEventListener('click', (e) => {
      const b = e.target.closest('[data-place]');
      if (b) pickPlace(b.dataset.place, true);
    });
    el.newBarBtn.addEventListener('click', () => {
      if (S.pending) commit(S.pending);
      el.results.scrollIntoView({ block: 'start' });
      el.results.focus({ preventScroll: true });
    });
    el.notice.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      if (b.dataset.act === 'reset') resetFilters();
      if (b.dataset.act === 'retry') tick();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && Date.now() - S.lastTick > pollMs()) tick();
    });
    setInterval(renderLive, 10000);
  }

  function resetFilters() {
    Object.assign(f, DEFAULTS, { off: [], km: S.defaultKm, cur: f.cur, view: f.view, sort: f.sort });
    S.fitNext = true;
    writeForm();
    apply();
  }

  // ------------------------------------------------------------------ live feed

  async function getJson(path) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 30000);
    try {
      const res = await fetch(path, { cache: 'no-cache', signal: abort.signal });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function onMeta(meta) {
    const first = !S.meta;
    const hadFront = S.meta && S.meta.front.ok;
    // A copy on a static host can stop being rebuilt. Once its frontline map is too old to
    // trust, the page hides every listing instead of showing distances that may be wrong.
    const fr = meta.front;
    if (fr.ok && fr.maxAgeSec && fr.fetchedAt && Date.now() / 1000 - fr.fetchedAt > fr.maxAgeSec) {
      fr.ok = false;
      fr.expired = true;
    }
    S.meta = meta;
    if (fr.expired && S.items.length) commit({ items: [], rawIds: new Set(), merged: S.merged, sites: S.sites, fresh: [] });
    S.rates = { USD: Number(meta.rates && meta.rates.USD) || 0, EUR: Number(meta.rates && meta.rates.EUR) || 0 };
    if (first) {
      S.defaultKm = meta.defaultKm || DEFAULTS.km;
      const slider = ctl('km');
      slider.min = meta.floorKm || 50;
      if (!S.userKm) f.km = S.defaultKm;
      f.km = Math.max(Number(slider.min), f.km);
      if (f.cur !== 'UAH' && !S.rates[f.cur]) f.cur = 'UAH';
      writeForm();
    }
    for (const b of document.querySelectorAll('[data-cur]')) {
      b.disabled = b.dataset.cur !== 'UAH' && !S.rates[b.dataset.cur];
    }
    renderSources();
    renderFront();
    renderLede();
    if (!S.items.length || hadFront !== meta.front.ok) renderNotice();
  }

  async function tick() {
    if (S.ticking) return;
    S.ticking = true;
    clearTimeout(S.timer);
    S.lastTick = Date.now();
    try {
      const meta = await getJson('data/meta.json');
      onMeta(meta);
      S.failures = 0;
      if (meta.v !== S.version && !meta.front.expired) {
        try {
          // The version in the address keeps a cache in between from handing back an older list.
          onData(await getJson(`data/listings.json?v=${meta.v}`));
        } catch (err) {
          if (err.status === 503) S.notReady = true;
          else throw err;
        }
      }
    } catch {
      S.failures++;
    } finally {
      S.ticking = false;
      renderLive();
      if (!S.items.length) renderNotice();
      S.timer = setTimeout(() => { if (!document.hidden) tick(); }, pollMs());
    }
  }

  // ------------------------------------------------------------------ start

  lang = pickLang();
  setIntl();
  applyStatic();
  readHash();
  writeForm();
  bind();
  renderLive();
  renderLede();
  skeletons(8);
  // On a phone the filter panel starts closed so the listings are the first thing on screen.
  if (window.matchMedia('(max-width: 960px)').matches) $('filtersBox').open = false;
  tick();
})();
