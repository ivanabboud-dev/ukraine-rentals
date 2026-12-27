// Shared listing shape and small text helpers used by both source adapters.

import { translit, translitStreet } from './translit.mjs';

export const FLAG = { owner: 1, checked: 2, twoBedrooms: 4, backupPower: 8, pets: 16 };

const REGION_EN = {
  'Вінницька': 'Vinnytsia', 'Волинська': 'Volyn', 'Дніпропетровська': 'Dnipropetrovsk', 'Донецька': 'Donetsk',
  'Житомирська': 'Zhytomyr', 'Закарпатська': 'Zakarpattia', 'Запорізька': 'Zaporizhzhia',
  'Івано-Франківська': 'Ivano-Frankivsk', 'Київська': 'Kyiv', 'Кіровоградська': 'Kirovohrad', 'Луганська': 'Luhansk',
  'Львівська': 'Lviv', 'Миколаївська': 'Mykolaiv', 'Одеська': 'Odesa', 'Полтавська': 'Poltava', 'Рівненська': 'Rivne',
  'Сумська': 'Sumy', 'Тернопільська': 'Ternopil', 'Харківська': 'Kharkiv', 'Херсонська': 'Kherson',
  'Хмельницька': 'Khmelnytskyi', 'Черкаська': 'Cherkasy', 'Чернівецька': 'Chernivtsi', 'Чернігівська': 'Chernihiv',
  'Крим': 'Crimea', 'АР Крим': 'Crimea',
};

/** "Київська область" or "Київська" becomes "Kyiv". Unknown names are transliterated. */
export function regionName(raw) {
  if (!raw) return '';
  const stem = String(raw).replace(/\s*(область|обл\.?)\s*$/i, '').trim();
  return REGION_EN[stem] || translit(stem);
}

// "дві окремі спальні", "2 спальни" and similar. A count of sleeping places ("2 спальних місця") does not match.
const TWO_BEDROOMS =
  /(?:^|[^а-яіїєґё0-9])(?:дв[іе]|двома|двумя|2-?х?)\s+(?:[а-яіїєґё'’-]+\s+){0,2}спальн(?![а-яіїєґё]*\s+(?:місц|мест))/i;

export function saysTwoBedrooms(text) {
  return typeof text === 'string' && TWO_BEDROOMS.test(text);
}

export function cleanNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/[^\d.,-]/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

export function toUah(amount, currency, rates) {
  if (!Number.isFinite(amount)) return null;
  if (currency === 'UAH') return Math.round(amount);
  const rate = rates?.[currency];
  return rate ? Math.round(amount * rate) : null;
}

export { translit, translitStreet };
