import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { File } from 'expo-file-system';

import type { AttachmentType } from './messages';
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
async function readBytes(uri: string): Promise<{ bytes: Uint8Array; type?: string }> {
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
    const { bytes, type } = await readBytes(uri);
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

// ---------- photos, videos and PDFs (design 3: a tray above the message box) ----------

/** a file picked for sending, waiting in the tray */
export type PendingFile = {
  key: string;
  kind: 'image' | 'video' | 'file';
  uri: string;
  name: string;
  mimeType: string;
  size?: number;
  /** a video's length in seconds */
  duration?: number;
  width?: number;
  height?: number;
};

// the website's limits (mesajlar.html): photo 8MB, video 25MB; a PDF 10MB
export const FILE_LIMIT_MB = { image: 8, video: 25, file: 10 } as const;

/**
 * the limit in MB when the file is over it, else null. A photo is made
 * smaller before it's sent (photoAsJpeg), so its own size doesn't count: a
 * 48 MP camera's photos were all refused.
 */
export function overLimit(f: PendingFile): number | null {
  if (f.kind === 'image') return null;
  const limit = FILE_LIMIT_MB[f.kind];
  return f.size && f.size > limit * 1024 * 1024 ? limit : null;
}

// a PDF keeps its name in its path (after "--"), so the chat can show it
function safeName(name: string) {
  const base = name.replace(/\.pdf$/i, '');
  const map: Record<string, string> = { ç: 'c', Ç: 'C', ğ: 'g', Ğ: 'G', ı: 'i', İ: 'I', ö: 'o', Ö: 'O', ş: 's', Ş: 'S', ü: 'u', Ü: 'U' };
  const ascii = base.replace(/[çÇğĞıİöÖşŞüÜ]/g, (c) => map[c] || c).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return (ascii || 'Belge').slice(0, 60);
}

/** "Unit-5-Worksheet.pdf" from a chat PDF's URL (the website does the same) */
export function fileNameFromUrl(url: string) {
  // a malformed % escape (anyone in the chat can write the URL) threw
  // during render and crashed the chat for the other person
  let last = '';
  try {
    last = decodeURIComponent(String(url || '').split('?')[0].split('/').pop() || '');
  } catch {
    last = '';
  }
  const named = last.includes('--') ? last.slice(last.indexOf('--') + 2) : '';
  return named || 'Belge.pdf';
}

function videoFormat(f: PendingFile): { ext: string; contentType: string } {
  const mime = (f.mimeType || '').toLowerCase();
  const ext = (f.name.split('.').pop() || f.uri.split('?')[0].split('.').pop() || '').toLowerCase();
  if (mime === 'video/quicktime' || ext === 'mov') return { ext: 'mov', contentType: 'video/quicktime' };
  if (mime === 'video/webm' || ext === 'webm') return { ext: 'webm', contentType: 'video/webm' };
  return { ext: 'mp4', contentType: 'video/mp4' };
}

// a photo as a JPEG at most 1600px on its longer side: the bucket takes no
// HEIC (an iPhone's own format), and a full-size photo is slow to send
async function photoAsJpeg(f: PendingFile): Promise<string> {
  const longest = Math.max(f.width || 0, f.height || 0);
  const ctx = ImageManipulator.manipulate(f.uri);
  if (longest > 1600) ctx.resize((f.width || 0) >= (f.height || 0) ? { width: 1600 } : { height: 1600 });
  const image = await ctx.renderAsync();
  const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.82 });
  return saved.uri;
}

/**
 * Uploads a photo, video or PDF into this conversation's folder of
 * chat-attachments; what to send with the message, or why not.
 */
export async function uploadChatFile(
  conversationId: string,
  userId: string,
  f: PendingFile
): Promise<{ url: string; type: AttachmentType } | 'too_big' | null> {
  try {
    if (overLimit(f)) return 'too_big';
    let uri = f.uri;
    let ext: string;
    let contentType: string;
    let suffix = '';
    if (f.kind === 'image') {
      uri = await photoAsJpeg(f);
      ext = 'jpg';
      contentType = 'image/jpeg';
    } else if (f.kind === 'video') {
      ({ ext, contentType } = videoFormat(f));
    } else {
      ext = 'pdf';
      contentType = 'application/pdf';
      suffix = `--${safeName(f.name)}`;
    }
    const { bytes } = await readBytes(uri);
    if (!bytes.length) return null;
    if (bytes.length > FILE_LIMIT_MB[f.kind] * 1024 * 1024) return 'too_big';
    const path = `${conversationId}/${userId}-${Date.now()}${suffix}.${ext}`;
    const { error } = await supabase.storage.from('chat-attachments').upload(path, bytes, { contentType });
    if (error) {
      console.warn('chat file upload failed', error.message);
      return null;
    }
    return { url: supabase.storage.from('chat-attachments').getPublicUrl(path).data.publicUrl, type: f.kind };
  } catch (err) {
    console.warn('chat file upload failed', err);
    return null;
  }
}
