// one weight per import: a package's index pulls in every weight it has
// (Inter alone is 18 files), and they all end up in the app
import { Inter_400Regular } from '@expo-google-fonts/inter/400Regular';
import { Inter_500Medium } from '@expo-google-fonts/inter/500Medium';
import { Inter_600SemiBold } from '@expo-google-fonts/inter/600SemiBold';
import { Inter_700Bold } from '@expo-google-fonts/inter/700Bold';
import { Inter_800ExtraBold } from '@expo-google-fonts/inter/800ExtraBold';
import { InterTight_600SemiBold } from '@expo-google-fonts/inter-tight/600SemiBold';
import { InterTight_700Bold } from '@expo-google-fonts/inter-tight/700Bold';
import { InterTight_800ExtraBold } from '@expo-google-fonts/inter-tight/800ExtraBold';
import { Unbounded_700Bold } from '@expo-google-fonts/unbounded/700Bold';
import { Unbounded_800ExtraBold } from '@expo-google-fonts/unbounded/800ExtraBold';
import { useFonts } from 'expo-font';
import * as Notifications from 'expo-notifications';
import { router, Stack, useRootNavigationState, useSegments, type ErrorBoundaryProps } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import LaunchAnimation from '../components/LaunchAnimation';
import { AuthProvider, needsEmailVerification, useAuth } from '../lib/auth';
import { LanguageProvider } from '../lib/i18n';
import { registerForPushNotifications } from '../lib/push';
import { colors } from '../lib/theme';

// the screens of the tab bar (app/(tabs)/*)
const TAB_PATHS = new Set(['/lessons', '/messages', '/students', '/availability', '/profile']);

