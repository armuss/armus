import { File } from 'expo-file-system';

import { supabase } from './supabase';

/**
 * Files sent in a chat: uploaded into the conversation's own folder of the
 * chat-attachments bucket, the same way the website does it
 * (armusUploadChatAttachment, messages.js) - the messages trigger only
 * accepts an attachment from that folder (migration_124.sql).
 */

/** the longest voice message, as on the website (mesajlar.html) */
export const MAX_VOICE_SECONDS = 120;

// what the chat-attachments bucket accepts for sound (migration_49.sql),
// from the file's type or, failing that, its name
function voiceFormat(uri: string, type?: string): { ext: string; contentType: string } {
  const base = (type || '').split(';')[0].trim().toLowerCase();
  const ext = base ? '' : (uri.split('?')[0].split('.').pop() || '').toLowerCase();
  if (base === 'audio/webm' || ext === 'webm') return { ext: 'webm', contentType: 'audio/webm' };
  if (base === 'audio/ogg' || ext === 'ogg') return { ext: 'ogg', contentType: 'audio/ogg' };
  if (base === 'audio/mpeg' || ext === 'mp3') return { ext: 'mp3', contentType: 'audio/mpeg' };
  // the phone records AAC in an MPEG-4 file (.m4a) on iPhone and Android
  return { ext: 'm4a', contentType: 'audio/mp4' };
}

// the file's bytes: a file on the phone, or (the web build) a blob: URL
async function readRecording(uri: string): Promise<{ bytes: Uint8Array; type?: string }> {
  if (/^(blob|data|https?):/i.test(uri)) {
    const blob = await (await fetch(uri)).blob();
    return { bytes: new Uint8Array(await blob.arrayBuffer()), type: blob.type };
  }
  return { bytes: new Uint8Array(await new File(uri).arrayBuffer()) };
}

/**
 * Uploads a recording made on the phone and returns its public URL, or
 * null. The bytes are read and sent as they are: a React Native Blob from
 * fetch(file://...) uploads unreliably (lib/profile.ts).
 */
export async function uploadVoiceMessage(conversationId: string, userId: string, uri: string): Promise<string | null> {
  try {
    const { bytes, type } = await readRecording(uri);
    if (!bytes.length) return null;
    const { ext, contentType } = voiceFormat(uri, type);
    const path = `${conversationId}/${userId}-${Date.now()}.${ext}`;
    const { error } = await supabase.storage.from('chat-attachments').upload(path, bytes, { contentType });
    if (error) {
      console.warn('voice message upload failed', error.message);
      return null;
    }
    return supabase.storage.from('chat-attachments').getPublicUrl(path).data.publicUrl;
  } catch (err) {
    console.warn('voice message upload failed', err);
    return null;
  }
}

/** a stable, pleasant-looking bar pattern for a voice message (not the real sound, as on the website) */
export function voiceBars(seed: string, count: number): number[] {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    h = (h * 1103515245 + 12345) >>> 0;
    out.push(0.2 + ((h >>> 8) / 0x1000000) * 0.8);
  }
  return out;
}

export function formatSeconds(total: number) {
  const s = Math.max(0, Math.round(total || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
