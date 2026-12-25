import { getCalendars } from 'expo-localization';

import { base64ToBytes } from './photo';
import { supabase } from './supabase';

// Updates the signed-in user's own profile row. Mirrors armusUpdateOwnProfile
// on the web - used for teacher-only fields like availability_dates that the
// profile-lock trigger deliberately leaves editable without admin approval.
export async function updateOwnProfile(updates: Record<string, unknown>): Promise<boolean> {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return false;

  const { error } = await supabase.from('profiles').update(updates).eq('id', user.id);
  return !error;
}

// The phone's own IANA time zone (null if it can't be read).
export function deviceTimeZone(): string | null {
  try {
    const fromOs = getCalendars()[0]?.timeZone;
    if (fromOs) return fromOs;
  } catch {
    // fall through to Intl
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

// "Istanbul (GMT+3)", for the line in Programım. "" for an unknown zone.
export function zoneLabel(zone: string): string {
  try {
    const offset = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'shortOffset' })
      .formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName')?.value;
    return `${(zone.split('/').pop() || zone).replace(/_/g, ' ')}${offset ? ` (${offset})` : ''}`;
  } catch {
    return '';
  }
}

// Keeps profiles.timezone (migration_37.sql) on the zone the person is in
// now, like the website does on every visit (auth.js
// armusRefreshOwnTimezone). It sets the time shown in lesson emails and
// reminders. An approved teacher's is left alone: their weekly hours are
// wall-clock times in it, so opening the app on a trip moved every open
// hour - they change it themselves in Programım. Silent and best-effort:
// true when the row was changed.
export async function syncOwnTimezone(profile: { id: string; timezone?: string | null; role?: string; status?: string | null }): Promise<boolean> {
  if (profile.role === 'teacher' && profile.status === 'approved') return false;
  const detected = deviceTimeZone();
  if (!detected || detected === profile.timezone) return false;
  const { error } = await supabase.from('profiles').update({ timezone: detected }).eq('id', profile.id);
  return !error;
}

// Uploads a profile photo to the "teacher-uploads" bucket at
// "<user id>/profile-<time>.jpg", the path the website's settings page uses
// (the bucket's insert policy only accepts the caller's own "<uid>/"
// folder - migration_74.sql).
//
// It takes the JPEG preparePhoto made, as base64, and sends the raw bytes:
//   - the bucket only accepts image/jpeg and image/png (migration_49.sql),
//     so a photo straight from the phone (often HEIC on an iPhone) was
//     refused - every photo is re-encoded to JPEG first now;
//   - a React Native Blob from fetch(file://...) uploads unreliably to
//     Supabase Storage (empty files, failed requests), bytes don't.
// Returns the public URL, or null on failure.
export async function uploadProfilePhoto(userId: string, jpegBase64: string): Promise<string | null> {
  try {
    const bytes = base64ToBytes(jpegBase64);
    if (!bytes.length) return null;
    // a new file each time (an approved photo's file can't be overwritten
    // in place any more - migration_142.sql)
    const path = `${userId}/profile-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.jpg`;
    const { error } = await supabase.storage.from('teacher-uploads').upload(path, bytes, { upsert: false, contentType: 'image/jpeg' });
    if (error) {
      console.warn('profile photo upload failed', error.message);
      return null;
    }
    const { data } = supabase.storage.from('teacher-uploads').getPublicUrl(path);
    return data.publicUrl;
  } catch (err) {
    console.warn('profile photo upload failed', err);
    return null;
  }
}
