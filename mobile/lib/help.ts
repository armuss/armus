import { supabase } from './supabase';

/**
 * The help pages (app/help/): the website's FAQ, Kullanım Şartları,
 * Gizlilik Politikası and Öğretmen Etik Kuralları in the app, and the
 * contact form. The texts themselves are generated from the site
 * (lib/helpContent.ts, scripts/sync-help-content.js); what's here is the
 * app's own part - how the questions are grouped, which app screen an
 * answer points to, the short summaries above each text, and sending a
 * message to support.
 */

export type Pair = { tr: string; en: string };
export type HelpFaqItem = { key: string | null; q: Pair; a: Pair };
export type HelpFaqGroup = { key: string | null; title: Pair; items: HelpFaqItem[] };
export type HelpBlock = { type: 'p' | 'li' | 'h3'; tr: string; en: string } | { type: 'row'; head: boolean; cells: Pair[] };
export type HelpDoc = {
  title: Pair | null;
  updated: Pair | null;
  intro: { type: 'p'; tr: string; en: string }[];
  sections: { title: Pair; blocks: HelpBlock[] }[];
  note: Pair | null;
};
export type DocId = 'terms' | 'privacy' | 'ethics';

// the help routes' names for the texts (app/help/[doc].tsx)
export const DOC_ROUTES: Record<string, DocId> = { 'kullanim-sartlari': 'terms', gizlilik: 'privacy', etik: 'ethics' };

export const pick = (p: Pair | null | undefined, lang: 'tr' | 'en') => (p ? (lang === 'en' ? p.en || p.tr : p.tr) : '');

// ---- the FAQ's topics -------------------------------------------------------

export type Topic = { key: string; label: string; icon: string };

// the questions for everyone (sss.html's third group) are under these two,
// for students and teachers alike
const GENERAL_TOPICS: Topic[] = [
  { key: 'mesaj', label: 'Mesajlar', icon: 'chatbubbles-outline' },
  { key: 'hesap', label: 'Hesap ve uygulama', icon: 'phone-portrait-outline' },
];
export const STUDENT_TOPICS: Topic[] = [
  { key: 'ders', label: 'Dersler', icon: 'book-outline' },
  { key: 'kesfet', label: 'Öğretmen ve seviye', icon: 'compass-outline' },
  { key: 'iptal', label: 'İptal ve saat', icon: 'time-outline' },
  { key: 'odeme', label: 'Ödeme ve paketler', icon: 'card-outline' },
  ...GENERAL_TOPICS,
];
export const TEACHER_TOPICS: Topic[] = [
  { key: 'basvuru', label: 'Başvuru ve profil', icon: 'person-add-outline' },
  { key: 'tdersler', label: 'Dersler ve program', icon: 'calendar-outline' },
  { key: 'kazanc', label: 'Kazanç ve komisyon', icon: 'wallet-outline' },
  { key: 'kurallar', label: 'Kurallar ve güvenlik', icon: 'shield-checkmark-outline' },
  ...GENERAL_TOPICS,
];

// each question by its i18n key (sss.html's data-i18n); a question the
// site adds later falls under its group's first topic until it's placed
const TOPIC_OF: Record<string, string> = {
  'faq.q1': 'ders', 'faq.q2': 'ders', 'faq.q3': 'ders', 'faq.q4': 'ders', 'faq.q5': 'ders', 'faq.q24': 'ders',
  'faq.q32': 'ders', 'faq.q33': 'ders',
  'faq.q27': 'kesfet', 'faq.q28': 'kesfet', 'faq.q29': 'kesfet',
  'faq.q6': 'iptal', 'faq.q17': 'iptal', 'faq.q19': 'iptal', 'faq.q20': 'iptal', 'faq.q21': 'iptal',
  'faq.q25': 'odeme', 'faq.q26': 'odeme', 'faq.q23': 'odeme', 'faq.q30': 'odeme', 'faq.q31': 'odeme',
  'faq.q7': 'basvuru', 'faq.q8': 'basvuru', 'faq.q9': 'basvuru', 'faq.q10': 'basvuru', 'faq.q45': 'basvuru',
  'faq.q12': 'tdersler', 'faq.q13': 'tdersler', 'faq.q18': 'tdersler', 'faq.q22': 'tdersler', 'faq.q44': 'tdersler',
  'faq.q11': 'kazanc', 'faq.q43': 'kazanc',
  'faq.q14': 'kurallar', 'faq.q15': 'kurallar', 'faq.q16': 'kurallar',
  'faq.q34': 'mesaj', 'faq.q35': 'mesaj', 'faq.q36': 'mesaj', 'faq.q37': 'mesaj',
  'faq.q38': 'hesap', 'faq.q39': 'hesap', 'faq.q40': 'hesap', 'faq.q41': 'hesap', 'faq.q42': 'hesap',
};

