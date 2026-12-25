// Cloudflare Turnstile: the "are you a person?" check on sign-up, sign-in
// and the password-reset request (register.html, login.html,
// sifre-sifirla.html, and the app through captcha.html).
//
// Supabase Auth checks the token itself once its CAPTCHA protection is on
// (Dashboard -> Authentication -> Attack Protection), so a script that
// skips these pages and calls the API directly is refused too. Turnstile
// runs in the background and only shows a box when it can't decide on its
// own; most people never see it.
//
// While ARMUS_TURNSTILE_SITE_KEY is empty, nothing loads and every form
// works as before. The site key is public by design (Cloudflare shows it
// in every page that uses it); the secret key lives only in Supabase.
const ARMUS_TURNSTILE_SITE_KEY = "0x4AAAAAAGvVxbnGOIWfTaAt";

window.armusCaptcha = (function () {
  const KEY = ARMUS_TURNSTILE_SITE_KEY;
  const widgets = new Map();
  const mounting = new Map();
  let apiPromise = null;

  function api() {
    if (!KEY) return Promise.resolve(null);
    if (!apiPromise) {
      apiPromise = new Promise((resolve) => {
        if (window.turnstile) return resolve(window.turnstile);
        const script = document.createElement("script");
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        script.onload = () => resolve(window.turnstile || null);
        script.onerror = () => {
          // the next attempt loads it again instead of staying without
          apiPromise = null;
          resolve(null);
        };
        document.head.appendChild(script);
      });
    }
    return apiPromise;
  }

  // Starts the check in `slot` (an empty element above the form's button).
  // options.onInteractive(true/false): Turnstile needs a click from the person.
  // options.onToken(token): every token, also the ones Turnstile renews on
  // its own (each is good for 5 minutes).
  // One check per slot, also when mount() and token() are called back to
  // back before Cloudflare's script is here: two boxes used to appear, and
  // ticking the first one did nothing.
  function mount(slot, options) {
    if (!slot) return Promise.resolve(null);
    if (!mounting.has(slot)) {
      mounting.set(slot, start(slot, options).then((w) => {
        if (!w) mounting.delete(slot);
        return w;
      }));
    }
    return mounting.get(slot);
  }

  async function start(slot, options) {
    const turnstile = await api();
    if (!turnstile) return null;
    const w = { id: null, token: "", waiters: [] };
    widgets.set(slot, w);
    const settle = (token) => {
      w.token = token;
      w.waiters.splice(0).forEach((resolve) => resolve(token));
    };
    w.id = turnstile.render(slot, {
      sitekey: KEY,
      appearance: "interaction-only",
      theme: "light",
      size: "flexible",
      language: "auto",
      callback: (token) => {
        settle(token);
        if (options && options.onToken) options.onToken(token);
      },
      "expired-callback": () => { w.token = ""; },
      "error-callback": () => { settle(""); return true; },
      "before-interactive-callback": () => options && options.onInteractive && options.onInteractive(true),
      "after-interactive-callback": () => options && options.onInteractive && options.onInteractive(false),
    });
    return w;
  }

  return {
    enabled: !!KEY,
    mount,
    // null: the check is off (send nothing) · "": no token came · a token
    async token(slot, timeoutMs = 15000) {
      if (!KEY) return null;
      // a network that stalls Cloudflare's script (instead of refusing it)
      // left the button disabled with nothing sent
      const w = await Promise.race([mount(slot), new Promise((r) => setTimeout(r, timeoutMs, null))]);
      if (!w) return "";
      if (w.token) return w.token;
      return new Promise((resolve) => {
        w.waiters.push(resolve);
        setTimeout(() => resolve(w.token || ""), timeoutMs);
      });
    },
    // a token works once: after every attempt, start a fresh check
    reset(slot) {
      const w = widgets.get(slot);
      if (!w || !window.turnstile) return;
      w.token = "";
      try { window.turnstile.reset(w.id); } catch (e) { /* the widget is gone */ }
    },
  };
})();
