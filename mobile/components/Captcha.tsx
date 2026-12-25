import { forwardRef, useImperativeHandle, useRef, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import WebView, { type WebViewMessageEvent } from 'react-native-webview';

import { SITE_URL } from '../lib/referrals';

/**
 * The security check (Cloudflare Turnstile) on the sign-in, sign-up and
 * password-reset screens, like the website's captcha.js. It runs the
 * site's /captcha page in a web view that stays out of sight while
 * Turnstile decides on its own; only when it wants a tap does the box show.
 *
 * While the site has no Turnstile key the page answers "off" and the
 * forms send nothing extra. If the page can't load, the forms go ahead
 * without a token too: Supabase decides, and asks for another try if a
 * token was needed.
 */

export type CaptchaHandle = {
  /** a token, or null (the check is off, or no token came in time) */
  token: (timeoutMs?: number) => Promise<string | null>;
  /** a token works once: start a fresh check after every attempt */
  reset: () => void;
};

type State = { done: boolean; token: string | null; waiters: ((token: string | null) => void)[] };

const Captcha = forwardRef<CaptchaHandle>(function Captcha(_props, ref) {
  const [run, setRun] = useState(0);
  const [interactive, setInteractive] = useState(false);
  const state = useRef<State>({ done: false, token: null, waiters: [] });

  function settle(token: string | null) {
    const s = state.current;
    s.done = true;
    s.token = token;
    s.waiters.splice(0).forEach((resolve) => resolve(token));
  }

  useImperativeHandle(
    ref,
    () => ({
      token: (timeoutMs = 10000) => {
        if (Platform.OS === 'web') return Promise.resolve(null);
        const s = state.current;
        if (s.done) return Promise.resolve(s.token);
        return new Promise<string | null>((resolve) => {
          s.waiters.push(resolve);
          setTimeout(() => resolve(state.current.token), timeoutMs);
        });
      },
      reset: () => {
        state.current = { done: false, token: null, waiters: [] };
        setInteractive(false);
        setRun((n) => n + 1);
      },
    }),
    [],
  );

  function onMessage(e: WebViewMessageEvent) {
    let msg: { type?: string; token?: string; on?: boolean };
    try {
      msg = JSON.parse(e.nativeEvent.data);
    } catch {
      return;
    }
    if (msg.type === 'off' || msg.type === 'error') settle(null);
    else if (msg.type === 'token' && typeof msg.token === 'string') {
      setInteractive(false);
      settle(msg.token);
    } else if (msg.type === 'interactive') setInteractive(!!msg.on);
  }

  // the web build (only used for checking screens) has no web view: no check there
  if (Platform.OS === 'web') return null;

  return (
    <View style={interactive ? styles.open : styles.away} pointerEvents={interactive ? 'auto' : 'none'}>
      <WebView
        key={run}
        source={{ uri: `${SITE_URL}/captcha` }}
        // Turnstile draws its box in an about:srcdoc frame, which the web
        // view refuses unless it's named here
        originWhitelist={['https://*', 'about:srcdoc']}
        onMessage={onMessage}
        onError={() => settle(null)}
        onHttpError={() => settle(null)}
        scrollEnabled={false}
        style={styles.web}
      />
    </View>
  );
});

export default Captcha;

const styles = StyleSheet.create({
  // still running, just not taking any room
  away: { height: 1, opacity: 0.01, overflow: 'hidden' },
  open: { height: 76, marginBottom: 12, overflow: 'hidden' },
  web: { flex: 1, backgroundColor: 'transparent' },
});
