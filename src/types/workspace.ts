export type WorkspaceSection = 'mail' | 'calendar' | 'drive' | 'contacts' | 'billing' | 'admin';

export type PlanTier = 'starter' | 'pro' | 'team';

export type BillingCurrency = 'INR' | 'USD';

export type PaymentGatewayId = 'razorpay' | 'stripe' | 'paypal';

export type BillingStatus = 'free' | 'active' | 'pending' | 'past_due' | 'cancelled';

export type EnquiryStatus =
  | 'pending_review'
  | 'awaiting_payment'
  | 'approved'
  | 'provisioned'
  | 'rejected';

export type MailFolder = 'inbox' | 'starred' | 'snoozed' | 'sent' | 'drafts' | 'spam' | 'archive' | 'trash';

export type OutboundProvider = 'auto' | 'resend' | 'brevo' | 'cloudflare';

export type DeliveryStatus =
  | 'received'
  | 'sent_resend'
  | 'sent_brevo'
  | 'sent_cloudflare'
  | 'sent_local'
  | 'draft'
  | 'failed';

export type InboxThemeMode = 'light' | 'paper' | 'midnight';
export type InboxDensity = 'comfortable' | 'compact';

export type AiPriority = 'high' | 'normal' | 'low';
export type AiCategory = 'clinical' | 'billing' | 'scheduling' | 'general';

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  activeDomain: string;
  senderLocalPart: string;
  timezone: string;
  themeMode?: InboxThemeMode;
  density?: InboxDensity;
  customLabels?: string[];
  signatureHtml?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface GatewayCatalog {
  razorpayEnabled: boolean;
  razorpayProPlanId: string;
  razorpayTeamPlanId: string;
  stripeEnabled: boolean;
  stripeProPriceId: string;
  stripeTeamPriceId: string;
  paypalEnabled: boolean;
  paypalProPlanId: string;
  paypalTeamPlanId: string;
  proMonthlyInr: number;
  teamMonthlyInr: number;
  proMonthlyUsd: number;
  teamMonthlyUsd: number;
  defaultCurrency: BillingCurrency;
  updatedBy: string;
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
  gatewayProvider?: 'none' | 'razorpay' | 'stripe' | 'paypal' | 'admin';
  billingCurrency?: BillingCurrency;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  paypalSubscriptionId?: string;
  paypalOrderId?: string;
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
  folder: Exclude<MailFolder, 'starred' | 'snoozed'>;
  threadId: string;
  fromEmail: string;
  fromName: string;
  toEmail: string;
  subject: string;
  snippet: string;
  bodyText: string;
  bodyHtml?: string;
  labels?: string[];
  snoozedUntil?: string;
  aiSummary?: string;
  aiPriority?: AiPriority;
  aiCategory?: AiCategory;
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
  confirmationSentAt?: string;
  reminderSentAt?: string;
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
  autoConfirmEmail?: boolean;
  depositEnabled?: boolean;
  depositAmount?: number;
  depositCurrency?: BillingCurrency;
  portalBrandName?: string;
  portalLogoUrl?: string;
  portalAccentColor?: string;
  hidePlatformBranding?: boolean;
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
  paymentStatus?: 'not_required' | 'paid' | 'pending';
  paymentGateway?: PaymentGatewayId | 'sandbox' | 'none';
  paymentAmount?: number;
  paymentCurrency?: BillingCurrency;
  paymentReference?: string;
  confirmationSentAt?: string;
  reminderSentAt?: string;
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
  portalBrandName?: string;
  portalLogoUrl?: string;
  portalAccentColor?: string;
  hidePlatformBranding?: boolean;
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
  stripeConfigured?: boolean;
  paypalConfigured?: boolean;
  geminiConfigured?: boolean;
  appUrl: string;
}

export interface BillingServerStatus {
  razorpayConfigured: boolean;
  proPlanConfigured: boolean;
  teamPlanConfigured: boolean;
  stripeConfigured?: boolean;
  stripeProConfigured?: boolean;
  stripeTeamConfigured?: boolean;
  paypalConfigured?: boolean;
  paypalProConfigured?: boolean;
  paypalTeamConfigured?: boolean;
  paypalMode?: 'sandbox' | 'live';
  mode: 'live' | 'sandbox';
}

export type ContactSource = 'manual' | 'csv' | 'booking' | 'inbound';
export type CampaignStatus = 'draft' | 'sending' | 'completed' | 'partial';

export interface Contact {
  id: string;
  ownerUid: string;
  email: string;
  name: string;
  company: string;
  tags: string[];
  subscribed: boolean;
  source: ContactSource;
  notes: string;
  lastContactedAt?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Campaign {
  id: string;
  ownerUid: string;
  name: string;
  subject: string;
  bodyHtml: string;
  bodyText: string;
  segmentTag: string;
  provider: OutboundProvider;
  fromEmail: string;
  totalTarget: number;
  sentCount: number;
  skippedCount: number;
  failedCount: number;
  status: CampaignStatus;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CampaignBatchRecipientResult {
  email: string;
  status: 'sent' | 'skipped_unsubscribed' | 'failed';
  mode?: 'live' | 'sandbox';
  providerUsed: 'resend' | 'brevo' | 'cloudflare' | 'local_sandbox';
  externalId?: string;
  detail?: string;
  error?: string;
  planRestricted?: boolean;
}

export type TemplateCategory = 'clinical' | 'marketing' | 'follow_up' | 'onboarding' | 'general';

export interface EmailTemplate {
  id: string;
  ownerUid: string;
  name: string;
  category: TemplateCategory;
  subject: string;
  bodyHtml: string;
  bodyText: string;
  mergeTags: string[];
  usageCount: number;
  isBuiltIn?: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CampaignOptOutRecord {
  email: string;
  unsubscribedAt: string;
}

export interface ToastNotice {
  id: string;
  tone: 'success' | 'info' | 'error';
  message: string;
}
