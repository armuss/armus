# Audit tracker (status: FIXED / CONFIG = needs a dashboard setting / KEEP = not a bug or accepted, with reason / TODO)
EDGE-1 login lockout by email only - FIXED m142_login + login-with-throttle
EDGE-2 GoTrue direct bypass - CONFIG (CAPTCHA, auth rate limits)
EDGE-3 site-chat/contact race on rate limit - TODO
EDGE-4 push endpoint any URL - TODO
EDGE-5 delete-account storage cleanup via .schema(storage) - TODO
EDGE-6 delete-account teacher with own student bookings - TODO
EDGE-7 calendar-feed 1000 rows / duration / \r - TODO
EDGE-8 verification code Math.random - TODO
EDGE-9 DST conversion in 9 copies + policy-notices - FIXED (+test)
EDGE-10 lesson reminder resend both - TODO
EDGE-11 status page degraded by anon error rows - TODO
EDGE-12 reschedule overlap assumes 50 - TODO
RPC-1 attendance flag stays on in transaction (graphql) - FIXED m142_rpc1 (+CONFIG disable pg_graphql)
RPC-2 referral reward chain - FIXED m142_referral
RPC-3 login throttle RPCs callable by anyone - FIXED m142_login
RPC-4 relationship helpers trust args - TODO
RPC-5 overlap check race - TODO
RPC-6 level test / client_errors limits - TODO
RPC-7 first-lesson feedback diffing - TODO
APP-1 chat loads oldest 1000 messages (app + site) - TODO
APP-2 help/[doc] crash on constructor - TODO
APP-3 class WebView camera/mic to any site - TODO
APP-4 teacher can buy package - TODO
APP-5 reopened top-up checkout wrong price - TODO
APP-6 announcement banner remounts tabs - TODO
APP-7 reschedule slot 25-min shows 50 - TODO
PAY-1 25-min trial credit covers full 50-min lesson - TODO (lesson_credits.duration_minutes)
PAY-2 referral farming - FIXED m142_referral
PAY-3 reconcile treats iyzico error reply as unpaid - TODO
PAY-4 real payments for demo teachers - TODO (ask? refuse demo in create-payment)
PAY-5 payment_issue credits refund refused - TODO
PAY-6 overlap race (= RPC-5) - TODO
PAY-7 expired credits usable / far-future booking dodge - TODO
PAY-8 reschedule overlap 50 (= EDGE-12) - TODO
XSS-1 no CSP / no SRI supabase-js / jitsi unpinned - TODO (CSP with unsafe-inline + SRI)
XSS-2 profile media any https host - TODO
XSS-3 sw.js notification click navigates lesson tab - TODO
XSS-4 chat bubble dead on blog/404 - TODO
XSS-5 admin warning 25-min trial threshold - TODO
XSS-6 my-lessons shows /50 dakika for 25-min trial - TODO
INFRA-1 web sign-out keeps browser push subscription - TODO
INFRA-2 CSP only frame-ancestors (= XSS-1) - TODO
INFRA-3 no SRI / jitsi unpinned (= XSS-1) - TODO
INFRA-4 Vercel serves supabase/, mobile/, tests/, PROJECT_SUMMARY - TODO (.vercelignore)
INFRA-5 old trigger secret in tree - CONFIG check + guard
INFRA-6 push endpoint any URL (= EDGE-4) - TODO
INFRA-7 sw.js navigate (= XSS-3) - TODO
INFRA-8 status page booking count / error flood (= EDGE-11) - TODO
INFRA-9 404.html relative URLs - TODO
INFRA-10 stale branches gh-pages - CONFIG (owner deletes)
CHAT-1 client sets messages created_at/read_at/edited_at on insert - TODO
CHAT-2 approved teacher overwrites storage files (photo/video/cert) - TODO
CHAT-3 sender swaps/deletes chat attachment after report - TODO
CHAT-4 participants change edited_at/read_at/reply_to_id - TODO
CHAT-5 contact block bypass (file name, unicode, separators) - TODO
CHAT-6 contact block false positives (dates, prices, words) - TODO
CHAT-7 (= APP-1) oldest 1000 messages web+app - TODO
CHAT-8 malformed % in attachment URL crashes app - TODO
CHAT-9 certificate URL guessable in public bucket - TODO
CHAT-10 (= RPC-4) helpers reveal relationships - TODO
CHAT-11 reaction removal broadcast to all realtime - TODO
CHAT-12 any signed-in user uploads anywhere in chat-attachments - TODO
CHAT-13 report teacher via empty self-made conversation - TODO
CHAT-14 message report inserted already resolved - TODO
CHAT-15 admin report list deleted message label - TODO
CHAT-16 web reopening same conversation stops live updates - TODO
CHAT-17 new-message email labels PDF as Mesaj - TODO
AUTH-1 (= CHAT-2/XSS-2) teacher overwrites storage files / external media URLs; approve not tied to version - TODO
AUTH-2 approved teacher renames freely (name not locked) - TODO
AUTH-3 pending_changes languages non-array breaks marketplace - TODO
AUTH-4 (= RPC-3/EDGE-1) - FIXED in m142_login
AUTH-5 email verification only client-side - TODO (DB helper on key inserts)
AUTH-6 banned/locked user deletes account; evidence wiped - TODO
AUTH-7 delete-account removes files before failing steps - TODO
AUTH-8 (= INFRA-1) web sign-out push + favorites per user - TODO
AUTH-9 admin audit log only client-side - TODO (DB triggers)
AUTH-10 admin password change rule UI-only - KEEP/CONFIG (needs auth hook)
AUTH-11 profiles_insert_own with any flags - TODO
AUTH-12 banned/locked can review/report - TODO
AUTH-13 enumeration via raw signup - CONFIG (confirm email / captcha)
AUTH-14 no consent record - KEEP (KVKK hold #507)
RLS-1 CRITICAL masked_profiles view writable (delete/update teachers, escalate) - TODO
RLS-2 (= RPC-2) referral chain - FIXED m142_referral
RLS-3 (= RPC-1) - FIXED
RLS-4 (= CHAT-1) message timestamps - TODO
RLS-5 blocked_students rewrite to dodge cancel cap - TODO
RLS-6 attendance report fake teacher_explanation / created_at - TODO
RLS-7 (= RPC-3/RPC-4) - partly FIXED (login); helpers TODO
RLS-8 contact_messages direct anon insert - TODO
RLS-9 submitter pre-fills admin columns (disputes/withdrawals/message_reports) - TODO
RLS-10 teacher full name in bookings/credits (referral) - TODO small
LOGIC-1 review before lesson / survives cancel - TODO
LOGIC-2 (= RPC-2) - FIXED
LOGIC-3 (= PAY-4) demo teachers bookable for real money - ASK USER (constraint: don't touch demo teachers)
LOGIC-4 no minimum notice -> instant no-show hide setup - TODO
LOGIC-5 presence self-reported - KEEP (needs Jitsi server events) + admin label
LOGIC-6 (= RLS-5) blocked_at writable - TODO
LOGIC-7 (= RPC-4/CHAT-10) helpers + resolve_referral_code - TODO
LOGIC-8 (= RPC-5/PAY-6) overlap race - TODO
LOGIC-9 (= RPC-7) feedback diffing - TODO
LOGIC-10 masked_reviews exact last lesson time to anyone - TODO
LOGIC-11 (= RPC-6) level test flood + claim on shared browser - TODO
LOGIC-12 (= EDGE-7) calendar feed - TODO
LOGIC-13 last_active_at set to 2099 - TODO
LOGIC-14 (= EDGE-10) reminder/DST resend; moved lesson DST flag - TODO
LOGIC-15 (= XSS-5) admin threshold; tech report numbers - TODO
LOGIC-16 (= AUTH-2) names - TODO
LOGIC-17 (= RPC-3) - FIXED
LOGIC-18 (= RLS-9) withdrawal admin fields - TODO
