import type { Lang } from './i18n';

/**
 * Where a teacher is from, for their profile: the flag and the country's
 * name in the app's language.
 *
 * The country comes from the teacher application form ("Doğum ülkesi",
 * profiles.country - migration_133.sql passes it on), a free text box: a
 * teacher writes "Türkiye", "Turkey", "turkiye", "İngiltere", "USA"...
 * Each country below is known by its Turkish and English names and the
 * usual short forms; anything else is shown as the teacher wrote it, with
 * no flag.
 */

type Country = { flag: string; tr: string; en: string; names: string[] };

// flag: the two-letter code the flag emoji is made of (the UK's parts all
// show the UK flag - the England/Scotland/Wales emoji are missing on some
// Android phones)
const COUNTRIES: Country[] = [
  { flag: 'TR', tr: 'Türkiye', en: 'Türkiye', names: ['turkiye', 'turkey', 'turkiye cumhuriyeti', 'tc', 'tr'] },
  { flag: 'US', tr: 'ABD', en: 'United States', names: ['abd', 'amerika', 'amerika birlesik devletleri', 'usa', 'us', 'united states', 'united states of america', 'america'] },
  { flag: 'GB', tr: 'İngiltere', en: 'England', names: ['ingiltere', 'england'] },
  { flag: 'GB', tr: 'Birleşik Krallık', en: 'United Kingdom', names: ['birlesik krallik', 'buyuk britanya', 'uk', 'united kingdom', 'great britain', 'britain', 'gb'] },
  { flag: 'GB', tr: 'İskoçya', en: 'Scotland', names: ['iskocya', 'scotland'] },
  { flag: 'GB', tr: 'Galler', en: 'Wales', names: ['galler', 'wales'] },
  { flag: 'GB', tr: 'Kuzey İrlanda', en: 'Northern Ireland', names: ['kuzey irlanda', 'northern ireland'] },
  { flag: 'IE', tr: 'İrlanda', en: 'Ireland', names: ['irlanda', 'ireland'] },
  { flag: 'CA', tr: 'Kanada', en: 'Canada', names: ['kanada', 'canada'] },
  { flag: 'AU', tr: 'Avustralya', en: 'Australia', names: ['avustralya', 'australia'] },
  { flag: 'NZ', tr: 'Yeni Zelanda', en: 'New Zealand', names: ['yeni zelanda', 'new zealand'] },
  { flag: 'ZA', tr: 'Güney Afrika', en: 'South Africa', names: ['guney afrika', 'south africa'] },
  { flag: 'MT', tr: 'Malta', en: 'Malta', names: ['malta'] },
  { flag: 'JM', tr: 'Jamaika', en: 'Jamaica', names: ['jamaika', 'jamaica'] },
  { flag: 'TT', tr: 'Trinidad ve Tobago', en: 'Trinidad and Tobago', names: ['trinidad ve tobago', 'trinidad and tobago', 'trinidad'] },
  { flag: 'CY', tr: 'Kıbrıs', en: 'Cyprus', names: ['kibris', 'cyprus', 'guney kibris'] },
  { flag: 'AZ', tr: 'Azerbaycan', en: 'Azerbaijan', names: ['azerbaycan', 'azerbaijan'] },
  { flag: 'IR', tr: 'İran', en: 'Iran', names: ['iran'] },
  { flag: 'AF', tr: 'Afganistan', en: 'Afghanistan', names: ['afganistan', 'afghanistan'] },
  { flag: 'IQ', tr: 'Irak', en: 'Iraq', names: ['irak', 'iraq'] },
  { flag: 'SY', tr: 'Suriye', en: 'Syria', names: ['suriye', 'syria'] },
  { flag: 'JO', tr: 'Ürdün', en: 'Jordan', names: ['urdun', 'jordan'] },
  { flag: 'LB', tr: 'Lübnan', en: 'Lebanon', names: ['lubnan', 'lebanon'] },
  { flag: 'PS', tr: 'Filistin', en: 'Palestine', names: ['filistin', 'palestine'] },
  { flag: 'IL', tr: 'İsrail', en: 'Israel', names: ['israil', 'israel'] },
  { flag: 'SA', tr: 'Suudi Arabistan', en: 'Saudi Arabia', names: ['suudi arabistan', 'saudi arabia'] },
  { flag: 'AE', tr: 'Birleşik Arap Emirlikleri', en: 'United Arab Emirates', names: ['birlesik arap emirlikleri', 'bae', 'uae', 'united arab emirates'] },
  { flag: 'EG', tr: 'Mısır', en: 'Egypt', names: ['misir', 'egypt'] },
  { flag: 'MA', tr: 'Fas', en: 'Morocco', names: ['fas', 'morocco'] },
  { flag: 'DZ', tr: 'Cezayir', en: 'Algeria', names: ['cezayir', 'algeria'] },
  { flag: 'TN', tr: 'Tunus', en: 'Tunisia', names: ['tunus', 'tunisia'] },
  { flag: 'NG', tr: 'Nijerya', en: 'Nigeria', names: ['nijerya', 'nigeria'] },
  { flag: 'GH', tr: 'Gana', en: 'Ghana', names: ['gana', 'ghana'] },
  { flag: 'KE', tr: 'Kenya', en: 'Kenya', names: ['kenya'] },
  { flag: 'ET', tr: 'Etiyopya', en: 'Ethiopia', names: ['etiyopya', 'ethiopia'] },
  { flag: 'UG', tr: 'Uganda', en: 'Uganda', names: ['uganda'] },
  { flag: 'ZW', tr: 'Zimbabve', en: 'Zimbabwe', names: ['zimbabve', 'zimbabwe'] },
  { flag: 'CM', tr: 'Kamerun', en: 'Cameroon', names: ['kamerun', 'cameroon'] },
  { flag: 'RU', tr: 'Rusya', en: 'Russia', names: ['rusya', 'russia', 'russian federation'] },
  { flag: 'UA', tr: 'Ukrayna', en: 'Ukraine', names: ['ukrayna', 'ukraine'] },
  { flag: 'BY', tr: 'Belarus', en: 'Belarus', names: ['belarus', 'beyaz rusya'] },
  { flag: 'MD', tr: 'Moldova', en: 'Moldova', names: ['moldova'] },
  { flag: 'GE', tr: 'Gürcistan', en: 'Georgia', names: ['gurcistan', 'georgia'] },
  { flag: 'AM', tr: 'Ermenistan', en: 'Armenia', names: ['ermenistan', 'armenia'] },
  { flag: 'KZ', tr: 'Kazakistan', en: 'Kazakhstan', names: ['kazakistan', 'kazakhstan'] },
  { flag: 'UZ', tr: 'Özbekistan', en: 'Uzbekistan', names: ['ozbekistan', 'uzbekistan'] },
  { flag: 'TM', tr: 'Türkmenistan', en: 'Turkmenistan', names: ['turkmenistan'] },
  { flag: 'KG', tr: 'Kırgızistan', en: 'Kyrgyzstan', names: ['kirgizistan', 'kyrgyzstan'] },
  { flag: 'DE', tr: 'Almanya', en: 'Germany', names: ['almanya', 'germany', 'deutschland'] },
  { flag: 'FR', tr: 'Fransa', en: 'France', names: ['fransa', 'france'] },
  { flag: 'NL', tr: 'Hollanda', en: 'Netherlands', names: ['hollanda', 'netherlands', 'the netherlands', 'holland'] },
  { flag: 'BE', tr: 'Belçika', en: 'Belgium', names: ['belcika', 'belgium'] },
  { flag: 'ES', tr: 'İspanya', en: 'Spain', names: ['ispanya', 'spain'] },
  { flag: 'PT', tr: 'Portekiz', en: 'Portugal', names: ['portekiz', 'portugal'] },
  { flag: 'IT', tr: 'İtalya', en: 'Italy', names: ['italya', 'italy'] },
  { flag: 'GR', tr: 'Yunanistan', en: 'Greece', names: ['yunanistan', 'greece'] },
  { flag: 'BG', tr: 'Bulgaristan', en: 'Bulgaria', names: ['bulgaristan', 'bulgaria'] },
  { flag: 'RO', tr: 'Romanya', en: 'Romania', names: ['romanya', 'romania'] },
  { flag: 'PL', tr: 'Polonya', en: 'Poland', names: ['polonya', 'poland'] },
  { flag: 'HU', tr: 'Macaristan', en: 'Hungary', names: ['macaristan', 'hungary'] },
  { flag: 'CZ', tr: 'Çekya', en: 'Czechia', names: ['cekya', 'cek cumhuriyeti', 'czechia', 'czech republic'] },
  { flag: 'AT', tr: 'Avusturya', en: 'Austria', names: ['avusturya', 'austria'] },
  { flag: 'CH', tr: 'İsviçre', en: 'Switzerland', names: ['isvicre', 'switzerland'] },
  { flag: 'SE', tr: 'İsveç', en: 'Sweden', names: ['isvec', 'sweden'] },
  { flag: 'NO', tr: 'Norveç', en: 'Norway', names: ['norvec', 'norway'] },
  { flag: 'DK', tr: 'Danimarka', en: 'Denmark', names: ['danimarka', 'denmark'] },
  { flag: 'FI', tr: 'Finlandiya', en: 'Finland', names: ['finlandiya', 'finland'] },
  { flag: 'BA', tr: 'Bosna-Hersek', en: 'Bosnia and Herzegovina', names: ['bosna hersek', 'bosna', 'bosnia and herzegovina', 'bosnia'] },
  { flag: 'RS', tr: 'Sırbistan', en: 'Serbia', names: ['sirbistan', 'serbia'] },
  { flag: 'MK', tr: 'Kuzey Makedonya', en: 'North Macedonia', names: ['kuzey makedonya', 'makedonya', 'north macedonia', 'macedonia'] },
  { flag: 'AL', tr: 'Arnavutluk', en: 'Albania', names: ['arnavutluk', 'albania'] },
  { flag: 'XK', tr: 'Kosova', en: 'Kosovo', names: ['kosova', 'kosovo'] },
  { flag: 'PK', tr: 'Pakistan', en: 'Pakistan', names: ['pakistan'] },
  { flag: 'IN', tr: 'Hindistan', en: 'India', names: ['hindistan', 'india'] },
  { flag: 'BD', tr: 'Bangladeş', en: 'Bangladesh', names: ['banglades', 'bangladesh'] },
  { flag: 'PH', tr: 'Filipinler', en: 'Philippines', names: ['filipinler', 'philippines'] },
  { flag: 'ID', tr: 'Endonezya', en: 'Indonesia', names: ['endonezya', 'indonesia'] },
  { flag: 'MY', tr: 'Malezya', en: 'Malaysia', names: ['malezya', 'malaysia'] },
  { flag: 'SG', tr: 'Singapur', en: 'Singapore', names: ['singapur', 'singapore'] },
  { flag: 'CN', tr: 'Çin', en: 'China', names: ['cin', 'china'] },
  { flag: 'JP', tr: 'Japonya', en: 'Japan', names: ['japonya', 'japan'] },
  { flag: 'KR', tr: 'Güney Kore', en: 'South Korea', names: ['guney kore', 'kore', 'south korea', 'korea'] },
  { flag: 'BR', tr: 'Brezilya', en: 'Brazil', names: ['brezilya', 'brazil', 'brasil'] },
  { flag: 'AR', tr: 'Arjantin', en: 'Argentina', names: ['arjantin', 'argentina'] },
  { flag: 'MX', tr: 'Meksika', en: 'Mexico', names: ['meksika', 'mexico'] },
  { flag: 'CO', tr: 'Kolombiya', en: 'Colombia', names: ['kolombiya', 'colombia'] },
  { flag: 'CL', tr: 'Şili', en: 'Chile', names: ['sili', 'chile'] },
  { flag: 'PE', tr: 'Peru', en: 'Peru', names: ['peru'] },
  { flag: 'VE', tr: 'Venezuela', en: 'Venezuela', names: ['venezuela'] },
];

