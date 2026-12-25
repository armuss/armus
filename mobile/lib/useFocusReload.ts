import { useFocusEffect } from 'expo-router';
import { useCallback } from 'react';
import { AppState } from 'react-native';

// Loads a tab's data on every visit, and again when the app comes back to
// the front while that tab is open. Coming back isn't a visit: a teacher who
// left the app on Bugün in the evening saw yesterday's list the next
// morning, without the lesson booked overnight.
export function useFocusReload(load: () => unknown) {
  useFocusEffect(
    useCallback(() => {
      load();
      const sub = AppState.addEventListener('change', (state) => {
        if (state === 'active') load();
      });
      return () => sub.remove();
    }, [load])
  );
}
