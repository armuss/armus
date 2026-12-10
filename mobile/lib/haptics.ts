import * as Haptics from 'expo-haptics';
import { Platform } from 'react-native';

// Small taps from the phone's vibration motor, the way iOS apps confirm a
// touch. Each one is fire-and-forget: no await, and a phone without the
// hardware (or the web build) simply does nothing.

const on = Platform.OS === 'ios' || Platform.OS === 'android';

function run(fn: () => Promise<void>) {
  if (!on) return;
  fn().catch(() => {});
}

/** a main button: book, pay, send, save */
export function tap() {
  run(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light));
}

/** picking one option of several: a tab, a chip, a day, a language */
export function select() {
  run(() => Haptics.selectionAsync());
}

/** something heavier opening: a long-press menu */
export function press() {
  run(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium));
}

/** it worked: a lesson booked, a package bought */
export function success() {
  run(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success));
}

/** it didn't: a failed payment or booking */
export function failure() {
  run(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error));
}
