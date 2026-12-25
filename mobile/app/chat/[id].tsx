import Ionicons from '@expo/vector-icons/Ionicons';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  AppState,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type PressableInstance,
  type TextInputInstance,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import { press, select } from '../../lib/haptics';
import Photo from '../../components/Photo';
import { AttachDial, AttachTray, type AttachSource } from '../../components/AttachTray';
import { useLightStatusBar } from '../../components/Band';
import ChatHeader, { chatHeaderSpace } from '../../components/ChatHeader';
import { FileAttachment, PhotoAttachment, VideoAttachment } from '../../components/ChatAttachment';
import MessageMenu, { type MenuAction } from '../../components/MessageMenu';
import ReasonSheet from '../../components/ReasonSheet';
import VoiceCard, { pauseVoice } from '../../components/VoiceCard';
import VoiceRecorder from '../../components/VoiceRecorder';
import { BLOCK_REASONS, amIBlockedBy, blockStudent, getBlockedStudents, unblockStudent } from '../../lib/blocks';
import { useAuth } from '../../lib/auth';
import { FILE_LIMIT_MB, overLimit, uploadChatFile, uploadVoiceMessage, type PendingFile } from '../../lib/chatMedia';
import { teacherCountry } from '../../lib/countries';
import { confirmAsync, notify } from '../../lib/dialogs';
import {
  attachmentPreviewLabel,
  getReactions,
  removeReaction,
  setReaction,
  subscribeToReactions,
  type Reaction,
  canDeleteMessage,
  canEditMessage,
  deleteMessage,
  editMessage,
  getMessages,
  hasBookingWithOtherParty,
  markMessagesRead,
  MESSAGE_REPORT_REASONS,
  reportMessage,
  messageViolatesContactPolicy,
  sendMessage,
  subscribeToMessages,
  type Message,
} from '../../lib/messages';
import { supabase } from '../../lib/supabase';
import { capitalizeName } from '../../lib/displayName';
import { colors, fonts, radius } from '../../lib/theme';
import { getLocale, useLang, useT } from '../../lib/i18n';
import { isTeacherOnline } from '../../lib/teachers';

