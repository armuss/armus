// The app's help pages show the website's texts: mobile/lib/helpContent.ts is
// generated from sss.html, kullanim-sartlari.html, gizlilik-politikasi.html,
// ogretmen-etik-kurallari.html and i18n.js by mobile/scripts/sync-help-content.js.
// This fails while the app's copy is out of date - run that script after
// changing one of those pages.
//
// Run: node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { build, OUT } = require("../mobile/scripts/sync-help-content.js");

test("the app's help texts match the website's pages", () => {
  const onDisk = fs.readFileSync(OUT, "utf8");
  assert.ok(onDisk === build(), "mobile/lib/helpContent.ts is out of date: run node mobile/scripts/sync-help-content.js");
});

test("every help text was found, in Turkish and English", () => {
  const src = fs.readFileSync(OUT, "utf8");
  const faq = JSON.parse(src.match(/HELP_FAQ: HelpFaqGroup\[\] = (\[[\s\S]*?\]);\n\nexport/)[1]);
  const docs = JSON.parse(src.match(/HelpDoc> = (\{[\s\S]*\});\n$/)[1]);
  // mobile/lib/help.ts reads the groups by these keys (the third is for everyone)
  assert.deepEqual(
    faq.map((g) => g.key),
    ["faq.studentsLabel", "faq.teachersLabel", "faq.generalLabel"],
    "students', teachers' and everyone's questions"
  );
  for (const g of faq) {
    assert.ok(g.items.length > 5);
    for (const item of g.items) assert.ok(item.q.tr && item.q.en && item.a.tr && item.a.en, item.key);
  }
  for (const [name, d] of Object.entries(docs)) {
    assert.ok(d.title && d.title.tr && d.title.en, name);
    assert.ok(d.sections.length >= 5, name);
    for (const s of d.sections) assert.ok(s.blocks.length > 0, `${name}: ${s.title.tr}`);
  }
});
