import { htmlToPlainText } from './htmlSanitizer';
import { LIMITS } from './validators';
import type { EmailTemplate, TemplateCategory } from '../types/workspace';

export interface MergeTagDefinition {
  key: 'name' | 'company' | 'email' | 'sender_name' | 'date';
  token: string;
  label: string;
  description: string;
  fallback: string;
}

export const MERGE_TAGS: readonly MergeTagDefinition[] = [
  {
    key: 'name',
    token: '{{name}}',
    label: 'Name',
    description: 'Recipient full name',
    fallback: 'there',
  },
  {
    key: 'company',
    token: '{{company}}',
    label: 'Company / Clinic',
    description: 'Hospital, clinic, or company',
    fallback: 'your team',
  },
  {
    key: 'email',
    token: '{{email}}',
    label: 'Email',
    description: 'Recipient email address',
    fallback: 'patient@clinic.org',
  },
  {
    key: 'sender_name',
    token: '{{sender_name}}',
    label: 'Sender Name',
    description: 'Your display name',
    fallback: 'Sunmedx Care Team',
  },
  {
    key: 'date',
    token: '{{date}}',
    label: 'Today',
    description: 'Formatted current date',
    fallback: '',
  },
] as const;

export const TEMPLATE_CATEGORIES: ReadonlyArray<{ id: TemplateCategory; label: string }> = [
  { id: 'clinical', label: 'Clinical' },
  { id: 'marketing', label: 'Marketing' },
  { id: 'follow_up', label: 'Follow-up' },
  { id: 'onboarding', label: 'Onboarding' },
  { id: 'general', label: 'General' },
] as const;

export interface TemplateMergeContext {
  name?: string;
  company?: string;
  email?: string;
  senderName?: string;
  date?: string;
}

