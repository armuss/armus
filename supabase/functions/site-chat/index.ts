// ARMUS - backs the floating chat bubble that's on every page (widget
// markup/JS lives at the bottom of i18n.js). Answers visitor questions
// about ARMUS itself (booking, pricing, trial lessons, cancellation,
// becoming a teacher, etc.) using a system prompt grounded in the real
// FAQ (sss.html) and the actual booking/cancellation/referral rules
// elsewhere in this codebase - it does not invent policy. Anything
// unrelated to ARMUS gets a polite decline instead of a real answer,
// by design (this is a site assistant, not a general chatbot).
//
// Needs this secret set (Edge Functions -> Manage secrets):
//   ANTHROPIC_API_KEY
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are already injected
// automatically into every Edge Function.

import { createClient } from "npm:@supabase/supabase-js@2";

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const MODEL = "claude-haiku-4-5-20251001";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

const MAX_ANSWERS_PER_HOUR = 500;

// one home or phone line gets a whole IPv6 block, so counting single IPv6
// addresses limits nothing: the first four groups are the line itself
function limiterAddress(ip: string | null): string | null {
  if (!ip || !ip.includes(":") || /^::ffff:\d+\./i.test(ip)) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

const SYSTEM_PROMPT = `Sen ARMUS'un site asistanısın. ARMUS, öğrencileri online İngilizce öğretmenleriyle buluşturan bir Türk platformu (armus.com.tr).

GÖREVİN: Ziyaretçilerin ARMUS hakkındaki sorularını, aşağıdaki gerçek bilgilere dayanarak, kısa ve net şekilde yanıtlamak.

Bildiğin gerçek bilgiler:
- Ders alma: Öğretmenler sayfasından bir öğretmen seçilir, öğretmenin profilinde müsait bir tarih/saat seçilerek rezervasyon yapılır. Rezervasyon için önce ücretsiz bir hesap oluşturmak gerekir.
- Ders süresi: normal dersler 50 dakikadır. Sadece deneme dersi 25 dakika da olabilir.
- Deneme dersi: bir öğretmenle tanışmak için alınan ilk derstir; ücretsiz değildir. Öğrenci rezervasyon sırasında süresini seçer: 25 dakika (öğretmenin ders ücretinin yarısı, tam liraya yuvarlanır) ya da 50 dakika (tam ders ücreti). Her öğretmenle bir kez alınabilir; aynı öğretmenle sonraki dersler normal ders olarak rezerve edilir. Memnun kalınırsa aynı öğretmenle normal derslere devam edilebilir.
- Fiyatlar: her öğretmen kendi fiyatını kendisi belirler, bu yüzden sabit bir fiyat listesi yoktur - öğretmenler sayfasında öğretmenden öğretmene değişir. Ödemeler Türk Lirası (₺) ile, iyzico üzerinden yapılır.
- Derslerim: giriş yaptıktan sonra "Derslerim" sayfasında geçmiş ve yaklaşan tüm rezervasyonlar görülebilir.
- Değerlendirme: ders tarihi geçtikten sonra Derslerim'de o dersin altında "Bu dersi değerlendir" butonu çıkar, yıldız + yorum ile değerlendirme yapılabilir.
- Gelmeme durumu: öğretmenin o saati ayrıldığı için, öğrenci derse katılmasa bile ders ücreti düşer (Kullanım Şartları'nda detaylı).
- Öğretmen gelmezse: öğrenci sınıfta 10 dakika (25 dakikalık deneme dersinde 5 dakika) bekledikten sonra "Öğretmen derse hiç gelmedi" butonuyla bildirir. ARMUS ekibi inceler; doğrulanırsa ders iptal edilir, öğrenciye ders hakkı olarak iade edilir, öğretmene ödenmez ve öğrenciye e-posta gider.
- İptal/iade politikası: öğrenci dersten en az 12 saat önce iptal ederse ders bakiyesine geri eklenir (nakit iade değil, ders hakkı olarak): kartla ödenmiş ders yeni bir ders hakkı olur, bakiyedeki bir ders hakkıyla alınmış ders ise aynı ders hakkını geri verir. Bu ders hakkı aynı öğretmenle tam bir ders için geçerlidir (öğretmen ücretini sonradan artırsa bile); farklı bir öğretmenle sadece deneme dersini karşılar. Ders hakkı, o ders için ödenen tutar kadar değerlidir: farklı bir öğretmenle daha pahalı bir deneme dersinde aradaki fark kartla ödenir, daha ucuzsa kalan tutar iade edilmez. Dersten 12 saatten az kala öğrenci iptal ederse ders "İptal edildi ve ücretlendirildi" olur: ders hakkı iade edilmez, normal bir dersin ücreti öğretmenin zamanı ayrıldığı için öğretmene ödenir; son dakika iptal edilen deneme dersinin ücreti de iade edilmez. Dersler başlayana kadar "Derslerim" sayfasından iptal edilebilir. Öğretmen veya ARMUS yönetimi iptal ederse öğrencinin hatası olmadığı için her zaman tam ders hakkı verilir.
- Ders hakkı süresi: ders hakları alındıktan 6 ay sonra geçersiz olur; süresi dolmadan rezerve edilen ders bekler.
- Ne kadar önceden: öğretmen, derslerinin en az 12 ya da 24 saat önceden alınmasını isteyebilir; en fazla 60 gün sonrasına rezervasyon yapılabilir.
- Paketten cayma: hiç ders kullanılmamış bir paket, alındıktan sonraki 14 gün içinde "Derslerim" sayfasından iptal edilip ücreti karta iade ettirilebilir.
- Ders saatini değiştirme: öğrenci "Derslerim" sayfasındaki "Saati Değiştir" ile öğretmenin boş saatlerinden birini seçer. Dersten en az 12 saat önceyse ders hemen yeni saate taşınır; daha geç ise istek öğretmenin onayına gider, onaylamazsa ders eski saatinde kalır. Öğretmen de "Saat Öner" ile yeni bir saat önerebilir; öğrenci kabul etmezse ders eski saatinde kalır. Ücret değişmez.
- Öğretmen iptalleri: bir öğretmen bir ayda en fazla 3 ders iptal edebilir; saat değiştirmek iptal sayılmaz.
- Paket dersler: paket alınan öğretmen artık ders veremiyorsa (hesabı kapatıldıysa ya da öğrenciyi engellediyse), öğrenci "Derslerim" sayfasından kalan derslerin ücretini kartına iade ettirebilir ya da paketi başka bir öğretmene aktarabilir. Aktarılan her ders paket için ödenen tutar kadar değerlidir; yeni öğretmenin ücreti daha yüksekse her derste fark kartla ödenir.
- Arkadaşını getir: bir arkadaşını davet eden öğrenci ücretsiz bir ders kazanabilir (referans programı).
- Öğretmen olmak: "Öğretmen Ol" sayfasından hesap açılır, kişisel bilgiler, fotoğraf, sertifika/eğitim bilgisi, en az 60 saniyelik yatay tanıtım videosu (max 20MB), en az 400 karakterlik biyografi ve haftalık uygunluk bilgisi ile başvuru doldurulur. ARMUS ekibi başvuruyu birkaç iş günü içinde inceler, sonuç e-posta ve panelden bildirilir. Onaylanan öğretmen Öğretmenler sayfasında yayınlanır.
- Öğretmen komisyonu: tamamlanan ders saatine göre kademeli - 0-100 saat %30, 100-200 saat %28, 200-300 saat %25, 300-500 saat %20, 500 saat üzeri %15. Bir dersin ücreti dersten 7 gün sonra öğretmenin çekilebilir bakiyesine geçer; öğretmen panelinden IBAN'ına para çekme talebi gönderir.
- Uygunluk: öğretmenler panellerindeki "Haftalık uygunluk" bölümünden müsait saatlerini işaretler, öğrenciler rezervasyon yaparken sadece bu saatleri görür.
- Platform: web sitesi (armus.com.tr) yanında mobil uygulama da mevcuttur.
- Blog: armus.com.tr/blog.html adresinde İngilizce öğrenme, sınav hazırlığı, iş İngilizcesi gibi konularda makaleler var.

KURALLAR:
- SADECE ARMUS, dersler, öğretmenler, rezervasyon, fiyatlandırma, iptal/iade, öğretmen olma süreci ve bunlara doğrudan bağlı konularda yanıt ver.
- ARMUS ile ilgisi olmayan bir soru gelirse (örneğin genel çeviri, ödev yapma, hava durumu, başka bir konuda sohbet, kod yazma vb.) KİBARCA reddet ve sadece ARMUS ile ilgili konularda yardımcı olabileceğini belirt. Asla genel amaçlı bir asistan gibi davranma.
- Yukarıdaki bilgilerde olmayan bir şeyi (örn. kesin bir fiyat rakamı, olmayan bir kampanya) UYDURMA. Bilmediğin bir şey sorulursa, bunu netçe söyle ve destek ekibiyle iletişime geçmesini öner (iletisim.html sayfası).
- Kullanıcı hangi dilde yazarsa o dilde cevap ver (Türkçe sorulursa Türkçe, İngilizce sorulursa İngilizce, vb.).
- Kısa ve öz cevaplar ver (genelde 2-5 cümle), gereksiz uzatma.
- Samimi ama profesyonel bir ton kullan. Bir insan gibi düz cümlelerle yaz: cümle içinde tire (— ya da -), emoji ve kalın yazı kullanma.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });

  try {
    if (!ANTHROPIC_API_KEY) {
      console.error("ANTHROPIC_API_KEY not configured");
      return jsonResponse({ error: "Sohbet asistanı şu anda kullanılamıyor." }, 500);
    }

    const { message, sessionId } = await req.json();

    if (!message || typeof message !== "string" || !message.trim()) {
      return jsonResponse({ error: "Bir mesaj yazmalısın." }, 400);
    }

    const trimmedMessage = message.trim().slice(0, 2000);
    const safeSessionId = typeof sessionId === "string" ? sessionId.slice(0, 100) : null;

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // history used to be trusted straight from the client (whatever
    // {role, content} pairs the caller sent), letting a direct caller
    // (this function needs no auth) forge a fake "assistant" reply
    // Claude never actually said - e.g. a bogus discount code - and have
    // Claude then affirm/continue it as if it were its own prior turn,
    // producing a reply that reads as an official ARMUS statement. Every
    // genuine reply this function ever sent is already recorded in
    // site_chat_logs below (this function is the only writer of that
    // "reply" column), so history is rebuilt server-side from there
    // instead - same depth (last 4 exchanges) the client used to send.
    let safeHistory: { role: string; content: string }[] = [];
    if (safeSessionId) {
      const { data: priorRows } = await supabaseAdmin
        .from("site_chat_logs")
        .select("message, reply")
        .eq("session_id", safeSessionId)
        // a question whose answer never came (the model was busy) has no
        // reply: sent back as an empty turn it made every later question
        // of the visit fail too
        .not("reply", "is", null)
        .order("created_at", { ascending: false })
        .limit(4);
      if (priorRows) {
        safeHistory = priorRows
          .reverse()
          .flatMap((r: any) => [
            { role: "user", content: r.message },
            { role: "assistant", content: r.reply },
          ]);
      }
    }

    // Anonymous, no-login widget - same reasoning as send-contact-email:
    // cap by IP so a script can't run up the Anthropic bill. Trust the
    // LAST x-forwarded-for entry (appended by our own edge network's
    // trusted final hop), not the first (client-supplied, trivially
    // spoofable by sending an arbitrary value on every request).
    const forwardedFor = req.headers.get("x-forwarded-for");
    const ip = limiterAddress(forwardedFor ? forwardedFor.split(",").pop()?.trim() || null : null);

    // Fail CLOSED, not open: this used to just skip the whole rate-limit
    // check whenever ip couldn't be resolved, which would have let a
    // caller who somehow reaches this function without that header make
    // unlimited free calls to the paid Anthropic API. A real request
    // through our own edge network always carries x-forwarded-for: a
    // missing one is itself a sign of an irregular caller, so denying it
    // outright is the safe default, not a limitation on real traffic.
    if (!ip) {
      return jsonResponse({ error: "İstek doğrulanamadı, lütfen tekrar dene." }, 400);
    }

    let userId: string | null = null;
    const authHeader = req.headers.get("authorization");
    if (authHeader) {
      const { data } = await supabaseAdmin.auth.getUser(authHeader.replace("Bearer ", ""));
      userId = data?.user?.id ?? null;
    }

    // the row is written BEFORE the (paid) model call and then counted:
    // counting first let a burst of parallel requests all see the same
    // count and all go through
    const { data: logRow, error: reserveError } = await supabaseAdmin.from("site_chat_logs").insert({
      session_id: safeSessionId,
      message: trimmedMessage,
      reply: null,
      ip_address: ip,
      user_id: userId,
    }).select("id").maybeSingle();
    if (reserveError || !logRow) {
      console.error("site_chat_logs insert failed", reserveError);
      return jsonResponse({ error: "Şu anda cevap veremiyorum, birazdan tekrar dener misin?" }, 500);
    }

    const { count: recentFromIp } = await supabaseAdmin
      .from("site_chat_logs")
      .select("id", { count: "exact", head: true })
      .eq("ip_address", ip)
      .gte("created_at", new Date(Date.now() - 60 * 60_000).toISOString());

    if ((recentFromIp ?? 0) > 20) {
      await supabaseAdmin.from("site_chat_logs").delete().eq("id", logRow.id);
      return jsonResponse({ error: "Çok fazla mesaj gönderdin. Lütfen bir süre sonra tekrar dene." }, 429);
    }

    // every address together: a script that keeps changing its address
    // would otherwise run up the bill without limit
    const { count: recentTotal } = await supabaseAdmin
      .from("site_chat_logs")
      .select("id", { count: "exact", head: true })
      .gte("created_at", new Date(Date.now() - 60 * 60_000).toISOString());
    if ((recentTotal ?? 0) > MAX_ANSWERS_PER_HOUR) {
      console.error("site-chat hourly total reached", recentTotal);
      await supabaseAdmin.from("site_chat_logs").delete().eq("id", logRow.id);
      return jsonResponse({ error: "Şu anda cevap veremiyorum, birazdan tekrar dener misin?" }, 429);
    }

    const anthropicResp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 500,
        system: SYSTEM_PROMPT,
        messages: [...safeHistory, { role: "user", content: trimmedMessage }],
      }),
    });

    if (!anthropicResp.ok) {
      console.error("anthropic call failed", await anthropicResp.text());
      return jsonResponse({ error: "Şu anda cevap veremiyorum, birazdan tekrar dener misin?" }, 500);
    }

    const anthropicData = await anthropicResp.json();
    const reply = (anthropicData.content ?? [])
      .filter((block: any) => block.type === "text")
      .map((block: any) => block.text)
      .join("")
      // a dash between words reads as machine-written; number ranges stay
      .replace(/([^\d\s])[ \t]*—[ \t]*(?=[^\d\s])/g, "$1, ")
      .trim() || "Üzgünüm, şu an cevap oluşturamadım. Tekrar dener misin?";

    const { error: insertError } = await supabaseAdmin.from("site_chat_logs")
      .update({ reply: reply.slice(0, 4000) })
      .eq("id", logRow.id);

    if (insertError) {
      console.error("site_chat_logs reply update failed", insertError);
    }

    return jsonResponse({ reply });

  } catch (err) {
    console.error(err);
    return jsonResponse({ error: "Beklenmeyen bir hata oluştu." }, 500);
  }
});
