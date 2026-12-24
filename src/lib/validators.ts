export const LIMITS = {
  UID_MAX: 128,
  EMAIL_MAX: 254,
  NAME_MAX: 100,
  DOMAIN_MAX: 120,
  LOCAL_PART_MAX: 64,
  TIMEZONE_MAX: 64,
  PHONE_MAX: 32,
  URL_MAX: 500,
  NOTES_MAX: 500,
  SUBJECT_MAX: 240,
  SNIPPET_MAX: 300,
  BODY_MAX: 50000,
  BODY_HTML_MAX: 100000,
  SIGNATURE_HTML_MAX: 4000,
  LABEL_MAX: 64,
  AI_SUMMARY_MAX: 1000,
  EVENT_TITLE_MAX: 140,
  EVENT_DESC_MAX: 1000,
  BOOKING_TITLE_MAX: 120,
  BOOKING_DESC_MAX: 400,
  BOOKING_NOTES_MAX: 500,
  FILE_NAME_MAX: 160,
  FOLDER_MAX: 64,
  MIME_MAX: 120,
  FILE_BYTES_MAX: 750000,
  FILE_CONTENT_MAX: 750000,
  SLUG_MAX: 64,
  COMPANY_MAX: 120,
  CAMPAIGN_NAME_MAX: 120,
  CONTACT_NOTES_MAX: 300,
  TAG_MAX: 32,
  MAX_CONTACT_TAGS: 8,
  MAX_CONTACTS_CAP: 500,
  MAX_CAMPAIGN_BATCH: 25,
  SEGMENT_TAG_MAX: 32,
  TEMPLATE_NAME_MAX: 120,
  MAX_TEMPLATE_TAGS: 8,
  TEMPLATE_TAG_MAX: 32,
  MAX_TEMPLATES_CAP: 60,
} as const;

export const REGEX = {
  ID: /^[a-zA-Z0-9_-]+$/,
  SLUG: /^[a-z0-9-]+$/,
  SHARE_SLUG: /^[a-zA-Z0-9_-]+$/,
  DOMAIN: /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/,
  LOCAL_PART: /^[a-zA-Z0-9._-]+$/,
  EMAIL: /^[^@\s]+@[^@\s]+\.[^@\s]+$/,
  DATE_STR: /^\d{4}-\d{2}-\d{2}$/,
  HEX_COLOR: /^#[0-9a-fA-F]{6}$/,
  HTTPS_URL: /^https:\/\/[^\s"'<>]+$/i,
} as const;

export default LIMITS;

export function clampStr(val: string, maxLen: number): string {
  return val.trim().slice(0, maxLen);
}

export function isValidOptionalHexColor(val: string): boolean {
  const trimmed = val.trim();
  return !trimmed || REGEX.HEX_COLOR.test(trimmed);
}

export function isValidOptionalHttpsUrl(val: string): boolean {
  const trimmed = val.trim();
  return !trimmed || (trimmed.length <= LIMITS.URL_MAX && REGEX.HTTPS_URL.test(trimmed));
}

export function slugify(val: string): string {
  const cleaned = val
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, LIMITS.SLUG_MAX);
  return cleaned.length >= 2 ? cleaned : 'sunmedx-book';
}

export function emailToRouteDocId(email: string): string {
  const normalized = email.trim().toLowerCase();
  const bytes = new TextEncoder().encode(normalized);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64url = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `rt_${b64url}`.slice(0, 128);
}

export function randomId(prefix = 'id'): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}_${rand}`.replace(/[^a-zA-Z0-9_-]/g, '');
}

export function formatTimestamp(ts: unknown): string {
  if (!ts) return 'Just now';
  let date: Date | null = null;
  if (ts instanceof Date) {
    date = ts;
  } else if (
    typeof ts === 'object' &&
    ts !== null &&
    'toDate' in ts &&
    typeof (ts as { toDate: () => Date }).toDate === 'function'
  ) {
    date = (ts as { toDate: () => Date }).toDate();
  } else if (typeof ts === 'string' || typeof ts === 'number') {
    date = new Date(ts);
  }
  if (!date || Number.isNaN(date.getTime())) return 'Just now';

  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function formatMinutes(totalMinutes: number): string {
  const hrs = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  const period = hrs >= 12 ? 'PM' : 'AM';
  const displayHr = hrs % 12 === 0 ? 12 : hrs % 12;
  return `${displayHr}:${mins.toString().padStart(2, '0')} ${period}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function todayDateStr(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
