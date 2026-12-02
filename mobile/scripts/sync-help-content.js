#!/usr/bin/env node
/*
 * Copies the website's help texts into the app as lib/helpContent.ts, so
 * the app's help pages (app/help/) say exactly what the site says, in
 * Turkish and in English:
 *
 *   sss.html                      -> HELP_FAQ (the questions, by group)
 *   kullanim-sartlari.html        -> HELP_DOCS.terms
 *   gizlilik-politikasi.html      -> HELP_DOCS.privacy
 *   ogretmen-etik-kurallari.html  -> HELP_DOCS.ethics
 *
 * The Turkish is the page's own text; the English is i18n.js's entry for
 * the element's data-i18n key. Run it after changing one of those pages:
 *
 *   node scripts/sync-help-content.js
 *
 * tests/help-content-sync.test.js (the site's `npm test`) fails while the
 * app's copy is out of date.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.join(__dirname, '..', 'lib', 'helpContent.ts');

function english() {
  const noop = () => {};
  const el = () => ({ style: {}, classList: { add: noop, remove: noop, contains: () => false }, addEventListener: noop, appendChild: noop, setAttribute: noop, querySelector: () => null, querySelectorAll: () => [] });
  const ctx = {
    console,
    document: { readyState: 'loading', addEventListener: noop, createElement: el, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], body: el(), head: el() },
    addEventListener: noop,
    location: { pathname: '/' },
    navigator: { language: 'tr-TR' },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'i18n.js'), 'utf8') + '\n;globalThis.__EN = ARMUS_I18N_EN;', ctx);
  return ctx.__EN;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rarr: '→', larr: '←', middot: '·', ndash: '–', mdash: '—' };
function text(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}
const keyOf = (attrs) => (/\bdata-i18n="([^"]+)"/.exec(attrs || '') || [])[1] || null;
const classOf = (attrs) => (/\bclass="([^"]+)"/.exec(attrs || '') || [])[1] || '';

function mainOf(file) {
  const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const start = html.indexOf('<main');
  const end = html.indexOf('</main>');
  return (start >= 0 && end > start ? html.slice(start, end) : html).replace(/<script[\s\S]*?<\/script>/gi, '');
}

// the page's elements in order: [tag, attrs, inner]
function tokens(html) {
  const re = /<tr\b[^>]*>([\s\S]*?)<\/tr>|<(h1|h2|h3|p|li|summary)\b([^>]*)>([\s\S]*?)<\/\2>|<div\b([^>]*\bdata-i18n="[^"]+"[^>]*)>([\s\S]*?)<\/div>/gi;
  const out = [];
  let m;
  while ((m = re.exec(html))) {
    if (m[1] !== undefined) out.push(['tr', '', m[1]]);
    else if (m[2]) out.push([m[2].toLowerCase(), m[3], m[4]]);
    else out.push(['div', m[5], m[6]]);
  }
  return out;
}

function pair(EN, attrs, inner) {
  const tr = text(inner);
  const key = keyOf(attrs);
  const en = key && EN[key] != null ? text(EN[key]) : tr;
  return { tr, en };
}

function doc(EN, file) {
  const d = { title: null, updated: null, intro: [], sections: [], note: null };
  let section = null;
  for (const [tag, attrs, inner] of tokens(mainOf(file))) {
    const cls = classOf(attrs);
    if (tag === 'div' && cls.includes('eyebrow')) continue;
    if (tag === 'h1') d.title = pair(EN, attrs, inner);
    else if (tag === 'div' && cls.includes('updated')) d.updated = pair(EN, attrs, inner);
    else if (tag === 'div' && cls.includes('note')) d.note = pair(EN, attrs, inner);
    else if (tag === 'h2') d.sections.push((section = { title: pair(EN, attrs, inner), blocks: [] }));
    else if (tag === 'tr') {
      const cells = [];
      const cre = /<(th|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
      let c;
      while ((c = cre.exec(inner))) cells.push(pair(EN, c[2], c[3]));
      if (section && cells.length) section.blocks.push({ type: 'row', head: /<th\b/i.test(inner), cells });
    } else if (tag === 'h3' || tag === 'p' || tag === 'li') {
      const block = { type: tag, ...pair(EN, attrs, inner) };
      if (!block.tr) continue;
      if (section) section.blocks.push(block);
      else if (tag === 'p') d.intro.push(block);
    }
  }
  return d;
}

function faq(EN) {
  const groups = [];
  let group = null;
  const html = mainOf('sss.html');
  const re = /<div\b([^>]*class="section-title"[^>]*)>([\s\S]*?)<\/div>|<details\b[^>]*>\s*<summary\b([^>]*)>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (m[1] !== undefined) {
      groups.push((group = { key: keyOf(m[1]), title: pair(EN, m[1], m[2]), items: [] }));
    } else if (group) {
      const a = /<p\b([^>]*)>([\s\S]*?)<\/p>/i.exec(m[5]);
      group.items.push({ key: keyOf(m[3]), q: pair(EN, m[3], m[4]), a: a ? pair(EN, a[1], a[2]) : { tr: text(m[5]), en: text(m[5]) } });
    }
  }
  return groups;
}

function build() {
  const EN = english();
  const content = {
    faq: faq(EN),
    docs: {
      terms: doc(EN, 'kullanim-sartlari.html'),
      privacy: doc(EN, 'gizlilik-politikasi.html'),
      ethics: doc(EN, 'ogretmen-etik-kurallari.html'),
    },
  };
  return (
    "// GENERATED by scripts/sync-help-content.js from the website's sss.html,\n" +
    '// kullanim-sartlari.html, gizlilik-politikasi.html, ogretmen-etik-kurallari.html\n' +
    "// and i18n.js - edit those, then run the script again.\n" +
    '/* eslint-disable */\n' +
    "import type { HelpDoc, HelpFaqGroup } from './help';\n\n" +
    `export const HELP_FAQ: HelpFaqGroup[] = ${JSON.stringify(content.faq, null, 1)};\n\n` +
    `export const HELP_DOCS: Record<'terms' | 'privacy' | 'ethics', HelpDoc> = ${JSON.stringify(content.docs, null, 1)};\n`
  );
}

module.exports = { build, OUT };

if (require.main === module) {
  fs.writeFileSync(OUT, build());
  console.log('wrote', path.relative(process.cwd(), OUT));
}
