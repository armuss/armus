/**
 * The languages a teacher speaks, as their profile stores them: the
 * application form saves "Türkçe (Ana dil), İngilizce (C1)" (the level
 * "Ana dil" is written as is, in Turkish, whatever the form's language),
 * and the demo teachers have "English / Türkçe" with no levels.
 */

export type TeacherLanguage = { name: string; level: string | null; native: boolean };

// "Türkçe (Ana dil), İngilizce (C1)" → [{ Türkçe, Ana dil, native }, { İngilizce, C1 }]
export function parseLanguages(raw: string | null | undefined): TeacherLanguage[] {
  return String(raw || '')
    .split(/\s*[\/,]\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const m = part.match(/^(.*?)\s*\((.*)\)\s*$/);
      const level = m ? m[2].trim() : null;
      return { name: (m ? m[1] : part).trim(), level, native: !!level && /^(ana dil|native)$/i.test(level) };
    });
}

// "İngilizce", "INGILIZCE", "English" → the same plain word
const plain = (x: string) => x.replace(/[İI]/g, 'i').toLowerCase().replace(/ı/g, 'i').trim();

/** Whether the teacher gave English as their mother tongue ("Ana dil"). */
export function speaksEnglishNatively(raw: string | null | undefined): boolean {
  return parseLanguages(raw).some((l) => l.native && (plain(l.name) === 'ingilizce' || plain(l.name) === 'english'));
}
