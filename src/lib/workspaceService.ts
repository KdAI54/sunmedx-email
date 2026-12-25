import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import { htmlToPlainText, sanitizeEmailHtml } from './htmlSanitizer';
import { getPlanDefinition, PLAN_CATALOG } from './plans';
import { extractMergeTags } from './templates';
import {
  clampStr,
  emailToRouteDocId,
  isValidOptionalHexColor,
  isValidOptionalHttpsUrl,
  LIMITS,
  randomId,
  REGEX,
  slugify,
  todayDateStr,
} from './validators';
import type {
  AdminUser,
  AiCategory,
  AiPriority,
  BillingCurrency,
  BillingServerStatus,
  BookingProfile,
  BookingRequest,
  BusySlot,
  CalendarEvent,
  Campaign,
  CampaignBatchRecipientResult,
  CampaignOptOutRecord,
  Contact,
  ContactSource,
  DeliveryLog,
  DomainConfig,
  DomainEnquiry,
  DriveFile,
  EmailTemplate,
  EnquiryStatus,
  GatewayCatalog,
  InboxDensity,
  InboxThemeMode,
  MailboxRoute,
  MailMessage,
  OutboundProvider,
  PaymentGatewayId,
  PlanTier,
  PublicShare,
  TemplateCategory,
  UserProfile,
  WorkspaceSubscription,
} from '../types/workspace';

export const PRIMARY_ADMIN_EMAIL = 'gml87518@gmail.com';
export const PRIMARY_OWNER_NAME = 'SunMedx Owner';
export const RESERVED_ROOT_DOMAIN = 'sunmedx.sbs';
export const BOOTSTRAP_ADMIN_EMAILS = [
  'gml87518@gmail.com',
  'krishnadigitalai@gmail.com',
] as const;

