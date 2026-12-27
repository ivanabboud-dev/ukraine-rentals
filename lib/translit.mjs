// Ukrainian to Latin, following the official 2010 national transliteration table.
// A few Russian-only letters are covered too, because some ads are written in Russian.

const MID = {
  а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ie', ж: 'zh', з: 'z',
  и: 'y', і: 'i', ї: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p',
  р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ь: '', ю: 'iu', я: 'ia', ы: 'y', э: 'e', ё: 'io', ъ: '',
  '’': '', "'": '', 'ʼ': '', '`': '',
};

// At the start of a word these letters are written differently.
const START = { є: 'ye', ї: 'yi', й: 'y', ю: 'yu', я: 'ya', ё: 'yo' };

const STREET_WORDS = {
  вулиця: 'вул.', проспект: 'просп.', провулок: 'пров.', бульвар: 'бульв.',
  площа: 'пл.', набережна: 'наб.', улица: 'вул.', переулок: 'пров.',
};

export function translit(input) {
  if (!input) return '';
  const text = String(input).replace(/зг/g, 'zgh').replace(/Зг/g, 'Zgh').replace(/ЗГ/g, 'ZGH');
  let out = '';
  let insideWord = false;
  for (const ch of text) {
    const low = ch.toLowerCase();
    let mapped;
    if (!insideWord && START[low] !== undefined) mapped = START[low];
    else if (MID[low] !== undefined) mapped = MID[low];
    else {
      out += ch;
      insideWord = /[A-Za-z]/.test(ch);
      continue;
    }
    if (ch !== low && mapped) mapped = mapped[0].toUpperCase() + mapped.slice(1);
    out += mapped;
    insideWord = true;
  }
  return out;
}

/** Shortens the street type word, then transliterates: "вулиця Олени Теліги" becomes "vul. Oleny Telihy". */
export function translitStreet(input) {
  if (!input) return '';
  const shortened = String(input)
    .split(' ')
    .map((word) => STREET_WORDS[word.toLowerCase()] || word)
    .join(' ');
  return translit(shortened);
}
