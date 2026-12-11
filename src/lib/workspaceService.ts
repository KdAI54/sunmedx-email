import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';
import { clampStr, LIMITS, randomId, REGEX, slugify, todayDateStr } from './validators';
import type {
  AdminUser,
  BookingProfile,
  BookingRequest,
  BusySlot,
  CalendarEvent,
  DeliveryLog,
  DomainConfig,
  DriveFile,
  MailMessage,
  OutboundProvider,
  PublicShare,
  UserProfile,
} from '../types/workspace';

export const PRIMARY_ADMIN_EMAIL = 'info@mail.sunmedx.sbs';
export const PRIMARY_OWNER_NAME = 'SunMedx mail';
export const BOOTSTRAP_ADMIN_EMAILS = ['info@mail.sunmedx.sbs', 'gml87518@gmail.com'] as const;

export function isBootstrapAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  return (BOOTSTRAP_ADMIN_EMAILS as readonly string[]).includes(normalized);
}

export async function ensureWorkspaceProfile(user: User): Promise<UserProfile> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      return snap.data() as UserProfile;
    }

    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const normalizedEmail = (user.email || 'info@mail.sunmedx.sbs').trim().toLowerCase();
    const localPartRaw = normalizedEmail.split('@')[0] || 'info';
    const localPart = localPartRaw.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, LIMITS.LOCAL_PART_MAX) || 'info';
    const isPrimaryOwner = normalizedEmail === PRIMARY_ADMIN_EMAIL;

    const profile: UserProfile = {
      uid: user.uid,
      email: clampStr(user.email || PRIMARY_ADMIN_EMAIL, LIMITS.EMAIL_MAX),
      displayName: clampStr(user.displayName || (isPrimaryOwner ? PRIMARY_OWNER_NAME : ''), LIMITS.NAME_MAX) || localPart,
      activeDomain: 'mail.sunmedx.sbs',
      senderLocalPart: localPart,
      timezone: clampStr(tz, LIMITS.TIMEZONE_MAX),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    await setDoc(ref, profile);

    // Create default domain config doc
    const domainId = 'primary_domain';
    const domainRef = doc(db, 'users', user.uid, 'domains', domainId);
    await setDoc(domainRef, {
      ownerUid: user.uid,
      domainName: 'mail.sunmedx.sbs',
      senderName: profile.displayName,
      senderPrefix: localPart,
      preferredProvider: 'brevo',
      cfRoutingEnabled: true,
      providerVerified: false,
      verificationStatus: 'sandbox',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    return profile;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function updateWorkspaceProfile(
  uid: string,
  updates: Pick<UserProfile, 'displayName' | 'activeDomain' | 'senderLocalPart' | 'timezone'>
): Promise<void> {
  const path = `users/${uid}`;
  try {
    const domain = clampStr(updates.activeDomain.toLowerCase(), LIMITS.DOMAIN_MAX);
    const localPart = clampStr(updates.senderLocalPart.toLowerCase(), LIMITS.LOCAL_PART_MAX);
    if (!REGEX.DOMAIN.test(domain)) throw new Error('Enter a valid custom domain such as sunmedx.sbs.');
    if (!REGEX.LOCAL_PART.test(localPart)) throw new Error('Sender prefix can only contain letters, numbers, dots, underscores, or hyphens.');

    await updateDoc(doc(db, 'users', uid), {
      displayName: clampStr(updates.displayName, LIMITS.NAME_MAX) || 'Sunmedx User',
      activeDomain: domain,
      senderLocalPart: localPart,
      timezone: clampStr(updates.timezone, LIMITS.TIMEZONE_MAX) || 'UTC',
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function saveDomainConfig(
  uid: string,
  domainId: string,
  input: Omit<DomainConfig, 'id' | 'ownerUid' | 'createdAt' | 'updatedAt'>,
  isNew: boolean
): Promise<void> {
  const path = `users/${uid}/domains/${domainId}`;
  try {
    const domainName = clampStr(input.domainName.toLowerCase(), LIMITS.DOMAIN_MAX);
    const senderPrefix = clampStr(input.senderPrefix.toLowerCase(), LIMITS.LOCAL_PART_MAX);
    if (!REGEX.DOMAIN.test(domainName)) throw new Error('Enter a valid domain name (e.g. sunmedx.com).');
    if (!REGEX.LOCAL_PART.test(senderPrefix)) throw new Error('Invalid sender prefix.');

    const ref = doc(db, 'users', uid, 'domains', domainId);
    if (isNew) {
      await setDoc(ref, {
        ownerUid: uid,
        domainName,
        senderName: clampStr(input.senderName, LIMITS.NAME_MAX) || 'Sunmedx Team',
        senderPrefix,
        preferredProvider: input.preferredProvider,
        cfRoutingEnabled: Boolean(input.cfRoutingEnabled),
        providerVerified: Boolean(input.providerVerified),
        verificationStatus: input.verificationStatus,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        domainName,
        senderName: clampStr(input.senderName, LIMITS.NAME_MAX) || 'Sunmedx Team',
        senderPrefix,
        preferredProvider: input.preferredProvider,
        cfRoutingEnabled: Boolean(input.cfRoutingEnabled),
        providerVerified: Boolean(input.providerVerified),
        verificationStatus: input.verificationStatus,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function deleteDomainConfig(uid: string, domainId: string): Promise<void> {
  const path = `users/${uid}/domains/${domainId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'domains', domainId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function createMailMessage(
  uid: string,
  input: Omit<MailMessage, 'id' | 'ownerUid' | 'createdAt' | 'updatedAt'>
): Promise<string> {
  const id = randomId('msg');
  const path = `users/${uid}/messages/${id}`;
  try {
    const bodyText = clampStr(input.bodyText, LIMITS.BODY_MAX);
    const snippet = clampStr(input.snippet || bodyText.replace(/\s+/g, ' '), LIMITS.SNIPPET_MAX);
    const attachmentNames = (input.attachmentNames || []).slice(0, 5).map((n) => clampStr(n, LIMITS.FILE_NAME_MAX));
    const attachmentDriveIds = (input.attachmentDriveIds || []).slice(0, 5).filter((idVal) => REGEX.ID.test(idVal));

    await setDoc(doc(db, 'users', uid, 'messages', id), {
      ownerUid: uid,
      folder: input.folder,
      threadId: REGEX.ID.test(input.threadId) ? input.threadId : randomId('thr'),
      fromEmail: clampStr(input.fromEmail, LIMITS.EMAIL_MAX),
      fromName: clampStr(input.fromName || 'Sunmedx Mail', LIMITS.NAME_MAX),
      toEmail: clampStr(input.toEmail, LIMITS.EMAIL_MAX),
      subject: clampStr(input.subject || '(No Subject)', LIMITS.SUBJECT_MAX),
      snippet,
      bodyText,
      isRead: Boolean(input.isRead),
      isStarred: Boolean(input.isStarred),
      deliveryStatus: input.deliveryStatus,
      attachmentNames,
      attachmentDriveIds,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function triageMailMessage(
  uid: string,
  messageId: string,
  updates: Partial<Pick<MailMessage, 'folder' | 'isRead' | 'isStarred'>>
): Promise<void> {
  const path = `users/${uid}/messages/${messageId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'messages', messageId), {
      ...updates,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateDraftAndMaybeSend(
  uid: string,
  messageId: string,
  updates: Pick<
    MailMessage,
    'folder' | 'toEmail' | 'subject' | 'snippet' | 'bodyText' | 'deliveryStatus' | 'attachmentNames' | 'attachmentDriveIds' | 'isRead'
  >
): Promise<void> {
  const path = `users/${uid}/messages/${messageId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'messages', messageId), {
      folder: updates.folder,
      toEmail: clampStr(updates.toEmail, LIMITS.EMAIL_MAX),
      subject: clampStr(updates.subject || '(No Subject)', LIMITS.SUBJECT_MAX),
      snippet: clampStr(updates.snippet || updates.bodyText.replace(/\s+/g, ' '), LIMITS.SNIPPET_MAX),
      bodyText: clampStr(updates.bodyText, LIMITS.BODY_MAX),
      deliveryStatus: updates.deliveryStatus,
      attachmentNames: updates.attachmentNames.slice(0, 5).map((n) => clampStr(n, LIMITS.FILE_NAME_MAX)),
      attachmentDriveIds: updates.attachmentDriveIds.slice(0, 5).filter((idVal) => REGEX.ID.test(idVal)),
      isRead: Boolean(updates.isRead),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteMailMessagePermanently(uid: string, messageId: string): Promise<void> {
  const path = `users/${uid}/messages/${messageId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'messages', messageId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function recordDeliveryLog(
  uid: string,
  input: Omit<DeliveryLog, 'id' | 'ownerUid' | 'createdAt'>,
  explicitId?: string
): Promise<void> {
  const rawId = explicitId ? explicitId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) : '';
  const id = rawId && REGEX.ID.test(rawId) ? rawId : randomId('log');
  const path = `users/${uid}/deliveryLogs/${id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'deliveryLogs', id), {
      ownerUid: uid,
      provider: input.provider,
      direction: input.direction,
      recipient: clampStr(input.recipient, LIMITS.EMAIL_MAX),
      subject: clampStr(input.subject || '(No Subject)', LIMITS.SUBJECT_MAX),
      status: input.status,
      detail: clampStr(input.detail, 400),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function syncBrevoEventsToFirestore(
  uid: string,
  existingLogIds: Set<string>
): Promise<{ ok: boolean; added: number; totalFetched: number; error?: string }> {
  const res = await fetch('/api/mail/brevo-events');
  const data = (await res.json()) as {
    ok: boolean;
    error?: string;
    events?: Array<{
      event: string;
      email: string;
      subject: string;
      messageId: string;
      date: string;
      from: string;
    }>;
  };
  if (!data.ok) {
    return {
      ok: false,
      added: 0,
      totalFetched: 0,
      error: data.error || 'Unable to sync Brevo events.',
    };
  }
  const events = data.events || [];
  let added = 0;
  for (const evt of events) {
    if (!evt.email || !REGEX.EMAIL.test(evt.email)) continue;
    const keySource = `${evt.messageId || 'msg'}_${evt.event}_${evt.date || evt.email}`;
    const docId = `brevo_${keySource.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 110)}`;
    if (existingLogIds.has(docId)) continue;

    const lowerEvent = evt.event.toLowerCase();
    const mappedStatus: DeliveryLog['status'] =
      lowerEvent.includes('bounce') ||
      lowerEvent.includes('blocked') ||
      lowerEvent.includes('spam') ||
      lowerEvent.includes('invalid') ||
      lowerEvent.includes('error')
        ? 'failed'
        : lowerEvent.includes('deferred')
        ? 'sandbox'
        : 'delivered';

    await recordDeliveryLog(
      uid,
      {
        provider: 'brevo_webhook',
        direction: 'outbound',
        recipient: evt.email,
        subject: evt.subject || '(Brevo Outbound Event)',
        status: mappedStatus,
        detail: `${evt.event}${evt.date ? ` at ${evt.date}` : ''}`,
      },
      docId
    );
    added += 1;
  }
  return { ok: true, added, totalFetched: events.length };
}

export async function saveCalendarEvent(
  uid: string,
  input: Omit<CalendarEvent, 'id' | 'ownerUid' | 'createdAt' | 'updatedAt'>,
  existingId?: string
): Promise<string> {
  const id = existingId || randomId('evt');
  const path = `users/${uid}/calendarEvents/${id}`;
  try {
    const startMinutes = Math.max(0, Math.min(1439, Math.round(input.startMinutes)));
    const durationMinutes = Math.max(15, Math.min(480, Math.round(input.durationMinutes)));

    if (!existingId) {
      await setDoc(doc(db, 'users', uid, 'calendarEvents', id), {
        ownerUid: uid,
        title: clampStr(input.title, LIMITS.EVENT_TITLE_MAX) || 'Appointment',
        description: clampStr(input.description, LIMITS.EVENT_DESC_MAX),
        dateStr: input.dateStr,
        startMinutes,
        durationMinutes,
        timezone: clampStr(input.timezone, LIMITS.TIMEZONE_MAX) || 'UTC',
        attendeeEmail: clampStr(input.attendeeEmail, LIMITS.EMAIL_MAX),
        attendeeName: clampStr(input.attendeeName, LIMITS.NAME_MAX),
        source: input.source,
        status: input.status,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'users', uid, 'calendarEvents', id), {
        title: clampStr(input.title, LIMITS.EVENT_TITLE_MAX) || 'Appointment',
        description: clampStr(input.description, LIMITS.EVENT_DESC_MAX),
        dateStr: input.dateStr,
        startMinutes,
        durationMinutes,
        timezone: clampStr(input.timezone, LIMITS.TIMEZONE_MAX) || 'UTC',
        attendeeEmail: clampStr(input.attendeeEmail, LIMITS.EMAIL_MAX),
        attendeeName: clampStr(input.attendeeName, LIMITS.NAME_MAX),
        status: input.status,
        updatedAt: serverTimestamp(),
      });
    }
    return id;
  } catch (err) {
    handleFirestoreError(err, existingId ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

export async function deleteCalendarEvent(uid: string, eventId: string): Promise<void> {
  const path = `users/${uid}/calendarEvents/${eventId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'calendarEvents', eventId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function saveBookingProfile(
  uid: string,
  input: Omit<BookingProfile, 'ownerUid' | 'createdAt' | 'updatedAt'>
): Promise<string> {
  const cleanSlug = slugify(input.slug);
  const path = `bookingProfiles/${cleanSlug}`;
  const ref = doc(db, 'bookingProfiles', cleanSlug);
  try {
    const existingSnap = await getDoc(ref);
    const workingDays = Array.from(
      new Set(input.workingDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
    ).slice(0, 7);
    if (workingDays.length === 0) workingDays.push(1, 2, 3, 4, 5);

    const startHour = Math.max(0, Math.min(22, Math.round(input.startHour)));
    const endHour = Math.max(startHour + 1, Math.min(23, Math.round(input.endHour)));
    const durationMinutes = Math.max(15, Math.min(120, Math.round(input.durationMinutes)));

    if (!existingSnap.exists()) {
      await setDoc(ref, {
        ownerUid: uid,
        slug: cleanSlug,
        displayName: clampStr(input.displayName, LIMITS.NAME_MAX) || 'Sunmedx Specialist',
        title: clampStr(input.title, LIMITS.BOOKING_TITLE_MAX) || '30-Minute Consultation',
        description: clampStr(input.description, LIMITS.BOOKING_DESC_MAX),
        durationMinutes,
        timezone: clampStr(input.timezone, LIMITS.TIMEZONE_MAX) || 'UTC',
        startHour,
        endHour,
        workingDays,
        isActive: Boolean(input.isActive),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        displayName: clampStr(input.displayName, LIMITS.NAME_MAX) || 'Sunmedx Specialist',
        title: clampStr(input.title, LIMITS.BOOKING_TITLE_MAX) || '30-Minute Consultation',
        description: clampStr(input.description, LIMITS.BOOKING_DESC_MAX),
        durationMinutes,
        timezone: clampStr(input.timezone, LIMITS.TIMEZONE_MAX) || 'UTC',
        startHour,
        endHour,
        workingDays,
        isActive: Boolean(input.isActive),
        updatedAt: serverTimestamp(),
      });
    }
    return cleanSlug;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function fetchPublicBookingContext(slug: string): Promise<{
  profile: BookingProfile | null;
  busySlots: BusySlot[];
}> {
  const cleanSlug = slugify(slug);
  const path = `bookingProfiles/${cleanSlug}`;
  try {
    const profileSnap = await getDoc(doc(db, 'bookingProfiles', cleanSlug));
    if (!profileSnap.exists()) {
      return { profile: null, busySlots: [] };
    }
    const profile = profileSnap.data() as BookingProfile;
    const slotsSnap = await getDocs(
      query(collection(db, 'bookingProfiles', cleanSlug, 'busySlots'), limit(100))
    );
    const busySlots = slotsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<BusySlot, 'id'>) }));
    return { profile, busySlots };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function submitPublicBooking(input: {
  profile: BookingProfile;
  guestName: string;
  guestEmail: string;
  notes: string;
  dateStr: string;
  startMinutes: number;
  guestTimezone: string;
}): Promise<string> {
  const bookingId = randomId('bk');
  const slug = input.profile.slug;
  const path = `bookingProfiles/${slug}/bookings/${bookingId}`;
  try {
    const batch = writeBatch(db);
    const bookingRef = doc(db, 'bookingProfiles', slug, 'bookings', bookingId);
    const busyRef = doc(db, 'bookingProfiles', slug, 'busySlots', bookingId);

    batch.set(bookingRef, {
      ownerUid: input.profile.ownerUid,
      slug,
      guestName: clampStr(input.guestName, LIMITS.NAME_MAX),
      guestEmail: clampStr(input.guestEmail, LIMITS.EMAIL_MAX),
      notes: clampStr(input.notes, LIMITS.BOOKING_NOTES_MAX),
      dateStr: input.dateStr,
      startMinutes: Math.round(input.startMinutes),
      durationMinutes: Math.round(input.profile.durationMinutes),
      timezone: clampStr(input.guestTimezone, LIMITS.TIMEZONE_MAX) || 'UTC',
      status: 'confirmed',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.set(busyRef, {
      ownerUid: input.profile.ownerUid,
      slug,
      dateStr: input.dateStr,
      startMinutes: Math.round(input.startMinutes),
      durationMinutes: Math.round(input.profile.durationMinutes),
      status: 'confirmed',
      createdAt: serverTimestamp(),
    });

    await batch.commit();
    return bookingId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function createDriveFile(
  uid: string,
  input: {
    name: string;
    folder: string;
    mimeType: string;
    sizeBytes: number;
    contentText: string;
    isPublic: boolean;
  }
): Promise<string> {
  const fileId = randomId('drv');
  const shareSlug = randomId('sh');
  const path = `users/${uid}/driveFiles/${fileId}`;
  try {
    const name = clampStr(input.name, LIMITS.FILE_NAME_MAX) || 'document.txt';
    const folder = clampStr(input.folder, LIMITS.FOLDER_MAX) || 'General';
    const mimeType = clampStr(input.mimeType, LIMITS.MIME_MAX) || 'text/plain';
    const contentText = input.contentText.slice(0, LIMITS.FILE_CONTENT_MAX);
    const sizeBytes = Math.max(0, Math.min(LIMITS.FILE_BYTES_MAX, Math.round(input.sizeBytes)));

    await setDoc(doc(db, 'users', uid, 'driveFiles', fileId), {
      ownerUid: uid,
      name,
      folder,
      mimeType,
      sizeBytes,
      contentText,
      isPublic: Boolean(input.isPublic),
      shareSlug,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    if (input.isPublic) {
      await setDoc(doc(db, 'publicShares', shareSlug), {
        ownerUid: uid,
        fileId,
        shareSlug,
        name,
        mimeType,
        sizeBytes,
        contentText,
        isActive: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    return fileId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function toggleDriveFileShare(uid: string, file: DriveFile, makePublic: boolean): Promise<void> {
  const path = `users/${uid}/driveFiles/${file.id}`;
  try {
    const fileRef = doc(db, 'users', uid, 'driveFiles', file.id);
    const shareRef = doc(db, 'publicShares', file.shareSlug);
    const shareSnap = await getDoc(shareRef);

    const batch = writeBatch(db);
    batch.update(fileRef, {
      isPublic: makePublic,
      updatedAt: serverTimestamp(),
    });

    if (!shareSnap.exists()) {
      if (makePublic) {
        batch.set(shareRef, {
          ownerUid: uid,
          fileId: file.id,
          shareSlug: file.shareSlug,
          name: clampStr(file.name, LIMITS.FILE_NAME_MAX),
          mimeType: clampStr(file.mimeType, LIMITS.MIME_MAX),
          sizeBytes: file.sizeBytes,
          contentText: file.contentText.slice(0, LIMITS.FILE_CONTENT_MAX),
          isActive: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    } else {
      batch.update(shareRef, {
        isActive: makePublic,
        name: clampStr(file.name, LIMITS.FILE_NAME_MAX),
        updatedAt: serverTimestamp(),
      });
    }

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteDriveFile(uid: string, file: DriveFile): Promise<void> {
  const path = `users/${uid}/driveFiles/${file.id}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'driveFiles', file.id));
    const shareRef = doc(db, 'publicShares', file.shareSlug);
    const shareSnap = await getDoc(shareRef);
    if (shareSnap.exists()) {
      await deleteDoc(shareRef);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function fetchPublicShare(shareSlug: string): Promise<PublicShare | null> {
  const path = `publicShares/${shareSlug}`;
  try {
    const snap = await getDoc(doc(db, 'publicShares', shareSlug));
    if (!snap.exists()) return null;
    const data = snap.data() as PublicShare;
    return data.isActive ? data : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function grantAdminAccess(
  currentEmail: string,
  targetUid: string,
  targetEmail: string,
  role: 'admin' | 'super_admin'
): Promise<void> {
  const cleanUid = clampStr(targetUid, LIMITS.UID_MAX);
  const cleanEmail = clampStr(targetEmail, LIMITS.EMAIL_MAX);
  if (!REGEX.ID.test(cleanUid)) throw new Error('Invalid UID format.');
  if (!REGEX.EMAIL.test(cleanEmail)) throw new Error('Invalid email format.');

  const path = `admins/${cleanUid}`;
  try {
    await setDoc(doc(db, 'admins', cleanUid), {
      uid: cleanUid,
      email: cleanEmail,
      role,
      grantedBy: clampStr(currentEmail, LIMITS.EMAIL_MAX),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function revokeAdminAccess(targetUid: string): Promise<void> {
  const path = `admins/${targetUid}`;
  try {
    await deleteDoc(doc(db, 'admins', targetUid));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function fetchOwnerBookings(uid: string, slug: string): Promise<BookingRequest[]> {
  const path = `bookingProfiles/${slug}/bookings`;
  try {
    const snap = await getDocs(
      query(
        collection(db, 'bookingProfiles', slug, 'bookings'),
        where('ownerUid', '==', uid),
        limit(30)
      )
    );
    return snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<BookingRequest, 'id'>) }))
      .sort((a, b) => b.dateStr.localeCompare(a.dateStr) || b.startMinutes - a.startMinutes);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function seedStarterWorkspace(profile: UserProfile): Promise<void> {
  const uid = profile.uid;
  const senderAddress = `${profile.senderLocalPart}@${profile.activeDomain}`;
  const path = `users/${uid}/messages`;
  try {
    const batch = writeBatch(db);
    const msgs: Array<Omit<MailMessage, 'id' | 'ownerUid' | 'createdAt' | 'updatedAt'>> = [
      {
        folder: 'inbox',
        threadId: randomId('thr'),
        fromEmail: 'onboarding@sunmedx.sbs',
        fromName: 'Sunmedx Setup',
        toEmail: senderAddress,
        subject: 'Welcome to Sunmedx Email — sunmedx.sbs Connected',
        snippet: 'Your custom-domain inbox on sunmedx.sbs, Brevo relay, calendar, and Drive vault are ready.',
        bodyText: `Hello ${profile.displayName},\n\nYour Sunmedx Email workspace is configured for ${profile.activeDomain}.\n\nWhat is ready right now:\n1. Outbound Mail: Send messages through Brevo (or Resend) using your custom domain (${profile.activeDomain}).\n2. Inbound Routing: Connect Cloudflare Email Routing using the worker script in Admin Control.\n3. Calendar & Booking Links: Share your public scheduling link so patients or clients can pick open slots.\n4. Cloud Drive: Upload intake forms, templates, or reports and attach or share them in one click.\n\nBest,\nSunmedx Team`,
        isRead: false,
        isStarred: true,
        deliveryStatus: 'received',
        attachmentNames: [],
        attachmentDriveIds: [],
      },
      {
        folder: 'inbox',
        threadId: randomId('thr'),
        fromEmail: 'dr.elena.vance@northsideclinic.org',
        fromName: 'Dr. Elena Vance',
        toEmail: senderAddress,
        subject: 'Q1 Telehealth Referral Intake Protocol',
        snippet: 'Sharing the updated patient consent checklist ahead of Thursday morning clinic hours.',
        bodyText: `Hi ${profile.displayName},\n\nPlease review the updated Q1 telehealth referral intake checklist before Thursday's clinic block. Patients can book 30-minute follow-ups directly through your Sunmedx booking link.\n\nRegards,\nDr. Elena Vance`,
        isRead: true,
        isStarred: false,
        deliveryStatus: 'received',
        attachmentNames: [],
        attachmentDriveIds: [],
      },
      {
        folder: 'sent',
        threadId: randomId('thr'),
        fromEmail: senderAddress,
        fromName: profile.displayName,
        toEmail: 'ops@sunmedx.sbs',
        subject: 'Brevo & Cloudflare Email Routing Verification for sunmedx.sbs',
        snippet: 'Confirming MX and Brevo SPF/DKIM alignment for custom-domain mail dispatch.',
        bodyText: `Team,\n\nWe are verifying Cloudflare Email Routing for inbound mail and Brevo API delivery on ${profile.activeDomain}.\n\nBest,\n${profile.displayName}`,
        isRead: true,
        isStarred: false,
        deliveryStatus: 'sent_brevo',
        attachmentNames: [],
        attachmentDriveIds: [],
      },
    ];

    for (const m of msgs) {
      const ref = doc(collection(db, 'users', uid, 'messages'));
      batch.set(ref, {
        ownerUid: uid,
        ...m,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    const evtRef = doc(collection(db, 'users', uid, 'calendarEvents'));
    batch.set(evtRef, {
      ownerUid: uid,
      title: 'Clinic Operations & Domain Review',
      description: 'Review inbound Cloudflare routing logs and weekly patient booking slots.',
      dateStr: todayDateStr(),
      startMinutes: 600,
      durationMinutes: 45,
      timezone: profile.timezone,
      attendeeEmail: 'ops@sunmedx.sbs',
      attendeeName: 'Operations Team',
      source: 'manual',
      status: 'confirmed',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const driveRef = doc(collection(db, 'users', uid, 'driveFiles'));
    const shareSlug = randomId('sh');
    batch.set(driveRef, {
      ownerUid: uid,
      name: 'Patient_Intake_Checklist.md',
      folder: 'Clinical',
      mimeType: 'text/markdown',
      sizeBytes: 312,
      contentText:
        '# Sunmedx Patient Intake Checklist\n\n- Verify patient contact email and preferred timezone\n- Confirm insurance or self-pay intake form uploaded\n- Send public booking link for 30-minute telehealth slot\n- Archive signed summary to Clinical Drive folder\n',
      isPublic: false,
      shareSlug,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function dispatchMailViaApi(params: {
  provider: OutboundProvider;
  fromName: string;
  fromEmail: string;
  to: string;
  subject: string;
  text: string;
  attachments?: Array<{ filename: string; contentText: string }>;
}): Promise<{
  ok: boolean;
  mode?: 'live' | 'sandbox';
  providerUsed?: 'resend' | 'brevo' | 'cloudflare' | 'local_sandbox';
  detail?: string;
  error?: string;
}> {
  const res = await fetch('/api/mail/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    mode?: 'live' | 'sandbox';
    providerUsed?: 'resend' | 'brevo' | 'cloudflare' | 'local_sandbox';
    detail?: string;
    error?: string;
  };
}

export async function submitWorkspaceEnquiry(params: {
  fullName: string;
  email: string;
  phone: string;
  domain: string;
  experienceLevel: string;
  qualification: string;
}): Promise<{
  ok: boolean;
  mode?: 'live' | 'sandbox';
  detail?: string;
  error?: string;
}> {
  const res = await fetch('/api/enquiry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    mode?: 'live' | 'sandbox';
    detail?: string;
    error?: string;
  };
}
