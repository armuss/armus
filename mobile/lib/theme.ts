/**
 * ARMUS — shared design tokens for the mobile app (design W4, white tops):
 * a very light grey ground under white cards, the website's red (Kan
 * kırmızısı) for everything you press, a white top on the main screens
 * (the red band went) and a white floating tab bar. Corners are kept tight:
 * 4-10pt, pills included; only photos, dots and decorative icon discs stay
 * round. Petrol marks a trial / first lesson, navy money. Unbounded for
 * headings and Inter for text.
 *
 * The older names (gold*, dark, silver*, cream) stay as aliases so every
 * screen picks the palette up: "dark" was the colour of the main action
 * and is the red, "cream"/"gold2" were the light colour on it and are
 * white now.
 */

export const colors = {
  // the brand red and what sits on it
  red: '#8c1c24',
  redLight: '#a54e54',
  redDeep: '#6d161c',
  onRed: '#ffffff',
  // the top of the main screens and the status bar area behind it
  header: '#ffffff',
  redSoft: '#f6e3e4',

  // the warm neutrals
  cream: '#ffffff',
  champagne: '#f4f2f0',
  champagneDeep: '#d8d3ce',
  champagneText: '#5c5550',
  wash: '#f5f5f6',

  // the two quiet colours: navy for money, petrol for a trial / first lesson
  navy: '#2b3a7c',
  petrol: '#1f5f5b',
  petrolSoft: '#e3efee',

  // aliases kept for the screens written against the gold theme
  gold1: '#ffffff',
  gold2: '#ffffff',
  gold3: '#6d161c',
  goldText: '#8c1c24',
  onGold: '#ffffff',
  goldSoft: '#f4f2f0',
  goldPale: '#f7f6f5',
  goldDot: '#b8b0a8',

  silver1: '#f7f7f8',
  silver2: '#dedee2',
  silver3: '#6e6e73',

  bg: '#f5f5f6',
  panel: '#ffffff',
  panel2: '#ececee',
  border: '#e8e8ea',
  borderSoft: '#f0f0f2',
  dark: '#8c1c24',
  dark2: '#6d161c',

  ink: '#0a0a0a',
  muted: '#6e6e73',
  faint: '#8e8e93',

  success: '#1f5f5b',
  error: '#b3261e',
};

export const redGradient = [colors.redLight, colors.red, colors.redDeep] as const;
// kept for the few places that asked for the old gold sheen by name
export const goldGradient = redGradient;
export const silverGradient = ['#f7f3ec', '#e2cba6', '#b08d57'] as const;
// A lighter wash for large surfaces (buttons, cards) where a full gradient
// would get too dark for dark-ink text to stay legible.
export const silverGradientLight = ['#ffffff', '#f7f7f8', '#efeff1'] as const;

// the band behind the top of a main screen: white, fading into the ground; it
// starts on the header's white so a fixed header joins it seamlessly
export const bandGradient = ['#ffffff', '#ffffff', '#ffffff', '#f8f8f9', '#f5f5f6'] as const;

export const fonts = {
  display: 'Unbounded_800ExtraBold',
  displayBlack: 'Unbounded_800ExtraBold',
  displayBold: 'Unbounded_700Bold',
  body: 'Inter_400Regular',
  bodyMedium: 'Inter_500Medium',
  bodySemibold: 'Inter_600SemiBold',
  bodyBold: 'Inter_700Bold',
  bodyExtraBold: 'Inter_800ExtraBold',
  // Inter Tight: the narrower cut for big names and figures (the teacher
  // profile's name, its stats row and buttons)
  tight: 'InterTight_800ExtraBold',
  tightBold: 'InterTight_700Bold',
  tightSemibold: 'InterTight_600SemiBold',
};

export const radius = {
  sm: 6,
  md: 8,
  lg: 8,
  xl: 8,
  // chips and pill buttons: a soft rectangle now, not a full pill
  pill: 8,
};

// lift for the few things that float: the tab dock and the bottom action bar
export const floatShadow = {
  shadowColor: '#1a1a1a',
  shadowOpacity: 0.14,
  shadowRadius: 22,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
} as const;

export const spacing = (n: number) => n * 4;
