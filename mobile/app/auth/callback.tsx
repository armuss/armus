import { Redirect } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';

import { useAuth } from '../../lib/auth';
import { colors } from '../../lib/theme';

// Where Google sends the browser back to (armus://auth/callback). The
// sign-in code (lib/socialAuth) reads that link itself; on Android the app
// can also be opened on this route at the same moment, so it waits here
// for the session, then the tabs - or back to the start if none comes.
export default function AuthCallback() {
  const { session } = useAuth();
  const [gaveUp, setGaveUp] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setGaveUp(true), 10000);
    return () => clearTimeout(timer);
  }, []);

  if (session) return <Redirect href="/(tabs)" />;
  if (gaveUp) return <Redirect href="/" />;
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg }}>
      <ActivityIndicator color={colors.ink} />
    </View>
  );
}