export function assertAllowedMailDomain(domain: string): void {
  if (domain.trim().toLowerCase() === RESERVED_ROOT_DOMAIN) {
    throw new Error('Root domain sunmedx.sbs is reserved and kept email-free. Use mail.sunmedx.sbs or another custom domain.');
  }
}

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
    const normalizedEmail = (user.email || 'user@mail.sunmedx.sbs').trim().toLowerCase();
    const localPartRaw = normalizedEmail.split('@')[0] || 'member';
    const localPart = localPartRaw.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, LIMITS.LOCAL_PART_MAX) || 'member';
    const isPrimaryOwner = normalizedEmail === PRIMARY_ADMIN_EMAIL;

    const profile: UserProfile = {
      uid: user.uid,
      email: clampStr(user.email || normalizedEmail, LIMITS.EMAIL_MAX),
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
      preferredProvider: 'auto',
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
    if (!REGEX.DOMAIN.test(domain)) throw new Error('Enter a valid custom domain such as mail.sunmedx.sbs or clinic.com.');
    assertAllowedMailDomain(domain);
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
    if (!REGEX.DOMAIN.test(domainName)) throw new Error('Enter a valid domain name (e.g. mail.sunmedx.sbs or clinic.com).');
    assertAllowedMailDomain(domainName);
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
    const cleanHtml = input.bodyHtml ? clampStr(sanitizeEmailHtml(input.bodyHtml), LIMITS.BODY_HTML_MAX) : '';
    const derivedText = input.bodyText || (cleanHtml ? htmlToPlainText(cleanHtml) : '');
    const bodyText = clampStr(derivedText, LIMITS.BODY_MAX);
    const snippet = clampStr(input.snippet || bodyText.replace(/\s+/g, ' '), LIMITS.SNIPPET_MAX);
    const attachmentNames = (input.attachmentNames || []).slice(0, 5).map((n) => clampStr(n, LIMITS.FILE_NAME_MAX));
    const attachmentDriveIds = (input.attachmentDriveIds || []).slice(0, 5).filter((idVal) => REGEX.ID.test(idVal));
    const labels = (input.labels || []).slice(0, 8).map((l) => clampStr(l, LIMITS.LABEL_MAX)).filter(Boolean);

    const payload: Record<string, unknown> = {
      ownerUid: uid,
      folder: input.folder,
      threadId: REGEX.ID.test(input.threadId) ? input.threadId : randomId('thr'),
      fromEmail: clampStr(input.fromEmail, LIMITS.EMAIL_MAX) || 'unknown@sender.invalid',
      fromName: clampStr(input.fromName, LIMITS.NAME_MAX) || 'Sunmedx Mail',
      toEmail: clampStr(input.toEmail, LIMITS.EMAIL_MAX) || 'alerts@mail.sunmedx.sbs',
      subject: clampStr(input.subject, LIMITS.SUBJECT_MAX) || '(No Subject)',
      snippet,
      bodyText,
      isRead: Boolean(input.isRead),
      isStarred: Boolean(input.isStarred),
      deliveryStatus: input.deliveryStatus,
      attachmentNames,
      attachmentDriveIds,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (cleanHtml) {
      payload.bodyHtml = cleanHtml;
    }
    if (labels.length > 0) {
      payload.labels = labels;
    }

    await setDoc(doc(db, 'users', uid, 'messages', id), payload);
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
  > & { bodyHtml?: string }
): Promise<void> {
  const path = `users/${uid}/messages/${messageId}`;
  try {
    const cleanHtml = updates.bodyHtml ? clampStr(sanitizeEmailHtml(updates.bodyHtml), LIMITS.BODY_HTML_MAX) : '';
    const derivedText = updates.bodyText || (cleanHtml ? htmlToPlainText(cleanHtml) : '');
    const payload: Record<string, unknown> = {
      folder: updates.folder,
      toEmail: clampStr(updates.toEmail, LIMITS.EMAIL_MAX),
      subject: clampStr(updates.subject || '(No Subject)', LIMITS.SUBJECT_MAX),
      snippet: clampStr(updates.snippet || derivedText.replace(/\s+/g, ' '), LIMITS.SNIPPET_MAX),
      bodyText: clampStr(derivedText, LIMITS.BODY_MAX),
      deliveryStatus: updates.deliveryStatus,
      attachmentNames: updates.attachmentNames.slice(0, 5).map((n) => clampStr(n, LIMITS.FILE_NAME_MAX)),
      attachmentDriveIds: updates.attachmentDriveIds.slice(0, 5).filter((idVal) => REGEX.ID.test(idVal)),
      isRead: Boolean(updates.isRead),
      updatedAt: serverTimestamp(),
    };
    if (updates.bodyHtml !== undefined) {
      payload.bodyHtml = cleanHtml;
    }
    await updateDoc(doc(db, 'users', uid, 'messages', messageId), payload);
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

export interface BrevoEventItem {
  event: string;
  email: string;
  subject: string;
  messageId: string;
  date: string;
  from: string;
  reason?: string;
  tag?: string;
}

export interface DeliverabilityCheckResult {
  ok: boolean;
  domain: string;
  error?: string;
  dns?: {
    spfRecord: string;
    hasBrevoSpf: boolean;
    hasCloudflareSpf: boolean;
    hasBrevoCode: boolean;
    hasBrevoDkim1: boolean;
    hasBrevoDkim2: boolean;
    dmarcRecord: string;
    dmarcPolicy: 'none' | 'quarantine' | 'reject' | 'unknown' | 'missing';
    hasCloudflareMx: boolean;
    mxRecords: string[];
  };
  brevo?: {
    configured: boolean;
    accountStatus: string;
    domainVerified: boolean | null;
    domainAuthenticated: boolean | null;
    senders: Array<{ email: string; active: boolean }>;
  };
  issues?: string[];
}

export async function fetchBrevoEventsForRecipient(
  recipientEmail?: string
): Promise<{ ok: boolean; events: BrevoEventItem[]; error?: string }> {
  const headers = await getBearerHeaders(false);
  const qs = recipientEmail ? `?email=${encodeURIComponent(recipientEmail.trim().toLowerCase())}` : '';
  const res = await fetch(`/api/mail/brevo-events${qs}`, { headers });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    events?: BrevoEventItem[];
    error?: string;
  };
  return {
    ok: Boolean(data.ok),
    events: Array.isArray(data.events) ? data.events : [],
    error: data.error,
  };
}

export async function runDeliverabilityCheck(domain: string): Promise<DeliverabilityCheckResult> {
  const headers = await getBearerHeaders(false);
  const res = await fetch(`/api/mail/deliverability-check?domain=${encodeURIComponent(domain.trim().toLowerCase())}`, {
    headers,
  });
  return (await res.json().catch(() => ({ ok: false, domain, error: 'Deliverability check failed.' }))) as DeliverabilityCheckResult;
}

export interface InboundDiagnosticsResult {
  ok: boolean;
  targetEmail: string;
  targetDomain?: string;
  error?: string;
  dns?: {
    domainMx: string[];
    rootMx: string[];
    hasCloudflareMx: boolean;
  };
  routeMatch?: { ownerUid: string; isCustomDomain: boolean } | null;
  queues?: {
    mailboxPendingCount: number;
    mailboxPreview: Array<{ id: string; fromEmail: string; toEmail: string; subject: string; receivedAt: string }>;
    catchallTotalCount: number;
    catchallMatchingCount: number;
    catchallMatchingPreview: Array<{ id: string; fromEmail: string; toEmail: string; subject: string; receivedAt: string }>;
  };
  recentTrace?: Array<{
    id: string;
    receivedAt: string;
    toEmail: string;
    fromEmail: string;
    subject: string;
    routeOwnerUid: string;
    targetPartition: string;
    status: string;
    detail: string;
  }>;
  issues?: string[];
}

export async function runInboundDiagnostics(targetEmail: string): Promise<InboundDiagnosticsResult> {
  const cleanEmail = targetEmail.trim().toLowerCase() || 'info@mail.sunmedx.sbs';
  const headers = await getBearerHeaders(false);
  const res = await fetch(`/api/admin/inbound-diagnostics?email=${encodeURIComponent(cleanEmail)}`, {
    headers,
  });
  return (await res.json().catch(() => ({
    ok: false,
    targetEmail: cleanEmail,
    error: 'Inbound pipeline check failed.',
  }))) as InboundDiagnosticsResult;
}

export async function syncBrevoEventsToFirestore(
  uid: string,
  existingLogIds: Set<string>
): Promise<{ ok: boolean; added: number; totalFetched: number; error?: string }> {
  const data = await fetchBrevoEventsForRecipient();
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
        : lowerEvent.includes('deferred') || lowerEvent.includes('request')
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
        detail: `${evt.event}${evt.reason ? ` — ${evt.reason}` : ''}${evt.date ? ` (${evt.date})` : ''}`,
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

    const depositEnabled = Boolean(input.depositEnabled);
    const autoConfirmEmail = input.autoConfirmEmail !== false;
    const depositAmount = depositEnabled
      ? Math.max(0, Math.min(1000000, Math.round(Number(input.depositAmount || 0))))
      : 0;
    const depositCurrency: BillingCurrency = input.depositCurrency === 'USD' ? 'USD' : 'INR';
    const portalBrandName = clampStr(input.portalBrandName || '', LIMITS.NAME_MAX);
    const portalLogoUrl = clampStr(input.portalLogoUrl || '', LIMITS.URL_MAX);
    const portalAccentColor = clampStr(input.portalAccentColor || '', 7);
    const hidePlatformBranding = Boolean(input.hidePlatformBranding);

    if (!isValidOptionalHttpsUrl(portalLogoUrl)) {
      throw new Error('Clinic portal logo URL must start with https://');
    }
    if (!isValidOptionalHexColor(portalAccentColor)) {
      throw new Error('Clinic portal accent color must be a valid #RRGGBB hex code.');
    }

    const commonFields = {
      displayName: clampStr(input.displayName, LIMITS.NAME_MAX) || 'Sunmedx Specialist',
      title: clampStr(input.title, LIMITS.BOOKING_TITLE_MAX) || '30-Minute Consultation',
      description: clampStr(input.description, LIMITS.BOOKING_DESC_MAX),
      durationMinutes,
      timezone: clampStr(input.timezone, LIMITS.TIMEZONE_MAX) || 'UTC',
      startHour,
      endHour,
      workingDays,
      isActive: Boolean(input.isActive),
      autoConfirmEmail,
      depositEnabled,
      depositAmount,
      depositCurrency,
      portalBrandName,
      portalLogoUrl,
      portalAccentColor,
      hidePlatformBranding,
      updatedAt: serverTimestamp(),
    };

    if (!existingSnap.exists()) {
      await setDoc(ref, {
        ownerUid: uid,
        slug: cleanSlug,
        ...commonFields,
        createdAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, commonFields);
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
  paymentStatus?: 'not_required' | 'paid' | 'pending';
  paymentGateway?: PaymentGatewayId | 'sandbox' | 'none';
  paymentAmount?: number;
  paymentCurrency?: BillingCurrency;
  paymentReference?: string;
}): Promise<string> {
  const bookingId = randomId('bk');
  const slug = input.profile.slug;
  const path = `bookingProfiles/${slug}/bookings/${bookingId}`;
  try {
    const batch = writeBatch(db);
    const bookingRef = doc(db, 'bookingProfiles', slug, 'bookings', bookingId);
    const busyRef = doc(db, 'bookingProfiles', slug, 'busySlots', bookingId);

    const bookingPayload: Record<string, unknown> = {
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
      paymentStatus: input.paymentStatus || (input.profile.depositEnabled ? 'paid' : 'not_required'),
      paymentGateway: input.paymentGateway || 'none',
      paymentAmount: Math.max(0, Math.round(Number(input.paymentAmount ?? input.profile.depositAmount ?? 0))),
      paymentCurrency: input.paymentCurrency || input.profile.depositCurrency || 'INR',
      paymentReference: clampStr(input.paymentReference || '', LIMITS.UID_MAX),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    batch.set(bookingRef, bookingPayload);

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

export async function updateCalendarEventEmailStatus(
  uid: string,
  eventId: string,
  updates: { confirmationSentAt?: string; reminderSentAt?: string }
): Promise<void> {
  const path = `users/${uid}/calendarEvents/${eventId}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (updates.confirmationSentAt) {
      payload.confirmationSentAt = clampStr(updates.confirmationSentAt, 64);
    }
    if (updates.reminderSentAt) {
      payload.reminderSentAt = clampStr(updates.reminderSentAt, 64);
    }
    await updateDoc(doc(db, 'users', uid, 'calendarEvents', eventId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateBookingEmailStatus(
  slug: string,
  bookingId: string,
  updates: { confirmationSentAt?: string; reminderSentAt?: string }
): Promise<void> {
  const cleanSlug = slugify(slug);
  const path = `bookingProfiles/${cleanSlug}/bookings/${bookingId}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (updates.confirmationSentAt) {
      payload.confirmationSentAt = clampStr(updates.confirmationSentAt, 64);
    }
    if (updates.reminderSentAt) {
      payload.reminderSentAt = clampStr(updates.reminderSentAt, 64);
    }
    await updateDoc(doc(db, 'bookingProfiles', cleanSlug, 'bookings', bookingId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function cancelOwnerBooking(slug: string, bookingId: string): Promise<void> {
  const cleanSlug = slugify(slug);
  const path = `bookingProfiles/${cleanSlug}/bookings/${bookingId}`;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'bookingProfiles', cleanSlug, 'bookings', bookingId), {
      status: 'cancelled',
      updatedAt: serverTimestamp(),
    });
    batch.update(doc(db, 'bookingProfiles', cleanSlug, 'busySlots', bookingId), {
      status: 'cancelled',
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function sendPublicBookingConfirmationViaApi(payload: {
  slug: string;
  bookingId: string;
  guestName: string;
  guestEmail: string;
  dateStr: string;
  startMinutes: number;
  durationMinutes: number;
  guestTimezone: string;
  title: string;
  hostName: string;
  notes?: string;
  paymentStatus?: 'not_required' | 'paid' | 'pending';
  paymentAmount?: number;
  paymentCurrency?: BillingCurrency;
  paymentReference?: string;
}): Promise<{
  ok: boolean;
  mode?: 'live' | 'sandbox';
  providerUsed?: 'resend' | 'brevo' | 'cloudflare' | 'local_sandbox';
  deduped?: boolean;
  detail?: string;
  error?: string;
}> {
  const res = await fetch('/api/bookings/send-confirmation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return (await res.json().catch(() => ({ ok: false, error: 'Invalid response from server.' }))) as {
    ok: boolean;
    mode?: 'live' | 'sandbox';
    providerUsed?: 'resend' | 'brevo' | 'cloudflare' | 'local_sandbox';
    deduped?: boolean;
    detail?: string;
    error?: string;
  };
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
    portalBranding?: {
      portalBrandName?: string;
      portalLogoUrl?: string;
      portalAccentColor?: string;
      hidePlatformBranding?: boolean;
    };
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
      const portalBrandName = clampStr(input.portalBranding?.portalBrandName || '', LIMITS.NAME_MAX);
      const portalLogoUrl = clampStr(input.portalBranding?.portalLogoUrl || '', LIMITS.URL_MAX);
      const portalAccentColor = clampStr(input.portalBranding?.portalAccentColor || '', 7);
      const sharePayload: Record<string, unknown> = {
        ownerUid: uid,
        fileId,
        shareSlug,
        name,
        mimeType,
        sizeBytes,
        contentText,
        isActive: true,
        portalBrandName,
        portalLogoUrl: isValidOptionalHttpsUrl(portalLogoUrl) ? portalLogoUrl : '',
        portalAccentColor: isValidOptionalHexColor(portalAccentColor) ? portalAccentColor : '',
        hidePlatformBranding: Boolean(input.portalBranding?.hidePlatformBranding),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await setDoc(doc(db, 'publicShares', shareSlug), sharePayload);
    }

    return fileId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function toggleDriveFileShare(
  uid: string,
  file: DriveFile,
  makePublic: boolean,
  portalBranding?: {
    portalBrandName?: string;
    portalLogoUrl?: string;
    portalAccentColor?: string;
    hidePlatformBranding?: boolean;
  }
): Promise<void> {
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

    const portalBrandName = clampStr(portalBranding?.portalBrandName || '', LIMITS.NAME_MAX);
    const portalLogoUrl = clampStr(portalBranding?.portalLogoUrl || '', LIMITS.URL_MAX);
    const portalAccentColor = clampStr(portalBranding?.portalAccentColor || '', 7);
    const safeBranding = portalBranding
      ? {
          portalBrandName,
          portalLogoUrl: isValidOptionalHttpsUrl(portalLogoUrl) ? portalLogoUrl : '',
          portalAccentColor: isValidOptionalHexColor(portalAccentColor) ? portalAccentColor : '',
          hidePlatformBranding: Boolean(portalBranding.hidePlatformBranding),
        }
      : {};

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
          ...safeBranding,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    } else {
      batch.update(shareRef, {
        isActive: makePublic,
        name: clampStr(file.name, LIMITS.FILE_NAME_MAX),
        ...safeBranding,
        updatedAt: serverTimestamp(),
      });
    }

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function syncPublicShareBranding(
  uid: string,
  branding: {
    portalBrandName: string;
    portalLogoUrl: string;
    portalAccentColor: string;
    hidePlatformBranding: boolean;
  }
): Promise<void> {
  try {
    const snap = await getDocs(
      query(collection(db, 'publicShares'), where('ownerUid', '==', uid), limit(50))
    );
    if (snap.empty) return;
    const batch = writeBatch(db);
    const portalBrandName = clampStr(branding.portalBrandName, LIMITS.NAME_MAX);
    const portalLogoUrl = isValidOptionalHttpsUrl(branding.portalLogoUrl)
      ? clampStr(branding.portalLogoUrl, LIMITS.URL_MAX)
      : '';
    const portalAccentColor = isValidOptionalHexColor(branding.portalAccentColor)
      ? clampStr(branding.portalAccentColor, 7)
      : '';
    for (const shareDoc of snap.docs) {
      batch.update(shareDoc.ref, {
        portalBrandName,
        portalLogoUrl,
        portalAccentColor,
        hidePlatformBranding: Boolean(branding.hidePlatformBranding),
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch {
    // Non-fatal branding sync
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
        fromEmail: 'onboarding@mail.sunmedx.sbs',
        fromName: 'Sunmedx Setup',
        toEmail: senderAddress,
        subject: 'Welcome to Sunmedx Email — mail.sunmedx.sbs Connected',
        snippet: 'Your custom-domain inbox on mail.sunmedx.sbs, Brevo relay, calendar, and Drive vault are ready.',
        bodyText: `Hello ${profile.displayName},\n\nYour Sunmedx Email workspace is configured for ${profile.activeDomain}.\n\nWhat is ready right now:\n1. Outbound Mail: Send messages through Brevo (or Resend) using your custom domain (${profile.activeDomain}).\n2. Inbound Routing: Connect Cloudflare Email Routing under Domain & Relay.\n3. Calendar & Booking Links: Share your public scheduling link so patients or clients can pick open slots.\n4. Cloud Drive: Upload intake forms, templates, or reports and attach or share them in one click.\n\nBest,\nSunmedx Team`,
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
        toEmail: 'ops@mail.sunmedx.sbs',
        subject: 'Brevo & Cloudflare Email Routing Verification for mail.sunmedx.sbs',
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
      attendeeEmail: 'ops@mail.sunmedx.sbs',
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
  html?: string;
  attachments?: Array<{ filename: string; contentText: string; mimeType?: string }>;
}): Promise<{
  ok: boolean;
  mode?: 'live' | 'sandbox';
  providerUsed?: 'resend' | 'brevo' | 'cloudflare' | 'local_sandbox';
  detail?: string;
  error?: string;
}> {
  const headers = await getBearerHeaders(true);
  const payload = {
    ...params,
    ...(params.html ? { html: sanitizeEmailHtml(params.html) } : {}),
  };
  const res = await fetch('/api/mail/send', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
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
  requestedPrefix?: string;
  requestedTier?: PlanTier;
  notes?: string;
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

async function getBearerHeaders(withJson = false, forceRefresh = false): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (withJson) {
    headers['Content-Type'] = 'application/json';
  }
  if (auth?.currentUser) {
    const token = await auth.currentUser.getIdToken(forceRefresh);
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export async function ensureSubscriptionDoc(uid: string): Promise<WorkspaceSubscription> {
  const path = `subscriptions/${uid}`;
  const ref = doc(db, 'subscriptions', uid);
  const starter = getPlanDefinition('starter');
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      return snap.data() as WorkspaceSubscription;
    }
    const payload = {
      uid,
      planTier: 'starter' as PlanTier,
      billingStatus: 'free' as const,
      razorpayCustomerId: '',
      razorpaySubscriptionId: '',
      razorpayPaymentId: '',
      maxMailboxes: starter.maxMailboxes,
      maxCustomDomains: starter.maxCustomDomains,
      maxDriveBytes: starter.maxDriveBytes,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(ref, payload);
    return {
      uid,
      planTier: 'starter',
      billingStatus: 'free',
      razorpayCustomerId: '',
      razorpaySubscriptionId: '',
      razorpayPaymentId: '',
      maxMailboxes: starter.maxMailboxes,
      maxCustomDomains: starter.maxCustomDomains,
      maxDriveBytes: starter.maxDriveBytes,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function syncMailboxRouteToWorker(params: {
  action: 'register' | 'remove';
  email: string;
  ownerUid?: string;
  isCustomDomain?: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  if (!auth?.currentUser) {
    return { ok: false, error: 'Sign in required to sync mailbox route.' };
  }
  try {
    let headers = await getBearerHeaders(true, false);
    let res = await fetch('/api/mailbox/sync-route', {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
    });
    if (res.status === 401 || res.status === 403) {
      headers = await getBearerHeaders(true, true);
      res = await fetch('/api/mailbox/sync-route', {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
      });
    }
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!res.ok || data.ok === false) {
      return {
        ok: false,
        error: data.error || `Worker route sync failed (HTTP ${res.status}).`,
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error syncing mailbox route to Worker.',
    };
  }
}

export async function syncUserRoutesToWorker(
  routes: MailboxRoute[]
): Promise<{ ok: boolean; syncedEmails: string[]; failedEmails: string[]; error?: string }> {
  const syncedEmails: string[] = [];
  const failedEmails: string[] = [];
  let firstError: string | undefined;
  for (const r of routes) {
    if (r.status === 'active') {
      const res = await syncMailboxRouteToWorker({
        action: 'register',
        email: r.email,
        ownerUid: r.ownerUid,
        isCustomDomain: r.isCustomDomain,
      });
      if (res.ok) {
        syncedEmails.push(r.email.toLowerCase());
      } else {
        failedEmails.push(r.email.toLowerCase());
        if (!firstError && res.error) firstError = res.error;
      }
    }
  }
  return {
    ok: failedEmails.length === 0,
    syncedEmails,
    failedEmails,
    error: firstError,
  };
}

export async function claimSharedMailboxRoute(params: {
  email: string;
  ownerUid: string;
  ownerEmail: string;
  assignedBy: string;
  isCustomDomain?: boolean;
}): Promise<MailboxRoute & { workerSyncOk?: boolean; workerSyncError?: string }> {
  const normalizedEmail = params.email.trim().toLowerCase();
  if (!REGEX.EMAIL.test(normalizedEmail)) {
    throw new Error('Enter a valid email address.');
  }
  const [rawLocal, rawDomain] = normalizedEmail.split('@');
  const localPart = clampStr(rawLocal || '', LIMITS.LOCAL_PART_MAX).toLowerCase();
  const domainName = clampStr(rawDomain || '', LIMITS.DOMAIN_MAX).toLowerCase();
  if (!REGEX.LOCAL_PART.test(localPart) || !REGEX.DOMAIN.test(domainName)) {
    throw new Error('Mailbox prefix or domain contains unsupported characters.');
  }
  assertAllowedMailDomain(domainName);
  const routeId = emailToRouteDocId(normalizedEmail);
  const path = `mailboxRoutes/${routeId}`;
  const ref = doc(db, 'mailboxRoutes', routeId);

  try {
    let existingSnap;
    try {
      existingSnap = await getDoc(ref);
    } catch (readErr) {
      const code = typeof readErr === 'object' && readErr !== null && 'code' in readErr
        ? String((readErr as { code?: unknown }).code)
        : '';
      if (code === 'permission-denied') {
        throw new Error(`${normalizedEmail} is already assigned to another workspace account.`);
      }
      throw readErr;
    }

    if (existingSnap.exists()) {
      const existingData = existingSnap.data() as Omit<MailboxRoute, 'id'>;
      if (existingData.ownerUid !== params.ownerUid) {
        throw new Error(`${normalizedEmail} is already assigned to another workspace account.`);
      }
      const syncRes = await syncMailboxRouteToWorker({
        action: existingData.status === 'active' ? 'register' : 'remove',
        email: normalizedEmail,
        ownerUid: existingData.ownerUid,
        isCustomDomain: existingData.isCustomDomain,
      });
      return {
        id: routeId,
        ...existingData,
        workerSyncOk: syncRes.ok,
        workerSyncError: syncRes.error,
      };
    }

    const isCustomDomain =
      params.isCustomDomain !== undefined ? params.isCustomDomain : domainName !== 'mail.sunmedx.sbs';

    const routePayload = {
      email: normalizedEmail,
      domainName,
      localPart,
      ownerUid: clampStr(params.ownerUid, LIMITS.UID_MAX),
      ownerEmail: clampStr(params.ownerEmail.trim().toLowerCase(), LIMITS.EMAIL_MAX),
      isCustomDomain,
      status: 'active' as const,
      assignedBy: clampStr(params.assignedBy.trim().toLowerCase(), LIMITS.EMAIL_MAX),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(ref, routePayload);
    } catch (writeErr) {
      const code = typeof writeErr === 'object' && writeErr !== null && 'code' in writeErr
        ? String((writeErr as { code?: unknown }).code)
        : '';
      if (code === 'permission-denied' && auth?.currentUser?.emailVerified) {
        await auth.currentUser.getIdToken(true);
        await setDoc(ref, routePayload);
      } else {
        throw writeErr;
      }
    }

    const syncRes = await syncMailboxRouteToWorker({
      action: 'register',
      email: normalizedEmail,
      ownerUid: params.ownerUid,
      isCustomDomain,
    });

    return {
      id: routeId,
      email: normalizedEmail,
      domainName,
      localPart,
      ownerUid: params.ownerUid,
      ownerEmail: params.ownerEmail.trim().toLowerCase(),
      isCustomDomain,
      status: 'active',
      assignedBy: params.assignedBy.trim().toLowerCase(),
      workerSyncOk: syncRes.ok,
      workerSyncError: syncRes.error,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes('already assigned')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function toggleMailboxRouteStatus(
  route: MailboxRoute,
  nextStatus: 'active' | 'suspended'
): Promise<void> {
  const path = `mailboxRoutes/${route.id}`;
  try {
    await updateDoc(doc(db, 'mailboxRoutes', route.id), {
      status: nextStatus,
      updatedAt: serverTimestamp(),
    });
    await syncMailboxRouteToWorker({
      action: nextStatus === 'active' ? 'register' : 'remove',
      email: route.email,
      ownerUid: route.ownerUid,
      isCustomDomain: route.isCustomDomain,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteMailboxRoute(route: MailboxRoute): Promise<void> {
  const path = `mailboxRoutes/${route.id}`;
  try {
    await deleteDoc(doc(db, 'mailboxRoutes', route.id));
    await syncMailboxRouteToWorker({
      action: 'remove',
      email: route.email,
      ownerUid: route.ownerUid,
      isCustomDomain: route.isCustomDomain,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function submitDomainEnquiryDoc(params: {
  fullName: string;
  email: string;
  phone: string;
  requestedDomain: string;
  requestedPrefix: string;
  requestedTier: PlanTier;
  notes: string;
  experienceLevel: string;
  qualification: string;
}): Promise<{
  ok: boolean;
  enquiryId?: string;
  mode?: 'live' | 'sandbox';
  detail?: string;
  error?: string;
}> {
  const applicantName = clampStr(params.fullName, LIMITS.NAME_MAX);
  const applicantEmail = clampStr(params.email.toLowerCase(), LIMITS.EMAIL_MAX);
  const phone = clampStr(params.phone || '', LIMITS.PHONE_MAX);
  const requestedDomain = clampStr(
    (params.requestedDomain || 'mail.sunmedx.sbs').toLowerCase(),
    LIMITS.DOMAIN_MAX
  );
  const requestedPrefix = clampStr(
    (params.requestedPrefix || 'clinic').toLowerCase(),
    LIMITS.LOCAL_PART_MAX
  );
  const notesCombined = clampStr(
    [
      params.notes,
      params.experienceLevel ? `Scale: ${params.experienceLevel}` : '',
      params.qualification ? `Relay: ${params.qualification}` : '',
    ]
      .filter(Boolean)
      .join(' · '),
    LIMITS.NOTES_MAX
  );

  if (!applicantName || !REGEX.EMAIL.test(applicantEmail)) {
    return { ok: false, error: 'Please enter a valid full name and email address.' };
  }
  if (!REGEX.DOMAIN.test(requestedDomain)) {
    return { ok: false, error: 'Enter a valid domain such as mail.sunmedx.sbs or clinic.com.' };
  }
  if (requestedDomain === RESERVED_ROOT_DOMAIN) {
    return { ok: false, error: 'Root domain sunmedx.sbs is reserved and email-free. Use mail.sunmedx.sbs or another custom domain.' };
  }
  if (!REGEX.LOCAL_PART.test(requestedPrefix)) {
    return { ok: false, error: 'Prefix may only contain letters, numbers, dots, underscores, or hyphens.' };
  }

  const enquiryId = randomId('enq');
  const path = `domainEnquiries/${enquiryId}`;
  try {
    await setDoc(doc(db, 'domainEnquiries', enquiryId), {
      applicantName,
      applicantEmail,
      phone,
      requestedDomain,
      requestedPrefix,
      requestedTier: params.requestedTier,
      notes: notesCombined,
      status: 'pending_review',
      adminNotes: '',
      razorpayPaymentLinkUrl: '',
      razorpayPaymentLinkId: '',
      assignedUid: '',
      reviewedBy: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }

  const apiRes = await submitWorkspaceEnquiry({
    fullName: applicantName,
    email: applicantEmail,
    phone,
    domain: requestedDomain,
    requestedPrefix,
    requestedTier: params.requestedTier,
    notes: notesCombined,
    experienceLevel: params.experienceLevel,
    qualification: params.qualification,
  });

  return {
    ...apiRes,
    enquiryId,
  };
}

export async function updateDomainEnquiryAdmin(
  enquiryId: string,
  adminEmail: string,
  updates: {
    requestedDomain?: string;
    requestedPrefix?: string;
    requestedTier?: PlanTier;
    status: EnquiryStatus;
    adminNotes: string;
    razorpayPaymentLinkUrl?: string;
    razorpayPaymentLinkId?: string;
    assignedUid?: string;
  }
): Promise<void> {
  const path = `domainEnquiries/${enquiryId}`;
  try {
    const payload: Record<string, unknown> = {
      status: updates.status,
      adminNotes: clampStr(updates.adminNotes || '', LIMITS.NOTES_MAX),
      reviewedBy: clampStr(adminEmail.toLowerCase(), LIMITS.EMAIL_MAX),
      reviewedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (updates.requestedDomain !== undefined) {
      payload.requestedDomain = clampStr(updates.requestedDomain.toLowerCase(), LIMITS.DOMAIN_MAX);
    }
    if (updates.requestedPrefix !== undefined) {
      payload.requestedPrefix = clampStr(updates.requestedPrefix.toLowerCase(), LIMITS.LOCAL_PART_MAX);
    }
    if (updates.requestedTier !== undefined) {
      payload.requestedTier = updates.requestedTier;
    }
    if (updates.razorpayPaymentLinkUrl !== undefined) {
      payload.razorpayPaymentLinkUrl = clampStr(updates.razorpayPaymentLinkUrl, LIMITS.URL_MAX);
    }
    if (updates.razorpayPaymentLinkId !== undefined) {
      payload.razorpayPaymentLinkId = clampStr(updates.razorpayPaymentLinkId, LIMITS.UID_MAX);
    }
    if (updates.assignedUid !== undefined) {
      payload.assignedUid = clampStr(updates.assignedUid, LIMITS.UID_MAX);
    }

    await updateDoc(doc(db, 'domainEnquiries', enquiryId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateUserSubscriptionAdmin(
  uid: string,
  planTier: PlanTier,
  billingStatus: 'free' | 'active' | 'pending' | 'past_due' | 'cancelled',
  extra?: {
    razorpayCustomerId?: string;
    razorpaySubscriptionId?: string;
    razorpayPaymentId?: string;
  }
): Promise<void> {
  const path = `subscriptions/${uid}`;
  const ref = doc(db, 'subscriptions', uid);
  const plan = getPlanDefinition(planTier);
  try {
    const existing = await getDoc(ref);
    if (existing.exists()) {
      const curr = existing.data() as WorkspaceSubscription;
      await updateDoc(ref, {
        planTier,
        billingStatus,
        razorpayCustomerId: clampStr(
          extra?.razorpayCustomerId ?? curr.razorpayCustomerId ?? '',
          LIMITS.UID_MAX
        ),
        razorpaySubscriptionId: clampStr(
          extra?.razorpaySubscriptionId ?? curr.razorpaySubscriptionId ?? '',
          LIMITS.UID_MAX
        ),
        razorpayPaymentId: clampStr(
          extra?.razorpayPaymentId ?? curr.razorpayPaymentId ?? '',
          LIMITS.UID_MAX
        ),
        maxMailboxes: plan.maxMailboxes,
        maxCustomDomains: plan.maxCustomDomains,
        maxDriveBytes: plan.maxDriveBytes,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        uid,
        planTier,
        billingStatus,
        razorpayCustomerId: clampStr(extra?.razorpayCustomerId ?? '', LIMITS.UID_MAX),
        razorpaySubscriptionId: clampStr(extra?.razorpaySubscriptionId ?? '', LIMITS.UID_MAX),
        razorpayPaymentId: clampStr(extra?.razorpayPaymentId ?? '', LIMITS.UID_MAX),
        maxMailboxes: plan.maxMailboxes,
        maxCustomDomains: plan.maxCustomDomains,
        maxDriveBytes: plan.maxDriveBytes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function provisionEnquiryWorkspace(params: {
  enquiry: DomainEnquiry;
  adminEmail: string;
  targetUid: string;
  assignedPrefix: string;
  assignedDomain: string;
  planTier: PlanTier;
  adminNotes: string;
}): Promise<{ preSignupQueued: boolean; assignedEmail: string }> {
  const prefix = clampStr(params.assignedPrefix.trim().toLowerCase(), LIMITS.LOCAL_PART_MAX);
  const domain = clampStr(params.assignedDomain.trim().toLowerCase(), LIMITS.DOMAIN_MAX);
  const assignedEmail = `${prefix}@${domain}`;
  const isCustomDomain = domain !== 'mail.sunmedx.sbs';
  const cleanTargetUid = params.targetUid.trim();

  if (!REGEX.EMAIL.test(assignedEmail)) {
    throw new Error('Assigned prefix and domain must form a valid email address.');
  }
  assertAllowedMailDomain(domain);

  if (cleanTargetUid) {
    await updateUserSubscriptionAdmin(
      cleanTargetUid,
      params.planTier,
      params.planTier === 'starter' ? 'free' : 'active'
    );

    await claimSharedMailboxRoute({
      email: assignedEmail,
      ownerUid: cleanTargetUid,
      ownerEmail: params.enquiry.applicantEmail,
      assignedBy: params.adminEmail,
      isCustomDomain,
    });

    if (isCustomDomain) {
      await saveDomainConfig(
        cleanTargetUid,
        randomId('dom'),
        {
          domainName: domain,
          senderName: params.enquiry.applicantName,
          senderPrefix: prefix,
          preferredProvider: 'auto',
          cfRoutingEnabled: true,
          providerVerified: false,
          verificationStatus: 'pending',
        },
        true
      );
    }
  }

  const headers = await getBearerHeaders(true);
  await fetch('/api/admin/enquiries/register-claim', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      applicantEmail: params.enquiry.applicantEmail,
      enquiryId: params.enquiry.id,
      planTier: params.planTier,
      assignedEmail,
      isCustomDomain,
      targetUid: cleanTargetUid,
    }),
  });

  await updateDomainEnquiryAdmin(params.enquiry.id, params.adminEmail, {
    requestedDomain: domain,
    requestedPrefix: prefix,
    requestedTier: params.planTier,
    status: cleanTargetUid ? 'provisioned' : 'approved',
    adminNotes: params.adminNotes,
    assignedUid: cleanTargetUid,
  });

  return { preSignupQueued: !cleanTargetUid, assignedEmail };
}

export async function fetchAllUsersAdmin(): Promise<UserProfile[]> {
  try {
    const snap = await getDocs(query(collection(db, 'users'), limit(100)));
    return snap.docs.map((d) => d.data() as UserProfile);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'users');
  }
}

export async function fetchAllSubscriptionsAdmin(): Promise<WorkspaceSubscription[]> {
  try {
    const snap = await getDocs(query(collection(db, 'subscriptions'), limit(100)));
    return snap.docs.map((d) => d.data() as WorkspaceSubscription);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'subscriptions');
  }
}

export async function fetchBillingServerStatus(): Promise<BillingServerStatus> {
  const headers = await getBearerHeaders(false);
  const res = await fetch('/api/billing/status', { headers });
  if (!res.ok) {
    return {
      razorpayConfigured: false,
      proPlanConfigured: false,
      teamPlanConfigured: false,
      mode: 'sandbox',
    };
  }
  return (await res.json()) as BillingServerStatus;
}

export async function fetchServerBillingEntitlement(): Promise<WorkspaceSubscription | null> {
  if (!auth?.currentUser) return null;
  const headers = await getBearerHeaders(false);
  const res = await fetch('/api/billing/me', { headers });
  if (!res.ok) return null;
  const data = (await res.json()) as { ok: boolean; billing?: WorkspaceSubscription | null };
  return data.billing || null;
}

export async function createRazorpaySubscriptionCheckout(planTier: 'pro' | 'team'): Promise<{
  ok: boolean;
  mode?: 'live' | 'sandbox';
  kind?: 'subscription' | 'payment_link';
  subscriptionId?: string;
  paymentLinkId?: string;
  shortUrl?: string;
  detail?: string;
  error?: string;
}> {
  const headers = await getBearerHeaders(true);
  const res = await fetch('/api/billing/create-subscription', {
    method: 'POST',
    headers,
    body: JSON.stringify({ planTier }),
  });
  return (await res.json()) as {
    ok: boolean;
    mode?: 'live' | 'sandbox';
    kind?: 'subscription' | 'payment_link';
    subscriptionId?: string;
    paymentLinkId?: string;
    shortUrl?: string;
    detail?: string;
    error?: string;
  };
}

export async function createAdminEnquiryPaymentLink(params: {
  enquiryId: string;
  applicantName: string;
  applicantEmail: string;
  requestedDomain: string;
  planTier: 'pro' | 'team';
}): Promise<{
  ok: boolean;
  mode?: 'live' | 'sandbox';
  paymentLinkId?: string;
  shortUrl?: string;
  detail?: string;
  error?: string;
}> {
  const headers = await getBearerHeaders(true);
  const res = await fetch('/api/billing/create-payment-link', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    mode?: 'live' | 'sandbox';
    paymentLinkId?: string;
    shortUrl?: string;
    detail?: string;
    error?: string;
  };
}

export async function confirmRazorpayPayment(params: {
  planTier: 'pro' | 'team';
  razorpay_payment_id: string;
  razorpay_subscription_id?: string;
  razorpay_payment_link_id?: string;
  razorpay_payment_link_reference_id?: string;
  razorpay_payment_link_status?: string;
  razorpay_signature: string;
}): Promise<{ ok: boolean; billing?: WorkspaceSubscription; error?: string }> {
  const headers = await getBearerHeaders(true);
  const res = await fetch('/api/billing/confirm', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return (await res.json()) as { ok: boolean; billing?: WorkspaceSubscription; error?: string };
}

export const DEFAULT_GATEWAY_CATALOG: GatewayCatalog = {
  razorpayEnabled: true,
  razorpayProPlanId: '',
  razorpayTeamPlanId: '',
  stripeEnabled: true,
  stripeProPriceId: '',
  stripeTeamPriceId: '',
  paypalEnabled: true,
  paypalProPlanId: '',
  paypalTeamPlanId: '',
  proMonthlyInr: PLAN_CATALOG.pro.priceMonthlyInr,
  teamMonthlyInr: PLAN_CATALOG.team.priceMonthlyInr,
  proMonthlyUsd: PLAN_CATALOG.pro.priceMonthlyUsd,
  teamMonthlyUsd: PLAN_CATALOG.team.priceMonthlyUsd,
  defaultCurrency: 'INR',
  updatedBy: PRIMARY_ADMIN_EMAIL,
};

export async function fetchGatewayCatalog(): Promise<GatewayCatalog> {
  try {
    const snap = await getDoc(doc(db, 'gatewayCatalog', 'default'));
    if (!snap.exists()) return DEFAULT_GATEWAY_CATALOG;
    return { ...DEFAULT_GATEWAY_CATALOG, ...(snap.data() as Partial<GatewayCatalog>) };
  } catch {
    return DEFAULT_GATEWAY_CATALOG;
  }
}

export async function saveGatewayCatalog(
  catalog: Omit<GatewayCatalog, 'updatedBy' | 'updatedAt'>,
  adminEmail: string
): Promise<void> {
  const path = 'gatewayCatalog/default';
  try {
    await setDoc(doc(db, 'gatewayCatalog', 'default'), {
      razorpayEnabled: Boolean(catalog.razorpayEnabled),
      razorpayProPlanId: clampStr(catalog.razorpayProPlanId || '', LIMITS.UID_MAX),
      razorpayTeamPlanId: clampStr(catalog.razorpayTeamPlanId || '', LIMITS.UID_MAX),
      stripeEnabled: Boolean(catalog.stripeEnabled),
      stripeProPriceId: clampStr(catalog.stripeProPriceId || '', LIMITS.UID_MAX),
      stripeTeamPriceId: clampStr(catalog.stripeTeamPriceId || '', LIMITS.UID_MAX),
      paypalEnabled: Boolean(catalog.paypalEnabled),
      paypalProPlanId: clampStr(catalog.paypalProPlanId || '', LIMITS.UID_MAX),
      paypalTeamPlanId: clampStr(catalog.paypalTeamPlanId || '', LIMITS.UID_MAX),
      proMonthlyInr: Math.max(0, Math.min(1000000, Math.round(Number(catalog.proMonthlyInr) || 0))),
      teamMonthlyInr: Math.max(0, Math.min(1000000, Math.round(Number(catalog.teamMonthlyInr) || 0))),
      proMonthlyUsd: Math.max(0, Math.min(100000, Math.round(Number(catalog.proMonthlyUsd) || 0))),
      teamMonthlyUsd: Math.max(0, Math.min(100000, Math.round(Number(catalog.teamMonthlyUsd) || 0))),
      defaultCurrency: catalog.defaultCurrency === 'USD' ? 'USD' : 'INR',
      updatedBy: clampStr(adminEmail.toLowerCase(), LIMITS.EMAIL_MAX) || PRIMARY_ADMIN_EMAIL,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function createUnifiedBillingCheckout(params: {
  gateway: PaymentGatewayId;
  planTier: 'pro' | 'team';
  currency: BillingCurrency;
}): Promise<{
  ok: boolean;
  gateway?: PaymentGatewayId;
  mode?: 'live' | 'sandbox';
  checkoutUrl?: string;
  shortUrl?: string;
  sessionId?: string;
  orderId?: string;
  subscriptionId?: string;
  paymentLinkId?: string;
  detail?: string;
  error?: string;
}> {
  const headers = await getBearerHeaders(true);
  const res = await fetch('/api/billing/create-checkout', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    gateway?: PaymentGatewayId;
    mode?: 'live' | 'sandbox';
    checkoutUrl?: string;
    shortUrl?: string;
    sessionId?: string;
    orderId?: string;
    subscriptionId?: string;
    paymentLinkId?: string;
    detail?: string;
    error?: string;
  };
}

export async function confirmUnifiedBillingPayment(params: {
  gateway: PaymentGatewayId;
  planTier: 'pro' | 'team';
  currency?: BillingCurrency;
  stripe_session_id?: string;
  paypal_order_id?: string;
  paypal_subscription_id?: string;
  razorpay_payment_id?: string;
  razorpay_subscription_id?: string;
  razorpay_payment_link_id?: string;
  razorpay_payment_link_reference_id?: string;
  razorpay_payment_link_status?: string;
  razorpay_signature?: string;
}): Promise<{ ok: boolean; billing?: WorkspaceSubscription; error?: string }> {
  const headers = await getBearerHeaders(true);
  const res = await fetch('/api/billing/confirm', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return (await res.json()) as { ok: boolean; billing?: WorkspaceSubscription; error?: string };
}

export async function createBookingDepositCheckout(params: {
  slug: string;
  gateway: PaymentGatewayId;
  guestName: string;
  guestEmail: string;
  dateStr: string;
  startMinutes: number;
}): Promise<{
  ok: boolean;
  mode?: 'live' | 'sandbox';
  gateway?: PaymentGatewayId | 'sandbox';
  checkoutUrl?: string;
  shortUrl?: string;
  paymentReference?: string;
  amount?: number;
  currency?: BillingCurrency;
  detail?: string;
  error?: string;
}> {
  const res = await fetch('/api/bookings/create-checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    mode?: 'live' | 'sandbox';
    gateway?: PaymentGatewayId | 'sandbox';
    checkoutUrl?: string;
    shortUrl?: string;
    paymentReference?: string;
    amount?: number;
    currency?: BillingCurrency;
    detail?: string;
    error?: string;
  };
}

export async function confirmBookingDepositPayment(params: {
  slug: string;
  gateway: PaymentGatewayId;
  stripe_session_id?: string;
  paypal_order_id?: string;
  razorpay_payment_id?: string;
  razorpay_payment_link_id?: string;
  razorpay_payment_link_reference_id?: string;
  razorpay_payment_link_status?: string;
  razorpay_signature?: string;
}): Promise<{
  ok: boolean;
  verified?: boolean;
  paymentReference?: string;
  paymentGateway?: PaymentGatewayId;
  paymentAmount?: number;
  paymentCurrency?: BillingCurrency;
  error?: string;
}> {
  const res = await fetch('/api/bookings/confirm-payment', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    verified?: boolean;
    paymentReference?: string;
    paymentGateway?: PaymentGatewayId;
    paymentAmount?: number;
    paymentCurrency?: BillingCurrency;
    error?: string;
  };
}

export async function updateUserWorkspacePrefs(
  uid: string,
  prefs: {
    displayName?: string;
    themeMode?: InboxThemeMode;
    density?: InboxDensity;
    customLabels?: string[];
    signatureHtml?: string;
  }
): Promise<void> {
  const path = `users/${uid}`;
  try {
    const payload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };
    if (prefs.displayName !== undefined) {
      const cleanName = clampStr(prefs.displayName, LIMITS.NAME_MAX);
      if (cleanName) payload.displayName = cleanName;
    }
    if (prefs.themeMode !== undefined) {
      payload.themeMode = prefs.themeMode;
    }
    if (prefs.density !== undefined) {
      payload.density = prefs.density;
    }
    if (prefs.customLabels !== undefined) {
      payload.customLabels = prefs.customLabels
        .slice(0, 12)
        .map((l) => clampStr(l, LIMITS.LABEL_MAX))
        .filter(Boolean);
    }
    if (prefs.signatureHtml !== undefined) {
      payload.signatureHtml = clampStr(sanitizeEmailHtml(prefs.signatureHtml), LIMITS.SIGNATURE_HTML_MAX);
    }
    await updateDoc(doc(db, 'users', uid), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateMessageLabels(
  uid: string,
  messageId: string,
  labels: string[]
): Promise<void> {
  const path = `users/${uid}/messages/${messageId}`;
  try {
    const cleanLabels = labels
      .slice(0, 8)
      .map((l) => clampStr(l, LIMITS.LABEL_MAX))
      .filter(Boolean);
    await updateDoc(doc(db, 'users', uid, 'messages', messageId), {
      labels: cleanLabels,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function snoozeMailMessage(
  uid: string,
  messageId: string,
  snoozedUntilIso: string
): Promise<void> {
  const path = `users/${uid}/messages/${messageId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'messages', messageId), {
      snoozedUntil: clampStr(snoozedUntilIso, 64),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function resurfaceSnoozedMessages(uid: string, messages: MailMessage[]): Promise<number> {
  const now = Date.now();
  const due = messages.filter((m) => {
    if (!m.snoozedUntil) return false;
    const ts = Date.parse(m.snoozedUntil);
    return !Number.isNaN(ts) && ts <= now;
  });
  if (due.length === 0) return 0;
  try {
    const batch = writeBatch(db);
    for (const msg of due.slice(0, 20)) {
      batch.update(doc(db, 'users', uid, 'messages', msg.id), {
        snoozedUntil: '',
        isRead: false,
        folder: msg.folder === 'archive' ? 'inbox' : msg.folder,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
    return due.length;
  } catch {
    return 0;
  }
}

export async function saveMessageAiResult(
  uid: string,
  messageId: string,
  result: {
    aiSummary?: string;
    aiPriority?: AiPriority;
    aiCategory?: AiCategory;
  }
): Promise<void> {
  const path = `users/${uid}/messages/${messageId}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (result.aiSummary !== undefined) {
      payload.aiSummary = clampStr(result.aiSummary, LIMITS.AI_SUMMARY_MAX);
    }
    if (result.aiPriority !== undefined) {
      payload.aiPriority = result.aiPriority;
    }
    if (result.aiCategory !== undefined) {
      payload.aiCategory = result.aiCategory;
    }
    await updateDoc(doc(db, 'users', uid, 'messages', messageId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function callAiMailAssist(params: {
  task: 'summarize' | 'draft_reply' | 'triage';
  subject: string;
  bodyText: string;
  fromName?: string;
  fromEmail?: string;
  tone?: 'concise' | 'clinical' | 'warm';
  customInstruction?: string;
}): Promise<{
  ok: boolean;
  summary?: string;
  replySubject?: string;
  replyText?: string;
  replyHtml?: string;
  priority?: AiPriority;
  category?: AiCategory;
  suggestedLabel?: string;
  error?: string;
}> {
  const headers = await getBearerHeaders(true);
  const res = await fetch('/api/ai/mail-assist', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    summary?: string;
    replySubject?: string;
    replyText?: string;
    replyHtml?: string;
    priority?: AiPriority;
    category?: AiCategory;
    suggestedLabel?: string;
    error?: string;
  };
}

export async function claimApprovedEnquiryOnLogin(): Promise<{
  ok: boolean;
  claimed?: {
    applicantEmail: string;
    enquiryId: string;
    planTier: PlanTier;
    assignedEmail: string;
    isCustomDomain: boolean;
  } | null;
  billing?: WorkspaceSubscription;
}> {
  if (!auth?.currentUser?.emailVerified) return { ok: true, claimed: null };
  const headers = await getBearerHeaders(true);
  const res = await fetch('/api/billing/claim-approved', {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  if (!res.ok) return { ok: false, claimed: null };
  return (await res.json()) as {
    ok: boolean;
    claimed?: {
      applicantEmail: string;
      enquiryId: string;
      planTier: PlanTier;
      assignedEmail: string;
      isCustomDomain: boolean;
    } | null;
    billing?: WorkspaceSubscription;
  };
}

function normalizeContactTags(rawTags: string[]): string[] {
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of rawTags) {
    const tag = clampStr(raw.trim().toLowerCase(), LIMITS.TAG_MAX);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    cleaned.push(tag);
    if (cleaned.length >= LIMITS.MAX_CONTACT_TAGS) break;
  }
  return cleaned;
}

export async function saveContact(
  uid: string,
  input: {
    email: string;
    name: string;
    company?: string;
    tags: string[];
    subscribed: boolean;
    source: ContactSource;
    notes?: string;
  },
  existingId?: string
): Promise<string> {
  const email = clampStr(input.email.trim().toLowerCase(), LIMITS.EMAIL_MAX);
  if (!REGEX.EMAIL.test(email)) {
    throw new Error('Enter a valid contact email address.');
  }
  const name = clampStr(input.name.trim(), LIMITS.NAME_MAX) || email.split('@')[0] || 'Contact';
  const company = clampStr((input.company || '').trim(), LIMITS.COMPANY_MAX);
  const tags = normalizeContactTags(input.tags);
  const notes = clampStr((input.notes || '').trim(), LIMITS.CONTACT_NOTES_MAX);
  const id = existingId || randomId('cnt');
  const path = `users/${uid}/contacts/${id}`;

  try {
    if (!existingId) {
      await setDoc(doc(db, 'users', uid, 'contacts', id), {
        ownerUid: uid,
        email,
        name,
        company,
        tags,
        subscribed: Boolean(input.subscribed),
        source: input.source,
        notes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'users', uid, 'contacts', id), {
        email,
        name,
        company,
        tags,
        subscribed: Boolean(input.subscribed),
        source: input.source,
        notes,
        updatedAt: serverTimestamp(),
      });
    }
    return id;
  } catch (err) {
    handleFirestoreError(err, existingId ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

export async function deleteContact(uid: string, contactId: string): Promise<void> {
  const path = `users/${uid}/contacts/${contactId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'contacts', contactId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function updateContactSubscription(
  uid: string,
  contactId: string,
  subscribed: boolean
): Promise<void> {
  const path = `users/${uid}/contacts/${contactId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'contacts', contactId), {
      subscribed: Boolean(subscribed),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function importContactsCsvBatch(
  uid: string,
  rows: Array<{ email: string; name: string; company: string; tags: string[]; notes: string }>,
  existingContacts: Contact[]
): Promise<{ imported: number; skippedDuplicates: number; skippedInvalid: number; truncatedByCap: number }> {
  const existingSet = new Set(existingContacts.map((c) => c.email.trim().toLowerCase()));
  const availableSlots = Math.max(0, LIMITS.MAX_CONTACTS_CAP - existingContacts.length);
  if (availableSlots === 0) {
    throw new Error(`Audience capacity reached (${LIMITS.MAX_CONTACTS_CAP} contacts max). Remove unused contacts before importing more.`);
  }

  let skippedDuplicates = 0;
  let skippedInvalid = 0;
  const toInsert: Array<{ email: string; name: string; company: string; tags: string[]; notes: string }> = [];
  const batchSeen = new Set<string>();

  for (const row of rows) {
    const email = clampStr(row.email.trim().toLowerCase(), LIMITS.EMAIL_MAX);
    if (!REGEX.EMAIL.test(email)) {
      skippedInvalid += 1;
      continue;
    }
    if (existingSet.has(email) || batchSeen.has(email)) {
      skippedDuplicates += 1;
      continue;
    }
    batchSeen.add(email);
    toInsert.push({
      email,
      name: clampStr(row.name.trim(), LIMITS.NAME_MAX) || email.split('@')[0] || 'Contact',
      company: clampStr(row.company.trim(), LIMITS.COMPANY_MAX),
      tags: normalizeContactTags(row.tags),
      notes: clampStr(row.notes.trim(), LIMITS.CONTACT_NOTES_MAX),
    });
  }

  const cappedRows = toInsert.slice(0, availableSlots);
  const truncatedByCap = Math.max(0, toInsert.length - cappedRows.length);

  for (let i = 0; i < cappedRows.length; i += 400) {
    const chunk = cappedRows.slice(i, i + 400);
    const batch = writeBatch(db);
    for (const item of chunk) {
      const id = randomId('cnt');
      batch.set(doc(db, 'users', uid, 'contacts', id), {
        ownerUid: uid,
        email: item.email,
        name: item.name,
        company: item.company,
        tags: item.tags,
        subscribed: true,
        source: 'csv',
        notes: item.notes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }

  return {
    imported: cappedRows.length,
    skippedDuplicates,
    skippedInvalid,
    truncatedByCap,
  };
}

export async function saveCampaignRecord(
  uid: string,
  input: Omit<Campaign, 'id' | 'ownerUid' | 'createdAt' | 'updatedAt'>,
  explicitId?: string
): Promise<string> {
  const id = explicitId && REGEX.ID.test(explicitId) ? explicitId : randomId('cmp');
  const fromEmail = clampStr(input.fromEmail.trim().toLowerCase(), LIMITS.EMAIL_MAX);
  if (!REGEX.EMAIL.test(fromEmail)) {
    throw new Error('Valid sender address is required for campaigns.');
  }
  const domainPart = fromEmail.split('@')[1] || '';
  assertAllowedMailDomain(domainPart);

  const path = `users/${uid}/campaigns/${id}`;
  try {
    const cleanHtml = clampStr(sanitizeEmailHtml(input.bodyHtml || ''), LIMITS.BODY_HTML_MAX);
    const cleanText = clampStr(input.bodyText || (cleanHtml ? htmlToPlainText(cleanHtml) : ''), LIMITS.BODY_MAX);
    await setDoc(doc(db, 'users', uid, 'campaigns', id), {
      ownerUid: uid,
      name: clampStr(input.name, LIMITS.CAMPAIGN_NAME_MAX) || 'Clinic Campaign',
      subject: clampStr(input.subject, LIMITS.SUBJECT_MAX) || '(No Subject)',
      bodyHtml: cleanHtml,
      bodyText: cleanText,
      segmentTag: clampStr(input.segmentTag.trim().toLowerCase(), LIMITS.SEGMENT_TAG_MAX),
      provider: input.provider,
      fromEmail,
      totalTarget: Math.max(0, Math.min(1000, Math.round(input.totalTarget))),
      sentCount: Math.max(0, Math.min(1000, Math.round(input.sentCount))),
      skippedCount: Math.max(0, Math.min(1000, Math.round(input.skippedCount))),
      failedCount: Math.max(0, Math.min(1000, Math.round(input.failedCount))),
      status: input.status,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateCampaignRecord(
  uid: string,
  campaignId: string,
  updates: Partial<
    Pick<
      Campaign,
      'name' | 'subject' | 'bodyHtml' | 'bodyText' | 'segmentTag' | 'provider' | 'fromEmail' | 'totalTarget' | 'sentCount' | 'skippedCount' | 'failedCount' | 'status'
    >
  >
): Promise<void> {
  const path = `users/${uid}/campaigns/${campaignId}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (updates.name !== undefined) payload.name = clampStr(updates.name, LIMITS.CAMPAIGN_NAME_MAX) || 'Clinic Campaign';
    if (updates.subject !== undefined) payload.subject = clampStr(updates.subject, LIMITS.SUBJECT_MAX) || '(No Subject)';
    if (updates.bodyHtml !== undefined) payload.bodyHtml = clampStr(sanitizeEmailHtml(updates.bodyHtml), LIMITS.BODY_HTML_MAX);
    if (updates.bodyText !== undefined) payload.bodyText = clampStr(updates.bodyText, LIMITS.BODY_MAX);
    if (updates.segmentTag !== undefined) payload.segmentTag = clampStr(updates.segmentTag.trim().toLowerCase(), LIMITS.SEGMENT_TAG_MAX);
    if (updates.provider !== undefined) payload.provider = updates.provider;
    if (updates.fromEmail !== undefined) {
      const fromEmail = clampStr(updates.fromEmail.trim().toLowerCase(), LIMITS.EMAIL_MAX);
      assertAllowedMailDomain(fromEmail.split('@')[1] || '');
      payload.fromEmail = fromEmail;
    }
    if (updates.totalTarget !== undefined) payload.totalTarget = Math.max(0, Math.min(1000, Math.round(updates.totalTarget)));
    if (updates.sentCount !== undefined) payload.sentCount = Math.max(0, Math.min(1000, Math.round(updates.sentCount)));
    if (updates.skippedCount !== undefined) payload.skippedCount = Math.max(0, Math.min(1000, Math.round(updates.skippedCount)));
    if (updates.failedCount !== undefined) payload.failedCount = Math.max(0, Math.min(1000, Math.round(updates.failedCount)));
    if (updates.status !== undefined) payload.status = updates.status;
    await updateDoc(doc(db, 'users', uid, 'campaigns', campaignId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function markContactsLastContacted(
  uid: string,
  contactIds: string[],
  timestampIso: string
): Promise<void> {
  if (contactIds.length === 0) return;
  const cleanTs = clampStr(timestampIso, 64);
  for (let i = 0; i < contactIds.length; i += 400) {
    const chunk = contactIds.slice(i, i + 400);
    const batch = writeBatch(db);
    for (const contactId of chunk) {
      batch.update(doc(db, 'users', uid, 'contacts', contactId), {
        lastContactedAt: cleanTs,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }
}

export async function fetchCampaignOptOuts(): Promise<CampaignOptOutRecord[]> {
  if (!auth?.currentUser?.emailVerified) return [];
  try {
    const headers = await getBearerHeaders(false);
    const res = await fetch('/api/campaigns/opt-outs', { headers });
    if (!res.ok) return [];
    const data = (await res.json()) as { ok?: boolean; optOuts?: CampaignOptOutRecord[] };
    return Array.isArray(data.optOuts) ? data.optOuts : [];
  } catch {
    return [];
  }
}

export async function reconcileCampaignOptOuts(
  uid: string,
  contacts: Contact[],
  optOuts: CampaignOptOutRecord[]
): Promise<number> {
  if (optOuts.length === 0 || contacts.length === 0) return 0;
  const optOutEmails = new Set(optOuts.map((o) => o.email.trim().toLowerCase()));
  const toUnsub = contacts.filter((c) => c.subscribed && optOutEmails.has(c.email.trim().toLowerCase()));
  if (toUnsub.length === 0) return 0;
  for (let i = 0; i < toUnsub.length; i += 400) {
    const chunk = toUnsub.slice(i, i + 400);
    const batch = writeBatch(db);
    for (const c of chunk) {
      batch.update(doc(db, 'users', uid, 'contacts', c.id), {
        subscribed: false,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }
  return toUnsub.length;
}

export async function sendCampaignBatchViaApi(params: {
  campaignId: string;
  provider: OutboundProvider;
  fromName: string;
  fromEmail: string;
  subject: string;
  text: string;
  html: string;
  includeUnsubscribe: boolean;
  recipients: Array<{ email: string; name: string; company: string }>;
}): Promise<{
  ok: boolean;
  error?: string;
  driverArchitecture?: {
    activeProvider: string;
    phase: string;
    upgradeTargets: string[];
  };
  results?: CampaignBatchRecipientResult[];
}> {
  const headers = await getBearerHeaders(true);
  const res = await fetch('/api/campaigns/send-batch', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...params,
      html: params.html ? sanitizeEmailHtml(params.html) : '',
    }),
  });
  return (await res.json().catch(() => ({ ok: false, error: 'Invalid server response.' }))) as {
    ok: boolean;
    error?: string;
    driverArchitecture?: {
      activeProvider: string;
      phase: string;
      upgradeTargets: string[];
    };
    results?: CampaignBatchRecipientResult[];
  };
}

export async function saveEmailTemplate(
  uid: string,
  input: {
    name: string;
    category: TemplateCategory;
    subject: string;
    bodyHtml: string;
    bodyText: string;
  },
  explicitId?: string
): Promise<string> {
  const id = explicitId && REGEX.ID.test(explicitId) ? explicitId : randomId('tpl');
  const cleanName = clampStr(input.name, LIMITS.TEMPLATE_NAME_MAX);
  const cleanSubject = clampStr(input.subject, LIMITS.SUBJECT_MAX);
  if (!cleanName) throw new Error('Template name is required.');
  if (!cleanSubject) throw new Error('Template subject is required.');

  const cleanHtml = clampStr(sanitizeEmailHtml(input.bodyHtml || ''), LIMITS.BODY_HTML_MAX);
  const cleanText = clampStr(
    input.bodyText || (cleanHtml ? htmlToPlainText(cleanHtml) : ''),
    LIMITS.BODY_MAX
  );
  const mergeTags = extractMergeTags(cleanSubject, cleanHtml, cleanText).slice(
    0,
    LIMITS.MAX_TEMPLATE_TAGS
  );

  const path = `users/${uid}/emailTemplates/${id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'emailTemplates', id), {
      ownerUid: uid,
      name: cleanName,
      category: input.category,
      subject: cleanSubject,
      bodyHtml: cleanHtml,
      bodyText: cleanText,
      mergeTags,
      usageCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateEmailTemplate(
  uid: string,
  templateId: string,
  input: {
    name: string;
    category: TemplateCategory;
    subject: string;
    bodyHtml: string;
    bodyText: string;
  }
): Promise<void> {
  const cleanName = clampStr(input.name, LIMITS.TEMPLATE_NAME_MAX);
  const cleanSubject = clampStr(input.subject, LIMITS.SUBJECT_MAX);
  if (!cleanName) throw new Error('Template name is required.');
  if (!cleanSubject) throw new Error('Template subject is required.');

  const cleanHtml = clampStr(sanitizeEmailHtml(input.bodyHtml || ''), LIMITS.BODY_HTML_MAX);
  const cleanText = clampStr(
    input.bodyText || (cleanHtml ? htmlToPlainText(cleanHtml) : ''),
    LIMITS.BODY_MAX
  );
  const mergeTags = extractMergeTags(cleanSubject, cleanHtml, cleanText).slice(
    0,
    LIMITS.MAX_TEMPLATE_TAGS
  );

  const path = `users/${uid}/emailTemplates/${templateId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'emailTemplates', templateId), {
      name: cleanName,
      category: input.category,
      subject: cleanSubject,
      bodyHtml: cleanHtml,
      bodyText: cleanText,
      mergeTags,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteEmailTemplate(uid: string, templateId: string): Promise<void> {
  const path = `users/${uid}/emailTemplates/${templateId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'emailTemplates', templateId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function incrementEmailTemplateUsage(
  uid: string,
  template: EmailTemplate
): Promise<void> {
  if (template.isBuiltIn || template.usageCount >= 100000) return;
  const path = `users/${uid}/emailTemplates/${template.id}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'emailTemplates', template.id), {
      usageCount: increment(1),
      updatedAt: serverTimestamp(),
    });
  } catch {
    // Non-fatal counter update
  }
}