export const POPULAR = {
  student: ['faq.q17', 'faq.q21', 'faq.q26', 'faq.q3'],
  teacher: ['faq.q11', 'faq.q22', 'faq.q12', 'faq.q18'],
};

/** The app screen an answer talks about, opened from under it. */
export type HelpAction = { label: string; href: string };
const ACTIONS: Record<string, HelpAction> = {
  'faq.q4': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q5': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q17': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q19': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q20': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q21': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q25': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q26': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q23': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q11': { label: 'Kazançlarım', href: '/earnings' },
  'faq.q12': { label: 'Programım', href: '/(tabs)/availability' },
  'faq.q14': { label: 'Öğrencilerim', href: '/(tabs)/students' },
  'faq.q15': { label: 'Etik kuralları', href: '/help/etik' },
  'faq.q27': { label: 'Seviye testi', href: '/level-test' },
  'faq.q28': { label: 'Keşfet', href: '/(tabs)' },
  'faq.q29': { label: 'Favori öğretmenlerim', href: '/favorites' },
  'faq.q30': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q31': { label: 'Arkadaşını davet et', href: '/referral' },
  'faq.q32': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q33': { label: 'Derslerim', href: '/(tabs)/lessons' },
  'faq.q34': { label: 'Mesajlar', href: '/(tabs)/messages' },
  'faq.q35': { label: 'Mesajlar', href: '/(tabs)/messages' },
  'faq.q36': { label: 'Mesajlar', href: '/(tabs)/messages' },
  'faq.q37': { label: 'Mesajlar', href: '/(tabs)/messages' },
  'faq.q40': { label: 'Hesap ve güvenlik', href: '/settings/account' },
  'faq.q41': { label: 'Hesap ve güvenlik', href: '/settings/account' },
  'faq.q42': { label: 'Bize ulaş', href: '/help/contact' },
  'faq.q43': { label: 'Kazançlarım', href: '/earnings' },
};

/** who a question is for: sss.html's groups (the third is for everyone) */
export type FaqGroup = 'student' | 'teacher' | 'general';
export type FaqEntry = HelpFaqItem & { id: string; group: FaqGroup; topic: string; action: HelpAction | null };

const GROUP_OF: Record<string, FaqGroup> = { 'faq.studentsLabel': 'student', 'faq.teachersLabel': 'teacher', 'faq.generalLabel': 'general' };
const FALLBACK_TOPIC: Record<FaqGroup, string> = { student: STUDENT_TOPICS[0].key, teacher: TEACHER_TOPICS[0].key, general: GENERAL_TOPICS[1].key };

/** a question this person sees under their own topics */
export const isFor = (e: FaqEntry, role: 'student' | 'teacher') => e.group === role || e.group === 'general';

export function faqEntries(groups: HelpFaqGroup[]): FaqEntry[] {
  const out: FaqEntry[] = [];
  groups.forEach((g, gi) => {
    const group: FaqGroup = (g.key && GROUP_OF[g.key]) || (gi === 1 ? 'teacher' : gi === 2 ? 'general' : 'student');
    const fallback = FALLBACK_TOPIC[group];
    g.items.forEach((item, i) => {
      const id = item.key || `${group}-${i}`;
      out.push({ ...item, id, group, topic: (item.key && TOPIC_OF[item.key]) || fallback, action: (item.key && ACTIONS[item.key]) || null });
    });
  });
  return out;
}

// "İptal", "IPTAL", "iptal" and "Iptal" all find each other; ş/ç/ğ/ö/ü too
export function fold(s: string) {
  return s
    .replace(/[İI]/g, 'i')
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/ç/g, 'c')
    .replace(/ğ/g, 'g')
    .replace(/ö/g, 'o')
    .replace(/ş/g, 's')
    .replace(/ü/g, 'u');
}

/** Questions whose question or answer has every word of the search. */
export function searchFaq(entries: FaqEntry[], query: string, lang: 'tr' | 'en'): FaqEntry[] {
  const words = fold(query).split(/\s+/).filter((w) => w.length > 1);
  if (!words.length) return [];
  return entries.filter((e) => {
    const hay = fold(`${pick(e.q, lang)} ${pick(e.a, lang)}`);
    return words.every((w) => hay.includes(w));
  });
}

/** For the contact chat: up to two questions about what's being typed. */
export function suggestFaq(entries: FaqEntry[], text: string, lang: 'tr' | 'en'): FaqEntry[] {
  const words = fold(text)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4);
  if (!words.length) return [];
  const scored = entries
    .map((e) => {
      const q = fold(pick(e.q, lang));
      const a = fold(pick(e.a, lang));
      const score = words.reduce((n, w) => n + (q.includes(w) ? 3 : 0) + (a.includes(w) ? 1 : 0), 0);
      return { e, score };
    })
    .filter((x) => x.score >= 3)
    .sort((x, y) => y.score - x.score);
  return scored.slice(0, 2).map((x) => x.e);
}