// "14 Kas 15:30" under each message, like mesajlar.html's formatTime
function formatMessageTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(getLocale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const OWN_STORAGE = 'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/';

export default function Chat() {
  const t = useT();
  const { lang } = useLang();
  const params = useLocalSearchParams<{
    id: string;
    otherName?: string;
    otherPhoto?: string;
  }>();
  const { id } = params;
  const { profile } = useAuth();
  // The name/photo in the link only fill the header until the conversation
  // itself is read - an armus://chat/<id>?otherName=ARMUS%20Destek link
  // made up by someone else would otherwise show any name and picture over
  // their own messages. A photo from the link is only shown when it's a
  // file of ARMUS's own storage (where every profile photo is).
  const [other, setOther] = useState<{ name?: string; photo?: string }>(() => ({
    name: typeof params.otherName === 'string' ? params.otherName : undefined,
    photo: typeof params.otherPhoto === 'string' && params.otherPhoto.startsWith(OWN_STORAGE) ? params.otherPhoto : undefined,
  }));
  const otherName = other.name;
  const otherPhoto = other.photo;

  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const loadRef = useRef<() => void>(() => {});
  const insets = useSafeAreaInsets();
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const [canShareContact, setCanShareContact] = useState(false);
  // a teacher who blocked this student (teacher-blocks.js): no new messages
  const [blockedByTeacher, setBlockedByTeacher] = useState(false);
  // a teacher's own chat: the student they can block, and whether they did
  const [studentId, setStudentId] = useState<string | null>(null);
  const [studentBlocked, setStudentBlocked] = useState(false);
  const [blockOpen, setBlockOpen] = useState(false);
  const [reporting, setReporting] = useState<Message | null>(null);
  // the message being edited in the box below (long-press -> Düzenle)
  const [editingId, setEditingId] = useState<string | null>(null);
  const isAdmin = !!profile?.is_admin;
  const listRef = useRef<FlatList<Message>>(null);
  // the voice-message panel (design 3)
  const [recorderOpen, setRecorderOpen] = useState(false);
  // a held message (design 2): the menu, the answer being written, the reactions
  const [menu, setMenu] = useState<{ item: Message; anchor: { x: number; y: number; width: number; height: number } } | null>(null);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [reactions, setReactions] = useState<Reaction[]>([]);
  const bubbleRefs = useRef<Record<string, PressableInstance | null>>({});
  // the answered message, briefly outlined after jumping to it
  const [flashId, setFlashId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const inputRef = useRef<TextInputInstance>(null);
  // what was in the box before an edit started
  const draftRef = useRef('');
  // a student's teacher: the header opens their profile
  const [otherTeacherId, setOtherTeacherId] = useState<string | null>(null);
  // what the big header shows about them (masked_profiles, migration_133.sql)
  const [otherTeacherInfo, setOtherTeacherInfo] = useState<{ country: string | null; lastActiveAt: string | null }>({ country: null, lastActiveAt: null });
  // reading older messages: the header folds into a thin bar
  const [scrolledUp, setScrolledUp] = useState(false);
  // the round button is a microphone with nothing typed, "send" with text
  const hasText = !!text.trim();
  // files picked to send (design 3): they wait in a tray above the box
  const [dialOpen, setDialOpen] = useState(false);
  const [pending, setPending] = useState<PendingFile[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [failedKeys, setFailedKeys] = useState<string[]>([]);
  const hasContent = hasText || pending.length > 0;
  // The round button's icon comes straight from what's in the box - a
  // microphone, or an arrow once there's something to send. It used to be
  // two icons cross-faded by an animation; on a phone that animation could
  // stay on "arrow" after a message went (the icons were swapped for a
  // spinner meanwhile), and the microphone was gone. Now the animation is
  // only a small pop when the icon changes.
  const sendIcon: 'mic' | 'arrow-up' | 'checkmark' = editingId ? 'checkmark' : hasContent ? 'arrow-up' : 'mic';
  const iconPop = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    iconPop.setValue(0.6);
    Animated.spring(iconPop, { toValue: 1, friction: 5, tension: 180, useNativeDriver: false }).start();
  }, [sendIcon, iconPop]);
  const clipTurn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.spring(clipTurn, { toValue: dialOpen ? 1 : 0, friction: 7, tension: 160, useNativeDriver: false }).start();
  }, [dialOpen, clipTurn]);
  const headerSpace = chatHeaderSpace(!!otherTeacherId) + 12;
  // the message box's height: the attach buttons rise from just above it
  const [composerHeight, setComposerHeight] = useState(84);
  useLightStatusBar();

  useEffect(() => {
    if (!profile) return;

    let active = true;
    const myId = profile.id;

    function load() {
      getMessages(id).then((data) => {
        if (!active) return;
        setLoading(false);
        if (data === null) {
          // what is already on screen stays; an empty screen says it failed
          // (it used to look like a conversation with no messages)
          setLoadError(true);
          return;
        }
        setLoadError(false);
        // a message that came in live while this was loading stays
        setMessages((prev) => {
          const ids = new Set(data.map((m) => m.id));
          const last = data.length ? data[data.length - 1].createdAt : '';
          return [...data, ...prev.filter((m) => !ids.has(m.id) && m.createdAt > last)];
        });
        markMessagesRead(id, myId);
        getReactions(id).then((list) => {
          if (active) setReactions(list);
        });
        // once more, straight to the newest message, after the first layout
        // (the animated jump could stop short while pictures loaded)
        setTimeout(() => {
          if (atEnd.current) listRef.current?.scrollToEnd({ animated: false });
        }, 350);
      });
    }
    loadRef.current = () => {
      setLoading(true);
      load();
    };
    load();

    const channel = subscribeToMessages(
      id,
      (message) => {
        setMessages((prev) => (prev.some((m) => m.id === message.id) ? prev : [...prev, message]));
        if (message.senderId !== myId) markMessagesRead(id, myId);
      },
      (message, hasBody) =>
        setMessages((prev) => prev.map((m) => (m.id === message.id ? (hasBody ? message : { ...message, body: m.body }) : m))),
      // an admin's message removed for good
      (messageId) => setMessages((prev) => prev.filter((m) => m.id !== messageId)),
      load
    );

    const reactionsChannel = subscribeToReactions(id, () => {
      getReactions(id).then((list) => {
        if (active) setReactions(list);
      });
    });

    // the live connection drops while the app is in the background, and
    // whatever arrived meanwhile never showed up in the open chat - read
    // the conversation again when the app comes back
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') load();
    });

    return () => {
      active = false;
      appState.remove();
      supabase.removeChannel(channel);
      supabase.removeChannel(reactionsChannel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, profile?.id]);

  // the message box sits above the iPhone's home indicator, and right on
  // top of the keyboard while it's open
  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvent, () => setKeyboardOpen(true));
    const hide = Keyboard.addListener(hideEvent, () => setKeyboardOpen(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  function goBack() {
    // opened from a notification with nothing under it: back goes to Messages
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)/messages');
  }

  // Figure out the other participant once we know the conversation, so we
  // can check whether contact info is allowed (a real booking together).
  useEffect(() => {
    if (!profile) return;

    supabase
      .from('conversations')
      .select('*')
      .eq('id', id)
      .maybeSingle()
      .then(({ data, error }) => {
        if (!data) {
          // not one of this user's conversations: nothing from the link stays
          if (!error) setOther({});
          return;
        }
        const otherId = data.student_id === profile.id ? data.teacher_id : data.student_id;
        // the other side as the database shows them (a teacher's name
        // already short, "Ayşe Y.") - not as the link says
        supabase
          .from('masked_profiles')
          .select('name, photo_url, role, status, country, last_active_at')
          .eq('id', otherId)
          .maybeSingle()
          .then(({ data: person }) => {
            if (!person) return;
            // only an approved teacher has a profile page to open
            setOtherTeacherId(profile.role === 'student' && person.role === 'teacher' && person.status === 'approved' ? otherId : null);
            setOtherTeacherInfo({ country: person.country || null, lastActiveAt: person.last_active_at || null });
            setOther({
              name: person.name || undefined,
              photo: typeof person.photo_url === 'string' && /^https:\/\//i.test(person.photo_url) ? person.photo_url : undefined,
            });
          });
        hasBookingWithOtherParty(profile.id, profile.role, otherId).then(setCanShareContact);
        if (profile.role === 'student') {
          amIBlockedBy(otherId).then((isBlocked) => {
            setBlockedByTeacher(isBlocked);
            if (isBlocked) setWarning(t("Bu öğretmen seni engelledi. Artık ona mesaj gönderemez ya da onunla yeni bir ders rezervasyonu yapamazsın."));
          });
        } else {
          // the teacher's own block stops their messages too (is_pair_blocked
          // in messages_insert_own) - say so instead of "try again"
          if (profile.role === 'teacher' && !profile.is_admin) setStudentId(otherId);
          getBlockedStudents(profile.id).then((blockedIds) => {
            if (!blockedIds.has(otherId)) return;
            setStudentBlocked(true);
            setBlockedByTeacher(true);
            setWarning(t("Bu öğrenciyi engelledin. Ona mesaj göndermek için önce engelini kaldır."));
          });
        }
      });
  }, [id, profile]);

  // until when the list's scroll events are its own jump to the newest
  // message, not the user's: those never fold the header
  const autoScrollUntil = useRef(0);
  // at the newest message: only then does the list follow what comes in.
  // Someone reading older ones was thrown back down by every reaction.
  const atEnd = useRef(true);
  // until when the scroll events are a jump to a quoted message
  const jumpUntil = useRef(0);
  const scrollToEnd = useCallback(() => {
    atEnd.current = true;
    // jumping to the newest message: the header opens with it
    autoScrollUntil.current = Date.now() + 900;
    setScrolledUp(false);
    requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
  }, []);

  // folds a little way up from the newest message, opens right at it
  function trackScroll(e: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }) {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const fromEnd = contentSize.height - layoutMeasurement.height - contentOffset.y;
    if (Date.now() < autoScrollUntil.current) {
      if (fromEnd <= 24) setScrolledUp(false);
      return;
    }
    if (Date.now() >= jumpUntil.current) {
      atEnd.current = fromEnd <= 140;
      if (atEnd.current) setNewBelow(false);
    }
    setScrolledUp((was) => (was ? fromEnd > 24 : fromEnd > 140));
  }

  // a message came in below while older ones are being read
  const [newBelow, setNewBelow] = useState(false);
  const lastId = messages.length ? messages[messages.length - 1].id : null;
  const seenLast = useRef<string | null>(null);
  useEffect(() => {
    if (!lastId || lastId === seenLast.current) return;
    const first = !seenLast.current;
    seenLast.current = lastId;
    const last = messages[messages.length - 1];
    if (first || atEnd.current || last.senderId === profile?.id) {
      setNewBelow(false);
      scrollToEnd();
    } else setNewBelow(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastId, scrollToEnd]);

  // a voice message doesn't play on into a recording, or behind another screen
  useEffect(() => {
    if (recorderOpen) pauseVoice();
  }, [recorderOpen]);
  useFocusEffect(useCallback(() => () => pauseVoice(), []));

  // Holding a message (design 2): the menu over the frosted conversation.
  // Any message that isn't deleted - your own also gets Düzenle / Sil.
  function openMenu(item: Message) {
    const node = bubbleRefs.current[item.id];
    if (!node) return;
    press();
    Keyboard.dismiss();
    node.measureInWindow((x, y, width, height) => setMenu({ item, anchor: { x, y, width, height } }));
  }

  function menuActions(item: Message): MenuAction[] {
    const list: MenuAction[] = [];
    if (!blockedByTeacher) list.push({ key: 'reply', label: t("Yanıtla"), icon: 'arrow-undo-outline' });
    if (item.body) list.push({ key: 'copy', label: t("Kopyala"), icon: 'copy-outline' });
    if (canEditMessage(item, profile?.id, isAdmin)) list.push({ key: 'edit', label: t("Düzenle"), icon: 'create-outline' });
    if (profile && item.senderId !== profile.id) list.push({ key: 'report', label: t("Bildir"), icon: 'flag-outline' });
    if (canDeleteMessage(item, profile?.id)) list.push({ key: 'delete', label: t("Sil"), icon: 'trash-outline', destructive: true });
    return list;
  }

  function onMenuAction(item: Message, key: string) {
    if (key === 'reply') {
      setEditingId(null);
      setReplyTo(item);
      setTimeout(() => inputRef.current?.focus(), 50);
    } else if (key === 'copy') {
      Clipboard.setStringAsync(item.body)
        .then(() => showToast(t("Kopyalandı")))
        .catch(() => {});
    } else if (key === 'edit') {
      setReplyTo(null);
      startEdit(item);
    } else if (key === 'delete') {
      handleDelete(item);
    } else if (key === 'report') {
      // after the menu's own window is gone: an iPhone drops a second one
      // opened while the first is closing
      setTimeout(() => setReporting(item), 350);
    }
  }

  async function sendReport(item: Message, reason: (typeof MESSAGE_REPORT_REASONS)[number]['value'], note: string): Promise<string | null> {
    if (!profile) return null;
    const result = await reportMessage(item, id, profile.id, reason, note);
    if (result === 'failed') return t("Bildirim gönderilemedi, tekrar dene.");
    setReporting(null);
    showToast(result === 'already' ? t("Bu mesajı zaten bildirdin") : t("ARMUS ekibine bildirildi"));
    return null;
  }

  async function confirmBlock(reason: (typeof BLOCK_REASONS)[number]['value'], note: string): Promise<string | null> {
    if (!profile || !studentId) return null;
    const result = await blockStudent(profile.id, studentId, reason, note || undefined);
    if (!result.ok) return result.isAdmin ? t("ARMUS ekibi engellenemez.") : t("İşlem başarısız oldu, tekrar dene.");
    setBlockOpen(false);
    setStudentBlocked(true);
    setBlockedByTeacher(true);
    setWarning(t("Bu öğrenciyi engelledin. Ona mesaj göndermek için önce engelini kaldır."));
    const lessons =
      result.failedCount > 0
        ? t("Aranızdaki bazı dersler iptal edilemedi. Ders listesinden kendin iptal et.")
        : result.cancelledCount > 0
          ? t("Bu öğrenciyle aranızdaki {0} ders otomatik iptal edildi ve kendisine ders hakkı olarak geri verildi.", result.cancelledCount)
          : '';
    if (lessons) setTimeout(() => notify(t("Öğrenci engellendi"), lessons), 400);
    return null;
  }

  async function handleUnblock() {
    if (!profile || !studentId) return;
    if (!(await confirmAsync(t("Engeli Kaldır"), t("Bu öğrencinin engelini kaldırmak istediğine emin misin?"), t("Engeli Kaldır")))) return;
    if (!(await unblockStudent(profile.id, studentId))) {
      setWarning(t("İşlem başarısız oldu, tekrar dene."));
      return;
    }
    setStudentBlocked(false);
    setBlockedByTeacher(false);
    setWarning(null);
  }

  function showToast(text: string) {
    setToast(text);
    setTimeout(() => setToast((now) => (now === text ? null : now)), 1500);
  }

  // one emoji per person: the same one again takes it back
  async function toggleReaction(messageId: string, emoji: string) {
    select();
    if (!profile || blockedByTeacher) return;
    const myId = profile.id;
    const before = reactions;
    const mine = before.find((r) => r.messageId === messageId && r.userId === myId);
    const removing = mine?.emoji === emoji;
    setReactions([...before.filter((r) => !(r.messageId === messageId && r.userId === myId)), ...(removing ? [] : [{ messageId, userId: myId, emoji }])]);
    const ok = removing ? await removeReaction(messageId, myId) : await setReaction(messageId, myId, emoji);
    if (!ok) {
      setReactions(before);
      setWarning(t("Tepki gönderilemedi. Tekrar dene."));
    }
  }

  // a message in one line: its text, or what it is
  function snippetOf(m: Message) {
    if (m.deletedAt) return t("Bu mesaj silindi");
    return m.body || attachmentPreviewLabel(m.attachmentType);
  }

  // tapping a quote: to the answered message, outlined for a moment
  function jumpTo(messageId: string) {
    const index = messages.findIndex((m) => m.id === messageId);
    if (index < 0) return;
    autoScrollUntil.current = 0;
    atEnd.current = false;
    jumpUntil.current = Date.now() + 1600;
    listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.35 });
    setFlashId(messageId);
    setTimeout(() => setFlashId((now) => (now === messageId ? null : now)), 1400);
  }

  function startEdit(item: Message) {
    setWarning(null);
    // a half-written message comes back once the edit is done
    if (!editingId) draftRef.current = text;
    setEditingId(item.id);
    setText(item.body);
  }

  function cancelEdit() {
    setEditingId(null);
    setText(draftRef.current);
    draftRef.current = '';
  }

  async function handleDelete(item: Message) {
    const ok = await confirmAsync(
      t("Bu mesaj silinsin mi?"),
      isAdmin
        ? t("Mesaj karşı taraftan da tamamen kaldırılır.")
        : t("Karşı taraf yerinde “Bu mesaj silindi” görür."),
      t("Sil"),
      true
    );
    if (!ok) return;
    const result = await deleteMessage(item.id);
    if (!result) {
      setWarning(t("Mesaj silinemedi."));
      return;
    }
    if (editingId === item.id) cancelEdit();
    if (result === 'removed') {
      const rest = messages.filter((m) => m.id !== item.id);
      setMessages(rest);
      // it was the only message: the conversation is gone too
      if (!rest.length) goBack();
      return;
    }
    setMessages((prev) =>
      prev.map((m) =>
        m.id === item.id ? { ...m, body: '', attachmentUrl: null, attachmentType: null, deletedAt: new Date().toISOString() } : m
      )
    );
  }

  async function saveEdit(messageId: string, body: string) {
    if (!canShareContact && messageViolatesContactPolicy(body)) {
      setWarning(t("Bu mesaj gönderilemedi: platform dışı iletişim bilgisi paylaşımı henüz yasak."));
      return;
    }
    setSending(true);
    const result = await editMessage(messageId, body);
    setSending(false);
    if (result && typeof result === 'object') {
      setMessages((prev) => prev.map((m) => (m.id === result.id ? result : m)));
      cancelEdit();
      setWarning(null);
      return;
    }
    if (result === 'expired') {
      cancelEdit();
      setWarning(t("Bu mesajı düzenleme süresi doldu (gönderildikten sonraki 15 dakika içinde düzenlenebilir)."));
      return;
    }
    if (result === 'deleted') cancelEdit();
    setWarning(t("Mesaj düzenlenemedi."));
  }

  // a recorded voice message: uploaded into this conversation's folder,
  // then sent as a message with no text (as on the website)
  async function sendVoice(uri: string): Promise<boolean> {
    if (!profile || blockedByTeacher) return false;
    const url = await uploadVoiceMessage(id, profile.id, uri);
    if (!url) return false;
    // the answered message stays picked until this has gone out: a second
    // try went without it
    const replyId = replyTo?.id ?? null;
    const result = await sendMessage(id, profile.id, '', { url, type: 'audio' }, replyId);
    if (!result || result === 'blocked') return false;
    if (replyId) setReplyTo(null);
    setWarning(null);
    setMessages((prev) => (prev.some((m) => m.id === result.id) ? prev : [...prev, result]));
    return true;
  }

  // Kamera / Galeri / Belge: what was picked goes into the tray
  async function pickFrom(source: AttachSource) {
    setDialOpen(false);
    const room = 5 - pending.length;
    if (room <= 0) {
      setWarning(t("En fazla 5 dosyayı birlikte gönderebilirsin."));
      return;
    }
    const picked: PendingFile[] = [];
    const stamp = Date.now();
    try {
      if (source === 'document') {
        const res = await DocumentPicker.getDocumentAsync({ type: 'application/pdf', copyToCacheDirectory: true, multiple: false });
        if (res.canceled) return;
        res.assets.forEach((a, i) =>
          picked.push({ key: `${stamp}-${i}`, kind: 'file', uri: a.uri, name: a.name || 'Belge.pdf', mimeType: a.mimeType || 'application/pdf', size: a.size ?? undefined })
        );
      } else {
        if (source === 'camera') {
          const permission = await ImagePicker.requestCameraPermissionsAsync();
          if (!permission.granted) {
            setWarning(t("Fotoğraf çekmek için kamera izni gerekiyor. Ayarlar'dan izin verebilirsin."));
            return;
          }
        }
        const options: ImagePicker.ImagePickerOptions = {
          mediaTypes: ['images', 'videos'],
          quality: 1,
          videoMaxDuration: 180,
          // an iPhone's HEIC / HEVC as JPEG / H.264, which every browser shows
          preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
        };
        const res =
          source === 'camera'
            ? await ImagePicker.launchCameraAsync(options)
            : await ImagePicker.launchImageLibraryAsync({ ...options, allowsMultipleSelection: true, selectionLimit: room });
        if (res.canceled) return;
        res.assets.forEach((a, i) =>
          picked.push({
            key: `${stamp}-${i}`,
            kind: a.type === 'video' ? 'video' : 'image',
            uri: a.uri,
            name: a.fileName || (a.type === 'video' ? 'video.mp4' : 'foto.jpg'),
            mimeType: a.mimeType || (a.type === 'video' ? 'video/mp4' : 'image/jpeg'),
            size: a.fileSize,
            duration: a.duration ? a.duration / 1000 : undefined,
            width: a.width,
            height: a.height,
          })
        );
      }
    } catch {
      setWarning(t("Dosya açılamadı. Tekrar dene."));
      return;
    }
    // a video over 25MB, a PDF over 10MB: said now, not after waiting for the upload
    const tooBig = picked.find((f) => overLimit(f));
    if (tooBig) setWarning(t("Dosya çok büyük (en fazla {0} MB).", overLimit(tooBig) ?? 0));
    else setWarning(null);
    const fits = picked.filter((f) => !overLimit(f)).slice(0, room);
    if (fits.length) setPending((prev) => [...prev, ...fits]);
  }

  // the tray's files one by one, each as its own message; what's left stays
  async function sendFiles(withText: boolean): Promise<boolean> {
    if (!profile) return false;
    for (const f of pending) {
      setBusyKey(f.key);
      const up = await uploadChatFile(id, profile.id, f);
      // an answer goes with the text, or with the first file when there's none
      const replyId = !withText && f === pending[0] ? replyTo?.id ?? null : null;
      const result = up && up !== 'too_big' ? await sendMessage(id, profile.id, '', up, replyId) : null;
      if (replyId && result && result !== 'blocked') setReplyTo(null);
      if (!result || result === 'blocked') {
        setBusyKey(null);
        setFailedKeys((prev) => (prev.includes(f.key) ? prev : [...prev, f.key]));
        setWarning(
          up === 'too_big'
            ? t("Dosya çok büyük (en fazla {0} MB).", FILE_LIMIT_MB[f.kind])
            : result === 'blocked'
              ? t("Belge gönderilemedi: adında telefon numarası, e-posta veya platform dışı iletişim bilgisi var. Adını değiştirip tekrar dene.")
              : t("Dosya gönderilemedi. Tekrar dene.")
        );
        return false;
      }
      setMessages((prev) => (prev.some((m) => m.id === result.id) ? prev : [...prev, result]));
      setPending((prev) => prev.filter((p) => p.key !== f.key));
      setFailedKeys((prev) => prev.filter((k) => k !== f.key));
    }
    setBusyKey(null);
    return true;
  }

  async function handleSend() {
    const body = text.trim();
    if ((!body && !pending.length) || !profile || sending || blockedByTeacher) return;

    if (editingId) {
      if (body) await saveEdit(editingId, body);
      return;
    }

    if (body && !canShareContact && messageViolatesContactPolicy(body)) {
      setWarning(
        t("Bu mesaj gönderilemedi: telefon numarası, e-posta veya WhatsApp/Instagram gibi platform dışı iletişim bilgisi paylaşımı, resmi bir ders rezervasyonu olana kadar yasak. Lütfen yazışmaya ARMUS üzerinden devam et.")
      );
      return;
    }

    setWarning(null);
    setSending(true);
    // the box is free from here on: what's typed while the files upload is
    // the next message. On a failure the text goes back, unless there's
    // already something new in the box.
    setText('');
    const putBack = () => setText((now) => (now.trim() ? now : body));
    // the files first, then the text that went with them
    if (pending.length && !(await sendFiles(!!body))) {
      putBack();
      setSending(false);
      return;
    }
    if (!body) {
      setSending(false);
      return;
    }
    const replyId = replyTo?.id ?? null;
    const result = await sendMessage(id, profile.id, body, undefined, replyId);
    if (replyId && result && result !== 'blocked') setReplyTo(null);
    setSending(false);

    if (result === 'blocked') {
      putBack();
      setWarning(t("Bu mesaj gönderilemedi: platform dışı iletişim bilgisi paylaşımı henüz yasak."));
      return;
    }
    if (!result) {
      putBack();
      setWarning(t("Mesaj gönderilemedi. Tekrar dene."));
      return;
    }
    setMessages((prev) => (prev.some((m) => m.id === result.id) ? prev : [...prev, result]));
  }

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>

      {/* no keyboardVerticalOffset: this view's own layout already starts
          below the header (its parent sits at the top of the screen), and
          the extra 90 left a blank band between the keyboard and the
          message box on iPhone. 'padding' on Android too: an edge-to-edge
          Android app isn't resized for the keyboard any more, so the
          message box ended up under it; where the window is still
          resized, the view no longer overlaps the keyboard and nothing
          is added. */}
      <KeyboardAvoidingView style={styles.body} behavior="padding">
        {/* over the list, not above it: folding it never moves the list */}
        <ChatHeader
          name={capitalizeName(otherName) || t("Kullanıcı")}
          photo={otherPhoto}
          compact={keyboardOpen || scrolledUp || dialOpen}
          onBack={goBack}
          action={
            studentId
              ? { label: studentBlocked ? t("Engeli Kaldır") : t("Engelle"), onPress: studentBlocked ? handleUnblock : () => setBlockOpen(true) }
              : null
          }
          teacher={
            otherTeacherId
              ? {
                  country: teacherCountry(otherTeacherInfo.country, lang),
                  online: isTeacherOnline({ lastActiveAt: otherTeacherInfo.lastActiveAt }),
                  onProfile: () => router.push(`/teacher/${otherTeacherId}`),
                  // no lesson together yet: the trial
                  onBook: () => router.push({ pathname: '/booking/[id]', params: { id: otherTeacherId, type: canShareContact ? 'lesson' : 'trial' } }),
                  onLessons: () => router.dismissTo('/(tabs)/lessons'),
                }
              : null
          }
        />
        {loading && !messages.length ? (
          <ActivityIndicator color={colors.petrol} style={{ marginTop: headerSpace + 28 }} />
        ) : loadError && !messages.length ? (
          <View style={[styles.errorBox, { paddingTop: headerSpace + 36 }]}>
            <Text style={styles.errorText}>{t("Mesajlar yüklenemedi. İnternet bağlantını kontrol edip tekrar dene.")}</Text>
            <Pressable onPress={() => loadRef.current()} style={styles.retryBtn} accessibilityRole="button">
              <Text style={styles.retryText}>{t("Tekrar dene")}</Text>
            </Pressable>
          </View>
        ) : (
          <FlatList
            extraData={t}
            ref={listRef}
            data={messages}
            keyExtractor={(item) => item.id}
            contentContainerStyle={[styles.listContent, { paddingTop: headerSpace }]}
            onContentSizeChange={() => {
              if (atEnd.current) scrollToEnd();
            }}
            scrollEventThrottle={64}
            onScroll={trackScroll}
            onScrollBeginDrag={() => {
              autoScrollUntil.current = 0;
            }}
            onScrollEndDrag={trackScroll}
            onMomentumScrollEnd={trackScroll}
            renderItem={({ item }) => {
              const isMine = item.senderId === profile?.id;
              if (item.deletedAt) {
                return (
                  <View style={[styles.row, isMine && styles.rowMine]}>
                    <View style={[styles.bubble, styles.bubbleDeleted]}>
                      <Text style={styles.deletedText}>
                        🚫 {isMine ? t("Bu mesajı sildin") : t("Bu mesaj silindi")}
                      </Text>
                      <Text style={styles.time}>{formatMessageTime(item.createdAt)}</Text>
                    </View>
                  </View>
                );
              }
              const answered = item.replyToId ? messages.find((m) => m.id === item.replyToId) ?? null : null;
              // its reactions, one pill per emoji
              const groups: { emoji: string; count: number; mine: boolean }[] = [];
              for (const r of reactions) {
                if (r.messageId !== item.id) continue;
                const g = groups.find((x) => x.emoji === r.emoji);
                if (g) {
                  g.count += 1;
                  g.mine = g.mine || r.userId === profile?.id;
                } else groups.push({ emoji: r.emoji, count: 1, mine: r.userId === profile?.id });
              }
              return (
                <View style={[styles.row, isMine && styles.rowMine]}>
                  <Pressable
                    ref={(node) => {
                      bubbleRefs.current[item.id] = node;
                    }}
                    onLongPress={() => openMenu(item)}
                    delayLongPress={320}
                    accessibilityHint={t("Seçenekler için basılı tut")}
                    style={({ pressed }) => [
                      styles.bubble,
                      isMine ? styles.bubbleMine : styles.bubbleTheirs,
                      pressed && styles.bubblePressed,
                      (editingId === item.id || replyTo?.id === item.id || flashId === item.id) && styles.bubbleEditing,
                    ]}
                  >
                    {/* the message this one answers: tap to go to it */}
                    {!!item.replyToId && (
                      <Pressable onPress={() => jumpTo(item.replyToId!)} style={[styles.quote, isMine && styles.quoteMine]} accessibilityRole="button">
                        <Text style={[styles.quoteWho, isMine && styles.onRedStrong]} numberOfLines={1}>
                          {answered ? (answered.senderId === profile?.id ? t("Sen") : capitalizeName(otherName) || t("Kullanıcı")) : t("Mesaj")}
                        </Text>
                        <Text style={[styles.quoteText, isMine && styles.onRedSoft]} numberOfLines={2}>
                          {answered ? snippetOf(answered) : t("Bu mesaj artık yok")}
                        </Text>
                      </Pressable>
                    )}
                    {/* a photo or video opens full screen, a voice message
                        plays here (design 3), a PDF opens in the browser */}
                    {item.attachmentUrl && item.attachmentType === 'image' && <PhotoAttachment url={item.attachmentUrl} />}
                    {item.attachmentUrl && item.attachmentType === 'audio' && (
                      <VoiceCard id={item.id} url={item.attachmentUrl} mine={isMine} />
                    )}
                    {item.attachmentUrl && item.attachmentType === 'video' && <VideoAttachment url={item.attachmentUrl} />}
                    {item.attachmentUrl && item.attachmentType === 'file' && <FileAttachment url={item.attachmentUrl} mine={isMine} />}
                    {!!item.body && (
                      <Text style={[styles.bubbleText, isMine && styles.bubbleTextMine, !!item.attachmentUrl && { marginTop: 6 }]}>{item.body}</Text>
                    )}
                    {/* when it was sent - the website shows this on every message */}
                    <Text style={[styles.time, isMine && styles.timeMine]}>
                      {formatMessageTime(item.createdAt)}
                      {item.editedAt ? ` ${t("(düzenlendi)")}` : ''}
                    </Text>
                  </Pressable>
                  {groups.length > 0 && (
                    <View style={styles.reacts}>
                      {groups.map((g) => (
                        <Pressable
                          key={g.emoji}
                          onPress={() => toggleReaction(item.id, g.emoji)}
                          disabled={blockedByTeacher}
                          style={[styles.react, g.mine && styles.reactMine]}
                          accessibilityRole="button"
                          accessibilityLabel={`${g.emoji} ${g.count}`}
                          accessibilityState={{ selected: g.mine }}
                        >
                          <Text style={styles.reactEmoji} maxFontSizeMultiplier={1.2}>
                            {g.emoji}
                          </Text>
                          {g.count > 1 && <Text style={[styles.reactCount, g.mine && styles.reactCountMine]}>{g.count}</Text>}
                        </Pressable>
                      ))}
                    </View>
                  )}
                </View>
              );
            }}
            ListEmptyComponent={
              <Text style={styles.empty}>{t("Henüz mesaj yok, ilk mesajı sen gönder.")}</Text>
            }
            // a quote's message not drawn yet: near it first, then to it
            onScrollToIndexFailed={(info) => {
              listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: true });
              setTimeout(() => listRef.current?.scrollToIndex({ index: info.index, animated: true, viewPosition: 0.35 }), 350);
            }}
          />
        )}

        {newBelow && (
          <View style={styles.newBelowRow} pointerEvents="box-none">
            <Pressable
              onPress={() => {
                setNewBelow(false);
                scrollToEnd();
              }}
              style={({ pressed }) => [styles.newBelow, pressed && { opacity: 0.85 }]}
              accessibilityRole="button"
            >
              <Text style={styles.newBelowText}>{t("Yeni mesaj")}</Text>
              <Ionicons name="arrow-down" size={15} color={colors.onRed} />
            </Pressable>
          </View>
        )}

        {warning && <Text style={styles.warning}>{warning}</Text>}

        {/* the attach buttons, over the conversation down to the message box:
            inside a layer this big, not hanging out of the box (Android takes
            no touches outside a view's own frame - they showed there but
            couldn't be tapped) */}
        <View style={[styles.dialLayer, { bottom: composerHeight }]} pointerEvents={dialOpen ? 'box-none' : 'none'}>
          {dialOpen && <Pressable style={styles.veil} onPress={() => setDialOpen(false)} accessibilityRole="button" accessibilityLabel={t("Kapat")} />}
          <AttachDial open={dialOpen} onPick={pickFrom} />
        </View>

        {/* "Yanıtla": the message being answered, above the box */}
        {!!replyTo && !editingId && (
          <View style={styles.replyBar}>
            <View style={styles.replyLine} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.replyWho} numberOfLines={1}>
                {t("Yanıtlanıyor · {0}", replyTo.senderId === profile?.id ? t("Sen") : capitalizeName(otherName) || t("Kullanıcı"))}
              </Text>
              <Text style={styles.replyText} numberOfLines={1}>
                {snippetOf(replyTo)}
              </Text>
            </View>
            <Pressable onPress={() => setReplyTo(null)} style={styles.replyClose} hitSlop={8} accessibilityRole="button" accessibilityLabel={t("Vazgeç")}>
              <Ionicons name="close" size={16} color={colors.champagneText} />
            </Pressable>
          </View>
        )}

        {editingId && (
          <View style={styles.editBar}>
            <Text style={styles.editBarText}>{t("Mesajı düzenliyorsun")}</Text>
            <Pressable onPress={cancelEdit} hitSlop={8} accessibilityRole="button">
              <Text style={styles.editBarCancel}>{t("Vazgeç")}</Text>
            </Pressable>
          </View>
        )}

        <View style={styles.composer} onLayout={(e) => setComposerHeight(e.nativeEvent.layout.height)}>
        <AttachTray files={pending} busyKey={busyKey} failedKeys={failedKeys} onRemove={(key) => {
          setPending((prev) => prev.filter((f) => f.key !== key));
          setFailedKeys((prev) => prev.filter((k) => k !== key));
        }} />
        <View style={[styles.inputRow, { paddingBottom: keyboardOpen ? 10 : Math.max(14, insets.bottom + 6) }]}>
          <View style={styles.field}>
            {!editingId && (
              <Pressable
                onPress={() => {
                  Keyboard.dismiss();
                  setDialOpen((v) => !v);
                }}
                disabled={blockedByTeacher || sending}
                style={styles.clip}
                hitSlop={4}
                accessibilityRole="button"
                accessibilityLabel={t("Dosya ekle")}
              >
                <Animated.View style={{ transform: [{ rotate: clipTurn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '45deg'] }) }] }}>
                  <Ionicons name="attach" size={24} color={dialOpen ? colors.red : colors.champagneText} style={{ transform: [{ rotate: '45deg' }] }} />
                </Animated.View>
              </Pressable>
            )}
            <TextInput
              ref={inputRef}
              value={text}
              onChangeText={setText}
              placeholder={t("Mesaj yaz...")}
              placeholderTextColor={colors.faint}
              style={styles.input}
              multiline
              // the database's own limit
              maxLength={10000}
              editable={!blockedByTeacher}
            />
          </View>
          {/* nothing typed: the microphone (a voice message); text: send */}
          <Pressable
            onPress={hasContent || editingId ? handleSend : () => setRecorderOpen(true)}
            disabled={sending || blockedByTeacher || (!!editingId && !hasText)}
            style={({ pressed }) => [styles.roundBtn, (sending || blockedByTeacher) && styles.sendBtnDisabled, pressed && styles.roundBtnPressed]}
            accessibilityRole="button"
            accessibilityLabel={editingId ? t("Kaydet") : hasContent ? t("Gönder") : t("Sesli mesaj kaydet")}
          >
            {sending ? (
              <ActivityIndicator color={colors.onRed} />
            ) : (
              <Animated.View style={{ transform: [{ scale: iconPop }] }}>
                <Ionicons name={sendIcon} size={sendIcon === 'mic' ? 22 : 23} color={colors.onRed} />
              </Animated.View>
            )}
          </Pressable>
        </View>
        </View>
      </KeyboardAvoidingView>

      {recorderOpen && <VoiceRecorder onClose={() => setRecorderOpen(false)} onSend={(uri) => sendVoice(uri)} />}

      {!!reporting && (
        <ReasonSheet
          title={t("Mesajı Bildir")}
          text={t("Bu mesajı ARMUS ekibine neden bildiriyorsun?")}
          reasons={MESSAGE_REPORT_REASONS}
          confirmLabel={t("Bildir")}
          onConfirm={(reason, note) => sendReport(reporting, reason, note)}
          onClose={() => setReporting(null)}
        />
      )}
      {blockOpen && (
        <ReasonSheet
          title={t("Öğrenciyi Engelle")}
          text={t("Engellersen bu öğrenci seninle yeni bir ders rezervasyonu yapamaz, sana mesaj gönderemez ve aranızdaki henüz başlamamış dersler otomatik iptal edilip kendisine ders hakkı olarak geri verilir.")}
          reasons={BLOCK_REASONS}
          confirmLabel={t("Engelle")}
          onConfirm={confirmBlock}
          onClose={() => setBlockOpen(false)}
        />
      )}

      {!!toast && (
        <View pointerEvents="none" style={[styles.toast, { bottom: composerHeight + Math.max(insets.bottom, 12) + 16 }]}>
          <Text style={styles.toastText}>{toast}</Text>
        </View>
      )}

      {/* a held message (design 2) */}
      {!!menu && (
        <MessageMenu
          anchor={menu.anchor}
          mine={menu.item.senderId === profile?.id}
          bubbleStyle={[styles.bubble, menu.item.senderId === profile?.id ? styles.bubbleMine : styles.bubbleTheirs, { maxWidth: undefined }]}
          myReaction={reactions.find((r) => r.messageId === menu.item.id && r.userId === profile?.id)?.emoji ?? null}
          canReact={!blockedByTeacher}
          actions={menuActions(menu.item)}
          onReact={(emoji) => toggleReaction(menu.item.id, emoji)}
          onAction={(key) => onMenuAction(menu.item, key)}
          onClose={() => setMenu(null)}
        >
          {menu.item.attachmentType === 'image' && menu.item.attachmentUrl ? (
            <Photo uri={menu.item.attachmentUrl} style={styles.menuPhoto} />
          ) : menu.item.attachmentType ? (
            <Text style={[styles.bubbleText, menu.item.senderId === profile?.id && styles.bubbleTextMine, { fontFamily: fonts.bodySemibold }]}>
              {attachmentPreviewLabel(menu.item.attachmentType)}
            </Text>
          ) : null}
          {!!menu.item.body && (
            <Text style={[styles.bubbleText, menu.item.senderId === profile?.id && styles.bubbleTextMine, !!menu.item.attachmentType && { marginTop: 6 }]}>
              {menu.item.body}
            </Text>
          )}
          <Text style={[styles.time, menu.item.senderId === profile?.id && styles.timeMine]}>{formatMessageTime(menu.item.createdAt)}</Text>
        </MessageMenu>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  // the status bar runs into the petrol header; the conversation sits on the ground
  screen: {
    flex: 1,
    backgroundColor: colors.petrol,
  },
  body: { flex: 1, backgroundColor: colors.bg },
  listContent: {
    paddingHorizontal: 16,
    // paddingTop: the header's height, set where it's used
    paddingBottom: 14,
    flexGrow: 1,
  },
  // floats just above the message box, over the list
  newBelowRow: { height: 0, alignItems: 'center', zIndex: 3 },
  newBelow: {
    position: 'absolute',
    bottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 36,
    paddingHorizontal: 14,
    borderRadius: 8,
    backgroundColor: colors.petrol,
  },
  newBelowText: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: colors.onRed },
  // a bubble with its reactions under it
  row: {
    marginBottom: 10,
    alignItems: 'flex-start',
  },
  rowMine: {
    alignItems: 'flex-end',
  },
  bubblePressed: {
    transform: [{ scale: 0.98 }],
    opacity: 0.92,
  },
  quote: {
    marginBottom: 7,
    marginHorizontal: -4,
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 6,
    backgroundColor: colors.champagne,
    borderLeftWidth: 3,
    borderLeftColor: colors.petrol,
  },
  quoteMine: {
    backgroundColor: 'rgba(255,255,255,0.14)',
    borderLeftColor: '#ffffff',
  },
  quoteWho: { fontFamily: fonts.bodyBold, fontSize: 12.5, color: colors.petrol },
  quoteText: { fontFamily: fonts.body, fontSize: 13.5, lineHeight: 18, color: colors.champagneText, marginTop: 1 },
  onRedStrong: { color: '#ffffff' },
  onRedSoft: { color: 'rgba(255,255,255,0.85)' },
  reacts: { flexDirection: 'row', gap: 4, marginTop: -6, paddingHorizontal: 10, zIndex: 1 },
  react: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    height: 26,
    paddingHorizontal: 8,
    borderRadius: 6,
    backgroundColor: colors.panel,
    borderWidth: 1.5,
    borderColor: colors.border,
  },
  reactMine: { borderColor: colors.petrol, backgroundColor: colors.petrolSoft },
  reactEmoji: { fontSize: 14 },
  reactCount: { fontFamily: fonts.bodyBold, fontSize: 12, color: colors.champagneText },
  reactCountMine: { color: colors.petrol },
  replyBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: colors.panel,
    borderTopWidth: 1,
    borderTopColor: colors.borderSoft,
  },
  replyLine: { width: 3, alignSelf: 'stretch', borderRadius: 2, backgroundColor: colors.petrol },
  replyWho: { fontFamily: fonts.bodyBold, fontSize: 12.5, color: colors.petrol },
  replyText: { fontFamily: fonts.body, fontSize: 13, color: colors.champagneText, marginTop: 1 },
  replyClose: { width: 28, height: 28, borderRadius: 8, backgroundColor: colors.champagne, alignItems: 'center', justifyContent: 'center' },
  toast: {
    position: 'absolute',
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#141416',
    zIndex: 10,
  },
  toastText: { fontFamily: fonts.bodySemibold, fontSize: 13.5, color: '#ffffff' },
  menuPhoto: { width: '100%', aspectRatio: 1, borderRadius: 6, backgroundColor: colors.panel2 },
  bubble: {
    maxWidth: '78%',
    borderRadius: radius.lg,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  // their messages white, mine red with cream text
  bubbleTheirs: {
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderBottomLeftRadius: 4,
  },
  bubbleMine: {
    backgroundColor: colors.dark,
    borderBottomRightRadius: 4,
  },
  bubbleText: {
    fontFamily: fonts.body,
    fontSize: 14.5,
    color: colors.ink,
    lineHeight: 20,
  },
  bubbleTextMine: {
    color: colors.onRed,
  },
  // deleted by its sender: an outline where the bubble was
  bubbleDeleted: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.border,
  },
  deletedText: {
    fontFamily: fonts.body,
    fontStyle: 'italic',
    fontSize: 13.5,
    color: colors.muted,
  },
  bubbleEditing: {
    borderWidth: 2,
    borderColor: colors.goldDot,
  },
  editBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: colors.goldPale,
    borderTopWidth: 1,
    borderTopColor: colors.borderSoft,
  },
  editBarText: {
    fontFamily: fonts.bodySemibold,
    fontSize: 13,
    color: colors.ink,
  },
  editBarCancel: {
    fontFamily: fonts.bodyBold,
    fontSize: 13,
    color: colors.goldText,
  },
  time: {
    fontFamily: fonts.body,
    fontSize: 10.5,
    color: colors.faint,
    marginTop: 4,
    alignSelf: 'flex-end',
  },
  timeMine: {
    color: 'rgba(255,255,255,0.6)',
  },
  errorBox: {
    flex: 1,
    alignItems: 'center',
    paddingHorizontal: 28,
    paddingTop: 48,
    gap: 14,
  },
  errorText: {
    fontFamily: fonts.body,
    fontSize: 14,
    lineHeight: 20,
    color: colors.muted,
    textAlign: 'center',
  },
  retryBtn: {
    height: 40,
    borderRadius: 8,
    paddingHorizontal: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.dark,
  },
  retryText: {
    fontFamily: fonts.bodyBold,
    fontSize: 13.5,
    color: colors.onRed,
  },
  empty: {
    fontFamily: fonts.body,
    fontSize: 14,
    color: colors.muted,
    textAlign: 'center',
    marginTop: 40,
  },
  warning: {
    fontFamily: fonts.body,
    fontSize: 12.5,
    color: colors.goldText,
    backgroundColor: colors.goldPale,
    borderRadius: radius.md,
    padding: 12,
    marginHorizontal: 16,
    marginBottom: 8,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 14,
    backgroundColor: colors.panel,
  },
  // the tray and the box, with the attach buttons rising above them
  composer: {
    zIndex: 3,
    backgroundColor: colors.panel,
    borderTopWidth: 1,
    borderTopColor: colors.borderSoft,
  },
  dialLayer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 5,
  },
  veil: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(255,255,255,0.6)',
    zIndex: 2,
  },
  // design 3: a soft field with the paperclip, and the round red button next to it
  field: {
    flex: 1,
    minHeight: 48,
    borderRadius: 10,
    backgroundColor: '#f4f4f6',
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  clip: {
    width: 42,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 2,
  },
  input: {
    flex: 1,
    minHeight: 48,
    maxHeight: 120,
    paddingHorizontal: 16,
    paddingTop: 13,
    paddingBottom: 13,
    fontFamily: fonts.body,
    fontSize: 15,
    color: colors.ink,
  },
  roundBtn: {
    width: 48,
    height: 48,
    borderRadius: 10,
    backgroundColor: colors.red,
    alignItems: 'center',
    justifyContent: 'center',
  },
  roundBtnPressed: {
    transform: [{ scale: 0.93 }],
  },
  sendBtnDisabled: {
    opacity: 0.5,
  },
});
