# ARMUS mobile app (mobile/) audit: prefix APP

Scope: mobile/app/**, mobile/components/**, mobile/lib/**, app.json, eas.json. Static reading only. I ran small offline node checks to confirm the crash in APP-2.

## Findings

### APP-1: A chat only loads the oldest 1000 messages, so newer messages never show when it is opened
- Severity / confidence: Medium (functional) / high
- Where: mobile/lib/messages.ts:215-224 (used by mobile/app/chat/[id].tsx:152-178)
- Problem:
  ```ts
  const { data, error } = await supabase
    .from('messages').select('*')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: true });
  ```
  There is no `.range()` and no paging. PostgREST returns at most 1000 rows per request (Supabase max_rows). The app's own comments say so in lib/messages.ts:130-135, lib/teachers.ts:109-115 and lib/bookings.ts:216-220. Because the order is ascending, the 1000 rows returned are the oldest ones. The merge in chat/[id].tsx:166-170 keeps only live messages newer than the last loaded row. Messages that arrived while the chat was closed are never fetched.
- Scenario: A student and teacher who have worked together for months pass 1000 messages. From then on, opening the chat from the Messages tab or a push notification shows the conversation ending at message 1000. The newest messages, including the one the notification was about, are missing. The user thinks the other side never replied, and the "unread" message is marked read but never shown. Reactions (getReactions, line 371) have the same cap. The website's messages.js:126-130 uses the same query and has the same bug.
- Fix: Load the newest page in descending order and reverse it, then fetch older pages when the user scrolls to the top:
  ```ts
  const { data } = await supabase.from('messages').select('*')
    .eq('conversation_id', id)
    .order('created_at', { ascending: false }).order('id', { ascending: false })
    .range(0, 199);
  return data.reverse().map(mapMessageRow);
  ```
  Then call `.lt('created_at', oldestLoaded)` in `onStartReached`. The other option is to page through all rows the way getAllBookingsForTeacher (lib/bookings.ts:221-238) does. Apply the same change to messages.js on the web.

### APP-2: A crafted armus:// link crashes the app (help/[doc] looks the route up on a plain object)
- Severity / confidence: Low / high
- Where: mobile/app/help/[doc].tsx:30-34 and mobile/lib/help.ts:27
- Problem:
  ```ts
  export const DOC_ROUTES: Record<string, DocId> = { 'kullanim-sartlari': 'terms', gizlilik: 'privacy', etik: 'ethics' };
  ...
  const id = DOC_ROUTES[route ?? ''] ?? 'terms';
  const doc = HELP_DOCS[id];
  const allOpen = open.size === doc.sections.length;   // TypeError
  ```
  For `route` values of `constructor`, `toString`, `valueOf`, `__proto__` and similar, `DOC_ROUTES[route]` returns an inherited Object.prototype member, not undefined, so the `?? 'terms'` fallback never applies. `HELP_DOCS[<function>]` is then undefined, and `doc.sections` throws during render. I confirmed this with node: all four names throw "Cannot read properties of undefined (reading 'sections')". No route in app/ exports an `ErrorBoundary`, and expo-router only wraps routes that export one (expo-router/build/useScreens.js:206). The error therefore unmounts the whole tree, which is a fatal JS error and an app crash in a release build.
- Scenario: Someone posts or sends `armus://help/constructor` (in a web page, a chat message from another app, or a QR code). Every ARMUS user who taps it has the app crash. It is a repeatable denial of service, but the app works again on relaunch.
- Fix: Look the route up as an own property only, for example `const id = Object.hasOwn(DOC_ROUTES, route ?? '') ? DOC_ROUTES[route!] : 'terms';`, or make DOC_ROUTES a `Map` / `Object.create(null)`. Also add `export function ErrorBoundary` in app/_layout.tsx so any other render error shows a fallback screen instead of killing the app.

### APP-3: The lesson-room WebView gives camera and microphone to any origin and lets the top frame navigate anywhere
- Severity / confidence: Low / medium (the code behaviour is verified; I did not find a vector a participant can trigger)
- Where: mobile/app/class/[id].tsx:86-93 (isJitsiExitPage), 405-409 (onRoomNavigation), 691-707 (WebView props)
- Problem:
  ```tsx
  mediaCapturePermissionGrantType="grant"
  onShouldStartLoadWithRequest={onRoomNavigation}
  ...
  function onRoomNavigation(request) {
    if (request.isTopFrame === false || !isJitsiExitPage(request.url)) return true;   // everything else is allowed
  ```
  - `onRoomNavigation` only stops meet.jit.si's welcome and close pages. Every other top-frame URL, on any origin, loads inside the lesson room. Every sub-frame is always allowed.
  - In react-native-webview 14.0.1, `"grant"` makes iOS answer `WKPermissionDecisionGrant` for every origin and every frame (node_modules/react-native-webview/apple/RNCWebViewImpl.m:1320). On Android, RNCWebChromeClient.onPermissionRequest (lines 143-183) grants VIDEO_CAPTURE and AUDIO_CAPTURE to any page once the app holds the runtime permission, which it does after the first lesson.
  - The comment at lines 698-701 names this risk ("loaded in here it would replace the lesson and get the camera and microphone without asking"), but the code only handles `window.open` (`onOpenWindow`), not same-window navigation or iframes.
- Scenario: Any page that reaches the room WebView gets the student's or teacher's camera and microphone with no prompt and no URL bar showing where they are. That includes a Jitsi link that is not `target=_blank`, a third-party page that Jitsi or a participant's shared content frames, or a redirect from a Jitsi page. I did not verify a way for the other participant to cause such a navigation, so this is defense in depth for the one screen that holds live media permissions.
- Fix: Allow only the room itself and keep media on the Jitsi host:
  ```tsx
  originWhitelist={['https://meet.jit.si']}
  mediaCapturePermissionGrantType="grantIfSameHostElsePrompt"   // or ...ElseDeny
  onShouldStartLoadWithRequest={(r) => {
    if (isJitsiExitPage(r.url)) { handleLeaveRef.current(); return false; }
    const u = new URL(r.url);
    if (u.origin === 'https://meet.jit.si' || r.url === 'about:blank') return true;
    if (r.isTopFrame !== false && /^https:\/\//i.test(r.url)) Linking.openURL(r.url).catch(() => {});
    return false;
  }}
  ```
  Check Jitsi's own sub-resources (for example the 8x8.vc / jitsi-meet CDN) and add them to the sub-frame allowlist if the room needs them.

### APP-4: The package checkout has no student-only gate, so a teacher account can buy a lesson package
- Severity / confidence: Low / high
- Where: mobile/app/package/[teacherId].tsx:99-170 (handleConfirm has no role check), compared with mobile/app/booking/[id].tsx:121-124; server side, supabase/functions/create-payment/index.ts:368-404
- Problem: The booking screen blocks teacher accounts on purpose:
  ```ts
  // lessons are booked from a student account - a teacher could open this
  // screen from another teacher's profile (or their own) and pay
  const teacherAccount = profile?.role === 'teacher';
  const cannotBook = blockedByTeacher || teacherAccount;
  ```
  The package screen has no equivalent check. It is reachable by deep link (`armus://package/<teacherId>`), and handleConfirm calls `createPayment({type:'package', ...})` for any signed-in profile. create-payment selects `name, email, city, timezone, is_banned, account_locked`. It never reads `role` and only refuses `teacherId === user.id`. payment-callback grants the credits.
- Scenario: Teacher A opens `armus://package/<teacher B id>` and pays for a 20-lesson package. The teacher account now holds lesson_credits with teacher B, and B's completed and student counts can be inflated by another teacher. This is the state the booking screen tries to prevent, and the web or a direct invoke can then spend those credits. There is no money loss to ARMUS, so the severity is low, but the role rule is not enforced anywhere.
- Fix: In package/[teacherId].tsx, add `if (profile?.role !== 'student') return;` to handleConfirm and render the same "lessons are booked from a student account" notice the booking screen shows. The real fix is server-side: in create-payment, add `role` to the profile select and `if (profile.role !== 'student') return jsonResponse({ error: "Ders sadece öğrenci hesabıyla alınabilir." }, 403);`.

### APP-5: Reopening an abandoned top-up checkout first shows a false "your credit was used" error, then shows the full price while the reopened page charges only the top-up
- Severity / confidence: Low (functional, payment UX) / high
- Where: mobile/app/booking/[id].tsx:357-368 (fresh credit re-check), 405-413 (reopen), 438-446 (the comment that credits are deliberately not re-read); mobile/lib/payments.ts:73-79 (checkoutKey)
- Problem:
  1. With a partial credit, create-payment marks that credit `status: 'reserved'` (create-payment/index.ts:834-836) and opens a card checkout for the difference.
  2. The student taps "← Vazgeç". The screen deliberately keeps its old credit list (comment at 438-441).
  3. On the next "Ödemeye Geç", `confirmBooking` calls `getAvailableCredits` (status = 'available'). The reserved credit is missing, so `mode(freshCoverage)` ('none') differs from `mode(coverage)` ('topup-X'). The app shows "Ders hakkın bu arada kullanıldı…" and switches to full price.
  4. On the third tap, `openCheckoutFor` matches, because the key holds only type/date/time/duration, not the amount or the credit. It reopens the old top-up page, which charges X while the screen says the full price.
- Scenario: A student with a ₺400 credit books a ₺500 lesson and steps out of the ₺100 checkout to check something. Coming back, they are told their credit was used, see ₺500 on the screen, tap again, and land on a ₺100 iyzico page. The confusing message and mismatched amount lead to abandoned payments and support tickets.
- Fix: Include the charged amount (or the coverage mode) in `checkoutKey`, for example `[..., params.duration ?? 50, needsCard ? (coverage?.topUp ?? price) : 0]`. Before the fresh-credit comparison, check `openCheckoutFor(...)` and skip the "credit was used" error when an open checkout for the same lesson exists. Also store the coverage that checkout was created with, and restore it when reopening so the screen shows the amount the page will charge.

### APP-6: The announcement banner remounts the whole tab navigator when it appears and when it is dismissed
- Severity / confidence: Low (functional) / medium
- Where: mobile/components/AnnouncementBanner.tsx:45-66, used around `<Tabs>` in mobile/app/(tabs)/_layout.tsx:203-218
- Problem:
  ```tsx
  if (!message) return <>{children}</>;
  return (<View style={styles.frame}> ... <SafeAreaInsetsContext.Provider ...>{children}</SafeAreaInsetsContext.Provider></View>);
  ```
  The element that wraps `children` (the `<Tabs>` navigator) changes type when `message` switches between null and a string. React then unmounts the whole Tabs subtree and mounts a new one. This happens about a second after the tabs first appear (when the site_settings read returns an active announcement) and again when the user taps ✕.
- Scenario: An admin turns on an announcement. A teacher edits their schedule on Programım. availability.tsx keeps unsaved edits only in component state ("unsaved edits survive a visit to another tab"). The teacher closes the banner, the tab screens remount, and the unsaved edits are lost silently. Every tab also reloads its data and loses its scroll position. Depending on React Navigation's nested-state cleanup, the tab may also jump back to the first one.
- Fix: Keep the tree shape fixed and only show or hide the bar:
  ```tsx
  return (
    <View style={styles.frame}>
      {message && <View style={[styles.bar, ...]}>...</View>}
      <SafeAreaInsetsContext.Provider value={message ? { ...insets, top: 0 } : insets}>{children}</SafeAreaInsetsContext.Provider>
    </View>
  );
  ```
  The frame's background can follow `message` too.

### APP-7: Pending reschedule times for a 25-minute trial are shown as 50-minute lessons
- Severity / confidence: Low (functional) / high
- Where: mobile/lib/bookings.ts:532-535; callers mobile/app/(tabs)/lessons.tsx:506 and mobile/components/TeacherHome.tsx:250
- Problem: `formatRescheduleSlot(dateKey, time, teacherTimezone)` calls `formatLessonWhenForViewer({ date, time, teacherTimezone })` without `durationMinutes`, so `lessonMinutes()` falls back to 50.
- Scenario: A 25-minute trial at 15:00 has a pending move. Both the student and the teacher see "15:00 – 15:50" for the proposed slot, but the lesson really ends at 15:25. Everywhere else in the app the 25-minute end is shown.
- Fix: Add a `durationMinutes` parameter and pass `item.durationMinutes` / `b.durationMinutes` from both callers.

## Checks with nothing found
- Session persistence: the Supabase session is stored through `LargeSecureStore` (lib/supabase.ts:26-74). A random AES-256 key per storage key lives in expo-secure-store (Keychain/Keystore), and only the ciphertext is in AsyncStorage. `detectSessionInUrl: false`. No token is ever written in plain text.
- AsyncStorage contents: only the push token and flags, the onboarding flag, per-user favourites, lesson notes and check-in flags per booking, language, the dismissed announcement and level-test "seen" ids. The T.C. kimlik no, phone and payment data are held only in component state (booking/[id].tsx:130-131, package/[teacherId].tsx:63-64) and sent only to create-payment. No drafts are stored.
- Logging: the only console calls are `console.warn`s with error messages (lib/push.ts:59,77; lib/chatMedia.ts:51-56,169-174; lib/profile.ts:70-76). No tokens or personal data are logged.
- Push token registration: `register_expo_push_token` (migration_111) inserts with `auth.uid()` and a regex-checked token, so a user cannot register a token under someone else's id. Taking over a token only routes your own notifications to that phone. The row moves to whoever signs in next.
- Push token removal: on sign-out, auth.tsx:216-220 calls unregister before signOut. On any session loss, `releasePushToken` runs via onAuthStateChange(null), dismisses notifications and retries through UNBIND_KEY with the anon-callable `unregister_expo_push_token` (migration_129, applied). Account deletion removes the token by cascade. Profil > Bildirimler unregisters. With auth-js 2.115, `_signOut` removes the local session even when the logout call fails.
- Notification tap handling (app/_layout.tsx:290-315): `data.path` comes only from send-push-notification's fixed paths, and senderName is `encodeURIComponent`-ed (index.ts:331). The app accepts only `/…` and not `//…`, drops taps made while signed out, and waits for the email-code gate.
- Deep-link params: login `next` is checked the same way (login.tsx:35). In chat, `otherName`/`otherPhoto` from the link are replaced by masked_profiles data, the photo must be on ARMUS storage, and a conversation the user is not part of clears them (chat/[id].tsx:83-90, 255-275). `/teacher/[id]` only loads approved, visible teachers. `/booking/[id]` blocks teacher accounts and blocked students, and the server re-prices and re-validates the slot. `/class/[id]` lets in only the booking's two participants, not admins (class/[id].tsx:176-181). `/earnings` redirects non-teachers. `/settings/password` redirects admins who are not owners. Hidden tabs (`/availability`, `/students`) are reachable by students via link but only read or write the viewer's own rows.
- Email-verification gate: EmailVerificationGate (app/_layout.tsx:325-341) covers every route except (auth), verify-email and welcome, including deep-linked ones.
- Payment WebViews (booking/[id].tsx:480-517, package/[teacherId].tsx:200-221): no injectedJavaScript, no onMessage bridge and no file access props. `parsePaymentRedirect` requires `origin === 'https://armus.com.tr'` plus an exact `payment` value, and the result only changes the UI; payment-callback verifies the charge with iyzico itself. `checkoutHandled` makes each result fire once. Double submit is blocked by `confirming` refs, and create-payment also refuses a duplicate in-flight payment. `openCheckouts` is keyed by student id, so a remembered checkout never carries over to another account.
- Chat attachments: the client accepts only `https://` URLs (messages.ts:55), the messages trigger requires the conversation's own storage folder (migration_124:170-175), and `Linking.openURL` is only used on those URLs.
- Reviews from the app: `student_name` is enforced by the insert policy (migration_83:23-35), and a ref guard plus the one-per-lesson rule prevent double submit.
- Account-switch state: AuthProvider's `userIdRef` drops profile reads that answer after a sign-out or switch. Favourites are stored per uid (a list saved while signed out goes to the next account once, as documented). Tab screens unmount on sign-out.
- Time zones: `zonedTimeToUtc` does a second-pass DST correction. Booking and teacher-profile day lists start at the teacher's `todayIn`. Past/today/cancellable checks compare real instants. Labels are drawn in the viewer's local zone.
- Unhandled promise rejections: async UI handlers go through supabase-js / invokeEdge, which return errors instead of throwing, and fire-and-forget calls have `.catch` / `.then(()=>{},()=>{})`. I found none that can reject unhandled in normal operation.
- Not reported (outside this area or not exploitable): `bookings.teacher_name` holds the teacher's full name and reaches the student's client through `select('*')`, but every booking row is a confirmed booking, after which contact sharing is allowed. The Jitsi room name is derived only from the booking UUID, which only participants and admins see.