// ---- the short summaries above each text ------------------------------------

export const SUMMARIES: Record<DocId, Pair[]> = {
  terms: [
    { tr: 'Dersler 50 dakika sürer, deneme dersi 25 ya da 50 dakika olabilir; dersten en az 12 saat önce iptal edersen ders hakkın geri gelir.', en: 'Lessons last 50 minutes, a trial can be 25 or 50; cancel at least 12 hours before and you get the lesson back.' },
    { tr: '25 dakikalık deneme dersi, öğretmenin ders ücretinin yarısıdır; her öğretmenle bir deneme dersi alınabilir.', en: "A 25-minute trial costs half the teacher's lesson price; you can take one trial with each teacher." },
    { tr: 'Ders hakları alındıktan sonra 6 ay geçerlidir.', en: 'Lesson credits are valid for 6 months after purchase.' },
    { tr: 'Platform dışında ödeme istemek, teklif etmek ya da yapmak hesabın kapatılmasına yol açar.', en: 'Asking for, offering or making payments outside the platform gets the account closed.' },
    { tr: 'ARMUS öğretmenle öğrenciyi buluşturan platformdur; dersin bizzat tarafı değildir.', en: "ARMUS brings teachers and students together; it isn't a party to the lesson itself." },
  ],
  privacy: [
    { tr: 'Hesabın, derslerin ve ödemelerin için gereken bilgileri toplarız; kart numaranın tamamı bize hiç ulaşmaz, ödemeyi iyzico işler.', en: 'We collect what your account, lessons and payments need; your full card number never reaches us, iyzico processes the payment.' },
    { tr: 'Ders odasında ne zaman girip ne kadar kaldığın kaydedilir; görüntü ve ses kaydedilmez.', en: 'The lesson room records when you join and how long you stay; no video or audio is recorded.' },
    { tr: 'Verilerini hizmet için gerekmedikçe kimseyle paylaşmayız; öğretmen profilleri herkese açıktır.', en: "We don't share your data unless the service needs it; teacher profiles are public." },
    { tr: 'KVKK kapsamındaki haklarını kullanmak için bize yazabilirsin.', en: 'You can write to us to use your rights under KVKK.' },
  ],
  ethics: [
    { tr: 'Kabul ettiğin her derse zamanında katıl; tekrarlanan gelmemeler profilinin gizlenmesine yol açar.', en: 'Join every lesson you accept on time; repeated no-shows get your profile hidden.' },
    { tr: 'Platform dışında ödeme ya da iletişim bilgisi paylaşmak yasak; ödeme teklifi hesabının kapatılmasına yol açar.', en: 'Sharing payment or contact details off the platform is forbidden; a payment offer gets your account closed.' },
    { tr: 'Profilindeki ücret gerçek ücretindir; her öğretmenin tek hesabı ve tek profili olur.', en: 'The price on your profile is your real price; every teacher has one account and one profile.' },
    { tr: 'Taciz ve ayrımcılığa sıfır tolerans; ihlaller uyarıdan hesabın kapatılmasına kadar gider.', en: 'Zero tolerance for harassment and discrimination; violations range from a warning to closing the account.' },
  ],
};

// ---- contacting support ------------------------------------------------------

export const SUPPORT_EMAIL = 'armus.support@gmail.com';
export const SUPPORT_HOURS = 'Hafta içi 09:00 – 18:00';

export const CONTACT_TOPICS: { key: string; label: string; teacherOnly?: boolean }[] = [
  { key: 'ders', label: 'Ders' },
  { key: 'odeme', label: 'Ödeme ve iade' },
  { key: 'hesap', label: 'Hesap' },
  { key: 'teknik', label: 'Teknik sorun' },
  { key: 'ogretmen', label: 'Öğretmenlik', teacherOnly: true },
  { key: 'diger', label: 'Diğer' },
];

/**
 * The website's contact form (iletisim.html -> send-contact-email): it's
 * kept in contact_messages and emailed to support, who answer by email.
 * The topic and "from the app" go at the top of the message. `reason` is
 * the server's own words when it refused (too many messages, ...).
 */
export async function sendSupportMessage(
  name: string,
  email: string,
  topic: string,
  message: string
): Promise<{ ok: true } | { ok: false; reason: string | null }> {
  const body = { name, email, message: `Konu: ${topic}\n\n${message.trim()}\n\n(ARMUS uygulamasından gönderildi)` };
  try {
    const { data, error } = await supabase.functions.invoke('send-contact-email', { body });
    if (!error && data && (data as any).ok) return { ok: true };
    let reason: string | null = null;
    try {
      const ctx = (error as any)?.context;
      if (ctx && typeof ctx.json === 'function') reason = (await ctx.json())?.error ?? null;
    } catch {}
    return { ok: false, reason: reason || (data as any)?.error || null };
  } catch {
    return { ok: false, reason: null };
  }
}
