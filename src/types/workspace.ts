export type WorkspaceSection = 'mail' | 'calendar' | 'drive' | 'billing' | 'admin';

export type PlanTier = 'starter' | 'pro' | 'team';

export type BillingStatus = 'free' | 'active' | 'pending' | 'past_due' | 'cancelled';

export type EnquiryStatus =
  | 'pending_review'
  | 'awaiting_payment'
  | 'approved'
  | 'provisioned'
  | 'rejected';

export type MailFolder = 'inbox' | 'starred' | 'sent' | 'drafts' | 'spam' | 'archive' | 'trash';

export type OutboundProvider = 'auto' | 'resend' | 'brevo' | 'cloudflare';

export type DeliveryStatus =
  | 'received'
  | 'sent_resend'
  | 'sent_brevo'
  | 'sent_cloudflare'
  | 'sent_local'
  | 'draft'
  | 'failed';

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  activeDomain: string;
  senderLocalPart: string;
  timezone: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface MailboxRoute {
  id: string;
  email: string;
  domainName: string;
  localPart: string;
  ownerUid: string;
  ownerEmail: string;
  isCustomDomain: boolean;
  status: 'active' | 'suspended';
  assignedBy: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface DomainEnquiry {
  id: string;
  applicantName: string;
  applicantEmail: string;
  phone: string;
  requestedDomain: string;
  requestedPrefix: string;
  requestedTier: PlanTier;
  notes: string;
  status: EnquiryStatus;
  adminNotes: string;
  razorpayPaymentLinkUrl: string;
  razorpayPaymentLinkId: string;
  assignedUid: string;
  reviewedBy: string;
  reviewedAt?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface WorkspaceSubscription {
  uid: string;
  planTier: PlanTier;
  billingStatus: BillingStatus;
  razorpayCustomerId: string;
  razorpaySubscriptionId: string;
  razorpayPaymentId: string;
  maxMailboxes: number;
  maxCustomDomains: number;
  maxDriveBytes: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface DomainConfig {
  id: string;
  ownerUid: string;
  domainName: string;
  senderName: string;
  senderPrefix: string;
  preferredProvider: OutboundProvider;
  cfRoutingEnabled: boolean;
  providerVerified: boolean;
  verificationStatus: 'pending' | 'verified' | 'sandbox';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface MailMessage {
  id: string;
  ownerUid: string;
  folder: Exclude<MailFolder, 'starred'>;
  threadId: string;
  fromEmail: string;
  fromName: string;
  toEmail: string;
  subject: string;
  snippet: string;
  bodyText: string;
  isRead: boolean;
  isStarred: boolean;
  deliveryStatus: DeliveryStatus;
  attachmentNames: string[];
  attachmentDriveIds: string[];
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface DeliveryLog {
  id: string;
  ownerUid: string;
  provider: 'resend' | 'brevo' | 'cloudflare' | 'cloudflare_inbound' | 'brevo_webhook' | 'local_sandbox';
  direction: 'outbound' | 'inbound';
  recipient: string;
  subject: string;
  status: 'delivered' | 'sandbox' | 'failed';
  detail: string;
  createdAt?: unknown;
}

export interface CalendarEvent {
  id: string;
  ownerUid: string;
  title: string;
  description: string;
  dateStr: string;
  startMinutes: number;
  durationMinutes: number;
  timezone: string;
  attendeeEmail: string;
  attendeeName: string;
  source: 'manual' | 'booking';
  status: 'confirmed' | 'cancelled';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface BookingProfile {
  ownerUid: string;
  slug: string;
  displayName: string;
  title: string;
  description: string;
  durationMinutes: number;
  timezone: string;
  startHour: number;
  endHour: number;
  workingDays: number[];
  isActive: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface BookingRequest {
  id: string;
  ownerUid: string;
  slug: string;
  guestName: string;
  guestEmail: string;
  notes: string;
  dateStr: string;
  startMinutes: number;
  durationMinutes: number;
  timezone: string;
  status: 'confirmed' | 'cancelled';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface BusySlot {
  id: string;
  ownerUid: string;
  slug: string;
  dateStr: string;
  startMinutes: number;
  durationMinutes: number;
  status: 'confirmed' | 'cancelled';
}

export interface DriveFile {
  id: string;
  ownerUid: string;
  name: string;
  folder: string;
  mimeType: string;
  sizeBytes: number;
  contentText: string;
  isPublic: boolean;
  shareSlug: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface PublicShare {
  ownerUid: string;
  fileId: string;
  shareSlug: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  contentText: string;
  isActive: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface AdminUser {
  id: string;
  uid: string;
  email: string;
  role: 'super_admin' | 'admin';
  grantedBy: string;
  createdAt?: unknown;
}

export interface MailServerStatus {
  resendConfigured: boolean;
  brevoConfigured: boolean;
  cloudflareEmailConfigured?: boolean;
  inboundWebhookConfigured: boolean;
  brevoWebhookConfigured?: boolean;
  razorpayConfigured?: boolean;
  appUrl: string;
}

export interface BillingServerStatus {
  razorpayConfigured: boolean;
  proPlanConfigured: boolean;
  teamPlanConfigured: boolean;
  mode: 'live' | 'sandbox';
}

export interface ToastNotice {
  id: string;
  tone: 'success' | 'info' | 'error';
  message: string;
}
