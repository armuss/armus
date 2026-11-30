// Regression tests for messages.js's armusMessageViolatesContactPolicy -
// this has to agree with the messages_block_contact_sharing DB trigger
// (enforce_no_contact_sharing in schema.sql), which is the real,
// unbypassable enforcement. These guard the two ways it previously
// drifted from the trigger: blocking ordinary words that only happen to
// contain a flagged substring (over-blocking, the trigger would have
// allowed them), and missing Turkish phone-sharing inflections the
// trigger's unanchored stems do catch (under-blocking).
//
// Run: node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScripts } = require("./helpers/load-scripts");

const ctx = loadScripts(["messages.js"]);

test("armusMessageViolatesContactPolicy - flags an email address", () => {
  assert.equal(ctx.armusMessageViolatesContactPolicy("mail me at test@example.com please"), true);
});

test("armusMessageViolatesContactPolicy - flags a run of digits as a phone number", () => {
  assert.equal(ctx.armusMessageViolatesContactPolicy("beni ara 0532 111 22 33"), true);
});

test("armusMessageViolatesContactPolicy - flags whatsapp/instagram/telegram by name", () => {
  assert.equal(ctx.armusMessageViolatesContactPolicy("bana whatsapptan yaz"), true);
  assert.equal(ctx.armusMessageViolatesContactPolicy("instagramdan takip et"), true);
  assert.equal(ctx.armusMessageViolatesContactPolicy("telegramda da varım"), true);
});

test("armusMessageViolatesContactPolicy - flags insta/imo only as whole words, matching the DB trigger", () => {
  assert.equal(ctx.armusMessageViolatesContactPolicy("beni insta'dan ekle"), true);
  assert.equal(ctx.armusMessageViolatesContactPolicy("imo'dan yazarım"), true);
});

test("armusMessageViolatesContactPolicy - does not flag ordinary words that merely contain insta/imo as a substring", () => {
  assert.equal(ctx.armusMessageViolatesContactPolicy("I'll call you instantly"), false);
  assert.equal(ctx.armusMessageViolatesContactPolicy("installment plan works for me"), false);
  assert.equal(ctx.armusMessageViolatesContactPolicy("we took a limousine"), false);
});

test("armusMessageViolatesContactPolicy - catches Turkish phone-sharing inflections beyond the exact base word", () => {
  assert.equal(ctx.armusMessageViolatesContactPolicy("numarayla yazabilirsin"), true);
  assert.equal(ctx.armusMessageViolatesContactPolicy("numarasıyla arayabilirsin"), true);
});

test("armusMessageViolatesContactPolicy - an ordinary lesson-related message is never flagged", () => {
  assert.equal(ctx.armusMessageViolatesContactPolicy("Yarın saat 5'te görüşelim, hazırlık yapar mısın?"), false);
});

// PDFs in chats (migration_138.sql): the name rides in the file's path
test("armusAttachmentTypeForFile - a PDF is a 'file', other documents are refused", () => {
  assert.equal(ctx.armusAttachmentTypeForFile({ type: "application/pdf" }), "file");
  assert.equal(ctx.armusAttachmentTypeForFile({ type: "application/msword" }), null);
  assert.equal(ctx.armusAttachmentTypeForFile({ type: "image/svg+xml" }), null);
});

test("armusSafeFileName - Turkish letters become plain ones, anything else a dash", () => {
  assert.equal(ctx.armusSafeFileName("Ödev Ünite 5 (çalışma).pdf"), "Odev-Unite-5-calisma");
  assert.equal(ctx.armusSafeFileName("../../etc/passwd.pdf"), "etc-passwd");
  assert.equal(ctx.armusSafeFileName(".pdf"), "Belge");
  assert.equal(ctx.armusSafeFileName("a".repeat(90) + ".pdf").length, 60);
});

test("armusChatFileName - reads the name back from the URL, with a fallback", () => {
  const base = "https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/chat-attachments/c1/";
  assert.equal(ctx.armusChatFileName(base + "u1-1700000000000--Odev-Unite-5.pdf"), "Odev-Unite-5.pdf");
  assert.equal(ctx.armusChatFileName(base + "u1-1700000000000.pdf"), "Belge.pdf");
});
