import AsyncStorage from '@react-native-async-storage/async-storage';

import { supabase } from './supabase';

/**
 * The free level test, as on the website (level-test.js, seviye-testi.html):
 * the same pools (lib/levelTestBank.ts, copied from level-test-bank/), the
 * same draw and the same scoring - only the screens are the app's own
 * (app/level-test.tsx).
 *
 * A test is 20 questions from easy to hard: 3 A1, 3 A2, 4 B1, 4 B2, 3 C1,
 * 3 C2, drawn at random for every sitting. Within a level the skills are
 * mixed, and questions this phone has already asked go to the back of the
 * queue. A skip or a timeout counts as wrong. A level is reached when at
 * least 60% of its own questions are right AND at least 60% of all the
 * questions up to it; the result is the highest level reached (A1 if none).
 */

export const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'] as const;
export type Level = (typeof LEVELS)[number];
export const GOALS = ['yds', 'ielts', 'work', 'speaking', 'travel', 'school'] as const;
export type Goal = (typeof GOALS)[number];
export type Skill = 'grammar' | 'vocabulary' | 'reading';
const SKILLS: Skill[] = ['grammar', 'vocabulary', 'reading'];

export const QUESTION_SECONDS = 60;
const PASS = 0.6;
const PLAN: Record<Level, number> = { A1: 3, A2: 3, B1: 4, B2: 4, C1: 3, C2: 3 };
export const QUESTION_COUNT = Object.values(PLAN).reduce((a, b) => a + b, 0);

// how the pools are written (lib/levelTestBank.ts)
type Row = string[];
export type LevelTestPools = Record<Goal, Partial<Record<Level, Partial<Record<Skill, Row[]>>>>>;

export type Question = {
  id: string;
  level: Level;
  skill: Skill;
  passage?: string;
  prompt: string;
  options: string[];
  correct: string;
};

let pools: Record<Goal, Omit<Question, 'correct'>[]> | null = null;

// built on first use: the bank is ~600 questions
function questionsOf(goal: Goal) {
  if (!pools) {
    const { LEVEL_TEST_BANK } = require('./levelTestBank') as { LEVEL_TEST_BANK: LevelTestPools };
    pools = {} as Record<Goal, Omit<Question, 'correct'>[]>;
    for (const g of GOALS) {
      const list: Omit<Question, 'correct'>[] = [];
      for (const level of LEVELS) {
        const skills = LEVEL_TEST_BANK[g][level] || {};
        for (const skill of SKILLS) {
          (skills[skill] || []).forEach((row, i) => {
            // a steady id (goal-level-skill letter-number), the website's too
            const id = `${g}-${level.toLowerCase()}-${skill[0]}${i + 1}`;
            if (skill === 'reading') {
              const [passage, prompt, ...options] = row;
              list.push({ id, level, skill, passage, prompt, options });
            } else {
              const [prompt, ...options] = row;
              list.push({ id, level, skill, prompt, options });
            }
          });
        }
      }
      pools[g] = list;
    }
  }
  return pools[goal];
}

function bank(goal: Goal | null) {
  if (goal) return questionsOf(goal);
  return GOALS.flatMap((g) => questionsOf(g));
}