// "Türkiye", "TURKIYE", "türkiye.", "Turkey " → "turkiye": Turkish letters
// to plain ones (İ/I/ı all to i), lower case, no dots or extra spaces
export function foldCountryName(raw: string) {
  return raw
    .replace(/[İIı]/g, 'i')
    .toLowerCase()
    .replace(/ç/g, 'c')
    .replace(/ş/g, 's')
    .replace(/ğ/g, 'g')
    .replace(/ö/g, 'o')
    .replace(/ü/g, 'u')
    .replace(/[âà]/g, 'a')
    .replace(/[îí]/g, 'i')
    .replace(/[ûú]/g, 'u')
    .replace(/[.'’]/g, '')
    .replace(/[-_/,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const BY_NAME = new Map<string, Country>();
for (const c of COUNTRIES) for (const n of c.names) BY_NAME.set(n, c);

/** "GB" → 🇬🇧 (two regional indicator letters) */
function flagEmoji(code: string) {
  return String.fromCodePoint(...[...code.toUpperCase()].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}

/**
 * One key per country however the teacher wrote it ("Turkey" and "Türkiye"
 * are the same), for Keşfet's country filter; a country this list doesn't
 * know is kept as written. Null when there's no country.
 */
export function countryKey(raw: string | null | undefined): string | null {
  const text = (raw || '').trim();
  if (!text) return null;
  const known = BY_NAME.get(foldCountryName(text));
  return known ? known.tr : `?${foldCountryName(text)}`;
}

export type TeacherCountry = { name: string; flag: string | null };

/** The teacher's country for their profile, or null when they gave none. */
export function teacherCountry(raw: string | null | undefined, lang: Lang): TeacherCountry | null {
  const text = (raw || '').trim();
  if (!text) return null;
  const known = BY_NAME.get(foldCountryName(text));
  if (!known) return { name: text, flag: null };
  return { name: lang === 'en' ? known.en : known.tr, flag: flagEmoji(known.flag) };
}