function escapeHtmlValue(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function getFormattedToday(): string {
  return new Date().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function extractMergeTags(subject: string, bodyHtml: string, bodyText: string): string[] {
  const combined = `${subject}\n${bodyHtml}\n${bodyText}`;
  const found = new Set<string>();
  const re = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
  let match: RegExpExecArray | null = re.exec(combined);
  while (match) {
    const key = match[1].trim().toLowerCase().slice(0, LIMITS.TEMPLATE_TAG_MAX);
    if (key) found.add(key);
    if (found.size >= LIMITS.MAX_TEMPLATE_TAGS) break;
    match = re.exec(combined);
  }
  return Array.from(found);
}

export function hasMergeTags(str: string): boolean {
  return /\{\{\s*[a-zA-Z0-9_]+\s*\}\}/.test(str);
}

export function interpolateTemplate(
  template: string,
  context: TemplateMergeContext,
  escapeValues = false
): string {
  const formatVal = (val: string) => (escapeValues ? escapeHtmlValue(val) : val);
  const nameVal = (context.name || '').trim() || 'there';
  const companyVal = (context.company || '').trim() || 'your team';
  const emailVal = (context.email || '').trim() || 'patient@clinic.org';
  const senderVal = (context.senderName || '').trim() || 'Sunmedx Care Team';
  const dateVal = (context.date || '').trim() || getFormattedToday();

  return template
    .replace(/\{\{\s*name\s*\}\}/gi, formatVal(nameVal))
    .replace(/\{\{\s*company\s*\}\}/gi, formatVal(companyVal))
    .replace(/\{\{\s*email\s*\}\}/gi, formatVal(emailVal))
    .replace(/\{\{\s*sender_name\s*\}\}/gi, formatVal(senderVal))
    .replace(/\{\{\s*date\s*\}\}/gi, formatVal(dateVal));
}

export function getTemplateCategoryLabel(category: TemplateCategory): string {
  return TEMPLATE_CATEGORIES.find((c) => c.id === category)?.label || 'General';
}

const RAW_BUILTINS: Array<{
  id: string;
  name: string;
  category: TemplateCategory;
  subject: string;
  bodyHtml: string;
}> = [
  {
    id: 'builtin_appointment_confirm',
    name: 'Appointment Confirmation',
    category: 'clinical',
    subject: 'Appointment Confirmation for {{name}} — {{date}}',
    bodyHtml:
      '<p>Hello {{name}},</p><p>Your consultation appointment has been confirmed as of <strong>{{date}}</strong>. Please arrive or join <strong>5 minutes prior</strong> to your scheduled slot.</p><ul><li>Bring recent lab reports or prescriptions if applicable.</li><li>Reply directly to this email if you need to reschedule.</li></ul><p>Warm regards,<br/>{{sender_name}}</p>',
  },
  {
    id: 'builtin_referral_followup',
    name: 'Specialist Referral Follow-up',
    category: 'clinical',
    subject: 'Specialist Referral & Intake Notes — {{company}}',
    bodyHtml:
      '<p>Dear {{name}},</p><p>Thank you for coordinating care with {{company}}. Please find the referral follow-up notes below:</p><blockquote>Summary of consultation and recommended next clinical step.</blockquote><p>Kindly reply to confirm receipt at your convenience.</p><p>Best regards,<br/>{{sender_name}}</p>',
  },
  {
    id: 'builtin_lab_ready',
    name: 'Diagnostic Lab Report Ready',
    category: 'clinical',
    subject: 'Diagnostic Lab Report Ready for {{name}}',
    bodyHtml:
      '<p>Hello {{name}},</p><p>Your recent diagnostic lab panel has been reviewed by our team. Please reply to this email or schedule a brief follow-up consultation to discuss the findings and next steps.</p><p>Sincerely,<br/>{{sender_name}}</p>',
  },
  {
    id: 'builtin_monthly_checkin',
    name: 'Clinic Monthly Check-in',
    category: 'marketing',
    subject: 'Quick update for {{name}} at {{company}}',
    bodyHtml:
      '<p>Hello {{name}},</p><p>We have new consultation and specialist review slots open this week at Sunmedx Clinic. Reply directly to this email if you would like us to reserve a time for {{company}}.</p><p>Warm regards,<br/>{{sender_name}}</p>',
  },
  {
    id: 'builtin_lead_intro',
    name: 'New Lead Introduction',
    category: 'onboarding',
    subject: 'Welcome {{name}} — Getting started with {{company}}',
    bodyHtml:
      '<p>Hi {{name}},</p><p>Thank you for connecting with us regarding {{company}}. We have registered your primary contact as <strong>{{email}}</strong>.</p><p>Let us know what questions you have or reply with a preferred day and we will set up a quick walkthrough.</p><p>Best,<br/>{{sender_name}}</p>',
  },
  {
    id: 'builtin_post_visit',
    name: 'Post-Visit Follow-up',
    category: 'follow_up',
    subject: 'Checking in after your visit, {{name}}',
    bodyHtml:
      '<p>Hello {{name}},</p><p>Following up on our recent interaction on {{date}}. Please let us know how everything is progressing or if you need any clarification on your care instructions.</p><p>Take care,<br/>{{sender_name}}</p>',
  },
];

export const BUILTIN_EMAIL_TEMPLATES: EmailTemplate[] = RAW_BUILTINS.map((tpl) => {
  const bodyText = htmlToPlainText(tpl.bodyHtml);
  return {
    id: tpl.id,
    ownerUid: 'builtin',
    name: tpl.name,
    category: tpl.category,
    subject: tpl.subject,
    bodyHtml: tpl.bodyHtml,
    bodyText,
    mergeTags: extractMergeTags(tpl.subject, tpl.bodyHtml, bodyText),
    usageCount: 0,
    isBuiltIn: true,
  };
});

export interface AppointmentEmailInput {
  kind: 'confirmation' | 'reminder';
  title: string;
  guestName: string;
  guestEmail: string;
  dateStr: string;
  startMinutes: number;
  durationMinutes: number;
  timezone: string;
  hostName: string;
  notes?: string;
  paymentNote?: string;
  referenceId?: string;
}

function formatSlotClock(minutes: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.round(minutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

export function buildAppointmentEmail(input: AppointmentEmailInput): {
  subject: string;
  html: string;
  text: string;
} {
  const isReminder = input.kind === 'reminder';
  const safeGuest = escapeHtmlValue(input.guestName.trim() || 'Guest');
  const safeTitle = escapeHtmlValue(input.title.trim() || 'Consultation Appointment');
  const safeHost = escapeHtmlValue(input.hostName.trim() || 'Sunmedx Clinic Team');
  const safeTz = escapeHtmlValue(input.timezone.trim() || 'UTC');
  const safeNotes = input.notes?.trim() ? escapeHtmlValue(input.notes.trim()) : '';
  const safePayment = input.paymentNote?.trim() ? escapeHtmlValue(input.paymentNote.trim()) : '';
  const safeRef = input.referenceId?.trim() ? escapeHtmlValue(input.referenceId.trim()) : '';
  const clock = formatSlotClock(input.startMinutes);
  const endClock = formatSlotClock(input.startMinutes + input.durationMinutes);

  const heading = isReminder ? 'Upcoming Appointment Reminder' : 'Appointment Confirmed';
  const intro = isReminder
    ? `This is a friendly reminder for your upcoming appointment with <strong>${safeHost}</strong>.`
    : `Your appointment with <strong>${safeHost}</strong> is confirmed. We look forward to meeting you.`;
  const subject = isReminder
    ? `Reminder: ${input.title.trim() || 'Appointment'} on ${input.dateStr} at ${clock}`
    : `Confirmed: ${input.title.trim() || 'Appointment'} on ${input.dateStr} at ${clock}`;

  const rows: Array<[string, string]> = [
    ['Appointment', safeTitle],
    ['Date', escapeHtmlValue(input.dateStr)],
    ['Time', `${clock} – ${endClock} (${safeTz})`],
    ['Duration', `${input.durationMinutes} minutes`],
    ['Host', safeHost],
  ];
  if (safePayment) rows.push(['Deposit', safePayment]);
  if (safeRef) rows.push(['Reference', safeRef]);
  if (safeNotes) rows.push(['Notes', safeNotes]);

  const rowsHtml = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#64748b;font-size:13px;width:120px;">${label}</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#0f172a;font-size:13px;font-weight:600;">${value}</td></tr>`
    )
    .join('');

  const html = [
    `<p style="margin:0 0 12px 0;font-size:15px;font-weight:700;color:#211D70;">${heading}</p>`,
    `<p style="margin:0 0 12px 0;color:#334155;">Hello ${safeGuest},</p>`,
    `<p style="margin:0 0 16px 0;color:#334155;">${intro}</p>`,
    `<table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;margin:0 0 16px 0;">${rowsHtml}</table>`,
    `<p style="margin:0 0 12px 0;color:#475569;font-size:13px;">Please arrive or join <strong>5 minutes prior</strong> to your scheduled time. Reply directly to this email if you need to reschedule or have questions.</p>`,
    `<p style="margin:0;color:#334155;">Warm regards,<br/>${safeHost}</p>`,
  ].join('');

  const textLines = [
    heading,
    '',
    `Hello ${input.guestName.trim() || 'Guest'},`,
    '',
    isReminder
      ? `This is a friendly reminder for your upcoming appointment with ${input.hostName.trim() || 'Sunmedx Clinic Team'}.`
      : `Your appointment with ${input.hostName.trim() || 'Sunmedx Clinic Team'} is confirmed.`,
    '',
    `Appointment: ${input.title.trim() || 'Consultation Appointment'}`,
    `Date: ${input.dateStr}`,
    `Time: ${clock} - ${endClock} (${input.timezone.trim() || 'UTC'})`,
    `Duration: ${input.durationMinutes} minutes`,
    `Host: ${input.hostName.trim() || 'Sunmedx Clinic Team'}`,
  ];
  if (input.paymentNote?.trim()) textLines.push(`Deposit: ${input.paymentNote.trim()}`);
  if (input.referenceId?.trim()) textLines.push(`Reference: ${input.referenceId.trim()}`);
  if (input.notes?.trim()) textLines.push(`Notes: ${input.notes.trim()}`);
  textLines.push(
    '',
    'Please arrive or join 5 minutes prior to your scheduled time. Reply directly to this email if you need to reschedule.',
    '',
    'Warm regards,',
    input.hostName.trim() || 'Sunmedx Clinic Team'
  );

  return { subject, html, text: textLines.join('\n') };
}