// Registers this device for push once someone is signed in, and opens the
// screen a tapped notification points at (data.path, set by
// send-push-notification).
function PushNotifications() {
  const { session, profile, loading } = useAuth();
  const lastResponse = Platform.OS === 'web' ? null : Notifications.useLastNotificationResponse();
  // a new account is asked about notifications once its email code is done,
  // not over the code screen
  const ready = !!profile && !needsEmailVerification(profile);
  // the start screen (no segment) is about to redirect to the tabs: a
  // screen opened now (the app was closed) would be replaced by that
  const first = useSegments()[0] as string | undefined;
  const atStart = !first;

  useEffect(() => {
    if (!ready) return;
    registerForPushNotifications();
    // the phone's push token can change (an OS update, a restore): register
    // the new one, or the notifications stop arriving
    if (Platform.OS === 'web') return;
    const sub = Notifications.addPushTokenListener(() => registerForPushNotifications());
    return () => sub.remove();
  }, [profile?.id, ready]);

  useEffect(() => {
    if (!lastResponse || lastResponse.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    // opened from a notification: wait until it's known who is signed in
    if (loading) return;
    // tapped while signed out: dropped, not kept for whoever signs in next
    // (their own lesson or someone else's chat would open for them)
    if (!session) {
      Notifications.clearLastNotificationResponse();
      return;
    }
    if (!ready || atStart) return;
    const path = lastResponse.notification.request.content.data?.path;
    // a screen of this app only: expo-router hands "//host/..." to the OS
    // as an outside web link (hasUrlProtocolPrefix)
    if (typeof path === 'string' && path.startsWith('/') && !path.startsWith('//')) {
      // "/" is the root index (it only redirects to the tabs), and a tab
      // ("/lessons") is already in the stack: pushing either stacked a
      // second copy of the tabs over the first. Go back to the tabs
      // instead; other screens (a chat) are opened on top.
      const bare = path.split('?')[0].replace(/\/+$/, '') || '/';
      if (bare === '/' || TAB_PATHS.has(bare)) {
        const tab = bare === '/' ? '/(tabs)' : path;
        if (first === '(tabs)') router.navigate(tab as any);
        else router.dismissTo(tab as any);
      } else router.push(path as any);
    }
    Notifications.clearLastNotificationResponse();
  }, [lastResponse, profile?.id, ready, loading, !!session, atStart, first]);

  return null;
}

// The 6-digit email code holds on every screen, like the website's
// armusEnforceEmailVerification (every page but register/login/password
// reset). Only the tabs checked it, so a new, unconfirmed account reached
// booking, chat, a teacher's profile... through an armus:// link or a
// notification.
const OPEN_BEFORE_VERIFYING = new Set(['(auth)', 'verify-email', 'welcome']);

function EmailVerificationGate() {
  const { session, profile } = useAuth();
  const segments = useSegments();
  const navReady = !!useRootNavigationState()?.key;

  useEffect(() => {
    if (!navReady || !session || !needsEmailVerification(profile)) return;
    const first = segments[0] as string | undefined;
    // the start screen (no segment) sends a session to the tabs, which redirect
    if (!first || OPEN_BEFORE_VERIFYING.has(first)) return;
    router.replace('/verify-email');
  }, [navReady, session, profile, segments]);

  return null;
}

// Screens that are someone's own: when the session ends while one is open
// (signed out on another phone), or a link opens one while signed out, they
// stayed there, empty, with no way to sign in. The tabs, the lesson room and
// Kazançlarım redirect by themselves.
const NEEDS_SESSION = new Set(['chat', 'settings', 'words', 'profile', 'referral', 'booking', 'package', 'your-name']);

function SignedOutGate() {
  const { session, loading } = useAuth();
  const segments = useSegments() as string[];
  const navReady = !!useRootNavigationState()?.key;
  const own = NEEDS_SESSION.has(segments[0]) || (segments[0] === 'help' && segments[1] === 'contact');

  useEffect(() => {
    if (navReady && !loading && !session && own) router.replace('/welcome');
  }, [navReady, loading, session, own]);

  return null;
}

// Apple gives the name only on the very first sign-in; missed then, the
// account stayed nameless and teachers saw a lesson without a name.
function NameGate() {
  const { session, profile } = useAuth();
  const first = useSegments()[0] as string | undefined;
  const navReady = !!useRootNavigationState()?.key;
  const nameless = !!session && profile?.role === 'student' && !needsEmailVerification(profile) && !profile.name?.trim();

  useEffect(() => {
    if (!navReady || !nameless || !first || first === 'your-name' || OPEN_BEFORE_VERIFYING.has(first)) return;
    router.replace('/your-name');
  }, [navReady, nameless, first]);

  return null;
}

SplashScreen.preventAutoHideAsync().catch(() => {});

// Any screen that fails to render lands here instead of closing the app
// (no route had one: a single bad message or link could crash it on every
// open). It replaces the whole app, providers included, so it uses no
// language or auth hooks - both languages, plain components.
export function ErrorBoundary({ retry }: ErrorBoundaryProps) {
  useEffect(() => {
    SplashScreen.hideAsync().catch(() => {});
  }, []);
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28, gap: 14, backgroundColor: colors.bg }}>
      <Text style={{ fontSize: 18, fontWeight: '700', color: colors.ink, textAlign: 'center' }}>Bir şeyler ters gitti</Text>
      <Text style={{ fontSize: 14, color: colors.muted, textAlign: 'center' }}>Something went wrong</Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          retry().catch(() => {});
        }}
        style={{ marginTop: 8, backgroundColor: colors.red, paddingVertical: 12, paddingHorizontal: 22, borderRadius: 6 }}
      >
        <Text style={{ color: '#fff', fontWeight: '700' }}>Tekrar dene · Try again</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          try {
            router.replace('/');
          } catch {
            retry().catch(() => {});
          }
        }}
      >
        <Text style={{ color: colors.muted, textDecorationLine: 'underline' }}>Ana sayfa · Home</Text>
      </Pressable>
    </View>
  );
}

export default function RootLayout() {
  const [fontsLoaded] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    Inter_700Bold,
    Inter_800ExtraBold,
    InterTight_600SemiBold,
    InterTight_700Bold,
    InterTight_800ExtraBold,
    Unbounded_700Bold,
    Unbounded_800ExtraBold,
  });

  if (!fontsLoaded) return null;

  return (
    <SafeAreaProvider>
      <LanguageProvider>
      <AuthProvider>
        <PushNotifications />
        <EmailVerificationGate />
        <SignedOutGate />
        <NameGate />
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }} />
        {/* over everything until it has played; it also lets go of the native launch screen */}
        <LaunchAnimation />
      </AuthProvider>
      </LanguageProvider>
    </SafeAreaProvider>
  );
}