function shuffle<T>(items: T[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The 20 questions for one sitting, easiest level first (level-test.js armusDrawLevelTest). */
export function drawLevelTest(goal: Goal | null, seen: string[]): Question[] {
  const all = bank(goal);
  const seenIds = new Set(seen);
  const drawn: Question[] = [];
  for (const level of LEVELS) {
    const want = PLAN[level];
    const fresh: Partial<Record<Skill, Omit<Question, 'correct'>[]>> = {};
    const old: Partial<Record<Skill, Omit<Question, 'correct'>[]>> = {};
    shuffle(all.filter((q) => q.level === level)).forEach((q) => {
      const into = seenIds.has(q.id) ? old : fresh;
      (into[q.skill] = into[q.skill] || []).push(q);
    });
    const skills = shuffle(SKILLS.filter((s) => fresh[s] || old[s]));
    const picked: Omit<Question, 'correct'>[] = [];
    // one of each skill first, then the rest round-robin, new before seen
    skills.forEach((s) => {
      const q = (fresh[s] || []).shift() || (old[s] || []).shift();
      if (q && picked.length < want) picked.push(q);
    });
    for (const lists of [fresh, old]) {
      while (picked.length < want && skills.some((s) => (lists[s] || []).length)) {
        skills.forEach((s) => {
          if (picked.length < want && (lists[s] || []).length) picked.push(lists[s]!.shift()!);
        });
      }
    }
    shuffle(picked).forEach((q) => drawn.push({ ...q, correct: q.options[0], options: shuffle(q.options) }));
  }
  return drawn;
}

export type LevelTestResult = {
  level: Level;
  next: Level | null;
  correct: number;
  skipped: number;
  skills: Record<Skill, number>;
};

/** answers[i]: the option picked for questions[i], or null (skipped / timed out). */
export function scoreLevelTest(questions: Question[], answers: (string | null)[]): LevelTestResult {
  const perLevel: Partial<Record<Level, { asked: number; right: number }>> = {};
  const perSkill: Partial<Record<Skill, { asked: number; right: number }>> = {};
  let correct = 0;
  let skipped = 0;
  questions.forEach((q, i) => {
    const answer = answers[i];
    const right = answer != null && answer === q.correct;
    if (answer == null) skipped++;
    if (right) correct++;
    const l = (perLevel[q.level] = perLevel[q.level] || { asked: 0, right: 0 });
    l.asked++;
    if (right) l.right++;
    const s = (perSkill[q.skill] = perSkill[q.skill] || { asked: 0, right: 0 });
    s.asked++;
    if (right) s.right++;
  });
  let index = 0;
  let rightSoFar = 0;
  let askedSoFar = 0;
  LEVELS.forEach((level, i) => {
    const l = perLevel[level];
    if (!l) return;
    rightSoFar += l.right;
    askedSoFar += l.asked;
    if (l.right / l.asked >= PASS && rightSoFar / askedSoFar >= PASS) index = i;
  });
  const pct = (skill: Skill) => {
    const s = perSkill[skill];
    return s ? Math.round((s.right / s.asked) * 100) : 0;
  };
  return {
    level: LEVELS[index],
    next: LEVELS[index + 1] ?? null,
    correct,
    skipped,
    skills: { grammar: pct('grammar'), vocabulary: pct('vocabulary'), reading: pct('reading') },
  };
}

/** The skill to work on first: the lowest score, grammar first on a tie. */
export function weakestSkill(skills: Record<Skill, number>): Skill {
  return SKILLS.reduce((weakest, skill) => (skills[skill] < skills[weakest] ? skill : weakest), 'grammar' as Skill);
}

/** Keşfet's level filter for a result: A1-A2 Başlangıç, B1-B2 Orta, C1-C2 İleri. */
export function levelBand(level: Level): 'Başlangıç' | 'Orta' | 'İleri' {
  return level.startsWith('A') ? 'Başlangıç' : level.startsWith('B') ? 'Orta' : 'İleri';
}

// ---- the questions this phone has asked (drawn last next time) ----------

const SEEN_KEY = 'armusLevelTestSeen';
const SEEN_MAX = 600;

export async function getSeenQuestions(): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(SEEN_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function rememberQuestions(ids: string[]) {
  const seen = await getSeenQuestions();
  const next = [...seen.filter((id) => !ids.includes(id)), ...ids].slice(-SEEN_MAX);
  await AsyncStorage.setItem(SEEN_KEY, JSON.stringify(next)).catch(() => {});
}

/**
 * The result in the student's account (migration_114.sql submit_level_test,
 * the website's call). False when it couldn't be saved; the result is on
 * screen either way.
 */
export async function saveLevelTestResult(result: LevelTestResult, goal: Goal | null, seconds: number): Promise<boolean> {
  try {
    const { error } = await supabase.rpc('submit_level_test', {
      p_level: result.level,
      p_goal: goal || '',
      p_grammar: result.skills.grammar,
      p_vocabulary: result.skills.vocabulary,
      p_reading: result.skills.reading,
      p_correct: result.correct,
      p_skipped: result.skipped,
      p_duration_seconds: Math.min(7200, Math.max(0, Math.round(seconds))),
    });
    return !error;
  } catch {
    return false;
  }
}
