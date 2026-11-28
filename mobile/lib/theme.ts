/**
 * ARMUS — shared design tokens for the mobile app, design D ("Koyu
 * kırmızı"): the whole app sits on a deep red ground, cards are a lighter
 * red, text is cream. The website's red (Kan kırmızısı) is still what you
 * press, under the red band at the top of the main screens; champagne and
 * cream are the light chips and the selected states, petrol a trial /
 * first lesson and the "learned" bits, navy money. Unbounded for headings
 * and Inter for text.
 *
 * On a red ground, red text disappears: text or an icon in the brand red
 * on a card or the ground uses `goldText` (a light rose) instead; red text
 * stays only on cream / light chips.
 *
 * The older names (gold*, dark, silver*) stay as aliases so every screen
 * picks the palette up: "dark" was the colour of the main action and is
 * the red, "gold2" was the accent on it and is cream.
 */

export const colors = {
  // the brand red and what sits on it
  red: '#8c1c24',
  redLight: '#b8424b',
  redDeep: '#5c1117',
  onRed: '#faf5e2',
  // a light chip / icon tile on the dark ground (red text or icon on it)
  redSoft: '#f6e3e4',

  // the light neutrals: chips, avatars, selected states
  cream: '#faf5e2',
  champagne: '#f3e5cf',
  champagneDeep: '#9c3a43',
  champagneText: '#6b5330',
  wash: '#3f0c11',

  // the quiet colours, light for a dark ground: navy for money, petrol for
  // a trial / first lesson and the "learned" bits
  navy: '#c3cbff',
  petrol: '#8fd6cc',
  petrolSoft: '#1d3b38',

  // aliases kept for the screens written against the gold theme
  gold1: '#faf5e2',
  gold2: '#faf5e2',
  gold3: '#6d161c',
  // a link or the brand red as text on the dark ground
  goldText: '#ffb4ba',
  onGold: '#faf5e2',
  goldSoft: '#7a252d',
  goldPale: '#6f1a22',
  goldDot: '#e0a0a5',

  silver1: '#5e141b',
  silver2: '#7a252d',
  silver3: '#e0c3bd',

  // the ground, the cards on it and their edges
  bg: '#3f0c11',
  panel: '#5e141b',
  panel2: '#6f1a22',
  border: '#7a252d',
  borderSoft: '#6a1d24',
  // a progress bar's empty track, an outline button's edge
  track: '#4a1218',
  outline: 'rgba(250,245,226,0.55)',
  dark: '#8c1c24',
  dark2: '#6d161c',

  ink: '#fbf1e6',
  muted: '#e0c3bd',
  faint: '#bf9c97',
  // a closed day / unavailable slot
  disabled: 'rgba(250,245,226,0.32)',

  success: '#8fd6cc',
  error: '#ff9b93',
  // behind an error / cancelled / delete chip
  errorSoft: '#4d1a1c',
};

export const redGradient = [colors.redLight, colors.red, colors.redDeep] as const;
// kept for the few places that asked for the old gold sheen by name
export const goldGradient = redGradient;
export const silverGradient = ['#7a252d', '#9c3a43', '#e0a0a5'] as const;
export const silverGradientLight = ['#6f1a22', '#5e141b', '#4d0f15'] as const;

// the red band behind the top of a main screen, darkening into the ground;
// it starts on the plain red so a fixed header painted red joins it seamlessly
export const bandGradient = ['#8c1c24', '#8c1c24', '#6e1820', '#4d0f15', '#3f0c11'] as const;

export const fonts = {
  display: 'Unbounded_800ExtraBold',
  displayBlack: 'Unbounded_800ExtraBold',
  displayBold: 'Unbounded_700Bold',
  body: 'Inter_400Regular',
  bodyMedium: 'Inter_500Medium',
  bodySemibold: 'Inter_600SemiBold',
  bodyBold: 'Inter_700Bold',
  bodyExtraBold: 'Inter_800ExtraBold',
};

export const radius = {
  sm: 12,
  md: 16,
  lg: 18,
  xl: 22,
  pill: 999,
};

// lift for the few things that float: the tab dock and the bottom action bar
export const floatShadow = {
  shadowColor: '#1a0306',
  shadowOpacity: 0.32,
  shadowRadius: 22,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
} as const;

export const spacing = (n: number) => n * 4;
