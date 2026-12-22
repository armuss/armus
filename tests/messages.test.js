// Regression tests for messages.js's armusMessageViolatesContactPolicy -
// this has to agree with the messages_block_contact_sharing DB trigger
// (armus_has_contact_info), which is the real, unbypassable enforcement.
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

// the same examples go through the database's armus_has_contact_info
// (migration_145.sql) when that rule changes
const CONTACT_BLOCKED = [
  "beni insta'dan ekle", "instadan yaz", "wpden yaz", "wp", "WhatsApp'ım var", "bana whatsapptan yaz", "telegrama geçelim",
  "skypetan görüşelim", "discorddan gel", "gmailden yaz", "ali at gmail dot com", "ali (at) ornek.com", "numaram 5", "NUMARAM var", "telefonumu vereyim",
  "0532 111 22 33", "+90-532-111-22-33", "05321112233", "0\u200b532 111 22 33", "０５３２１１１２２３３", "5 0 5 1 1 1 2 2 3 3 4",
];
const CONTACT_ALLOWED = [
  "14.00-15.00", "15.12.2026 saat 18.00", "15.12.2026-20.12.2026", "2026-12-15", "1000-1500 TL", "signal words", "the outlook is good",
  "sayfa numarası 12", "e-postamı kontrol ettim", "1990-2024 yılları arası", "I'll call you instantly", "installment plan works for me",
  "we took a limousine", "Yarın saat 5'te görüşelim, hazırlık yapar mısın?", "",
];
test("armusMessageViolatesContactPolicy - contact details and outside apps are refused", () => {
  CONTACT_BLOCKED.forEach(text => assert.equal(ctx.armusMessageViolatesContactPolicy(text), true, text));
});
test("armusMessageViolatesContactPolicy - ordinary messages with dates, prices and lesson words go through", () => {
  CONTACT_ALLOWED.forEach(text => assert.equal(ctx.armusMessageViolatesContactPolicy(text), false, text));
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
