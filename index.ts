import { DurableObject, type DurableObjectNamespace, type DurableObjectState } from 'cloudflare:workers';
import { GoogleGenAI, Type } from '@google/genai';
import PostalMime from 'postal-mime';

interface AssetFetcher {
  fetch(input: Request | string): Promise<Response>;
}

interface EmailBinding {
  send(message: {
    from: string | { email: string; name?: string };
    to: string | string[];
    subject: string;
    text?: string;
    html?: string;
    replyTo?: string;
    attachments?: Array<{
      content: string;
      filename: string;
      type: string;
      disposition?: 'attachment' | 'inline';
    }>;
  }): Promise<{ messageId?: string } | void>;
}

interface InboundEmailMessage {
  from: string;
  to: string;
  headers: Headers;
  raw: ReadableStream<Uint8Array>;
  rawSize?: number;
  forward(rcptTo: string): Promise<void>;
  setReject?(reason: string): void;
}

interface ExportedHandler<E> {
  fetch(request: Request, env: E): Promise<Response>;
  email?(message: InboundEmailMessage, env: E): Promise<void>;
}

export interface InboundAttachmentItem {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  contentText: string;
  truncated?: boolean;
}

export interface InboundQueueItem {
  id: string;
  fromEmail: string;
  fromName: string;
  toEmail: string;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  attachments?: InboundAttachmentItem[];
  isSpam: boolean;
  receivedAt: string;
}

export interface InboundTraceEntry {
  id: string;
  receivedAt: string;
  toEmail: string;
  fromEmail: string;
  subject: string;
  routeOwnerUid: string;
  targetPartition: string;
  status: string;
  detail: string;
}

export interface BillingRecord {
  uid: string;
  planTier: 'starter' | 'pro' | 'team';
  billingStatus: 'free' | 'active' | 'pending' | 'past_due' | 'cancelled';
  razorpayCustomerId: string;
  razorpaySubscriptionId: string;
  razorpayPaymentId: string;
  gatewayProvider?: 'none' | 'razorpay' | 'stripe' | 'paypal' | 'admin';
  billingCurrency?: 'INR' | 'USD';
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  paypalSubscriptionId?: string;
  paypalOrderId?: string;
  maxMailboxes: number;
  maxCustomDomains: number;
  maxDriveBytes: number;
  updatedAt: string;
}

export interface ApprovedClaimRecord {
  applicantEmail: string;
  enquiryId: string;
  planTier: 'starter' | 'pro' | 'team';
  assignedEmail: string;
  isCustomDomain: boolean;
  updatedAt: string;
}

export interface Env {
  ASSETS: AssetFetcher;
  INBOUND_DO?: DurableObjectNamespace<InboundInboxDO>;
  EMAIL?: EmailBinding;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  BREVO_API_KEY?: string;
  BREVO_FROM_EMAIL?: string;
  CLOUDFLARE_FROM_EMAIL?: string;
  INBOUND_FORWARD_EMAIL?: string;
  INBOUND_WEBHOOK_SECRET?: string;
  BREVO_WEBHOOK_SECRET?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  RAZORPAY_PRO_PLAN_ID?: string;
  RAZORPAY_TEAM_PLAN_ID?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRO_PRICE_ID?: string;
  STRIPE_TEAM_PRICE_ID?: string;
  PAYPAL_CLIENT_ID?: string;
  PAYPAL_CLIENT_SECRET?: string;
  PAYPAL_WEBHOOK_ID?: string;
  PAYPAL_MODE?: string;
  PAYPAL_PRO_PLAN_ID?: string;
  PAYPAL_TEAM_PLAN_ID?: string;
  GEMINI_API_KEY?: string;
  APP_URL?: string;
  VITE_FIREBASE_API_KEY?: string;
  VITE_FIREBASE_AUTH_DOMAIN?: string;
  VITE_FIREBASE_PROJECT_ID?: string;
  VITE_FIREBASE_STORAGE_BUCKET?: string;
  VITE_FIREBASE_MESSAGING_SENDER_ID?: string;
  VITE_FIREBASE_APP_ID?: string;
  VITE_FIREBASE_FIRESTORE_DATABASE_ID?: string;
  FIREBASE_API_KEY?: string;
  FIREBASE_AUTH_DOMAIN?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_STORAGE_BUCKET?: string;
  FIREBASE_MESSAGING_SENDER_ID?: string;
  FIREBASE_APP_ID?: string;
  FIREBASE_FIRESTORE_DATABASE_ID?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sanitizeStr(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\s*\/(td|th)\b[^>]*>/gi, '  ')
    .replace(/<\s*(br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/dd|\/dt)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{3,}/g, '  ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function detectInboundSpam(headers: Headers | undefined, subject: string): boolean {
  const spamFlag = headers?.get('x-spam-flag')?.trim().toLowerCase() || '';
  const spamStatus = headers?.get('x-spam-status')?.trim().toLowerCase() || '';
  if (spamFlag === 'yes' || spamStatus.startsWith('yes')) return true;
  return /^\s*(\[spam\]|\*\*\*spam\*\*\*)/i.test(subject);
}

let cachedJwkKeys: { keys: Array<JsonWebKey & { kid?: string }>; expiresAt: number } | null = null;

function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function getFirebasePublicKeys(): Promise<Array<JsonWebKey & { kid?: string }>> {
  const now = Date.now();
  if (cachedJwkKeys && cachedJwkKeys.expiresAt > now) {
    return cachedJwkKeys.keys;
  }
  const res = await fetch(
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
  );
  if (!res.ok) {
    throw new Error('Failed to fetch Firebase public signing keys.');
  }
  const payload = (await res.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
  const keys = Array.isArray(payload.keys) ? payload.keys : [];
  cachedJwkKeys = { keys, expiresAt: now + 30 * 60 * 1000 };
  return keys;
}

async function verifyFirebaseAuth(
  request: Request,
  env: Env
): Promise<
  | { ok: true; uid: string; email: string; emailVerified: boolean; rawToken: string }
  | { ok: false; error: string }
> {
  const authHeader = request.headers.get('authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim() || '';
  if (!token) {
    return { ok: false, error: 'Authentication token required.' };
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, error: 'Invalid authentication token format.' };
  }

  try {
    const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0]))) as {
      alg?: string;
      kid?: string;
    };
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1]))) as {
      aud?: string;
      iss?: string;
      exp?: number;
      sub?: string;
      email?: string;
      email_verified?: boolean;
    };

    const projectId = (env.VITE_FIREBASE_PROJECT_ID || env.FIREBASE_PROJECT_ID || '').trim();
    const nowSec = Math.floor(Date.now() / 1000);

    if (header.alg !== 'RS256' || !header.kid) {
      return { ok: false, error: 'Unsupported token algorithm.' };
    }
    if (!payload.sub || typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      return { ok: false, error: 'Authentication token expired.' };
    }
    if (projectId) {
      if (payload.aud !== projectId || payload.iss !== `https://securetoken.google.com/${projectId}`) {
        return { ok: false, error: 'Token does not match Firebase project.' };
      }
    }

    const keys = await getFirebasePublicKeys();
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) {
      return { ok: false, error: 'Matching signing key not found.' };
    }

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const rawSigned = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const signedData = new Uint8Array(new ArrayBuffer(rawSigned.byteLength));
    signedData.set(rawSigned);
    const signature = decodeBase64Url(parts[2]);
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, signedData);
    if (!valid) {
      return { ok: false, error: 'Invalid token signature.' };
    }

    return {
      ok: true,
      uid: payload.sub,
      email: (payload.email || '').trim().toLowerCase(),
      emailVerified: Boolean(payload.email_verified),
      rawToken: token,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to verify authentication token.',
    };
  }
}

const BOOTSTRAP_ADMINS = ['gml87518@gmail.com', 'krishnadigitalai@gmail.com'];

const PLAN_LIMITS: Record<
  'starter' | 'pro' | 'team',
  {
    maxMailboxes: number;
    maxCustomDomains: number;
    maxDriveBytes: number;
    pricePaise: number;
    priceUsdCents: number;
    label: string;
  }
> = {
  starter: {
    maxMailboxes: 1,
    maxCustomDomains: 0,
    maxDriveBytes: 500 * 1024 * 1024,
    pricePaise: 0,
    priceUsdCents: 0,
    label: 'Starter',
  },
  pro: {
    maxMailboxes: 5,
    maxCustomDomains: 1,
    maxDriveBytes: 10 * 1024 * 1024 * 1024,
    pricePaise: 49900,
    priceUsdCents: 900,
    label: 'Pro Monthly',
  },
  team: {
    maxMailboxes: 25,
    maxCustomDomains: 5,
    maxDriveBytes: 50 * 1024 * 1024 * 1024,
    pricePaise: 149900,
    priceUsdCents: 2400,
    label: 'Team / Clinic Monthly',
  },
};

function sanitizeWorkerEmailHtml(rawHtml: unknown): string {
  if (typeof rawHtml !== 'string') return '';
  return rawHtml
    .replace(/<(script|style|iframe|object|embed|form|input|button|textarea|select|meta|link|base)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed|form|input|button|meta|link|base)[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi, '')
    .replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, '')
    .replace(/(href|src)\s*=\s*(['"])\s*(javascript:|data:|vbscript:)[\s\S]*?\2/gi, '$1="#"')
    .trim()
    .slice(0, 100000);
}

function wrapWorkerOutboundEmailHtml(cleanHtml: string): string {
  if (!cleanHtml) return '';
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:14px;line-height:1.65;color:#0f172a;max-width:640px;">${cleanHtml}</div>`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function normalizeWorkerOutboundAttachment(item: {
  filename: string;
  contentText?: string;
  mimeType?: string;
}): { filename: string; base64Content: string; rawText?: string; isBinary: boolean; mimeType: string } | null {
  const filename = sanitizeStr(item.filename, 160);
  if (!filename) return null;
  const raw = typeof item.contentText === 'string' ? item.contentText.slice(0, 5_500_000) : '';
  const dataMatch = raw.match(/^data:([^;,]+)?;base64,([A-Za-z0-9+/=\s]+)$/i);
  if (dataMatch) {
    const cleanB64 = dataMatch[2].replace(/\s+/g, '');
    if (!cleanB64) return null;
    return {
      filename,
      base64Content: cleanB64,
      isBinary: true,
      mimeType: sanitizeStr(dataMatch[1] || item.mimeType || 'application/octet-stream', 120),
    };
  }
  const safeText = raw || ' ';
  const bytes = new TextEncoder().encode(safeText);
  return {
    filename,
    base64Content: bytesToBase64(bytes),
    rawText: safeText,
    isBinary: false,
    mimeType: sanitizeStr(item.mimeType || 'text/plain; charset=utf-8', 120),
  };
}

function getWorkerPayPalBase(env: Env): string {
  return (env.PAYPAL_MODE || 'sandbox').trim().toLowerCase() === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';
}

async function getWorkerPayPalToken(
  env: Env
): Promise<{ ok: true; token: string; apiBase: string } | { ok: false; error: string }> {
  const clientId = env.PAYPAL_CLIENT_ID?.trim() || '';
  const clientSecret = env.PAYPAL_CLIENT_SECRET?.trim() || '';
  if (!clientId || !clientSecret) {
    return { ok: false, error: 'PayPal credentials are not configured.' };
  }
  const apiBase = getWorkerPayPalBase(env);
  const basic = btoa(`${clientId}:${clientSecret}`);
  const res = await fetch(`${apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  const payload = (await res.json().catch(() => ({}))) as { access_token?: string; error_description?: string };
  if (!res.ok || !payload.access_token) {
    return { ok: false, error: payload.error_description || 'PayPal authentication failed.' };
  }
  return { ok: true, token: payload.access_token, apiBase };
}

interface WorkerFirestoreFields {
  [key: string]: {
    stringValue?: string;
    booleanValue?: boolean;
    integerValue?: string;
    doubleValue?: number;
  };
}

async function fetchWorkerPublicDoc(env: Env, collectionPath: string, docId: string): Promise<WorkerFirestoreFields | null> {
  const projectId = (env.VITE_FIREBASE_PROJECT_ID || env.FIREBASE_PROJECT_ID || '').trim();
  const dbId = (env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || env.FIREBASE_FIRESTORE_DATABASE_ID || '(default)').trim() || '(default)';
  if (!projectId) return null;
  try {
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(dbId)}/documents/${collectionPath}/${encodeURIComponent(docId)}`
    );
    if (!res.ok) return null;
    const payload = (await res.json()) as { fields?: WorkerFirestoreFields };
    return payload.fields || null;
  } catch {
    return null;
  }
}

async function fetchWorkerSubscriptionTier(
  env: Env,
  authCheck: { uid: string; rawToken: string }
): Promise<{ planTier: 'starter' | 'pro' | 'team'; billingStatus: string } | null> {
  const projectId = (env.VITE_FIREBASE_PROJECT_ID || env.FIREBASE_PROJECT_ID || '').trim();
  const dbId = (env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || env.FIREBASE_FIRESTORE_DATABASE_ID || '(default)').trim() || '(default)';
  if (!projectId) return null;
  try {
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(dbId)}/documents/subscriptions/${encodeURIComponent(authCheck.uid)}`,
      { headers: { Authorization: `Bearer ${authCheck.rawToken}` } }
    );
    if (!res.ok) return null;
    const payload = (await res.json()) as { fields?: WorkerFirestoreFields };
    const tier = payload.fields?.planTier?.stringValue;
    const status = payload.fields?.billingStatus?.stringValue || 'free';
    if (tier === 'pro' || tier === 'team' || tier === 'starter') {
      return { planTier: tier, billingStatus: status };
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveWorkerCatalogPricing(env: Env) {
  const fields = await fetchWorkerPublicDoc(env, 'gatewayCatalog', 'default');
  const readNum = (key: string, fallback: number): number => {
    const f = fields?.[key];
    if (!f) return fallback;
    if (typeof f.integerValue === 'string') return Number(f.integerValue) || fallback;
    if (typeof f.doubleValue === 'number') return f.doubleValue || fallback;
    return fallback;
  };
  return {
    proMonthlyInr: readNum('proMonthlyInr', 499),
    teamMonthlyInr: readNum('teamMonthlyInr', 1499),
    proMonthlyUsd: readNum('proMonthlyUsd', 9),
    teamMonthlyUsd: readNum('teamMonthlyUsd', 24),
    razorpayProPlanId: fields?.razorpayProPlanId?.stringValue?.trim() || '',
    razorpayTeamPlanId: fields?.razorpayTeamPlanId?.stringValue?.trim() || '',
    stripeProPriceId: fields?.stripeProPriceId?.stringValue?.trim() || '',
    stripeTeamPriceId: fields?.stripeTeamPriceId?.stringValue?.trim() || '',
    paypalProPlanId: fields?.paypalProPlanId?.stringValue?.trim() || '',
    paypalTeamPlanId: fields?.paypalTeamPlanId?.stringValue?.trim() || '',
  };
}

function normalizeEmailAddress(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return '';
  const angleMatch = cleaned.match(/<([^<>]+)>/);
  const candidate = (angleMatch ? angleMatch[1] : cleaned).split(',')[0] || '';
  return candidate.trim().toLowerCase();
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function computeHmacSha256Hex(message: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const rawKey = enc.encode(secret);
  const keyBuf = new Uint8Array(new ArrayBuffer(rawKey.byteLength));
  keyBuf.set(rawKey);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBuf,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const rawMsg = enc.encode(message);
  const msgBuf = new Uint8Array(new ArrayBuffer(rawMsg.byteLength));
  msgBuf.set(rawMsg);
  const mac = await crypto.subtle.sign('HMAC', cryptoKey, msgBuf);
  return Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function checkCallerIsAdmin(
  env: Env,
  authCheck: { uid: string; email: string; emailVerified: boolean; rawToken: string }
): Promise<boolean> {
  if (!authCheck.emailVerified) return false;
  if (BOOTSTRAP_ADMINS.includes(authCheck.email)) return true;
  const projectId = (env.VITE_FIREBASE_PROJECT_ID || env.FIREBASE_PROJECT_ID || '').trim();
  const dbId = (env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || env.FIREBASE_FIRESTORE_DATABASE_ID || '(default)').trim() || '(default)';
  if (!projectId) return false;
  try {
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(dbId)}/documents/admins/${encodeURIComponent(authCheck.uid)}`,
      { headers: { Authorization: `Bearer ${authCheck.rawToken}` } }
    );
    return res.ok;
  } catch {
    return false;
  }
}

async function fetchUserMailboxRoutes(
  env: Env,
  authCheck: { uid: string; rawToken: string }
): Promise<Array<{ email: string; isCustomDomain: boolean }>> {
  const projectId = (env.VITE_FIREBASE_PROJECT_ID || env.FIREBASE_PROJECT_ID || '').trim();
  const dbId = (env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || env.FIREBASE_FIRESTORE_DATABASE_ID || '(default)').trim() || '(default)';
  if (!projectId) return [];
  try {
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(dbId)}/documents:runQuery`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authCheck.rawToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'mailboxRoutes' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'ownerUid' },
                op: 'EQUAL',
                value: { stringValue: authCheck.uid },
              },
            },
            limit: 50,
          },
        }),
      }
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{
      document?: {
        fields?: {
          email?: { stringValue?: string };
          status?: { stringValue?: string };
          isCustomDomain?: { booleanValue?: boolean };
        };
      };
    }>;
    const routes: Array<{ email: string; isCustomDomain: boolean }> = [];
    for (const row of rows) {
      const f = row.document?.fields;
      const email = normalizeEmailAddress(f?.email?.stringValue || '');
      const status = f?.status?.stringValue || 'active';
      if (email && EMAIL_RE.test(email) && status === 'active') {
        routes.push({ email, isCustomDomain: Boolean(f?.isCustomDomain?.booleanValue) });
      }
    }
    return routes;
  } catch {
    return [];
  }
}

export class InboundInboxDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS inbound_emails (
          id TEXT PRIMARY KEY,
          from_email TEXT NOT NULL,
          from_name TEXT NOT NULL,
          to_email TEXT NOT NULL,
          subject TEXT NOT NULL,
          body_text TEXT NOT NULL,
          body_html TEXT NOT NULL DEFAULT '',
          attachments_json TEXT NOT NULL DEFAULT '[]',
          is_spam INTEGER NOT NULL DEFAULT 0,
          received_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS route_registry (
          email TEXT PRIMARY KEY,
          owner_uid TEXT NOT NULL,
          is_custom_domain INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS billing_ledger (
          uid TEXT PRIMARY KEY,
          plan_tier TEXT NOT NULL,
          billing_status TEXT NOT NULL,
          razorpay_subscription_id TEXT NOT NULL DEFAULT '',
          razorpay_payment_id TEXT NOT NULL DEFAULT '',
          razorpay_customer_id TEXT NOT NULL DEFAULT '',
          gateway_provider TEXT NOT NULL DEFAULT 'none',
          billing_currency TEXT NOT NULL DEFAULT 'INR',
          stripe_customer_id TEXT NOT NULL DEFAULT '',
          stripe_subscription_id TEXT NOT NULL DEFAULT '',
          paypal_subscription_id TEXT NOT NULL DEFAULT '',
          paypal_order_id TEXT NOT NULL DEFAULT '',
          max_mailboxes INTEGER NOT NULL DEFAULT 1,
          max_custom_domains INTEGER NOT NULL DEFAULT 0,
          max_drive_bytes INTEGER NOT NULL DEFAULT 524288000,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS approved_claims (
          applicant_email TEXT PRIMARY KEY,
          enquiry_id TEXT NOT NULL,
          plan_tier TEXT NOT NULL,
          assigned_email TEXT NOT NULL,
          is_custom_domain INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS enquiry_payments (
          enquiry_id TEXT PRIMARY KEY,
          payment_link_id TEXT NOT NULL,
          payment_id TEXT NOT NULL,
          plan_tier TEXT NOT NULL,
          paid_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS inbound_trace (
          id TEXT PRIMARY KEY,
          received_at TEXT NOT NULL,
          to_email TEXT NOT NULL,
          from_email TEXT NOT NULL,
          subject TEXT NOT NULL,
          route_owner_uid TEXT NOT NULL DEFAULT '',
          target_partition TEXT NOT NULL,
          status TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS campaign_opt_outs (
          owner_uid TEXT NOT NULL,
          email TEXT NOT NULL,
          unsubscribed_at TEXT NOT NULL,
          PRIMARY KEY (owner_uid, email)
        );
      `);
      const upgradeCols = [
        `ALTER TABLE inbound_emails ADD COLUMN body_html TEXT NOT NULL DEFAULT ''`,
        `ALTER TABLE inbound_emails ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'`,
        `ALTER TABLE billing_ledger ADD COLUMN gateway_provider TEXT NOT NULL DEFAULT 'none'`,
        `ALTER TABLE billing_ledger ADD COLUMN billing_currency TEXT NOT NULL DEFAULT 'INR'`,
        `ALTER TABLE billing_ledger ADD COLUMN stripe_customer_id TEXT NOT NULL DEFAULT ''`,
        `ALTER TABLE billing_ledger ADD COLUMN stripe_subscription_id TEXT NOT NULL DEFAULT ''`,
        `ALTER TABLE billing_ledger ADD COLUMN paypal_subscription_id TEXT NOT NULL DEFAULT ''`,
        `ALTER TABLE billing_ledger ADD COLUMN paypal_order_id TEXT NOT NULL DEFAULT ''`,
      ];
      for (const stmt of upgradeCols) {
        try {
          this.ctx.storage.sql.exec(stmt);
        } catch {
          // Column already exists on upgraded DO SQLite tables
        }
      }
    });
  }

  async enqueueEmail(item: InboundQueueItem): Promise<void> {
    const attachmentsJson = JSON.stringify(Array.isArray(item.attachments) ? item.attachments.slice(0, 5) : []);
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO inbound_emails (id, from_email, from_name, to_email, subject, body_text, body_html, attachments_json, is_spam, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.id,
      item.fromEmail,
      item.fromName,
      item.toEmail,
      item.subject,
      item.bodyText,
      item.bodyHtml || '',
      attachmentsJson,
      item.isSpam ? 1 : 0,
      item.receivedAt
    );

    // Keep queue bounded to latest 200 pending messages
    this.ctx.storage.sql.exec(`
      DELETE FROM inbound_emails
      WHERE id NOT IN (
        SELECT id FROM inbound_emails ORDER BY received_at DESC LIMIT 200
      )
    `);
  }

  async listEvents(): Promise<InboundQueueItem[]> {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT id, from_email, from_name, to_email, subject, body_text, body_html, attachments_json, is_spam, received_at
         FROM inbound_emails
         ORDER BY received_at DESC
         LIMIT 50`
      )
      .toArray();

    return rows.map((row) => {
      let attachments: InboundAttachmentItem[] = [];
      try {
        const parsedAtt = JSON.parse(String(row.attachments_json || '[]'));
        if (Array.isArray(parsedAtt)) attachments = parsedAtt;
      } catch {
        attachments = [];
      }
      return {
        id: String(row.id || ''),
        fromEmail: String(row.from_email || ''),
        fromName: String(row.from_name || 'External Sender'),
        toEmail: String(row.to_email || ''),
        subject: String(row.subject || '(No Subject)'),
        bodyText: String(row.body_text || ''),
        bodyHtml: String(row.body_html || ''),
        attachments,
        isSpam: Number(row.is_spam || 0) === 1,
        receivedAt: String(row.received_at || new Date().toISOString()),
      };
    });
  }

  async ackEvents(ids: string[]): Promise<number> {
    for (const id of ids) {
      if (typeof id === 'string' && id.trim()) {
        this.ctx.storage.sql.exec('DELETE FROM inbound_emails WHERE id = ?', id.trim());
      }
    }
    const row = this.ctx.storage.sql.exec('SELECT COUNT(*) AS cnt FROM inbound_emails').toArray()[0];
    return Number(row?.cnt || 0);
  }

  async countEvents(): Promise<number> {
    const row = this.ctx.storage.sql.exec('SELECT COUNT(*) AS cnt FROM inbound_emails').toArray()[0];
    return Number(row?.cnt || 0);
  }

  async recordInboundTrace(entry: InboundTraceEntry): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO inbound_trace (id, received_at, to_email, from_email, subject, route_owner_uid, target_partition, status, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.id,
      entry.receivedAt,
      entry.toEmail,
      entry.fromEmail,
      entry.subject,
      entry.routeOwnerUid,
      entry.targetPartition,
      entry.status,
      entry.detail
    );
    this.ctx.storage.sql.exec(`
      DELETE FROM inbound_trace
      WHERE id NOT IN (
        SELECT id FROM inbound_trace ORDER BY received_at DESC LIMIT 50
      )
    `);
  }

  async listInboundTrace(): Promise<InboundTraceEntry[]> {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT id, received_at, to_email, from_email, subject, route_owner_uid, target_partition, status, detail
         FROM inbound_trace
         ORDER BY received_at DESC
         LIMIT 25`
      )
      .toArray();
    return rows.map((row) => ({
      id: String(row.id || ''),
      receivedAt: String(row.received_at || ''),
      toEmail: String(row.to_email || ''),
      fromEmail: String(row.from_email || ''),
      subject: String(row.subject || ''),
      routeOwnerUid: String(row.route_owner_uid || ''),
      targetPartition: String(row.target_partition || ''),
      status: String(row.status || ''),
      detail: String(row.detail || ''),
    }));
  }

  async setRoute(email: string, ownerUid: string, isCustomDomain: boolean): Promise<void> {
    const normalized = normalizeEmailAddress(email);
    if (!normalized) return;
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO route_registry (email, owner_uid, is_custom_domain, updated_at)
       VALUES (?, ?, ?, ?)`,
      normalized,
      ownerUid,
      isCustomDomain ? 1 : 0,
      new Date().toISOString()
    );
  }

  async removeRoute(email: string): Promise<void> {
    const normalized = normalizeEmailAddress(email);
    if (!normalized) return;
    this.ctx.storage.sql.exec('DELETE FROM route_registry WHERE email = ?', normalized);
  }

  async lookupRoute(email: string): Promise<{ ownerUid: string; isCustomDomain: boolean } | null> {
    const normalized = normalizeEmailAddress(email);
    if (!normalized) return null;
    const rows = this.ctx.storage.sql
      .exec('SELECT owner_uid, is_custom_domain FROM route_registry WHERE email = ? LIMIT 1', normalized)
      .toArray();
    if (!rows.length) return null;
    return {
      ownerUid: String(rows[0].owner_uid || ''),
      isCustomDomain: Number(rows[0].is_custom_domain || 0) === 1,
    };
  }

  async lookupRoutesBatch(
    emails: string[]
  ): Promise<Record<string, { ownerUid: string; isCustomDomain: boolean }>> {
    const result: Record<string, { ownerUid: string; isCustomDomain: boolean }> = {};
    const seen = new Set<string>();
    for (const raw of emails) {
      const normalized = normalizeEmailAddress(raw);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      const rows = this.ctx.storage.sql
        .exec('SELECT owner_uid, is_custom_domain FROM route_registry WHERE email = ? LIMIT 1', normalized)
        .toArray();
      if (rows.length) {
        result[normalized] = {
          ownerUid: String(rows[0].owner_uid || ''),
          isCustomDomain: Number(rows[0].is_custom_domain || 0) === 1,
        };
      }
    }
    return result;
  }

  async upsertBilling(record: BillingRecord): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO billing_ledger (
        uid, plan_tier, billing_status, razorpay_subscription_id, razorpay_payment_id,
        razorpay_customer_id, gateway_provider, billing_currency, stripe_customer_id,
        stripe_subscription_id, paypal_subscription_id, paypal_order_id,
        max_mailboxes, max_custom_domains, max_drive_bytes, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.uid,
      record.planTier,
      record.billingStatus,
      record.razorpaySubscriptionId,
      record.razorpayPaymentId,
      record.razorpayCustomerId,
      record.gatewayProvider || 'none',
      record.billingCurrency || 'INR',
      record.stripeCustomerId || '',
      record.stripeSubscriptionId || '',
      record.paypalSubscriptionId || '',
      record.paypalOrderId || '',
      record.maxMailboxes,
      record.maxCustomDomains,
      record.maxDriveBytes,
      record.updatedAt
    );
  }

  async getBilling(uid: string): Promise<BillingRecord | null> {
    const rows = this.ctx.storage.sql
      .exec('SELECT * FROM billing_ledger WHERE uid = ? LIMIT 1', uid)
      .toArray();
    if (!rows.length) return null;
    const r = rows[0];
    return {
      uid: String(r.uid || ''),
      planTier: (String(r.plan_tier || 'starter') as BillingRecord['planTier']),
      billingStatus: (String(r.billing_status || 'free') as BillingRecord['billingStatus']),
      razorpaySubscriptionId: String(r.razorpay_subscription_id || ''),
      razorpayPaymentId: String(r.razorpay_payment_id || ''),
      razorpayCustomerId: String(r.razorpay_customer_id || ''),
      gatewayProvider: (String(r.gateway_provider || 'none') as BillingRecord['gatewayProvider']),
      billingCurrency: (String(r.billing_currency || 'INR') as BillingRecord['billingCurrency']),
      stripeCustomerId: String(r.stripe_customer_id || ''),
      stripeSubscriptionId: String(r.stripe_subscription_id || ''),
      paypalSubscriptionId: String(r.paypal_subscription_id || ''),
      paypalOrderId: String(r.paypal_order_id || ''),
      maxMailboxes: Number(r.max_mailboxes || 1),
      maxCustomDomains: Number(r.max_custom_domains || 0),
      maxDriveBytes: Number(r.max_drive_bytes || 524288000),
      updatedAt: String(r.updated_at || new Date().toISOString()),
    };
  }

  async setApprovedClaim(claim: ApprovedClaimRecord): Promise<void> {
    const email = normalizeEmailAddress(claim.applicantEmail);
    if (!email) return;
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO approved_claims (applicant_email, enquiry_id, plan_tier, assigned_email, is_custom_domain, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      email,
      claim.enquiryId,
      claim.planTier,
      normalizeEmailAddress(claim.assignedEmail),
      claim.isCustomDomain ? 1 : 0,
      claim.updatedAt
    );
  }

  async consumeApprovedClaim(applicantEmail: string): Promise<ApprovedClaimRecord | null> {
    const email = normalizeEmailAddress(applicantEmail);
    if (!email) return null;
    const rows = this.ctx.storage.sql
      .exec('SELECT * FROM approved_claims WHERE applicant_email = ? LIMIT 1', email)
      .toArray();
    if (!rows.length) return null;
    const r = rows[0];
    this.ctx.storage.sql.exec('DELETE FROM approved_claims WHERE applicant_email = ?', email);
    return {
      applicantEmail: String(r.applicant_email || ''),
      enquiryId: String(r.enquiry_id || ''),
      planTier: (String(r.plan_tier || 'starter') as ApprovedClaimRecord['planTier']),
      assignedEmail: String(r.assigned_email || ''),
      isCustomDomain: Number(r.is_custom_domain || 0) === 1,
      updatedAt: String(r.updated_at || new Date().toISOString()),
    };
  }

  async recordEnquiryPayment(payment: {
    enquiryId: string;
    paymentLinkId: string;
    paymentId: string;
    planTier: string;
    paidAt: string;
  }): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO enquiry_payments (enquiry_id, payment_link_id, payment_id, plan_tier, paid_at)
       VALUES (?, ?, ?, ?, ?)`,
      payment.enquiryId,
      payment.paymentLinkId,
      payment.paymentId,
      payment.planTier,
      payment.paidAt
    );
  }

  async getEnquiryPayment(enquiryId: string): Promise<{
    enquiryId: string;
    paymentLinkId: string;
    paymentId: string;
    planTier: string;
    paidAt: string;
  } | null> {
    const rows = this.ctx.storage.sql
      .exec('SELECT * FROM enquiry_payments WHERE enquiry_id = ? LIMIT 1', enquiryId)
      .toArray();
    if (!rows.length) return null;
    const r = rows[0];
    return {
      enquiryId: String(r.enquiry_id || ''),
      paymentLinkId: String(r.payment_link_id || ''),
      paymentId: String(r.payment_id || ''),
      planTier: String(r.plan_tier || 'pro'),
      paidAt: String(r.paid_at || ''),
    };
  }

  async recordOptOut(ownerUid: string, email: string): Promise<void> {
    const cleanUid = sanitizeStr(ownerUid, 128);
    const normalized = normalizeEmailAddress(email);
    if (!cleanUid || !normalized) return;
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO campaign_opt_outs (owner_uid, email, unsubscribed_at)
       VALUES (?, ?, ?)`,
      cleanUid,
      normalized,
      new Date().toISOString()
    );
  }

  async listOptOuts(ownerUid: string): Promise<Array<{ email: string; unsubscribedAt: string }>> {
    const cleanUid = sanitizeStr(ownerUid, 128);
    if (!cleanUid) return [];
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT email, unsubscribed_at FROM campaign_opt_outs WHERE owner_uid = ? ORDER BY unsubscribed_at DESC LIMIT 500`,
        cleanUid
      )
      .toArray();
    return rows.map((row) => ({
      email: String(row.email || ''),
      unsubscribedAt: String(row.unsubscribed_at || ''),
    }));
  }
}

function getInboundStub(env: Env): InboundInboxDO | null {
  if (!env.INBOUND_DO) return null;
  const id = env.INBOUND_DO.idFromName('sunmedx-primary-inbound');
  return env.INBOUND_DO.get(id);
}

function getMailboxStub(env: Env, email: string): InboundInboxDO | null {
  if (!env.INBOUND_DO) return null;
  const normalized = normalizeEmailAddress(email);
  if (!normalized) return getInboundStub(env);
  const id = env.INBOUND_DO.idFromName(`mbox:${normalized}`);
  return env.INBOUND_DO.get(id);
}

function getRegistryStub(env: Env): InboundInboxDO | null {
  if (!env.INBOUND_DO) return null;
  const id = env.INBOUND_DO.idFromName('sunmedx-route-registry');
  return env.INBOUND_DO.get(id);
}

async function handleMailSend(request: Request, env: Env): Promise<Response> {
  try {
    const authCheck = await verifyFirebaseAuth(request, env);
    if (!authCheck.ok) {
      return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
    }
    if (!authCheck.emailVerified) {
      return Response.json({ ok: false, error: 'Verified email address required before sending mail.' }, { status: 403 });
    }

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const requestedProvider = sanitizeStr(body.provider || 'auto', 16);
    const fromName = sanitizeStr(body.fromName || 'Sunmedx Mail', 100);
    const fromEmail = normalizeEmailAddress(sanitizeStr(body.fromEmail, 254));
    const to = normalizeEmailAddress(sanitizeStr(body.to, 254));
    const subject = sanitizeStr(body.subject, 240);
    const text = sanitizeStr(body.text, 50000);
    const html = sanitizeWorkerEmailHtml(body.html);

    if (!['auto', 'resend', 'brevo', 'cloudflare'].includes(requestedProvider)) {
      return Response.json({ ok: false, error: 'Unsupported mail provider selection.' }, { status: 400 });
    }
    if (!EMAIL_RE.test(to) || !EMAIL_RE.test(fromEmail)) {
      return Response.json(
        { ok: false, error: 'Valid sender and recipient email addresses are required.' },
        { status: 400 }
      );
    }
    if (fromEmail.endsWith('@sunmedx.sbs')) {
      return Response.json(
        { ok: false, error: 'Root domain sunmedx.sbs is reserved and cannot be used as a sender address.' },
        { status: 403 }
      );
    }
    if (!subject) {
      return Response.json({ ok: false, error: 'Subject is required.' }, { status: 400 });
    }

    const isAdmin = await checkCallerIsAdmin(env, authCheck);
    if (!isAdmin) {
      const owned = await fetchUserMailboxRoutes(env, authCheck);
      if (!owned.some((r) => r.email === fromEmail)) {
        return Response.json(
          { ok: false, error: 'You can only send from a mailbox address assigned to your account.' },
          { status: 403 }
        );
      }
    }

    const resendKey = env.RESEND_API_KEY?.trim() || '';
    const brevoKey = env.BREVO_API_KEY?.trim() || '';
    const hasCloudflareEmail = Boolean(env.EMAIL);

    let chosen: 'resend' | 'brevo' | 'cloudflare' | 'local_sandbox' = 'local_sandbox';
    if (requestedProvider === 'resend' && resendKey) chosen = 'resend';
    else if (requestedProvider === 'brevo' && brevoKey) chosen = 'brevo';
    else if (requestedProvider === 'cloudflare' && hasCloudflareEmail) chosen = 'cloudflare';
    else if (requestedProvider === 'auto') {
      if (resendKey) chosen = 'resend';
      else if (brevoKey) chosen = 'brevo';
      else if (hasCloudflareEmail) chosen = 'cloudflare';
    }

    const wrappedHtml = html ? wrapWorkerOutboundEmailHtml(html) : '';

    if (chosen === 'resend') {
      const effectiveFromEmail = env.RESEND_FROM_EMAIL?.trim() || fromEmail;
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
      const resendAttachments = rawAttachments
        .filter((item): item is { filename: string; contentText: string; mimeType?: string } =>
          Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).filename === 'string')
        )
        .map((item) => normalizeWorkerOutboundAttachment(item))
        .filter((a): a is NonNullable<typeof a> => Boolean(a))
        .map((a) => ({
          filename: a.filename,
          content: a.base64Content,
          ...(a.mimeType ? { content_type: a.mimeType } : {}),
        }));

      const upstream = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: `${fromName} <${effectiveFromEmail}>`,
          to: [to],
          subject,
          text,
          ...(wrappedHtml ? { html: wrappedHtml } : {}),
          ...(resendAttachments.length > 0 ? { attachments: resendAttachments } : {}),
        }),
      });
      const payload = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
      if (!upstream.ok) {
        return Response.json(
          {
            ok: false,
            providerUsed: 'resend',
            error: typeof payload.message === 'string' ? payload.message : 'Resend rejected request.',
          },
          { status: 502 }
        );
      }
      return Response.json({
        ok: true,
        mode: 'live',
        providerUsed: 'resend',
        externalId: typeof payload.id === 'string' ? payload.id : undefined,
        detail: `Dispatched live via Resend to ${to}.`,
      });
    }

    if (chosen === 'brevo') {
      const effectiveFromEmail = fromEmail || env.BREVO_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs';
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
      const brevoAttachments = rawAttachments
        .filter((item): item is { filename: string; contentText: string; mimeType?: string } =>
          Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).filename === 'string')
        )
        .map((item) => normalizeWorkerOutboundAttachment(item))
        .filter((a): a is NonNullable<typeof a> => Boolean(a))
        .map((a) => ({
          name: a.filename,
          content: a.base64Content,
        }));

      const upstream = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': brevoKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { name: fromName, email: effectiveFromEmail },
          to: [{ email: to }],
          subject,
          textContent: text || ' ',
          ...(wrappedHtml ? { htmlContent: wrappedHtml } : {}),
          ...(brevoAttachments.length > 0 ? { attachment: brevoAttachments } : {}),
        }),
      });
      const payload = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
      if (!upstream.ok) {
        return Response.json(
          {
            ok: false,
            providerUsed: 'brevo',
            error: typeof payload.message === 'string' ? payload.message : 'Brevo rejected request.',
          },
          { status: 502 }
        );
      }
      const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
      return Response.json({
        ok: true,
        mode: 'live',
        providerUsed: 'brevo',
        externalId: messageId || undefined,
        detail: `Accepted by Brevo (${effectiveFromEmail}) for ${to}${messageId ? ` · ID: ${messageId}` : ''}.`,
      });
    }

    if (chosen === 'cloudflare' && env.EMAIL) {
      const configuredCfFrom = env.CLOUDFLARE_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs';
      const effectiveFromEmail = fromEmail || configuredCfFrom;
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
      const cfAttachments = rawAttachments
        .filter((item): item is { filename: string; contentText: string; mimeType?: string } =>
          Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).filename === 'string')
        )
        .map((item) => normalizeWorkerOutboundAttachment(item))
        .filter((a): a is NonNullable<typeof a> => Boolean(a))
        .map((a) => ({
          filename: a.filename,
          content: a.isBinary ? a.base64Content : a.rawText || ' ',
          type: a.mimeType,
          disposition: 'attachment' as const,
        }));

      const fullText = text || ' ';
      const escapedHtml = fullText
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '<br/>');

      try {
        const response = await env.EMAIL.send({
          to,
          from: fromName ? { email: effectiveFromEmail, name: fromName } : effectiveFromEmail,
          subject,
          html: wrappedHtml || `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;line-height:1.6;color:#0f172a;max-width:640px;">${escapedHtml}</div>`,
          text: fullText,
          ...(cfAttachments.length > 0 ? { attachments: cfAttachments } : {}),
        });
        return Response.json({
          ok: true,
          mode: 'live',
          providerUsed: 'cloudflare',
          externalId:
            response && typeof response === 'object' && typeof response.messageId === 'string'
              ? response.messageId
              : undefined,
          detail: `Dispatched live via Cloudflare Email Sending (${effectiveFromEmail}) to ${to}.`,
        });
      } catch (cfErr) {
        const code =
          typeof cfErr === 'object' && cfErr !== null && 'code' in cfErr
            ? String((cfErr as { code?: unknown }).code)
            : '';
        if (code === 'E_RECIPIENT_PLAN_RESTRICTED') {
          return Response.json(
            {
              ok: false,
              providerUsed: 'cloudflare',
              error:
                'Cloudflare Workers Free Email Sending only sends to verified destination addresses. Upgrade to Cloudflare Workers Paid Email Service or select Brevo/Resend.',
            },
            { status: 403 }
          );
        }
        return Response.json(
          {
            ok: false,
            providerUsed: 'cloudflare',
            error: cfErr instanceof Error ? cfErr.message : 'Cloudflare Email Sending failed.',
          },
          { status: 502 }
        );
      }
    }

    return Response.json({
      ok: true,
      mode: 'sandbox',
      providerUsed: 'local_sandbox',
      detail: 'No live relay configured yet; saved in Sent folder (sandbox mode).',
    });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : 'Outbound mail error.' },
      { status: 500 }
    );
  }
}

type CampaignRelayDriverId = 'resend' | 'brevo' | 'cloudflare' | 'local_sandbox';

interface CampaignRelayDispatchParams {
  requestedProvider: 'auto' | 'resend' | 'brevo' | 'cloudflare';
  fromName: string;
  fromEmail: string;
  toEmail: string;
  subject: string;
  text: string;
  html: string;
  unsubscribeUrl: string;
}

interface CampaignRelayDispatchResult {
  ok: boolean;
  mode: 'live' | 'sandbox';
  providerUsed: CampaignRelayDriverId;
  externalId?: string;
  detail?: string;
  error?: string;
  planRestricted?: boolean;
}

function escapeWorkerHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function getCampaignUnsubscribeSecret(env: Env): string {
  return (
    env.INBOUND_WEBHOOK_SECRET?.trim() ||
    env.BREVO_WEBHOOK_SECRET?.trim() ||
    env.VITE_FIREBASE_API_KEY?.trim() ||
    env.FIREBASE_API_KEY?.trim() ||
    'sunmedx-campaign-unsub-v1'
  );
}

async function createWorkerUnsubscribeToken(
  env: Env,
  ownerUid: string,
  email: string,
  campaignId: string
): Promise<string> {
  const payloadStr = JSON.stringify({
    u: sanitizeStr(ownerUid, 128),
    e: normalizeEmailAddress(email),
    c: sanitizeStr(campaignId, 128),
  });
  const encoded = toBase64Url(payloadStr);
  const sig = await computeHmacSha256Hex(encoded, getCampaignUnsubscribeSecret(env));
  return `${encoded}.${sig}`;
}

async function verifyWorkerUnsubscribeToken(
  env: Env,
  token: string
): Promise<{ ownerUid: string; email: string; campaignId: string } | null> {
  const parts = token.trim().split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expectedSig = await computeHmacSha256Hex(parts[0], getCampaignUnsubscribeSecret(env));
  if (!timingSafeEqualStr(expectedSig, parts[1].toLowerCase())) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0]))) as {
      u?: string;
      e?: string;
      c?: string;
    };
    const ownerUid = sanitizeStr(parsed.u || '', 128);
    const email = normalizeEmailAddress(parsed.e || '');
    if (!ownerUid || !EMAIL_RE.test(email)) return null;
    return {
      ownerUid,
      email,
      campaignId: sanitizeStr(parsed.c || '', 128),
    };
  } catch {
    return null;
  }
}

function interpolateCampaignTemplate(
  templateStr: string,
  recipient: { email: string; name: string; company: string; senderName?: string },
  escapeValues: boolean
): string {
  const rawName = recipient.name.trim() || 'there';
  const rawCompany = recipient.company.trim() || 'your team';
  const rawEmail = recipient.email.trim();
  const rawSender = (recipient.senderName || '').trim() || 'Sunmedx Care Team';
  const rawDate = new Date().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  const safeName = escapeValues ? escapeWorkerHtml(rawName) : rawName;
  const safeCompany = escapeValues ? escapeWorkerHtml(rawCompany) : rawCompany;
  const safeEmail = escapeValues ? escapeWorkerHtml(rawEmail) : rawEmail;
  const safeSender = escapeValues ? escapeWorkerHtml(rawSender) : rawSender;
  const safeDate = escapeValues ? escapeWorkerHtml(rawDate) : rawDate;
  return templateStr
    .replace(/\{\{\s*name\s*\}\}/gi, safeName)
    .replace(/\{\{\s*company\s*\}\}/gi, safeCompany)
    .replace(/\{\{\s*email\s*\}\}/gi, safeEmail)
    .replace(/\{\{\s*sender_name\s*\}\}/gi, safeSender)
    .replace(/\{\{\s*date\s*\}\}/gi, safeDate);
}

// Phase 1 active RelayDriver (Brevo / Resend / Cloudflare).
// Phase 2-3 upgrade targets: Amazon SES (AWS_SES_*) and Cloudflare Workers Paid Email Service.
async function dispatchCampaignMessageViaRelayDriver(
  env: Env,
  params: CampaignRelayDispatchParams
): Promise<CampaignRelayDispatchResult> {
  const resendKey = env.RESEND_API_KEY?.trim() || '';
  const brevoKey = env.BREVO_API_KEY?.trim() || '';
  const hasCloudflareEmail = Boolean(env.EMAIL);

  let chosen: CampaignRelayDriverId = 'local_sandbox';
  if (params.requestedProvider === 'resend' && resendKey) chosen = 'resend';
  else if (params.requestedProvider === 'brevo' && brevoKey) chosen = 'brevo';
  else if (params.requestedProvider === 'cloudflare' && hasCloudflareEmail) chosen = 'cloudflare';
  else if (params.requestedProvider === 'auto') {
    if (brevoKey) chosen = 'brevo';
    else if (resendKey) chosen = 'resend';
    else if (hasCloudflareEmail) chosen = 'cloudflare';
  }

  const wrappedHtml = params.html ? wrapWorkerOutboundEmailHtml(params.html) : '';

  if (chosen === 'resend') {
    const effectiveFromEmail = env.RESEND_FROM_EMAIL?.trim() || params.fromEmail;
    const upstream = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: `${params.fromName} <${effectiveFromEmail}>`,
        to: [params.toEmail],
        subject: params.subject,
        text: params.text || ' ',
        ...(wrappedHtml ? { html: wrappedHtml } : {}),
        ...(params.unsubscribeUrl
          ? {
              headers: {
                'List-Unsubscribe': `<${params.unsubscribeUrl}>`,
                'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
              },
            }
          : {}),
      }),
    });
    const payload = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    if (!upstream.ok) {
      return {
        ok: false,
        mode: 'live',
        providerUsed: 'resend',
        error: typeof payload.message === 'string' ? payload.message : 'Resend rejected campaign message.',
      };
    }
    return {
      ok: true,
      mode: 'live',
      providerUsed: 'resend',
      externalId: typeof payload.id === 'string' ? payload.id : undefined,
      detail: `Sent via Resend (${effectiveFromEmail}).`,
    };
  }

  if (chosen === 'brevo') {
    const effectiveFromEmail = params.fromEmail || env.BREVO_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs';
    const upstream = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': brevoKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        sender: { name: params.fromName, email: effectiveFromEmail },
        to: [{ email: params.toEmail }],
        subject: params.subject,
        textContent: params.text || ' ',
        ...(wrappedHtml ? { htmlContent: wrappedHtml } : {}),
        ...(params.unsubscribeUrl
          ? {
              headers: {
                'List-Unsubscribe': `<${params.unsubscribeUrl}>`,
                'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
              },
            }
          : {}),
      }),
    });
    const payload = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    if (!upstream.ok) {
      return {
        ok: false,
        mode: 'live',
        providerUsed: 'brevo',
        error: typeof payload.message === 'string' ? payload.message : 'Brevo rejected campaign message.',
      };
    }
    const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
    return {
      ok: true,
      mode: 'live',
      providerUsed: 'brevo',
      externalId: messageId || undefined,
      detail: `Accepted by Brevo (${effectiveFromEmail})${messageId ? ` · ID: ${messageId}` : ''}.`,
    };
  }

  if (chosen === 'cloudflare' && env.EMAIL) {
    const effectiveFromEmail = params.fromEmail || env.CLOUDFLARE_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs';
    const fullText = params.text || ' ';
    const fallbackHtml = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;line-height:1.6;color:#0f172a;max-width:640px;">${escapeWorkerHtml(fullText).replace(/\n/g, '<br/>')}</div>`;
    try {
      const response = await env.EMAIL.send({
        to: params.toEmail,
        from: params.fromName ? { email: effectiveFromEmail, name: params.fromName } : effectiveFromEmail,
        subject: params.subject,
        html: wrappedHtml || fallbackHtml,
        text: fullText,
      });
      return {
        ok: true,
        mode: 'live',
        providerUsed: 'cloudflare',
        externalId:
          response && typeof response === 'object' && typeof response.messageId === 'string'
            ? response.messageId
            : undefined,
        detail: `Dispatched via Cloudflare Email (${effectiveFromEmail}).`,
      };
    } catch (cfErr) {
      const code =
        typeof cfErr === 'object' && cfErr !== null && 'code' in cfErr
          ? String((cfErr as { code?: unknown }).code)
          : '';
      if (code === 'E_RECIPIENT_PLAN_RESTRICTED') {
        return {
          ok: false,
          mode: 'live',
          providerUsed: 'cloudflare',
          planRestricted: true,
          error:
            'Cloudflare Workers Free Email Sending restricts external recipients. Upgrade to Cloudflare Workers Paid Email Service or select Brevo/Resend.',
        };
      }
      return {
        ok: false,
        mode: 'live',
        providerUsed: 'cloudflare',
        error: cfErr instanceof Error ? cfErr.message : 'Cloudflare Email Sending failed.',
      };
    }
  }

  return {
    ok: true,
    mode: 'sandbox',
    providerUsed: 'local_sandbox',
    detail: 'No live relay key configured yet; recorded in sandbox campaign log.',
  };
}

async function handleCampaignSendBatch(request: Request, env: Env): Promise<Response> {
  try {
    const authCheck = await verifyFirebaseAuth(request, env);
    if (!authCheck.ok) {
      return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
    }
    if (!authCheck.emailVerified) {
      return Response.json({ ok: false, error: 'Verified email address required before sending campaigns.' }, { status: 403 });
    }

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const requestedProviderRaw = sanitizeStr(body.provider || 'auto', 16);
    const requestedProvider = (['auto', 'resend', 'brevo', 'cloudflare'].includes(requestedProviderRaw)
      ? requestedProviderRaw
      : 'auto') as 'auto' | 'resend' | 'brevo' | 'cloudflare';
    const campaignId = sanitizeStr(body.campaignId || crypto.randomUUID(), 128);
    const fromName = sanitizeStr(body.fromName || 'Sunmedx Clinic', 100);
    const fromEmail = normalizeEmailAddress(sanitizeStr(body.fromEmail, 254));
    const subjectTemplate = sanitizeStr(body.subject, 240);
    const textTemplate = sanitizeStr(body.text, 50000);
    const htmlTemplate = sanitizeWorkerEmailHtml(body.html);
    const includeUnsubscribe = body.includeUnsubscribe !== false;

    if (!EMAIL_RE.test(fromEmail)) {
      return Response.json({ ok: false, error: 'Valid sender email address is required.' }, { status: 400 });
    }
    if (fromEmail.endsWith('@sunmedx.sbs')) {
      return Response.json(
        { ok: false, error: 'Root domain sunmedx.sbs is reserved and cannot be used as a sender address.' },
        { status: 403 }
      );
    }
    if (!subjectTemplate) {
      return Response.json({ ok: false, error: 'Campaign subject is required.' }, { status: 400 });
    }

    const isAdmin = await checkCallerIsAdmin(env, authCheck);
    if (!isAdmin) {
      const owned = await fetchUserMailboxRoutes(env, authCheck);
      if (!owned.some((r) => r.email === fromEmail)) {
        return Response.json(
          { ok: false, error: 'You can only send campaigns from a mailbox address assigned to your account.' },
          { status: 403 }
        );
      }
    }

    const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];
    if (rawRecipients.length === 0 || rawRecipients.length > 25) {
      return Response.json(
        { ok: false, error: 'Each campaign batch must contain between 1 and 25 recipients.' },
        { status: 400 }
      );
    }

    const registry = getRegistryStub(env);
    const optOuts = registry ? await registry.listOptOuts(authCheck.uid) : [];
    const optOutSet = new Set(optOuts.map((o) => normalizeEmailAddress(o.email)));

    const reqOrigin = new URL(request.url).origin;
    const baseAppUrl = (env.APP_URL?.trim() || reqOrigin).replace(/\/+$/, '');

    const seen = new Set<string>();
    const results: Array<{
      email: string;
      status: 'sent' | 'skipped_unsubscribed' | 'failed';
      mode?: 'live' | 'sandbox';
      providerUsed: CampaignRelayDriverId;
      externalId?: string;
      detail?: string;
      error?: string;
      planRestricted?: boolean;
    }> = [];

    for (const raw of rawRecipients) {
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as Record<string, unknown>;
      const toEmail = normalizeEmailAddress(sanitizeStr(rec.email, 254));
      const name = sanitizeStr(rec.name || '', 120);
      const company = sanitizeStr(rec.company || '', 120);

      if (!EMAIL_RE.test(toEmail) || seen.has(toEmail)) {
        results.push({
          email: toEmail || '(invalid)',
          status: 'failed',
          providerUsed: 'local_sandbox',
          error: seen.has(toEmail) ? 'Duplicate recipient in batch.' : 'Invalid recipient email.',
        });
        continue;
      }
      seen.add(toEmail);

      if (optOutSet.has(toEmail)) {
        results.push({
          email: toEmail,
          status: 'skipped_unsubscribed',
          providerUsed: 'local_sandbox',
          detail: 'Recipient previously unsubscribed via one-click link.',
        });
        continue;
      }

      const recipientCtx = { email: toEmail, name, company, senderName: fromName };
      const resolvedSubject = interpolateCampaignTemplate(subjectTemplate, recipientCtx, false);
      let resolvedText = interpolateCampaignTemplate(textTemplate, recipientCtx, false);
      let resolvedHtml = htmlTemplate ? interpolateCampaignTemplate(htmlTemplate, recipientCtx, true) : '';

      let unsubscribeUrl = '';
      if (includeUnsubscribe) {
        const token = await createWorkerUnsubscribeToken(env, authCheck.uid, toEmail, campaignId);
        unsubscribeUrl = `${baseAppUrl}/api/campaigns/unsubscribe?token=${encodeURIComponent(token)}`;
        resolvedText = `${resolvedText}\n\n---\nUnsubscribe from future updates: ${unsubscribeUrl}`.trim();
        const baseInnerHtml =
          resolvedHtml ||
          `<p style="margin:0 0 12px 0;">${escapeWorkerHtml(interpolateCampaignTemplate(textTemplate, recipientCtx, false)).replace(/\n/g, '<br/>')}</p>`;
        resolvedHtml = `${baseInnerHtml}<hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0 14px 0;"/><p style="font-size:12px;color:#64748b;margin:0;">Sent by ${escapeWorkerHtml(fromName)} · <a href="${escapeWorkerHtml(unsubscribeUrl)}" style="color:#211D70;text-decoration:underline;">Unsubscribe from future emails</a></p>`;
      }

      const dispatchRes = await dispatchCampaignMessageViaRelayDriver(env, {
        requestedProvider,
        fromName,
        fromEmail,
        toEmail,
        subject: resolvedSubject,
        text: resolvedText,
        html: resolvedHtml,
        unsubscribeUrl,
      });

      if (dispatchRes.ok) {
        results.push({
          email: toEmail,
          status: 'sent',
          mode: dispatchRes.mode,
          providerUsed: dispatchRes.providerUsed,
          externalId: dispatchRes.externalId,
          detail: dispatchRes.detail,
        });
      } else {
        results.push({
          email: toEmail,
          status: 'failed',
          mode: dispatchRes.mode,
          providerUsed: dispatchRes.providerUsed,
          error: dispatchRes.error,
          planRestricted: dispatchRes.planRestricted,
        });
      }
    }

    const activeProvider =
      results.find((r) => r.status === 'sent')?.providerUsed ||
      (requestedProvider === 'auto' ? 'brevo' : requestedProvider);

    return Response.json({
      ok: true,
      driverArchitecture: {
        activeProvider,
        phase: 'phase1_active',
        upgradeTargets: ['amazon_ses', 'cloudflare_paid'],
      },
      results,
    });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : 'Campaign batch dispatch failed.' },
      { status: 500 }
    );
  }
}

async function handleCampaignUnsubscribe(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const token = url.searchParams.get('token') || '';
  const verified = await verifyWorkerUnsubscribeToken(env, token);
  if (!verified) {
    return new Response(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><title>Invalid Unsubscribe Link</title></head><body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;padding:48px 20px;"><div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;"><h1 style="font-size:18px;margin:0 0 8px 0;color:#211D70;">Invalid or expired link</h1><p style="font-size:14px;color:#475569;margin:0;">This unsubscribe link could not be verified. Please reply directly to the sender to opt out.</p></div></body></html>`,
      { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }

  const registry = getRegistryStub(env);
  if (registry) {
    await registry.recordOptOut(verified.ownerUid, verified.email);
  }

  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><title>Unsubscribed — Sunmedx Email</title></head><body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;padding:48px 20px;"><div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;"><h1 style="font-size:18px;margin:0 0 8px 0;color:#211D70;">You have been unsubscribed</h1><p style="font-size:14px;color:#475569;margin:0 0 12px 0;"><strong>${escapeWorkerHtml(verified.email)}</strong> will no longer receive campaign updates from this sender.</p><p style="font-size:12px;color:#64748b;margin:0;">Preference saved immediately.</p></div></body></html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
}

async function handleCampaignOptOuts(request: Request, env: Env): Promise<Response> {
  const authCheck = await verifyFirebaseAuth(request, env);
  if (!authCheck.ok) {
    return Response.json({ ok: false, error: authCheck.error, optOuts: [] }, { status: 401 });
  }
  if (!authCheck.emailVerified) {
    return Response.json({ ok: false, error: 'Verified authentication required.', optOuts: [] }, { status: 403 });
  }
  const registry = getRegistryStub(env);
  const optOuts = registry ? await registry.listOptOuts(authCheck.uid) : [];
  return Response.json({ ok: true, optOuts });
}

const recentBookingConfirmations = new Map<string, number>();

function formatWorkerSlotClock(minutes: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.round(minutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

async function handleBookingConfirmation(request: Request, env: Env): Promise<Response> {
  try {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const slug = sanitizeStr(body.slug, 64).toLowerCase();
    const bookingId = sanitizeStr(body.bookingId, 64);
    const guestName = sanitizeStr(body.guestName, 100);
    const guestEmail = normalizeEmailAddress(sanitizeStr(body.guestEmail, 254));
    const dateStr = sanitizeStr(body.dateStr, 10);
    const startMinutes = Number(body.startMinutes);
    const durationMinutes = Number(body.durationMinutes);
    const guestTimezone = sanitizeStr(body.guestTimezone || 'UTC', 64);
    const title = sanitizeStr(body.title || 'Consultation Appointment', 120);
    const hostName = sanitizeStr(body.hostName || 'Sunmedx Clinic Team', 100);
    const notes = sanitizeStr(body.notes || '', 500);
    const paymentStatus = sanitizeStr(body.paymentStatus || 'not_required', 20);
    const paymentAmount = Number(body.paymentAmount || 0);
    const paymentCurrency = sanitizeStr(body.paymentCurrency || 'INR', 8) === 'USD' ? 'USD' : 'INR';
    const paymentReference = sanitizeStr(body.paymentReference || '', 128);

    if (!/^[a-z0-9-]{2,64}$/.test(slug)) {
      return Response.json({ ok: false, error: 'Valid booking slug is required.' }, { status: 400 });
    }
    if (!/^[a-zA-Z0-9_-]{3,64}$/.test(bookingId)) {
      return Response.json({ ok: false, error: 'Valid booking reference is required.' }, { status: 400 });
    }
    if (!guestName || !EMAIL_RE.test(guestEmail)) {
      return Response.json({ ok: false, error: 'Valid guest name and email are required.' }, { status: 400 });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return Response.json({ ok: false, error: 'Valid appointment date is required.' }, { status: 400 });
    }
    if (!Number.isInteger(startMinutes) || startMinutes < 0 || startMinutes > 1439) {
      return Response.json({ ok: false, error: 'Valid appointment start time is required.' }, { status: 400 });
    }
    if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 120) {
      return Response.json({ ok: false, error: 'Valid appointment duration is required.' }, { status: 400 });
    }

    const now = Date.now();
    for (const [key, ts] of recentBookingConfirmations.entries()) {
      if (now - ts > 24 * 60 * 60 * 1000) recentBookingConfirmations.delete(key);
    }
    const dedupeKey = `${slug}:${bookingId}`;
    if (recentBookingConfirmations.has(dedupeKey)) {
      return Response.json({
        ok: true,
        deduped: true,
        mode: 'sandbox',
        detail: 'Confirmation email already queued for this booking.',
      });
    }

    const rawFrom =
      env.BREVO_FROM_EMAIL?.trim() ||
      env.RESEND_FROM_EMAIL?.trim() ||
      env.CLOUDFLARE_FROM_EMAIL?.trim() ||
      'noreply@mail.sunmedx.sbs';
    const fromEmail =
      rawFrom && EMAIL_RE.test(rawFrom) && !rawFrom.toLowerCase().endsWith('@sunmedx.sbs')
        ? rawFrom.toLowerCase()
        : 'noreply@mail.sunmedx.sbs';

    const clock = formatWorkerSlotClock(startMinutes);
    const endClock = formatWorkerSlotClock(startMinutes + durationMinutes);
    const paymentNote =
      paymentStatus === 'paid' && Number.isFinite(paymentAmount) && paymentAmount > 0
        ? `Paid ${paymentCurrency} ${Math.round(paymentAmount)}${paymentReference ? ` (${paymentReference})` : ''}`
        : '';

    const rows: Array<[string, string]> = [
      ['Appointment', escapeWorkerHtml(title)],
      ['Date', escapeWorkerHtml(dateStr)],
      ['Time', `${clock} – ${endClock} (${escapeWorkerHtml(guestTimezone)})`],
      ['Duration', `${durationMinutes} minutes`],
      ['Host', escapeWorkerHtml(hostName)],
      ['Reference', escapeWorkerHtml(bookingId)],
    ];
    if (paymentNote) rows.push(['Deposit', escapeWorkerHtml(paymentNote)]);
    if (notes) rows.push(['Notes', escapeWorkerHtml(notes)]);

    const rowsHtml = rows
      .map(
        ([label, value]) =>
          `<tr><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#64748b;font-size:13px;width:120px;">${label}</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#0f172a;font-size:13px;font-weight:600;">${value}</td></tr>`
      )
      .join('');

    const html = [
      `<p style="margin:0 0 12px 0;font-size:15px;font-weight:700;color:#211D70;">Appointment Confirmed</p>`,
      `<p style="margin:0 0 12px 0;color:#334155;">Hello ${escapeWorkerHtml(guestName)},</p>`,
      `<p style="margin:0 0 16px 0;color:#334155;">Your appointment with <strong>${escapeWorkerHtml(hostName)}</strong> is confirmed. We look forward to meeting you.</p>`,
      `<table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;margin:0 0 16px 0;">${rowsHtml}</table>`,
      `<p style="margin:0 0 12px 0;color:#475569;font-size:13px;">Please arrive or join <strong>5 minutes prior</strong> to your scheduled time. Reply directly to the clinic if you need to reschedule.</p>`,
      `<p style="margin:0;color:#334155;">Warm regards,<br/>${escapeWorkerHtml(hostName)}</p>`,
    ].join('');

    const textLines = [
      'Appointment Confirmed',
      '',
      `Hello ${guestName},`,
      '',
      `Your appointment with ${hostName} is confirmed.`,
      '',
      `Appointment: ${title}`,
      `Date: ${dateStr}`,
      `Time: ${clock} - ${endClock} (${guestTimezone})`,
      `Duration: ${durationMinutes} minutes`,
      `Host: ${hostName}`,
      `Reference: ${bookingId}`,
    ];
    if (paymentNote) textLines.push(`Deposit: ${paymentNote}`);
    if (notes) textLines.push(`Notes: ${notes}`);
    textLines.push('', 'Please arrive or join 5 minutes prior to your scheduled time.', '', 'Warm regards,', hostName);

    const subject = `Confirmed: ${title} on ${dateStr} at ${clock}`;
    const dispatch = await dispatchCampaignMessageViaRelayDriver(env, {
      requestedProvider: 'auto',
      fromName: hostName,
      fromEmail,
      toEmail: guestEmail,
      subject,
      text: textLines.join('\n'),
      html,
      unsubscribeUrl: '',
    });

    if (dispatch.ok) {
      recentBookingConfirmations.set(dedupeKey, now);
    }
    return Response.json(
      {
        ok: dispatch.ok,
        mode: dispatch.mode,
        providerUsed: dispatch.providerUsed,
        detail: dispatch.detail,
        error: dispatch.error,
      },
      { status: dispatch.ok ? 200 : 502 }
    );
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : 'Unable to send confirmation email.' },
      { status: 500 }
    );
  }
}

async function handleInboundWebhook(request: Request, env: Env): Promise<Response> {
  const expected = env.INBOUND_WEBHOOK_SECRET?.trim() || '';
  const provided = request.headers.get('x-webhook-secret')?.trim() || '';

  if (!expected) {
    return Response.json({ ok: false, error: 'Inbound webhook receiver is not enabled.' }, { status: 503 });
  }
  if (!provided || !timingSafeEqualStr(expected, provided)) {
    return Response.json({ ok: false, error: 'Invalid webhook secret.' }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const fromEmail = sanitizeStr(body.fromEmail || body.from, 254);
  const fromName = sanitizeStr(body.fromName || fromEmail.split('@')[0] || 'External Sender', 100);
  const toEmail = sanitizeStr(body.toEmail || body.to, 254);
  const subject = sanitizeStr(body.subject || '(No Subject)', 240);
  const bodyText = sanitizeStr(body.bodyText || body.text || '', 50000);
  const bodyHtml = sanitizeWorkerEmailHtml(body.bodyHtml || body.html || '');
  const rawAtts = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
  const attachments: InboundAttachmentItem[] = rawAtts
    .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
    .map((a) => ({
      filename: sanitizeStr(a.filename || 'attachment', 160) || 'attachment',
      mimeType: sanitizeStr(a.mimeType || 'application/octet-stream', 120) || 'application/octet-stream',
      sizeBytes: Math.max(0, Math.min(750000, Math.round(Number(a.sizeBytes || 0)))),
      contentText: typeof a.contentText === 'string' ? a.contentText.slice(0, 740000) : '',
      truncated: Boolean(a.truncated),
    }));

  if (!EMAIL_RE.test(fromEmail) || !EMAIL_RE.test(toEmail)) {
    return Response.json({ ok: false, error: 'Valid fromEmail and toEmail are required.' }, { status: 400 });
  }

  const toNormalized = normalizeEmailAddress(toEmail);
  const registry = getRegistryStub(env);
  const routeMatch = registry ? await registry.lookupRoute(toNormalized) : null;
  const stub = routeMatch ? getMailboxStub(env, toNormalized) : getInboundStub(env);
  const item: InboundQueueItem = {
    id: crypto.randomUUID(),
    fromEmail,
    fromName,
    toEmail: toNormalized,
    subject,
    bodyText: bodyText || '(Empty message body)',
    bodyHtml,
    attachments,
    isSpam: /^\s*(\[spam\]|\*\*\*spam\*\*\*)/i.test(subject),
    receivedAt: new Date().toISOString(),
  };

  if (stub) {
    await stub.enqueueEmail(item);
  }

  return Response.json(
    {
      ok: true,
      id: item.id,
      acceptedAt: item.receivedAt,
      fromEmail,
      toEmail: toNormalized,
      queued: Boolean(stub),
    },
    { status: 202 }
  );
}

async function handleBrevoWebhook(request: Request, env: Env): Promise<Response> {
  const expected = env.BREVO_WEBHOOK_SECRET?.trim() || '';
  if (!expected) {
    return Response.json({ ok: false, error: 'Brevo webhook receiver is not enabled.' }, { status: 503 });
  }
  const bearer = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() || '';
  const provided =
    request.headers.get('x-brevo-secret')?.trim() ||
    request.headers.get('x-webhook-secret')?.trim() ||
    bearer ||
    '';
  if (!provided || !timingSafeEqualStr(expected, provided)) {
    return Response.json({ ok: false, error: 'Invalid Brevo webhook secret.' }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const event = sanitizeStr(body.event || 'unknown', 40);
  const email = sanitizeStr(body.email || '', 254);
  const subject = sanitizeStr(body.subject || '', 240);
  const messageId = sanitizeStr(body['message-id'] || body.messageId || '', 200);

  return Response.json({
    ok: true,
    received: true,
    event,
    email,
    subject,
    messageId,
    receivedAt: new Date().toISOString(),
  });
}

async function queryDnsRecords(name: string, type: 'TXT' | 'MX' | 'CNAME'): Promise<string[]> {
  try {
    const res = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
      { headers: { Accept: 'application/dns-json' } }
    );
    if (!res.ok) return [];
    const json = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> };
    if (!Array.isArray(json.Answer)) return [];
    return json.Answer.map((a) => String(a.data || '').replace(/^"|"$/g, '').replace(/"\s*"/g, '').trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function handleDeliverabilityCheck(request: Request, env: Env): Promise<Response> {
  const authCheck = await verifyFirebaseAuth(request, env);
  if (!authCheck.ok) {
    return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
  }
  if (!authCheck.emailVerified) {
    return Response.json({ ok: false, error: 'Verified authentication required.' }, { status: 403 });
  }

  const reqUrl = new URL(request.url);
  const domain = sanitizeStr(reqUrl.searchParams.get('domain') || 'mail.sunmedx.sbs', 120).toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) {
    return Response.json({ ok: false, error: 'Valid domain name required.' }, { status: 400 });
  }

  const isAdmin = await checkCallerIsAdmin(env, authCheck);
  if (!isAdmin) {
    const owned = await fetchUserMailboxRoutes(env, authCheck);
    const ownsDomain = owned.some((r) => r.email.endsWith(`@${domain}`));
    if (!ownsDomain && domain !== 'mail.sunmedx.sbs') {
      return Response.json({ ok: false, error: 'Domain check requires ownership or admin access.' }, { status: 403 });
    }
  }

  const [txtRoot, mxRoot, dmarcTxt, dkim1Txt, dkim2Txt, dkim1Cname, dkim2Cname] = await Promise.all([
    queryDnsRecords(domain, 'TXT'),
    queryDnsRecords(domain, 'MX'),
    queryDnsRecords(`_dmarc.${domain}`, 'TXT'),
    queryDnsRecords(`brevo1._domainkey.${domain}`, 'TXT'),
    queryDnsRecords(`brevo2._domainkey.${domain}`, 'TXT'),
    queryDnsRecords(`brevo1._domainkey.${domain}`, 'CNAME'),
    queryDnsRecords(`brevo2._domainkey.${domain}`, 'CNAME'),
  ]);

  const spfRecord = txtRoot.find((t) => t.toLowerCase().startsWith('v=spf1')) || '';
  const hasBrevoSpf = /include:spf\.brevo\.com|include:spf\.sendinblue\.com/i.test(spfRecord);
  const hasCloudflareSpf = /include:_spf\.mx\.cloudflare\.net/i.test(spfRecord);
  const hasBrevoCode = txtRoot.some((t) => t.toLowerCase().startsWith('brevo-code:'));
  const dmarcRecord = dmarcTxt.find((t) => t.toLowerCase().startsWith('v=dmarc1')) || '';
  const dmarcPolicyMatch = dmarcRecord.match(/\bp\s*=\s*(none|quarantine|reject)\b/i);
  const dmarcPolicy = (dmarcPolicyMatch?.[1]?.toLowerCase() || (dmarcRecord ? 'unknown' : 'missing')) as
    | 'none'
    | 'quarantine'
    | 'reject'
    | 'unknown'
    | 'missing';

  const hasBrevoDkim1 = dkim1Txt.some((t) => t.includes('k=rsa')) || dkim1Cname.some((c) => c.includes('dkim.brevo.com'));
  const hasBrevoDkim2 = dkim2Txt.some((t) => t.includes('k=rsa')) || dkim2Cname.some((c) => c.includes('dkim.brevo.com'));
  const hasCloudflareMx = mxRoot.some((m) => m.toLowerCase().includes('mx.cloudflare.net'));

  let brevoAccountStatus = 'not_checked';
  let brevoDomainVerified: boolean | null = null;
  let brevoDomainAuthenticated: boolean | null = null;
  let brevoSenders: Array<{ email: string; active: boolean }> = [];

  const brevoKey = env.BREVO_API_KEY?.trim() || '';
  if (brevoKey && isAdmin) {
    try {
      const [domRes, sndRes, accRes] = await Promise.all([
        fetch('https://api.brevo.com/v3/senders/domains', { headers: { 'api-key': brevoKey, Accept: 'application/json' } }),
        fetch('https://api.brevo.com/v3/senders', { headers: { 'api-key': brevoKey, Accept: 'application/json' } }),
        fetch('https://api.brevo.com/v3/account', { headers: { 'api-key': brevoKey, Accept: 'application/json' } }),
      ]);
      if (domRes.ok) {
        const domJson = (await domRes.json()) as { domains?: Array<{ domain_name?: string; verified?: boolean; authenticated?: boolean }> };
        const matched = (domJson.domains || []).find((d) => (d.domain_name || '').toLowerCase() === domain);
        if (matched) {
          brevoDomainVerified = Boolean(matched.verified);
          brevoDomainAuthenticated = Boolean(matched.authenticated);
        } else {
          brevoDomainVerified = false;
          brevoDomainAuthenticated = false;
        }
      }
      if (sndRes.ok) {
        const sndJson = (await sndRes.json()) as { senders?: Array<{ email?: string; active?: boolean }> };
        brevoSenders = (sndJson.senders || [])
          .filter((s) => s.email)
          .slice(0, 20)
          .map((s) => ({ email: String(s.email), active: Boolean(s.active) }));
      }
      if (accRes.ok) {
        brevoAccountStatus = 'active';
      } else {
        brevoAccountStatus = `http_${accRes.status}`;
      }
    } catch {
      brevoAccountStatus = 'error';
    }
  }

  const issues: string[] = [];
  if (!spfRecord) {
    issues.push(`No SPF TXT record found on ${domain}. Add: v=spf1 include:spf.brevo.com include:_spf.mx.cloudflare.net ~all`);
  } else if (!hasBrevoSpf) {
    issues.push(
      `SPF record on ${domain} ("${spfRecord}") is missing include:spf.brevo.com. Update it to: v=spf1 include:spf.brevo.com include:_spf.mx.cloudflare.net ~all`
    );
  }
  if (!hasBrevoDkim1 || !hasBrevoDkim2) {
    issues.push(`One or both Brevo DKIM records (brevo1._domainkey / brevo2._domainkey) are missing on ${domain}.`);
  }
  if (dmarcPolicy === 'reject' && (!hasBrevoSpf || brevoDomainAuthenticated === false)) {
    issues.push(
      `_dmarc.${domain} is set to p=reject while Brevo SPF or Domain Authentication is incomplete — Gmail and major inboxes will drop or reject mail until both pass.`
    );
  }
  if (brevoDomainVerified === false || brevoDomainAuthenticated === false) {
    issues.push(`Domain ${domain} is not yet fully Verified/Authenticated inside Brevo -> Senders, Domains & Dedicated IPs -> Domains.`);
  }
  if (!hasCloudflareMx) {
    issues.push(`Cloudflare Email Routing MX records are not active on ${domain}.`);
  }

  return Response.json({
    ok: true,
    domain,
    dns: {
      spfRecord,
      hasBrevoSpf,
      hasCloudflareSpf,
      hasBrevoCode,
      hasBrevoDkim1,
      hasBrevoDkim2,
      dmarcRecord,
      dmarcPolicy,
      hasCloudflareMx,
      mxRecords: mxRoot,
    },
    brevo: {
      configured: Boolean(brevoKey),
      accountStatus: brevoAccountStatus,
      domainVerified: brevoDomainVerified,
      domainAuthenticated: brevoDomainAuthenticated,
      senders: brevoSenders,
    },
    issues,
  });
}

async function handleBrevoEvents(request: Request, env: Env): Promise<Response> {
  const authCheck = await verifyFirebaseAuth(request, env);
  if (!authCheck.ok) {
    return Response.json({ ok: false, error: authCheck.error, events: [] }, { status: 401 });
  }
  if (!authCheck.emailVerified) {
    return Response.json({ ok: false, error: 'Verified authentication required.', events: [] }, { status: 403 });
  }
  const isAdmin = await checkCallerIsAdmin(env, authCheck);
  const ownedRoutes = isAdmin ? [] : await fetchUserMailboxRoutes(env, authCheck);
  if (!isAdmin && ownedRoutes.length === 0) {
    return Response.json({ ok: false, error: 'No active mailbox routes found for this account.', events: [] }, { status: 403 });
  }

  const brevoKey = env.BREVO_API_KEY?.trim() || '';
  if (!brevoKey) {
    return Response.json(
      { ok: false, error: 'Brevo relay is not configured.', events: [] },
      { status: 400 }
    );
  }
  try {
    const reqUrl = new URL(request.url);
    const filterEmail = normalizeEmailAddress(sanitizeStr(reqUrl.searchParams.get('email') || '', 254));
    const brevoApiUrl = new URL('https://api.brevo.com/v3/smtp/statistics/events');
    brevoApiUrl.searchParams.set('days', '14');
    brevoApiUrl.searchParams.set('limit', '35');
    if (filterEmail && EMAIL_RE.test(filterEmail)) {
      brevoApiUrl.searchParams.set('email', filterEmail);
    }

    const upstream = await fetch(brevoApiUrl.toString(), {
      headers: {
        'api-key': brevoKey,
        Accept: 'application/json',
      },
    });
    const payload = (await upstream.json().catch(() => ({}))) as {
      events?: Array<Record<string, unknown>>;
      message?: string;
    };
    if (!upstream.ok) {
      return Response.json(
        {
          ok: false,
          error: payload.message || 'Unable to fetch events from Brevo API.',
          events: [],
        },
        { status: 502 }
      );
    }
    const ownedSet = new Set(ownedRoutes.map((r) => r.email));
    const rawEvents = Array.isArray(payload.events) ? payload.events : [];
    const events = rawEvents
      .map((evt) => ({
        event: sanitizeStr(evt.event || 'unknown', 40),
        email: sanitizeStr(evt.email || '', 254),
        subject: sanitizeStr(evt.subject || '(No Subject)', 240),
        messageId: sanitizeStr(evt.messageId || evt['message-id'] || '', 200),
        date: sanitizeStr(evt.date || '', 64),
        from: sanitizeStr(evt.from || '', 254),
        reason: sanitizeStr(evt.reason || '', 400),
        tag: sanitizeStr(evt.tag || '', 80),
      }))
      .filter((evt) => isAdmin || ownedSet.has(normalizeEmailAddress(evt.from)));
    return Response.json({ ok: true, events });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : 'Brevo events fetch failed.', events: [] },
      { status: 500 }
    );
  }
}

async function handleEnquiry(request: Request, env: Env): Promise<Response> {
  try {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const fullName = sanitizeStr(body.fullName, 100);
    const email = sanitizeStr(body.email, 254).toLowerCase();
    const phone = sanitizeStr(body.phone, 32);
    const domain = sanitizeStr(body.domain || 'mail.sunmedx.sbs', 120).toLowerCase();
    const requestedPrefix = sanitizeStr(body.requestedPrefix || 'clinic', 64).toLowerCase();
    const requestedTierRaw = sanitizeStr(body.requestedTier || 'pro', 16).toLowerCase();
    const requestedTier = ['starter', 'pro', 'team'].includes(requestedTierRaw)
      ? (requestedTierRaw as 'starter' | 'pro' | 'team')
      : 'pro';
    const notes = sanitizeStr(body.notes || '', 500);
    const experienceLevel = sanitizeStr(body.experienceLevel, 64);
    const qualification = sanitizeStr(body.qualification, 80);

    if (!fullName || !EMAIL_RE.test(email)) {
      return Response.json(
        { ok: false, error: 'Please enter a valid full name and email address.' },
        { status: 400 }
      );
    }
    if (domain === 'sunmedx.sbs') {
      return Response.json(
        { ok: false, error: 'Root domain sunmedx.sbs is reserved. Use mail.sunmedx.sbs or another custom domain.' },
        { status: 400 }
      );
    }

    const summaryText = [
      `New Sunmedx Domain Onboarding Enquiry`,
      `Applicant: ${fullName} <${email}>`,
      `Phone: ${phone || 'Not provided'}`,
      `Requested Mailbox: ${requestedPrefix}@${domain}`,
      `Requested Plan Tier: ${PLAN_LIMITS[requestedTier].label}`,
      notes ? `Notes: ${notes}` : '',
      experienceLevel ? `Scale: ${experienceLevel}` : '',
      qualification ? `Preferred Relay: ${qualification}` : '',
      ``,
      `Review and approve this request inside Admin Control -> Domain Enquiries.`,
    ]
      .filter(Boolean)
      .join('\n');

    // Deliver instant notification into Super Admin Inbox queue
    const adminInbox = getInboundStub(env);
    if (adminInbox) {
      await adminInbox.enqueueEmail({
        id: crypto.randomUUID(),
        fromEmail: email,
        fromName: `${fullName} (Domain Enquiry)`,
        toEmail: 'alerts@mail.sunmedx.sbs',
        subject: `Domain Enquiry: ${requestedPrefix}@${domain} (${PLAN_LIMITS[requestedTier].label})`,
        bodyText: summaryText,
        isSpam: false,
        receivedAt: new Date().toISOString(),
      });
    }

    // Optional Cloudflare Email alert to verified admin destination
    const adminAlertTarget = env.INBOUND_FORWARD_EMAIL?.trim() || '';
    if (env.EMAIL && adminAlertTarget && EMAIL_RE.test(adminAlertTarget)) {
      try {
        await env.EMAIL.send({
          to: adminAlertTarget,
          from: {
            email: env.CLOUDFLARE_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs',
            name: 'Sunmedx Enquiries',
          },
          subject: `New Domain Enquiry: ${requestedPrefix}@${domain}`,
          text: summaryText,
        });
      } catch (cfAlertErr) {
        console.warn('Non-fatal Cloudflare enquiry alert error:', cfAlertErr);
      }
    }

    const brevoKey = env.BREVO_API_KEY?.trim() || '';
    const resendKey = env.RESEND_API_KEY?.trim() || '';

    if (brevoKey) {
      const senderEmail = env.BREVO_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs';
      const upstream = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': brevoKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { name: 'Sunmedx Email Portal', email: senderEmail },
          to: [{ email }],
          subject: `Sunmedx Email Enquiry Received — ${domain}`,
          textContent: `Hello ${fullName},\n\nThank you for submitting your custom email enquiry for ${requestedPrefix}@${domain}. Our admin team will review your request shortly.\n\n${summaryText}\n\nRegards,\nSunmedx Workspace Team`,
        }),
      });
      if (upstream.ok) {
        return Response.json({
          ok: true,
          mode: 'live',
          detail: `Enquiry submitted for review. Confirmation sent to ${email}.`,
        });
      }
    }

    if (resendKey) {
      const senderEmail = env.RESEND_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs';
      const upstream = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: `Sunmedx Email Portal <${senderEmail}>`,
          to: [email],
          subject: `Sunmedx Email Enquiry Received — ${domain}`,
          text: `Hello ${fullName},\n\nThank you for submitting your custom email enquiry for ${requestedPrefix}@${domain}. Our admin team will review your request shortly.\n\n${summaryText}\n\nRegards,\nSunmedx Workspace Team`,
        }),
      });
      if (upstream.ok) {
        return Response.json({
          ok: true,
          mode: 'live',
          detail: `Enquiry submitted for review. Confirmation sent to ${email}.`,
        });
      }
    }

    return Response.json({
      ok: true,
      mode: env.EMAIL ? 'live' : 'sandbox',
      detail: `Enquiry logged for manual review (${requestedPrefix}@${domain}).`,
    });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : 'Unable to submit enquiry.' },
      { status: 500 }
    );
  }
}

function getRazorpayBasicAuth(env: Env): string | null {
  const keyId = env.RAZORPAY_KEY_ID?.trim() || '';
  const keySecret = env.RAZORPAY_KEY_SECRET?.trim() || '';
  if (!keyId || !keySecret) return null;
  return btoa(`${keyId}:${keySecret}`);
}

async function migratePrimaryInboundRoutes(env: Env): Promise<void> {
  const primary = getInboundStub(env);
  const registry = getRegistryStub(env);
  if (!primary || !registry) return;

  const primaryEvents = await primary.listEvents();
  if (!primaryEvents.length) return;

  const recipients = primaryEvents.map((ev) => normalizeEmailAddress(ev.toEmail)).filter(Boolean);
  if (!recipients.length) return;

  const routeMap = await registry.lookupRoutesBatch(recipients);
  const migratedIds: string[] = [];

  for (const ev of primaryEvents) {
    const toNorm = normalizeEmailAddress(ev.toEmail);
    const match = routeMap[toNorm];
    if (!match) continue;
    const targetStub = getMailboxStub(env, toNorm);
    if (!targetStub) continue;
    await targetStub.enqueueEmail(ev);
    migratedIds.push(ev.id);
  }

  if (migratedIds.length > 0) {
    await primary.ackEvents(migratedIds);
  }
}

async function resolveInboundPartitionsForCaller(
  env: Env,
  authCheck: { uid: string; email: string; emailVerified: boolean; rawToken: string }
): Promise<{ isAdmin: boolean; stubs: InboundInboxDO[] }> {
  const isAdmin = await checkCallerIsAdmin(env, authCheck);
  const routes = await fetchUserMailboxRoutes(env, authCheck);
  const registryStub = getRegistryStub(env);

  const stubs: InboundInboxDO[] = [];
  const seenKeys = new Set<string>();

  for (const r of routes) {
    if (registryStub) {
      await registryStub.setRoute(r.email, authCheck.uid, r.isCustomDomain);
    }
    const key = `mbox:${r.email}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      const stub = getMailboxStub(env, r.email);
      if (stub) stubs.push(stub);
    }
  }

  // Retroactively move any queued catch-all messages for registered routes into their private partitions
  await migratePrimaryInboundRoutes(env);

  // Verified Super Admins also drain the unclaimed catch-all / admin alert queue
  if (isAdmin && !seenKeys.has('catchall')) {
    seenKeys.add('catchall');
    const primary = getInboundStub(env);
    if (primary) stubs.push(primary);
  }

  return { isAdmin, stubs };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/firebase-config' && request.method === 'GET') {
      const apiKey = (env.VITE_FIREBASE_API_KEY || env.FIREBASE_API_KEY || '').trim();
      const projectId = (env.VITE_FIREBASE_PROJECT_ID || env.FIREBASE_PROJECT_ID || '').trim();
      const appId = (env.VITE_FIREBASE_APP_ID || env.FIREBASE_APP_ID || '').trim();
      const authDomain = (
        env.VITE_FIREBASE_AUTH_DOMAIN ||
        env.FIREBASE_AUTH_DOMAIN ||
        (projectId ? `${projectId}.firebaseapp.com` : '')
      ).trim();
      const storageBucket = (
        env.VITE_FIREBASE_STORAGE_BUCKET ||
        env.FIREBASE_STORAGE_BUCKET ||
        ''
      ).trim();
      const messagingSenderId = (
        env.VITE_FIREBASE_MESSAGING_SENDER_ID ||
        env.FIREBASE_MESSAGING_SENDER_ID ||
        ''
      ).trim();
      const firestoreDatabaseId = (
        env.VITE_FIREBASE_FIRESTORE_DATABASE_ID ||
        env.FIREBASE_FIRESTORE_DATABASE_ID ||
        ''
      ).trim();

      return Response.json({
        configured: Boolean(apiKey && projectId && appId),
        apiKey,
        authDomain,
        projectId,
        storageBucket,
        messagingSenderId,
        appId,
        firestoreDatabaseId,
      });
    }

    if (url.pathname === '/api/mail/status' && request.method === 'GET') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      const isAdmin = await checkCallerIsAdmin(env, authCheck);
      return Response.json({
        resendConfigured: Boolean(env.RESEND_API_KEY?.trim()),
        brevoConfigured: Boolean(env.BREVO_API_KEY?.trim()),
        cloudflareEmailConfigured: Boolean(env.EMAIL),
        inboundWebhookConfigured: isAdmin ? Boolean(env.INBOUND_DO || env.INBOUND_WEBHOOK_SECRET?.trim()) : false,
        brevoWebhookConfigured: isAdmin ? Boolean(env.BREVO_WEBHOOK_SECRET?.trim()) : false,
        razorpayConfigured: Boolean(env.RAZORPAY_KEY_ID?.trim() && env.RAZORPAY_KEY_SECRET?.trim()),
        stripeConfigured: Boolean(env.STRIPE_SECRET_KEY?.trim()),
        paypalConfigured: Boolean(env.PAYPAL_CLIENT_ID?.trim() && env.PAYPAL_CLIENT_SECRET?.trim()),
        geminiConfigured: Boolean(env.GEMINI_API_KEY?.trim()),
        appUrl: isAdmin ? env.APP_URL || '' : '',
      });
    }

    if (url.pathname === '/api/billing/status' && request.method === 'GET') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      const razorpayConfigured = Boolean(env.RAZORPAY_KEY_ID?.trim() && env.RAZORPAY_KEY_SECRET?.trim());
      const stripeConfigured = Boolean(env.STRIPE_SECRET_KEY?.trim());
      const paypalConfigured = Boolean(env.PAYPAL_CLIENT_ID?.trim() && env.PAYPAL_CLIENT_SECRET?.trim());
      const anyLive = razorpayConfigured || stripeConfigured || paypalConfigured;
      return Response.json({
        razorpayConfigured,
        proPlanConfigured: Boolean(env.RAZORPAY_PRO_PLAN_ID?.trim()),
        teamPlanConfigured: Boolean(env.RAZORPAY_TEAM_PLAN_ID?.trim()),
        stripeConfigured,
        stripeProConfigured: Boolean(env.STRIPE_PRO_PRICE_ID?.trim()),
        stripeTeamConfigured: Boolean(env.STRIPE_TEAM_PRICE_ID?.trim()),
        paypalConfigured,
        paypalProConfigured: Boolean(env.PAYPAL_PRO_PLAN_ID?.trim()),
        paypalTeamConfigured: Boolean(env.PAYPAL_TEAM_PLAN_ID?.trim()),
        paypalMode: (env.PAYPAL_MODE || 'sandbox').trim().toLowerCase() === 'live' ? 'live' : 'sandbox',
        mode: anyLive ? 'live' : 'sandbox',
      });
    }

    if (url.pathname === '/api/billing/me' && request.method === 'GET') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      if (!authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified authentication required.' }, { status: 403 });
      }
      const registry = getRegistryStub(env);
      const billing = registry ? await registry.getBilling(authCheck.uid) : null;
      return Response.json({ ok: true, billing });
    }

    if (url.pathname === '/api/billing/create-checkout' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      if (!authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified authentication required.' }, { status: 403 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const gatewayRaw = sanitizeStr(body.gateway || 'razorpay', 16).toLowerCase();
      const gateway = ['razorpay', 'stripe', 'paypal'].includes(gatewayRaw)
        ? (gatewayRaw as 'razorpay' | 'stripe' | 'paypal')
        : 'razorpay';
      const planTier = sanitizeStr(body.planTier, 16) as 'pro' | 'team';
      const currencyRaw = sanitizeStr(body.currency || (gateway === 'razorpay' ? 'INR' : 'USD'), 8).toUpperCase();
      const currency: 'INR' | 'USD' = currencyRaw === 'INR' ? 'INR' : 'USD';
      if (planTier !== 'pro' && planTier !== 'team') {
        return Response.json({ ok: false, error: 'Select Pro or Team plan to subscribe.' }, { status: 400 });
      }

      const catalog = await resolveWorkerCatalogPricing(env);
      const appUrl = (env.APP_URL || url.origin).replace(/\/+$/, '');
      const inrMajor = planTier === 'team' ? catalog.teamMonthlyInr : catalog.proMonthlyInr;
      const usdMajor = planTier === 'team' ? catalog.teamMonthlyUsd : catalog.proMonthlyUsd;

      if (gateway === 'razorpay') {
        const basicAuth = getRazorpayBasicAuth(env);
        if (!basicAuth) {
          return Response.json({
            ok: true,
            mode: 'sandbox',
            gateway: 'razorpay',
            detail: 'Razorpay credentials are not configured yet. Submit a Domain Enquiry or contact Super Admin.',
          });
        }
        const planId =
          planTier === 'team'
            ? env.RAZORPAY_TEAM_PLAN_ID?.trim() || catalog.razorpayTeamPlanId
            : env.RAZORPAY_PRO_PLAN_ID?.trim() || catalog.razorpayProPlanId;

        try {
          if (planId) {
            const rzpRes = await fetch('https://api.razorpay.com/v1/subscriptions', {
              method: 'POST',
              headers: { Authorization: `Basic ${basicAuth}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                plan_id: planId,
                total_count: 120,
                customer_notify: 1,
                notes: { uid: authCheck.uid, email: authCheck.email, planTier },
              }),
            });
            const payload = (await rzpRes.json().catch(() => ({}))) as {
              id?: string;
              short_url?: string;
              error?: { description?: string };
            };
            if (!rzpRes.ok || !payload.id) {
              return Response.json({ ok: false, error: payload.error?.description || 'Razorpay subscription failed.' }, { status: 502 });
            }
            return Response.json({
              ok: true,
              mode: 'live',
              gateway: 'razorpay',
              kind: 'subscription',
              subscriptionId: payload.id,
              shortUrl: payload.short_url || '',
              checkoutUrl: payload.short_url || '',
              keyId: env.RAZORPAY_KEY_ID?.trim() || '',
            });
          }

          const rzpRes = await fetch('https://api.razorpay.com/v1/payment_links', {
            method: 'POST',
            headers: { Authorization: `Basic ${basicAuth}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              amount: Math.round(inrMajor * 100),
              currency: 'INR',
              accept_partial: false,
              description: `Sunmedx Email — ${PLAN_LIMITS[planTier].label}`,
              customer: { email: authCheck.email || undefined },
              notify: { sms: false, email: true },
              callback_url: `${appUrl}/`,
              callback_method: 'get',
              notes: { uid: authCheck.uid, email: authCheck.email, planTier, source: 'workspace_upgrade' },
            }),
          });
          const payload = (await rzpRes.json().catch(() => ({}))) as {
            id?: string;
            short_url?: string;
            error?: { description?: string };
          };
          if (!rzpRes.ok || !payload.id) {
            return Response.json({ ok: false, error: payload.error?.description || 'Razorpay payment link failed.' }, { status: 502 });
          }
          return Response.json({
            ok: true,
            mode: 'live',
            gateway: 'razorpay',
            kind: 'payment_link',
            paymentLinkId: payload.id,
            shortUrl: payload.short_url || '',
            checkoutUrl: payload.short_url || '',
          });
        } catch (err) {
          return Response.json({ ok: false, error: err instanceof Error ? err.message : 'Razorpay API error.' }, { status: 502 });
        }
      }

      if (gateway === 'stripe') {
        const stripeKey = env.STRIPE_SECRET_KEY?.trim() || '';
        if (!stripeKey) {
          return Response.json({
            ok: true,
            mode: 'sandbox',
            gateway: 'stripe',
            detail: 'Stripe secret key is not configured yet. Ask your administrator to set STRIPE_SECRET_KEY.',
          });
        }
        const stripePriceId =
          planTier === 'team'
            ? env.STRIPE_TEAM_PRICE_ID?.trim() || catalog.stripeTeamPriceId
            : env.STRIPE_PRO_PRICE_ID?.trim() || catalog.stripeProPriceId;

        const params = new URLSearchParams();
        params.set('success_url', `${appUrl}/?gateway=stripe&planTier=${planTier}&currency=${currency}&stripe_session_id={CHECKOUT_SESSION_ID}`);
        params.set('cancel_url', `${appUrl}/?billing=cancelled`);
        params.set('client_reference_id', authCheck.uid);
        if (authCheck.email) params.set('customer_email', authCheck.email);
        params.set('metadata[uid]', authCheck.uid);
        params.set('metadata[planTier]', planTier);
        params.set('metadata[currency]', currency);

        if (stripePriceId) {
          params.set('mode', 'subscription');
          params.set('line_items[0][price]', stripePriceId);
          params.set('line_items[0][quantity]', '1');
          params.set('subscription_data[metadata][uid]', authCheck.uid);
          params.set('subscription_data[metadata][planTier]', planTier);
        } else {
          const unitAmount = currency === 'INR' ? Math.round(inrMajor * 100) : Math.round(usdMajor * 100);
          params.set('mode', 'payment');
          params.set('line_items[0][price_data][currency]', currency.toLowerCase());
          params.set('line_items[0][price_data][unit_amount]', String(unitAmount));
          params.set('line_items[0][price_data][product_data][name]', `Sunmedx Email — ${PLAN_LIMITS[planTier].label}`);
          params.set('line_items[0][quantity]', '1');
        }

        try {
          const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${stripeKey}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: params.toString(),
          });
          const payload = (await stripeRes.json().catch(() => ({}))) as {
            id?: string;
            url?: string;
            error?: { message?: string };
          };
          if (!stripeRes.ok || !payload.id || !payload.url) {
            return Response.json({ ok: false, error: payload.error?.message || 'Stripe checkout failed.' }, { status: 502 });
          }
          return Response.json({
            ok: true,
            mode: 'live',
            gateway: 'stripe',
            kind: 'checkout_session',
            sessionId: payload.id,
            shortUrl: payload.url,
            checkoutUrl: payload.url,
          });
        } catch (err) {
          return Response.json({ ok: false, error: err instanceof Error ? err.message : 'Stripe API error.' }, { status: 502 });
        }
      }

      const ppAuth = await getWorkerPayPalToken(env);
      if (!ppAuth.ok) {
        return Response.json({
          ok: true,
          mode: 'sandbox',
          gateway: 'paypal',
          detail: 'PayPal credentials are not configured yet. Ask your administrator to set PAYPAL_CLIENT_ID & PAYPAL_CLIENT_SECRET.',
        });
      }
      const ppPlanId =
        planTier === 'team'
          ? env.PAYPAL_TEAM_PLAN_ID?.trim() || catalog.paypalTeamPlanId
          : env.PAYPAL_PRO_PLAN_ID?.trim() || catalog.paypalProPlanId;

      try {
        if (ppPlanId) {
          const ppRes = await fetch(`${ppAuth.apiBase}/v1/billing/subscriptions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${ppAuth.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              plan_id: ppPlanId,
              custom_id: `${authCheck.uid}|${planTier}`,
              subscriber: authCheck.email ? { email_address: authCheck.email } : undefined,
              application_context: {
                brand_name: 'Sunmedx Email',
                user_action: 'SUBSCRIBE_NOW',
                return_url: `${appUrl}/?gateway=paypal&planTier=${planTier}&currency=USD`,
                cancel_url: `${appUrl}/?billing=cancelled`,
              },
            }),
          });
          const payload = (await ppRes.json().catch(() => ({}))) as {
            id?: string;
            links?: Array<{ rel?: string; href?: string }>;
            message?: string;
          };
          const approveLink = payload.links?.find((l) => l.rel === 'approve')?.href || '';
          if (!ppRes.ok || !payload.id || !approveLink) {
            return Response.json({ ok: false, error: payload.message || 'PayPal subscription failed.' }, { status: 502 });
          }
          return Response.json({ ok: true, mode: 'live', gateway: 'paypal', kind: 'subscription', subscriptionId: payload.id, shortUrl: approveLink });
        }

        const orderRes = await fetch(`${ppAuth.apiBase}/v2/checkout/orders`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ppAuth.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            intent: 'CAPTURE',
            purchase_units: [
              {
                custom_id: `${authCheck.uid}|${planTier}`,
                description: `Sunmedx Email — ${PLAN_LIMITS[planTier].label}`,
                amount: { currency_code: 'USD', value: usdMajor.toFixed(2) },
              },
            ],
            application_context: {
              brand_name: 'Sunmedx Email',
              user_action: 'PAY_NOW',
              return_url: `${appUrl}/?gateway=paypal&planTier=${planTier}&currency=USD`,
              cancel_url: `${appUrl}/?billing=cancelled`,
            },
          }),
        });
        const orderPayload = (await orderRes.json().catch(() => ({}))) as {
          id?: string;
          links?: Array<{ rel?: string; href?: string }>;
          message?: string;
        };
        const approveLink = orderPayload.links?.find((l) => l.rel === 'approve')?.href || '';
        if (!orderRes.ok || !orderPayload.id || !approveLink) {
          return Response.json({ ok: false, error: orderPayload.message || 'PayPal order failed.' }, { status: 502 });
        }
        return Response.json({ ok: true, mode: 'live', gateway: 'paypal', kind: 'order', orderId: orderPayload.id, shortUrl: approveLink });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : 'PayPal API error.' }, { status: 502 });
      }
    }

    if (url.pathname === '/api/billing/create-subscription' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      if (!authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified authentication required.' }, { status: 403 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const planTier = sanitizeStr(body.planTier, 16) as 'pro' | 'team';
      if (planTier !== 'pro' && planTier !== 'team') {
        return Response.json({ ok: false, error: 'Select Pro or Team plan to subscribe.' }, { status: 400 });
      }

      const basicAuth = getRazorpayBasicAuth(env);
      if (!basicAuth) {
        return Response.json({
          ok: true,
          mode: 'sandbox',
          detail: 'Live payment checkout is not enabled yet. Submit a Domain Enquiry or contact support for plan activation.',
        });
      }

      const catalog = await resolveWorkerCatalogPricing(env);
      const planId =
        planTier === 'team'
          ? env.RAZORPAY_TEAM_PLAN_ID?.trim() || catalog.razorpayTeamPlanId
          : env.RAZORPAY_PRO_PLAN_ID?.trim() || catalog.razorpayProPlanId;
      const appUrl = (env.APP_URL || url.origin).replace(/\/+$/, '');

      try {
        if (planId) {
          const rzpRes = await fetch('https://api.razorpay.com/v1/subscriptions', {
            method: 'POST',
            headers: {
              Authorization: `Basic ${basicAuth}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              plan_id: planId,
              total_count: 120,
              customer_notify: 1,
              notes: {
                uid: authCheck.uid,
                email: authCheck.email,
                planTier,
              },
            }),
          });
          const payload = (await rzpRes.json().catch(() => ({}))) as {
            id?: string;
            short_url?: string;
            error?: { description?: string };
          };
          if (!rzpRes.ok || !payload.id) {
            return Response.json(
              {
                ok: false,
                error: payload.error?.description || 'Razorpay subscription creation failed.',
              },
              { status: 502 }
            );
          }
          return Response.json({
            ok: true,
            mode: 'live',
            kind: 'subscription',
            subscriptionId: payload.id,
            shortUrl: payload.short_url || '',
            keyId: env.RAZORPAY_KEY_ID?.trim() || '',
          });
        }

        const inrMajor = planTier === 'team' ? catalog.teamMonthlyInr : catalog.proMonthlyInr;
        const rzpRes = await fetch('https://api.razorpay.com/v1/payment_links', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: Math.round(inrMajor * 100),
            currency: 'INR',
            accept_partial: false,
            description: `Sunmedx Email — ${PLAN_LIMITS[planTier].label}`,
            customer: {
              email: authCheck.email || undefined,
            },
            notify: { sms: false, email: true },
            callback_url: `${appUrl}/`,
            callback_method: 'get',
            notes: {
              uid: authCheck.uid,
              email: authCheck.email,
              planTier,
              source: 'workspace_upgrade',
            },
          }),
        });
        const payload = (await rzpRes.json().catch(() => ({}))) as {
          id?: string;
          short_url?: string;
          error?: { description?: string };
        };
        if (!rzpRes.ok || !payload.id) {
          return Response.json(
            { ok: false, error: payload.error?.description || 'Razorpay payment link failed.' },
            { status: 502 }
          );
        }
        return Response.json({
          ok: true,
          mode: 'live',
          kind: 'payment_link',
          paymentLinkId: payload.id,
          shortUrl: payload.short_url || '',
        });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : 'Razorpay API error.' },
          { status: 502 }
        );
      }
    }

    if (url.pathname === '/api/billing/create-payment-link' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      const isAdmin = await checkCallerIsAdmin(env, authCheck);
      if (!isAdmin) {
        return Response.json({ ok: false, error: 'Admin privileges required.' }, { status: 403 });
      }

      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const enquiryId = sanitizeStr(body.enquiryId, 128);
      const applicantName = sanitizeStr(body.applicantName, 100);
      const applicantEmail = sanitizeStr(body.applicantEmail, 254).toLowerCase();
      const requestedDomain = sanitizeStr(body.requestedDomain, 120).toLowerCase();
      const planTier = sanitizeStr(body.planTier, 16) as 'pro' | 'team';
      if (!enquiryId || !EMAIL_RE.test(applicantEmail) || (planTier !== 'pro' && planTier !== 'team')) {
        return Response.json(
          { ok: false, error: 'Valid enquiryId, applicantEmail, and paid planTier are required.' },
          { status: 400 }
        );
      }

      const basicAuth = getRazorpayBasicAuth(env);
      const appUrl = (env.APP_URL || url.origin).replace(/\/+$/, '');

      if (!basicAuth) {
        return Response.json({
          ok: true,
          mode: 'sandbox',
          paymentLinkId: `rzp_test_plink_${enquiryId.slice(0, 16)}`,
          shortUrl: `${appUrl}/?billing=sandbox_preview&enquiry=${encodeURIComponent(enquiryId)}`,
          detail:
            'Razorpay keys not configured yet; generated sandbox preview link for enquiry workflow testing.',
        });
      }

      const catalog = await resolveWorkerCatalogPricing(env);
      const inrMajor = planTier === 'team' ? catalog.teamMonthlyInr : catalog.proMonthlyInr;

      try {
        const rzpRes = await fetch('https://api.razorpay.com/v1/payment_links', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: Math.round(inrMajor * 100),
            currency: 'INR',
            accept_partial: false,
            description: `Sunmedx Custom Domain (${requestedDomain}) — ${PLAN_LIMITS[planTier].label}`,
            customer: {
              name: applicantName || undefined,
              email: applicantEmail,
            },
            notify: { sms: false, email: true },
            callback_url: `${appUrl}/`,
            callback_method: 'get',
            notes: {
              enquiryId,
              applicantEmail,
              requestedDomain,
              planTier,
              source: 'domain_enquiry',
            },
          }),
        });
        const payload = (await rzpRes.json().catch(() => ({}))) as {
          id?: string;
          short_url?: string;
          error?: { description?: string };
        };
        if (!rzpRes.ok || !payload.id) {
          return Response.json(
            { ok: false, error: payload.error?.description || 'Failed to create Razorpay payment link.' },
            { status: 502 }
          );
        }
        return Response.json({
          ok: true,
          mode: 'live',
          paymentLinkId: payload.id,
          shortUrl: payload.short_url || '',
        });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : 'Razorpay link request failed.' },
          { status: 502 }
        );
      }
    }

    if (url.pathname === '/api/billing/confirm' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      if (!authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified authentication required.' }, { status: 403 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const gateway = sanitizeStr(body.gateway || 'razorpay', 16).toLowerCase();
      const requestedTier = sanitizeStr(body.planTier, 16) as 'pro' | 'team';
      if (requestedTier !== 'pro' && requestedTier !== 'team') {
        return Response.json({ ok: false, error: 'Invalid planTier.' }, { status: 400 });
      }

      const registry = getRegistryStub(env);

      if (gateway === 'stripe') {
        const stripeKey = env.STRIPE_SECRET_KEY?.trim() || '';
        const sessionId = sanitizeStr(body.sessionId || body.stripe_session_id, 160);
        if (!stripeKey || !sessionId) {
          return Response.json({ ok: false, error: 'Missing Stripe session ID or server key.' }, { status: 400 });
        }
        try {
          const sRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
            headers: { Authorization: `Bearer ${stripeKey}` },
          });
          const session = (await sRes.json().catch(() => ({}))) as {
            id?: string;
            status?: string;
            payment_status?: string;
            client_reference_id?: string;
            customer?: string;
            subscription?: string;
            currency?: string;
            metadata?: Record<string, string>;
            error?: { message?: string };
          };
          if (!sRes.ok || !session.id) {
            return Response.json({ ok: false, error: session.error?.message || 'Unable to verify Stripe session.' }, { status: 502 });
          }
          const ownerRef = session.metadata?.uid || session.client_reference_id || '';
          if (ownerRef && ownerRef !== authCheck.uid) {
            return Response.json({ ok: false, error: 'Stripe session does not belong to current user.' }, { status: 403 });
          }
          if (session.payment_status !== 'paid' && session.status !== 'complete') {
            return Response.json({ ok: false, error: 'Stripe payment has not settled yet.' }, { status: 402 });
          }
          const verifiedTier = session.metadata?.planTier === 'team' ? 'team' : session.metadata?.planTier === 'pro' ? 'pro' : requestedTier;
          const limits = PLAN_LIMITS[verifiedTier];
          const currency = (session.currency || session.metadata?.currency || 'USD').toUpperCase() === 'INR' ? 'INR' : 'USD';
          const record: BillingRecord = {
            uid: authCheck.uid,
            planTier: verifiedTier,
            billingStatus: 'active',
            razorpayCustomerId: '',
            razorpaySubscriptionId: '',
            razorpayPaymentId: '',
            gatewayProvider: 'stripe',
            billingCurrency: currency,
            stripeCustomerId: sanitizeStr(session.customer || '', 120),
            stripeSubscriptionId: sanitizeStr(session.subscription || session.id, 120),
            maxMailboxes: limits.maxMailboxes,
            maxCustomDomains: limits.maxCustomDomains,
            maxDriveBytes: limits.maxDriveBytes,
            updatedAt: new Date().toISOString(),
          };
          if (registry) await registry.upsertBilling(record);
          return Response.json({ ok: true, billing: record });
        } catch (err) {
          return Response.json({ ok: false, error: err instanceof Error ? err.message : 'Stripe verification failed.' }, { status: 502 });
        }
      }

      if (gateway === 'paypal') {
        const ppAuth = await getWorkerPayPalToken(env);
        if (!ppAuth.ok) {
          return Response.json({ ok: false, error: ppAuth.error }, { status: 503 });
        }
        const subscriptionId = sanitizeStr(body.paypal_subscription_id || body.subscriptionId || body.subscription_id, 160);
        const orderId = sanitizeStr(body.paypal_order_id || body.orderId || body.token, 160);
        if (!subscriptionId && !orderId) {
          return Response.json({ ok: false, error: 'Missing PayPal order or subscription ID.' }, { status: 400 });
        }
        try {
          let verifiedTier: 'pro' | 'team' = requestedTier;
          if (subscriptionId) {
            const subRes = await fetch(`${ppAuth.apiBase}/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`, {
              headers: { Authorization: `Bearer ${ppAuth.token}` },
            });
            const sub = (await subRes.json().catch(() => ({}))) as { status?: string; custom_id?: string; message?: string };
            if (!subRes.ok || !['ACTIVE', 'APPROVED'].includes((sub.status || '').toUpperCase())) {
              return Response.json({ ok: false, error: sub.message || 'PayPal subscription is not active.' }, { status: 402 });
            }
            const [ownerRef, metaTier] = (sub.custom_id || '').split('|');
            if (ownerRef && ownerRef !== authCheck.uid) {
              return Response.json({ ok: false, error: 'PayPal subscription belongs to another account.' }, { status: 403 });
            }
            if (metaTier === 'team' || metaTier === 'pro') verifiedTier = metaTier;
          } else if (orderId) {
            const capRes = await fetch(`${ppAuth.apiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${ppAuth.token}`, 'Content-Type': 'application/json' },
            });
            let orderData = (await capRes.json().catch(() => ({}))) as {
              status?: string;
              purchase_units?: Array<{ custom_id?: string }>;
              message?: string;
            };
            if (!capRes.ok) {
              const getRes = await fetch(`${ppAuth.apiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
                headers: { Authorization: `Bearer ${ppAuth.token}` },
              });
              orderData = (await getRes.json().catch(() => ({}))) as typeof orderData;
            }
            if ((orderData.status || '').toUpperCase() !== 'COMPLETED') {
              return Response.json({ ok: false, error: orderData.message || 'PayPal order is not completed.' }, { status: 402 });
            }
            const [ownerRef, metaTier] = (orderData.purchase_units?.[0]?.custom_id || '').split('|');
            if (ownerRef && ownerRef !== authCheck.uid) {
              return Response.json({ ok: false, error: 'PayPal order belongs to another account.' }, { status: 403 });
            }
            if (metaTier === 'team' || metaTier === 'pro') verifiedTier = metaTier;
          }
          const limits = PLAN_LIMITS[verifiedTier];
          const record: BillingRecord = {
            uid: authCheck.uid,
            planTier: verifiedTier,
            billingStatus: 'active',
            razorpayCustomerId: '',
            razorpaySubscriptionId: '',
            razorpayPaymentId: '',
            gatewayProvider: 'paypal',
            billingCurrency: 'USD',
            paypalSubscriptionId: subscriptionId,
            paypalOrderId: orderId,
            maxMailboxes: limits.maxMailboxes,
            maxCustomDomains: limits.maxCustomDomains,
            maxDriveBytes: limits.maxDriveBytes,
            updatedAt: new Date().toISOString(),
          };
          if (registry) await registry.upsertBilling(record);
          return Response.json({ ok: true, billing: record });
        } catch (err) {
          return Response.json({ ok: false, error: err instanceof Error ? err.message : 'PayPal verification failed.' }, { status: 502 });
        }
      }

      const keySecret = env.RAZORPAY_KEY_SECRET?.trim() || '';
      const razorpayPaymentId = sanitizeStr(body.razorpay_payment_id, 120);
      const razorpaySubscriptionId = sanitizeStr(body.razorpay_subscription_id, 120);
      const paymentLinkId = sanitizeStr(body.razorpay_payment_link_id, 120);
      const paymentLinkRefId = sanitizeStr(body.razorpay_payment_link_reference_id, 120);
      const paymentLinkStatus = sanitizeStr(body.razorpay_payment_link_status, 40);
      const razorpaySignature = sanitizeStr(body.razorpay_signature, 200);

      if (!keySecret || !razorpayPaymentId || !razorpaySignature) {
        return Response.json(
          { ok: false, error: 'Missing Razorpay verification fields or server secret.' },
          { status: 400 }
        );
      }

      const payloadToSign = paymentLinkId
        ? `${paymentLinkId}|${paymentLinkRefId}|${paymentLinkStatus}|${razorpayPaymentId}`
        : `${razorpayPaymentId}|${razorpaySubscriptionId}`;
      const expectedSig = await computeHmacSha256Hex(payloadToSign, keySecret);
      if (!timingSafeEqualStr(expectedSig.toLowerCase(), razorpaySignature.toLowerCase())) {
        return Response.json({ ok: false, error: 'Invalid Razorpay signature.' }, { status: 403 });
      }

      const limits = PLAN_LIMITS[requestedTier];
      const record: BillingRecord = {
        uid: authCheck.uid,
        planTier: requestedTier,
        billingStatus: 'active',
        razorpayCustomerId: '',
        razorpaySubscriptionId: razorpaySubscriptionId || paymentLinkId,
        razorpayPaymentId,
        gatewayProvider: 'razorpay',
        billingCurrency: 'INR',
        maxMailboxes: limits.maxMailboxes,
        maxCustomDomains: limits.maxCustomDomains,
        maxDriveBytes: limits.maxDriveBytes,
        updatedAt: new Date().toISOString(),
      };
      if (registry) {
        await registry.upsertBilling(record);
      }
      return Response.json({ ok: true, billing: record });
    }

    if (url.pathname === '/api/bookings/create-checkout' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const slug = sanitizeStr(body.slug, 64).toLowerCase();
      const gatewayRaw = sanitizeStr(body.gateway || 'razorpay', 16).toLowerCase();
      const gateway = ['razorpay', 'stripe', 'paypal'].includes(gatewayRaw)
        ? (gatewayRaw as 'razorpay' | 'stripe' | 'paypal')
        : 'razorpay';
      const guestName = sanitizeStr(body.guestName, 100);
      const guestEmail = normalizeEmailAddress(sanitizeStr(body.guestEmail, 254));
      if (!slug || !guestName || !EMAIL_RE.test(guestEmail)) {
        return Response.json({ ok: false, error: 'Valid booking slug, guest name, and email are required.' }, { status: 400 });
      }

      const profileFields = await fetchWorkerPublicDoc(env, 'bookingProfiles', slug);
      const depositEnabled = Boolean(profileFields?.depositEnabled?.booleanValue);
      const isActive = profileFields ? Boolean(profileFields.isActive?.booleanValue) : true;
      const rawAmount =
        typeof profileFields?.depositAmount?.doubleValue === 'number'
          ? profileFields.depositAmount.doubleValue
          : typeof profileFields?.depositAmount?.integerValue === 'string'
          ? Number(profileFields.depositAmount.integerValue)
          : 0;
      const depositAmount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : 0;
      const depositCurrency: 'INR' | 'USD' = profileFields?.depositCurrency?.stringValue === 'USD' ? 'USD' : 'INR';
      const clinicTitle = profileFields?.portalBrandName?.stringValue || profileFields?.title?.stringValue || 'Clinic Consultation';

      if (!isActive || !depositEnabled || depositAmount <= 0) {
        return Response.json({ ok: false, error: 'Paid deposit is not enabled on this booking link.' }, { status: 400 });
      }

      const appUrl = (env.APP_URL || url.origin).replace(/\/+$/, '');

      if (gateway === 'razorpay') {
        const basicAuth = getRazorpayBasicAuth(env);
        if (!basicAuth) {
          return Response.json({
            ok: true,
            mode: 'sandbox',
            gateway: 'razorpay',
            amount: depositAmount,
            currency: depositCurrency,
            paymentReference: `sandbox_rzp_${crypto.randomUUID().slice(0, 12)}`,
            detail: 'Razorpay keys not configured yet; confirmed via Sandbox deposit preview.',
          });
        }
        const rzpRes = await fetch('https://api.razorpay.com/v1/payment_links', {
          method: 'POST',
          headers: { Authorization: `Basic ${basicAuth}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            amount: Math.round(depositAmount * 100),
            currency: depositCurrency,
            accept_partial: false,
            description: `${clinicTitle} — Appointment Deposit`,
            customer: { name: guestName, email: guestEmail },
            callback_url: `${appUrl}/book/${encodeURIComponent(slug)}?deposit_gateway=razorpay`,
            callback_method: 'get',
            notes: { slug, guestEmail, source: 'booking_deposit' },
          }),
        });
        const payload = (await rzpRes.json().catch(() => ({}))) as { id?: string; short_url?: string; error?: { description?: string } };
        if (!rzpRes.ok || !payload.id) {
          return Response.json({ ok: false, error: payload.error?.description || 'Razorpay booking deposit failed.' }, { status: 502 });
        }
        return Response.json({
          ok: true,
          mode: 'live',
          gateway: 'razorpay',
          amount: depositAmount,
          currency: depositCurrency,
          paymentLinkId: payload.id,
          shortUrl: payload.short_url || '',
          checkoutUrl: payload.short_url || '',
        });
      }

      if (gateway === 'stripe') {
        const stripeKey = env.STRIPE_SECRET_KEY?.trim() || '';
        if (!stripeKey) {
          return Response.json({
            ok: true,
            mode: 'sandbox',
            gateway: 'stripe',
            amount: depositAmount,
            currency: depositCurrency,
            paymentReference: `sandbox_str_${crypto.randomUUID().slice(0, 12)}`,
            detail: 'Stripe key not configured yet; confirmed via Sandbox deposit preview.',
          });
        }
        const params = new URLSearchParams();
        params.set('mode', 'payment');
        params.set('success_url', `${appUrl}/book/${encodeURIComponent(slug)}?deposit_gateway=stripe&stripe_session_id={CHECKOUT_SESSION_ID}`);
        params.set('cancel_url', `${appUrl}/book/${encodeURIComponent(slug)}`);
        params.set('customer_email', guestEmail);
        params.set('metadata[slug]', slug);
        params.set('line_items[0][price_data][currency]', depositCurrency.toLowerCase());
        params.set('line_items[0][price_data][unit_amount]', String(Math.round(depositAmount * 100)));
        params.set('line_items[0][price_data][product_data][name]', `${clinicTitle} — Appointment Deposit`);
        params.set('line_items[0][quantity]', '1');
        const sRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${stripeKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
        });
        const payload = (await sRes.json().catch(() => ({}))) as { id?: string; url?: string; error?: { message?: string } };
        if (!sRes.ok || !payload.id || !payload.url) {
          return Response.json({ ok: false, error: payload.error?.message || 'Stripe deposit checkout failed.' }, { status: 502 });
        }
        return Response.json({
          ok: true,
          mode: 'live',
          gateway: 'stripe',
          amount: depositAmount,
          currency: depositCurrency,
          sessionId: payload.id,
          shortUrl: payload.url,
          checkoutUrl: payload.url,
        });
      }

      const ppAuth = await getWorkerPayPalToken(env);
      if (!ppAuth.ok) {
        return Response.json({
          ok: true,
          mode: 'sandbox',
          gateway: 'paypal',
          amount: depositAmount,
          currency: depositCurrency,
          paymentReference: `sandbox_pp_${crypto.randomUUID().slice(0, 12)}`,
          detail: 'PayPal credentials not configured yet; confirmed via Sandbox deposit preview.',
        });
      }
      const orderCurrency = depositCurrency === 'INR' ? 'USD' : depositCurrency;
      const orderAmount = depositCurrency === 'INR' ? Math.max(1, Math.round(depositAmount / 80)) : depositAmount;
      const ppRes = await fetch(`${ppAuth.apiBase}/v2/checkout/orders`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ppAuth.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          intent: 'CAPTURE',
          purchase_units: [
            {
              custom_id: `booking:${slug}`,
              description: `${clinicTitle} — Appointment Deposit`,
              amount: { currency_code: orderCurrency, value: orderAmount.toFixed(2) },
            },
          ],
          application_context: {
            user_action: 'PAY_NOW',
            return_url: `${appUrl}/book/${encodeURIComponent(slug)}?deposit_gateway=paypal`,
            cancel_url: `${appUrl}/book/${encodeURIComponent(slug)}`,
          },
        }),
      });
      const orderPayload = (await ppRes.json().catch(() => ({}))) as {
        id?: string;
        links?: Array<{ rel?: string; href?: string }>;
        message?: string;
      };
      const approveLink = orderPayload.links?.find((l) => l.rel === 'approve')?.href || '';
      if (!ppRes.ok || !orderPayload.id || !approveLink) {
        return Response.json({ ok: false, error: orderPayload.message || 'PayPal deposit order failed.' }, { status: 502 });
      }
      return Response.json({
        ok: true,
        mode: 'live',
        gateway: 'paypal',
        amount: orderAmount,
        currency: orderCurrency,
        orderId: orderPayload.id,
        shortUrl: approveLink,
        checkoutUrl: approveLink,
      });
    }

    if (url.pathname === '/api/bookings/confirm-payment' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const slug = sanitizeStr(body.slug, 64).toLowerCase();
      const gateway = sanitizeStr(body.gateway, 16).toLowerCase();
      if (!slug) {
        return Response.json({ ok: false, error: 'Booking slug is required.' }, { status: 400 });
      }

      if (gateway === 'stripe') {
        const stripeKey = env.STRIPE_SECRET_KEY?.trim() || '';
        const sessionId = sanitizeStr(body.sessionId || body.stripe_session_id, 160);
        if (!stripeKey || !sessionId) {
          return Response.json({ ok: false, error: 'Missing Stripe session ID.' }, { status: 400 });
        }
        const sRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
          headers: { Authorization: `Bearer ${stripeKey}` },
        });
        const session = (await sRes.json().catch(() => ({}))) as {
          id?: string;
          payment_status?: string;
          status?: string;
          amount_total?: number;
          currency?: string;
        };
        if (!sRes.ok || (session.payment_status !== 'paid' && session.status !== 'complete')) {
          return Response.json({ ok: false, error: 'Stripe deposit is not paid yet.' }, { status: 402 });
        }
        const depositAmt = (session.amount_total || 0) / 100;
        const depositCur = (session.currency || 'USD').toUpperCase() === 'INR' ? 'INR' : 'USD';
        return Response.json({
          ok: true,
          verified: true,
          gateway: 'stripe',
          paymentGateway: 'stripe',
          amount: depositAmt,
          paymentAmount: depositAmt,
          currency: depositCur,
          paymentCurrency: depositCur,
          paymentReference: session.id || sessionId,
        });
      }

      if (gateway === 'paypal') {
        const ppAuth = await getWorkerPayPalToken(env);
        const orderId = sanitizeStr(body.paypal_order_id || body.orderId || body.token, 160);
        if (!ppAuth.ok || !orderId) {
          return Response.json({ ok: false, error: 'Missing PayPal order ID or credentials.' }, { status: 400 });
        }
        const capRes = await fetch(`${ppAuth.apiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ppAuth.token}`, 'Content-Type': 'application/json' },
        });
        let orderData = (await capRes.json().catch(() => ({}))) as { id?: string; status?: string };
        if (!capRes.ok) {
          const getRes = await fetch(`${ppAuth.apiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
            headers: { Authorization: `Bearer ${ppAuth.token}` },
          });
          orderData = (await getRes.json().catch(() => ({}))) as typeof orderData;
        }
        if ((orderData.status || '').toUpperCase() !== 'COMPLETED') {
          return Response.json({ ok: false, error: 'PayPal deposit order is not completed.' }, { status: 402 });
        }
        return Response.json({ ok: true, verified: true, gateway: 'paypal', paymentGateway: 'paypal', paymentReference: orderData.id || orderId });
      }

      const keySecret = env.RAZORPAY_KEY_SECRET?.trim() || '';
      const paymentId = sanitizeStr(body.razorpay_payment_id, 120);
      const linkId = sanitizeStr(body.razorpay_payment_link_id, 120);
      const refId = sanitizeStr(body.razorpay_payment_link_reference_id, 120);
      const status = sanitizeStr(body.razorpay_payment_link_status, 40);
      const sig = sanitizeStr(body.razorpay_signature, 200);
      if (!keySecret || !paymentId || !linkId || !sig) {
        return Response.json({ ok: false, error: 'Missing Razorpay deposit verification parameters.' }, { status: 400 });
      }
      const expectedSig = await computeHmacSha256Hex(`${linkId}|${refId}|${status}|${paymentId}`, keySecret);
      if (!timingSafeEqualStr(expectedSig.toLowerCase(), sig.toLowerCase())) {
        return Response.json({ ok: false, error: 'Invalid Razorpay deposit signature.' }, { status: 403 });
      }
      return Response.json({ ok: true, verified: true, gateway: 'razorpay', paymentGateway: 'razorpay', paymentReference: paymentId });
    }

    if (url.pathname === '/api/admin/enquiries/register-claim' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      const isAdmin = await checkCallerIsAdmin(env, authCheck);
      if (!isAdmin) {
        return Response.json({ ok: false, error: 'Admin privileges required.' }, { status: 403 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const applicantEmail = normalizeEmailAddress(sanitizeStr(body.applicantEmail, 254));
      const enquiryId = sanitizeStr(body.enquiryId, 128);
      const planTier = sanitizeStr(body.planTier, 16) as 'starter' | 'pro' | 'team';
      const assignedEmail = normalizeEmailAddress(sanitizeStr(body.assignedEmail, 254));
      const isCustomDomain = Boolean(body.isCustomDomain);
      const targetUid = sanitizeStr(body.targetUid, 128);

      if (!EMAIL_RE.test(applicantEmail) || !EMAIL_RE.test(assignedEmail) || !PLAN_LIMITS[planTier]) {
        return Response.json({ ok: false, error: 'Invalid claim payload.' }, { status: 400 });
      }

      const registry = getRegistryStub(env);
      if (registry) {
        if (targetUid) {
          await registry.setRoute(assignedEmail, targetUid, isCustomDomain);
          const limits = PLAN_LIMITS[planTier];
          await registry.upsertBilling({
            uid: targetUid,
            planTier,
            billingStatus: planTier === 'starter' ? 'free' : 'active',
            razorpayCustomerId: '',
            razorpaySubscriptionId: '',
            razorpayPaymentId: '',
            maxMailboxes: limits.maxMailboxes,
            maxCustomDomains: limits.maxCustomDomains,
            maxDriveBytes: limits.maxDriveBytes,
            updatedAt: new Date().toISOString(),
          });
        } else {
          await registry.setApprovedClaim({
            applicantEmail,
            enquiryId,
            planTier,
            assignedEmail,
            isCustomDomain,
            updatedAt: new Date().toISOString(),
          });
        }
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === '/api/billing/claim-approved' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok || !authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified authentication required.' }, { status: 401 });
      }
      const registry = getRegistryStub(env);
      if (!registry) {
        return Response.json({ ok: true, claimed: null });
      }
      const claim = await registry.consumeApprovedClaim(authCheck.email);
      if (!claim) {
        return Response.json({ ok: true, claimed: null });
      }
      const limits = PLAN_LIMITS[claim.planTier];
      const billing: BillingRecord = {
        uid: authCheck.uid,
        planTier: claim.planTier,
        billingStatus: claim.planTier === 'starter' ? 'free' : 'active',
        razorpayCustomerId: '',
        razorpaySubscriptionId: '',
        razorpayPaymentId: '',
        maxMailboxes: limits.maxMailboxes,
        maxCustomDomains: limits.maxCustomDomains,
        maxDriveBytes: limits.maxDriveBytes,
        updatedAt: new Date().toISOString(),
      };
      await registry.upsertBilling(billing);
      await registry.setRoute(claim.assignedEmail, authCheck.uid, claim.isCustomDomain);
      return Response.json({ ok: true, claimed: claim, billing });
    }

    if (url.pathname === '/api/webhooks/razorpay' && request.method === 'POST') {
      const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET?.trim() || '';
      const signature = request.headers.get('X-Razorpay-Signature')?.trim() || '';
      if (!webhookSecret || !signature) {
        return Response.json({ ok: false, error: 'Missing webhook secret or signature.' }, { status: 400 });
      }

      const rawBody = await request.text();
      const expected = await computeHmacSha256Hex(rawBody, webhookSecret);
      if (!timingSafeEqualStr(expected.toLowerCase(), signature.toLowerCase())) {
        return Response.json({ ok: false, error: 'Invalid Razorpay signature.' }, { status: 400 });
      }

      const evt = JSON.parse(rawBody) as {
        event?: string;
        payload?: {
          subscription?: { entity?: { id?: string; customer_id?: string; notes?: Record<string, string> } };
          payment?: { entity?: { id?: string; notes?: Record<string, string> } };
          payment_link?: { entity?: { id?: string; notes?: Record<string, string> } };
        };
      };

      const registry = getRegistryStub(env);
      const eventName = evt.event || '';
      const subEntity = evt.payload?.subscription?.entity;
      const payEntity = evt.payload?.payment?.entity;
      const plinkEntity = evt.payload?.payment_link?.entity;
      const notes = subEntity?.notes || plinkEntity?.notes || payEntity?.notes || {};

      if (registry) {
        const targetUid = sanitizeStr(notes.uid, 128);
        const tierRaw = sanitizeStr(notes.planTier, 16);
        const planTier = tierRaw === 'team' ? 'team' : 'pro';
        const limits = PLAN_LIMITS[planTier];

        if (targetUid && (eventName === 'subscription.activated' || eventName === 'subscription.charged' || eventName === 'payment_link.paid')) {
          await registry.upsertBilling({
            uid: targetUid,
            planTier,
            billingStatus: 'active',
            razorpayCustomerId: sanitizeStr(subEntity?.customer_id || '', 120),
            razorpaySubscriptionId: sanitizeStr(subEntity?.id || plinkEntity?.id || '', 120),
            razorpayPaymentId: sanitizeStr(payEntity?.id || '', 120),
            gatewayProvider: 'razorpay',
            billingCurrency: 'INR',
            maxMailboxes: limits.maxMailboxes,
            maxCustomDomains: limits.maxCustomDomains,
            maxDriveBytes: limits.maxDriveBytes,
            updatedAt: new Date().toISOString(),
          });
        } else if (targetUid && (eventName === 'subscription.cancelled' || eventName === 'subscription.halted')) {
          const starter = PLAN_LIMITS.starter;
          await registry.upsertBilling({
            uid: targetUid,
            planTier: 'starter',
            billingStatus: eventName === 'subscription.halted' ? 'past_due' : 'cancelled',
            razorpayCustomerId: sanitizeStr(subEntity?.customer_id || '', 120),
            razorpaySubscriptionId: sanitizeStr(subEntity?.id || '', 120),
            razorpayPaymentId: sanitizeStr(payEntity?.id || '', 120),
            gatewayProvider: 'razorpay',
            billingCurrency: 'INR',
            maxMailboxes: starter.maxMailboxes,
            maxCustomDomains: starter.maxCustomDomains,
            maxDriveBytes: starter.maxDriveBytes,
            updatedAt: new Date().toISOString(),
          });
        }

        const enquiryId = sanitizeStr(notes.enquiryId, 128);
        if (enquiryId && eventName === 'payment_link.paid') {
          await registry.recordEnquiryPayment({
            enquiryId,
            paymentLinkId: sanitizeStr(plinkEntity?.id || '', 120),
            paymentId: sanitizeStr(payEntity?.id || '', 120),
            planTier,
            paidAt: new Date().toISOString(),
          });
        }
      }

      return Response.json({ status: 'ok' });
    }

    if (url.pathname === '/api/webhooks/stripe' && request.method === 'POST') {
      const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() || '';
      const sigHeader = request.headers.get('Stripe-Signature')?.trim() || '';
      if (!webhookSecret || !sigHeader) {
        return Response.json({ ok: false, error: 'Missing Stripe webhook secret or signature.' }, { status: 400 });
      }
      const parts = Object.fromEntries(
        sigHeader.split(',').map((kv) => {
          const [k, v] = kv.split('=');
          return [k?.trim() || '', v?.trim() || ''];
        })
      );
      const timestamp = parts.t || '';
      const v1 = parts.v1 || '';
      const tsNum = Number(timestamp);
      if (!timestamp || !v1 || !Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > 300) {
        return Response.json({ ok: false, error: 'Invalid or expired Stripe signature timestamp.' }, { status: 400 });
      }
      const rawBody = await request.text();
      const expectedSig = await computeHmacSha256Hex(`${timestamp}.${rawBody}`, webhookSecret);
      if (!timingSafeEqualStr(expectedSig.toLowerCase(), v1.toLowerCase())) {
        return Response.json({ ok: false, error: 'Invalid Stripe signature.' }, { status: 400 });
      }
      const evt = JSON.parse(rawBody || '{}') as {
        type?: string;
        data?: {
          object?: {
            id?: string;
            customer?: string;
            subscription?: string;
            client_reference_id?: string;
            currency?: string;
            metadata?: Record<string, string>;
          };
        };
      };
      const obj = evt.data?.object;
      const targetUid = sanitizeStr(obj?.metadata?.uid || obj?.client_reference_id || '', 128);
      const tierRaw = sanitizeStr(obj?.metadata?.planTier || 'pro', 16);
      const planTier = tierRaw === 'team' ? 'team' : 'pro';
      const currency = (obj?.currency || obj?.metadata?.currency || 'USD').toUpperCase() === 'INR' ? 'INR' : 'USD';
      const registry = getRegistryStub(env);

      if (registry && targetUid && (evt.type === 'checkout.session.completed' || evt.type === 'invoice.paid')) {
        const limits = PLAN_LIMITS[planTier];
        await registry.upsertBilling({
          uid: targetUid,
          planTier,
          billingStatus: 'active',
          razorpayCustomerId: '',
          razorpaySubscriptionId: '',
          razorpayPaymentId: '',
          gatewayProvider: 'stripe',
          billingCurrency: currency,
          stripeCustomerId: sanitizeStr(obj?.customer || '', 120),
          stripeSubscriptionId: sanitizeStr(obj?.subscription || obj?.id || '', 120),
          maxMailboxes: limits.maxMailboxes,
          maxCustomDomains: limits.maxCustomDomains,
          maxDriveBytes: limits.maxDriveBytes,
          updatedAt: new Date().toISOString(),
        });
      } else if (registry && targetUid && (evt.type === 'customer.subscription.deleted' || evt.type === 'invoice.payment_failed')) {
        const starter = PLAN_LIMITS.starter;
        await registry.upsertBilling({
          uid: targetUid,
          planTier: 'starter',
          billingStatus: evt.type === 'invoice.payment_failed' ? 'past_due' : 'cancelled',
          razorpayCustomerId: '',
          razorpaySubscriptionId: '',
          razorpayPaymentId: '',
          gatewayProvider: 'stripe',
          billingCurrency: currency,
          stripeCustomerId: sanitizeStr(obj?.customer || '', 120),
          stripeSubscriptionId: sanitizeStr(obj?.subscription || obj?.id || '', 120),
          maxMailboxes: starter.maxMailboxes,
          maxCustomDomains: starter.maxCustomDomains,
          maxDriveBytes: starter.maxDriveBytes,
          updatedAt: new Date().toISOString(),
        });
      }
      return Response.json({ received: true });
    }

    if (url.pathname === '/api/webhooks/paypal' && request.method === 'POST') {
      const webhookId = env.PAYPAL_WEBHOOK_ID?.trim() || '';
      if (!webhookId) {
        return Response.json({ ok: false, error: 'PayPal webhook ID is not configured.' }, { status: 503 });
      }
      const ppAuth = await getWorkerPayPalToken(env);
      if (!ppAuth.ok) {
        return Response.json({ ok: false, error: ppAuth.error }, { status: 503 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const verifyRes = await fetch(`${ppAuth.apiBase}/v1/notifications/verify-webhook-signature`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ppAuth.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transmission_id: request.headers.get('paypal-transmission-id') || '',
          transmission_time: request.headers.get('paypal-transmission-time') || '',
          cert_url: request.headers.get('paypal-cert-url') || '',
          auth_algo: request.headers.get('paypal-auth-algo') || '',
          transmission_sig: request.headers.get('paypal-transmission-sig') || '',
          webhook_id: webhookId,
          webhook_event: body,
        }),
      });
      const verifyPayload = (await verifyRes.json().catch(() => ({}))) as { verification_status?: string };
      if (!verifyRes.ok || verifyPayload.verification_status !== 'SUCCESS') {
        return Response.json({ ok: false, error: 'Invalid PayPal webhook signature.' }, { status: 400 });
      }
      const eventType = sanitizeStr(body.event_type, 80);
      const resource = (body.resource || {}) as {
        id?: string;
        custom_id?: string;
        purchase_units?: Array<{ custom_id?: string }>;
      };
      const customRaw = sanitizeStr(resource.custom_id || resource.purchase_units?.[0]?.custom_id || '', 160);
      const [targetUid, tierRaw] = customRaw.split('|');
      const planTier = tierRaw === 'team' ? 'team' : 'pro';
      const registry = getRegistryStub(env);

      if (
        registry &&
        targetUid &&
        (eventType === 'BILLING.SUBSCRIPTION.ACTIVATED' ||
          eventType === 'PAYMENT.SALE.COMPLETED' ||
          eventType === 'CHECKOUT.ORDER.COMPLETED')
      ) {
        const limits = PLAN_LIMITS[planTier];
        await registry.upsertBilling({
          uid: targetUid,
          planTier,
          billingStatus: 'active',
          razorpayCustomerId: '',
          razorpaySubscriptionId: '',
          razorpayPaymentId: '',
          gatewayProvider: 'paypal',
          billingCurrency: 'USD',
          paypalSubscriptionId: eventType.startsWith('BILLING.SUBSCRIPTION') ? sanitizeStr(resource.id || '', 120) : '',
          paypalOrderId: eventType.startsWith('CHECKOUT.ORDER') ? sanitizeStr(resource.id || '', 120) : '',
          maxMailboxes: limits.maxMailboxes,
          maxCustomDomains: limits.maxCustomDomains,
          maxDriveBytes: limits.maxDriveBytes,
          updatedAt: new Date().toISOString(),
        });
      } else if (
        registry &&
        targetUid &&
        (eventType === 'BILLING.SUBSCRIPTION.CANCELLED' || eventType === 'BILLING.SUBSCRIPTION.SUSPENDED')
      ) {
        const starter = PLAN_LIMITS.starter;
        await registry.upsertBilling({
          uid: targetUid,
          planTier: 'starter',
          billingStatus: eventType === 'BILLING.SUBSCRIPTION.SUSPENDED' ? 'past_due' : 'cancelled',
          razorpayCustomerId: '',
          razorpaySubscriptionId: '',
          razorpayPaymentId: '',
          gatewayProvider: 'paypal',
          billingCurrency: 'USD',
          paypalSubscriptionId: sanitizeStr(resource.id || '', 120),
          maxMailboxes: starter.maxMailboxes,
          maxCustomDomains: starter.maxCustomDomains,
          maxDriveBytes: starter.maxDriveBytes,
          updatedAt: new Date().toISOString(),
        });
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === '/api/mailbox/sync-route' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      if (!authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified authentication required.' }, { status: 403 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const action = sanitizeStr(body.action || 'register', 16);
      const email = normalizeEmailAddress(sanitizeStr(body.email, 254));
      if (!EMAIL_RE.test(email)) {
        return Response.json({ ok: false, error: 'Valid email is required.' }, { status: 400 });
      }

      const isAdmin = await checkCallerIsAdmin(env, authCheck);
      const owned = await fetchUserMailboxRoutes(env, authCheck);
      const isOwnedByCaller = owned.some((r) => r.email === email);
      if (!isAdmin && !isOwnedByCaller) {
        return Response.json(
          { ok: false, error: 'Address is not owned by this user in Firestore.' },
          { status: 403 }
        );
      }

      const registry = getRegistryStub(env);
      if (registry) {
        if (action === 'remove') {
          await registry.removeRoute(email);
        } else {
          const targetOwnerUid = isAdmin && typeof body.ownerUid === 'string' && body.ownerUid.trim()
            ? body.ownerUid.trim()
            : authCheck.uid;
          await registry.setRoute(email, targetOwnerUid, Boolean(body.isCustomDomain));
          await migratePrimaryInboundRoutes(env);
        }
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === '/api/mail/send' && request.method === 'POST') {
      return handleMailSend(request, env);
    }

    if (url.pathname === '/api/campaigns/send-batch' && request.method === 'POST') {
      return handleCampaignSendBatch(request, env);
    }

    if (url.pathname === '/api/bookings/send-confirmation' && request.method === 'POST') {
      return handleBookingConfirmation(request, env);
    }

    if (url.pathname === '/api/campaigns/unsubscribe' && (request.method === 'GET' || request.method === 'POST')) {
      return handleCampaignUnsubscribe(request, env);
    }

    if (url.pathname === '/api/campaigns/opt-outs' && request.method === 'GET') {
      return handleCampaignOptOuts(request, env);
    }

    if (url.pathname === '/api/ai/mail-assist' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      if (!authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified email address required.' }, { status: 403 });
      }

      const isAdmin = await checkCallerIsAdmin(env, authCheck);
      const registry = getRegistryStub(env);
      const doBilling = registry ? await registry.getBilling(authCheck.uid) : null;
      const fsSub = await fetchWorkerSubscriptionTier(env, authCheck);
      const hasPaidPlan =
        isAdmin ||
        (doBilling && (doBilling.planTier === 'pro' || doBilling.planTier === 'team') && doBilling.billingStatus === 'active') ||
        (fsSub && (fsSub.planTier === 'pro' || fsSub.planTier === 'team') && fsSub.billingStatus === 'active');

      if (!hasPaidPlan) {
        return Response.json(
          {
            ok: false,
            upgradeRequired: true,
            error: 'AI Mail Copilot (Smart Summaries, Reply Drafts & Priority Triage) is available on Pro and Team plans.',
          },
          { status: 403 }
        );
      }

      const geminiKey = env.GEMINI_API_KEY?.trim() || '';
      if (!geminiKey) {
        return Response.json(
          {
            ok: false,
            error: 'GEMINI_API_KEY is not configured on the server. Add it in Settings -> Secrets to enable AI Mail Copilot.',
          },
          { status: 503 }
        );
      }

      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const mode = sanitizeStr(body.task || body.mode, 24) as 'summarize' | 'draft_reply' | 'triage';
      const tone = sanitizeStr(body.tone || 'concise', 24) as 'concise' | 'clinical' | 'warm';
      const subject = sanitizeStr(body.subject, 240);
      const fromName = sanitizeStr(body.fromName, 100);
      const fromEmail = sanitizeStr(body.fromEmail, 254);
      const bodyText = sanitizeStr(body.bodyText, 15000);

      if (!['summarize', 'draft_reply', 'triage'].includes(mode)) {
        return Response.json({ ok: false, error: 'Unsupported AI mode.' }, { status: 400 });
      }
      if (!subject && !bodyText) {
        return Response.json({ ok: false, error: 'Email subject or body is required.' }, { status: 400 });
      }

      try {
        const ai = new GoogleGenAI({
          apiKey: geminiKey,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
        });
        const emailContext = `From: ${fromName || 'Sender'} <${fromEmail || 'unknown'}>\nSubject: ${subject}\n\n${bodyText}`;

        if (mode === 'summarize') {
          const result = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: emailContext,
            config: {
              systemInstruction:
                'You are a concise medical & workspace inbox assistant. Summarize the email in 2 crisp sentences plus key action items. Do not invent facts.',
            },
          });
          const summary = (result.text || '').trim().slice(0, 1000);
          if (!summary) {
            return Response.json({ ok: false, error: 'Gemini returned an empty summary.' }, { status: 502 });
          }
          return Response.json({ ok: true, mode, summary });
        }

        if (mode === 'triage') {
          const result = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: emailContext,
            config: {
              systemInstruction:
                'Classify this healthcare/clinic workspace email. Output priority (high|normal|low), category (clinical|billing|scheduling|general), and a 1-sentence summary.',
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  priority: { type: Type.STRING, enum: ['high', 'normal', 'low'] },
                  category: { type: Type.STRING, enum: ['clinical', 'billing', 'scheduling', 'general'] },
                  summary: { type: Type.STRING },
                },
                required: ['priority', 'category', 'summary'],
              },
            },
          });
          const parsed = JSON.parse((result.text || '{}').trim()) as {
            priority?: string;
            category?: string;
            summary?: string;
          };
          const priority = ['high', 'normal', 'low'].includes(parsed.priority || '') ? parsed.priority : 'normal';
          const category = ['clinical', 'billing', 'scheduling', 'general'].includes(parsed.category || '')
            ? parsed.category
            : 'general';
          return Response.json({
            ok: true,
            mode,
            priority,
            category,
            summary: sanitizeStr(parsed.summary || '', 1000),
          });
        }

        const toneGuide =
          tone === 'clinical'
            ? 'professional, precise clinical coordinator tone'
            : tone === 'warm'
            ? 'warm, empathetic patient-care tone'
            : 'concise, clear executive tone';
        const result = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: emailContext,
          config: {
            systemInstruction: `Draft a helpful email reply in a ${toneGuide}. Return JSON with subject (Re: ...), replyText (plain text), and replyHtml (clean semantic <p> and <ul> tags only, no <html> or <body> wrapper).`,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                subject: { type: Type.STRING },
                replyText: { type: Type.STRING },
                replyHtml: { type: Type.STRING },
              },
              required: ['subject', 'replyText', 'replyHtml'],
            },
          },
        });
        const parsed = JSON.parse((result.text || '{}').trim()) as {
          subject?: string;
          replyText?: string;
          replyHtml?: string;
        };
        const replySubject = sanitizeStr(parsed.subject || `Re: ${subject}`, 240);
        return Response.json({
          ok: true,
          mode,
          subject: replySubject,
          replySubject,
          replyText: sanitizeStr(parsed.replyText || '', 50000),
          replyHtml: sanitizeWorkerEmailHtml(parsed.replyHtml || ''),
        });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : 'Gemini AI Mail Copilot request failed.' },
          { status: 502 }
        );
      }
    }

    if (url.pathname === '/api/mail/cloudflare-test' && request.method === 'GET') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      const isAdmin = await checkCallerIsAdmin(env, authCheck);
      if (!isAdmin) {
        return Response.json({ ok: false, error: 'Admin privileges required.' }, { status: 403 });
      }
      if (!env.EMAIL) {
        return new Response('Cloudflare EMAIL binding is not configured.', { status: 500 });
      }
      const to = sanitizeStr(url.searchParams.get('to') || '', 254);
      if (!EMAIL_RE.test(to)) {
        return new Response('Pass a verified destination email via ?to=recipient@example.com', {
          status: 400,
        });
      }
      try {
        const response = await env.EMAIL.send({
          to,
          from: env.CLOUDFLARE_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs',
          subject: 'Welcome to our service!',
          html: '<h1>Welcome!</h1><p>Thanks for signing up.</p>',
          text: 'Welcome! Thanks for signing up.',
        });
        return new Response(
          `Email sent: ${
            response && typeof response === 'object' && typeof response.messageId === 'string'
              ? response.messageId
              : 'queued'
          }`
        );
      } catch (err) {
        return new Response(err instanceof Error ? err.message : 'Cloudflare Email Sending failed.', {
          status: 502,
        });
      }
    }

    if (url.pathname === '/api/enquiry' && request.method === 'POST') {
      return handleEnquiry(request, env);
    }

    if (url.pathname === '/api/mail/brevo-events' && request.method === 'GET') {
      return handleBrevoEvents(request, env);
    }

    if (url.pathname === '/api/mail/deliverability-check' && request.method === 'GET') {
      return handleDeliverabilityCheck(request, env);
    }

    if (url.pathname === '/api/webhooks/brevo' && request.method === 'POST') {
      return handleBrevoWebhook(request, env);
    }

    if (url.pathname === '/api/webhooks/inbound-email' && request.method === 'POST') {
      return handleInboundWebhook(request, env);
    }

    if (url.pathname === '/api/webhooks/test-inbound' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      if (!authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified authentication required.' }, { status: 403 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const fromEmail = sanitizeStr(body.fromEmail || 'referrals@partnerclinic.org', 254);
      const fromName = sanitizeStr(body.fromName || 'Partner Referral Desk', 100);
      const toEmail = normalizeEmailAddress(sanitizeStr(body.toEmail, 254));
      const subject = sanitizeStr(body.subject || 'Inbound Test', 240);
      const bodyText = sanitizeStr(body.bodyText || '', 50000);

      if (!EMAIL_RE.test(fromEmail) || !EMAIL_RE.test(toEmail)) {
        return Response.json({ ok: false, error: 'Valid fromEmail and toEmail are required.' }, { status: 400 });
      }

      const isAdmin = await checkCallerIsAdmin(env, authCheck);
      if (!isAdmin) {
        const owned = await fetchUserMailboxRoutes(env, authCheck);
        if (!owned.some((r) => r.email === toEmail)) {
          return Response.json(
            { ok: false, error: 'You can only test inbound delivery to your own assigned mailbox.' },
            { status: 403 }
          );
        }
      }

      const registry = getRegistryStub(env);
      const routeMatch = registry ? await registry.lookupRoute(toEmail) : null;
      const targetStub = routeMatch ? getMailboxStub(env, toEmail) : getInboundStub(env);
      if (!targetStub) {
        return Response.json(
          { ok: false, error: 'Inbound storage is unavailable.' },
          { status: 500 }
        );
      }
      const item: InboundQueueItem = {
        id: crypto.randomUUID(),
        fromEmail,
        fromName,
        toEmail,
        subject,
        bodyText: bodyText || '(Empty test body)',
        isSpam: /^\s*(\[spam\]|\*\*\*spam\*\*\*)/i.test(subject),
        receivedAt: new Date().toISOString(),
      };
      await targetStub.enqueueEmail(item);
      return Response.json({ ok: true, id: item.id, queued: true }, { status: 202 });
    }

    if (url.pathname === '/api/webhooks/inbound-events' && request.method === 'GET') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error, events: [] }, { status: 401 });
      }
      if (!authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified authentication required.', events: [] }, { status: 403 });
      }
      const { stubs } = await resolveInboundPartitionsForCaller(env, authCheck);
      if (!stubs.length) {
        return Response.json({ events: [] });
      }
      const lists = await Promise.all(stubs.map((s) => s.listEvents()));
      const registry = getRegistryStub(env);
      const rawMerged = lists.flat();
      const routeMap =
        registry && rawMerged.length
          ? await registry.lookupRoutesBatch(rawMerged.map((ev) => normalizeEmailAddress(ev.toEmail)))
          : {};
      const merged = rawMerged
        .filter((ev) => {
          const match = routeMap[normalizeEmailAddress(ev.toEmail)];
          return !match || match.ownerUid === authCheck.uid;
        })
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
        .slice(0, 60);
      return Response.json({ events: merged });
    }

    if (url.pathname === '/api/webhooks/inbound-events/ack' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      if (!authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified authentication required.' }, { status: 403 });
      }
      const { stubs } = await resolveInboundPartitionsForCaller(env, authCheck);
      if (!stubs.length) {
        return Response.json({ ok: true, remaining: 0 });
      }
      const body = (await request.json().catch(() => ({}))) as { ids?: unknown };
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((id): id is string => typeof id === 'string')
        : [];
      const counts = await Promise.all(stubs.map((s) => s.ackEvents(ids)));
      const remaining = counts.reduce((sum, c) => sum + c, 0);
      return Response.json({ ok: true, remaining });
    }

    if (url.pathname === '/api/admin/inbound-diagnostics' && request.method === 'GET') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      if (!authCheck.emailVerified) {
        return Response.json({ ok: false, error: 'Verified authentication required.' }, { status: 403 });
      }
      const isAdmin = await checkCallerIsAdmin(env, authCheck);
      if (!isAdmin) {
        return Response.json({ ok: false, error: 'Super Admin access required.' }, { status: 403 });
      }

      const targetEmail = normalizeEmailAddress(
        sanitizeStr(url.searchParams.get('email') || 'info@mail.sunmedx.sbs', 254)
      );
      const targetDomain = targetEmail.includes('@') ? targetEmail.split('@')[1] : 'mail.sunmedx.sbs';
      const [mxDomain, mxRoot] = await Promise.all([
        queryDnsRecords(targetDomain, 'MX'),
        targetDomain === 'sunmedx.sbs' ? Promise.resolve([]) : queryDnsRecords('sunmedx.sbs', 'MX'),
      ]);

      const registry = getRegistryStub(env);
      const routeMatch = registry && targetEmail ? await registry.lookupRoute(targetEmail) : null;
      const mboxStub = targetEmail ? getMailboxStub(env, targetEmail) : null;
      const catchallStub = getInboundStub(env);

      const [mboxEvents, catchallEvents, recentTrace] = await Promise.all([
        mboxStub ? mboxStub.listEvents() : Promise.resolve([]),
        catchallStub ? catchallStub.listEvents() : Promise.resolve([]),
        registry ? registry.listInboundTrace() : Promise.resolve([]),
      ]);

      const hasCloudflareMx = mxDomain.some((m) => m.toLowerCase().includes('mx.cloudflare.net'));
      const matchingCatchall = catchallEvents.filter(
        (ev) => normalizeEmailAddress(ev.toEmail) === targetEmail
      );
      const matchingTrace = recentTrace.filter(
        (tr) => !targetEmail || normalizeEmailAddress(tr.toEmail) === targetEmail
      );

      const issues: string[] = [];
      if (!hasCloudflareMx) {
        issues.push(`MX records for ${targetDomain} do not point to Cloudflare Email Routing (mx.cloudflare.net).`);
      }
      if (targetDomain.includes('.') && targetDomain.split('.').length >= 3) {
        issues.push(
          `${targetDomain} is a subdomain: Cloudflare Email Routing Catch-all ONLY covers the apex domain. You must enable ${targetDomain} under Email Routing -> Settings -> Subdomains AND add an explicit Custom Address rule (${targetEmail} -> Send to a Worker: sunmedx-email).`
        );
      }
      if (matchingTrace.length === 0 && mboxEvents.length === 0 && matchingCatchall.length === 0) {
        issues.push(
          `No email to ${targetEmail} has reached the sunmedx-email Worker yet. If Cloudflare sent a verification email, verify the Custom Address rule for ${targetEmail} points to Worker "sunmedx-email" (and do NOT put ${targetEmail} inside Destination Addresses — Destination Addresses are only for external forwarding inboxes like Gmail).`
        );
      }
      if (routeMatch && routeMatch.ownerUid !== authCheck.uid) {
        issues.push(
          `${targetEmail} is assigned in Worker route registry to owner UID ${routeMatch.ownerUid} (not your current Super Admin UID). Only that owner account syncs mbox:${targetEmail}.`
        );
      }

      return Response.json({
        ok: true,
        targetEmail,
        targetDomain,
        dns: {
          domainMx: mxDomain,
          rootMx: mxRoot,
          hasCloudflareMx,
        },
        routeMatch,
        queues: {
          mailboxPendingCount: mboxEvents.length,
          mailboxPreview: mboxEvents.slice(0, 10).map((e) => ({
            id: e.id,
            fromEmail: e.fromEmail,
            toEmail: e.toEmail,
            subject: e.subject,
            receivedAt: e.receivedAt,
          })),
          catchallTotalCount: catchallEvents.length,
          catchallMatchingCount: matchingCatchall.length,
          catchallMatchingPreview: matchingCatchall.slice(0, 10).map((e) => ({
            id: e.id,
            fromEmail: e.fromEmail,
            toEmail: e.toEmail,
            subject: e.subject,
            receivedAt: e.receivedAt,
          })),
        },
        recentTrace: recentTrace.slice(0, 15),
        issues,
      });
    }

    return env.ASSETS.fetch(request);
  },

  async email(message: InboundEmailMessage, env: Env): Promise<void> {
    let fromEmail = normalizeEmailAddress(sanitizeStr(message.from, 254));
    let fromName = sanitizeStr(fromEmail.split('@')[0] || 'External Sender', 100) || 'External Sender';
    const rawHeaderTo = sanitizeStr(message.headers?.get('to') || '', 254);
    const toEmail =
      normalizeEmailAddress(sanitizeStr(message.to, 254)) ||
      normalizeEmailAddress(rawHeaderTo) ||
      'alerts@mail.sunmedx.sbs';
    let subject = sanitizeStr(message.headers?.get('subject') || '', 240) || '(No Subject)';
    let bodyText = '';
    let bodyHtml = '';
    const attachments: InboundAttachmentItem[] = [];

    try {
      const parsed = await PostalMime.parse(message.raw);
      if (parsed.from?.address && EMAIL_RE.test(parsed.from.address)) {
        fromEmail = sanitizeStr(parsed.from.address, 254).toLowerCase();
      }
      const parsedName = sanitizeStr(parsed.from?.name || '', 100);
      if (parsedName) {
        fromName = parsedName;
      } else if (fromEmail) {
        fromName = sanitizeStr(fromEmail.split('@')[0] || 'External Sender', 100) || 'External Sender';
      }
      const parsedSubject = sanitizeStr(parsed.subject || '', 240);
      if (parsedSubject) {
        subject = parsedSubject;
      }
      if (parsed.html && parsed.html.trim()) {
        bodyHtml = sanitizeWorkerEmailHtml(parsed.html);
      }
      if (parsed.text && parsed.text.trim()) {
        bodyText = sanitizeStr(parsed.text, 50000);
      } else if (parsed.html && parsed.html.trim()) {
        bodyText = sanitizeStr(htmlToPlainText(parsed.html), 50000);
      }

      const rawAtts = Array.isArray(parsed.attachments) ? parsed.attachments : [];
      for (const att of rawAtts) {
        if (attachments.length >= 5) break;
        const mimeType = sanitizeStr(att.mimeType || 'application/octet-stream', 120) || 'application/octet-stream';
        const rawFilename = sanitizeStr(att.filename || '', 160);
        const bytes =
          typeof att.content === 'string'
            ? new TextEncoder().encode(att.content)
            : att.content instanceof ArrayBuffer
            ? new Uint8Array(att.content)
            : new Uint8Array(att.content);

        // Skip anonymous inline CID spacers/tracking images without filenames
        if (!rawFilename && att.disposition === 'inline' && bytes.length < 2048) {
          continue;
        }
        const filename = rawFilename || `attachment-${attachments.length + 1}`;
        const sizeBytes = bytes.length;
        const isPlainText =
          mimeType.startsWith('text/') ||
          mimeType === 'application/json' ||
          /\.(txt|md|csv|json|log)$/i.test(filename);

        let contentText = '';
        let truncated = false;
        if (isPlainText && sizeBytes <= 720000) {
          contentText = new TextDecoder().decode(bytes).slice(0, 740000);
        } else if (sizeBytes <= 520000) {
          contentText = `data:${mimeType};base64,${bytesToBase64(bytes)}`;
        } else {
          truncated = true;
          contentText = `Inbound attachment "${filename}" (${Math.max(1, Math.round(sizeBytes / 1024))} KB, ${mimeType}) exceeded the 520 KB inline mail storage cap.`;
        }

        attachments.push({
          filename,
          mimeType,
          sizeBytes: Math.min(750000, sizeBytes),
          contentText,
          truncated,
        });
      }
    } catch (parseErr) {
      console.error('PostalMime parse error:', parseErr);
    }

    if (!bodyText) {
      bodyText =
        attachments.length > 0
          ? `(Inbound message with ${attachments.length} attachment${attachments.length > 1 ? 's' : ''} from ${fromEmail || 'sender'})`
          : `(Inbound message received from ${fromEmail || 'unknown sender'})`;
    }

    const registry = getRegistryStub(env);
    let routeMatch: { ownerUid: string; isCustomDomain: boolean } | null = null;
    try {
      routeMatch = registry ? await registry.lookupRoute(toEmail) : null;
    } catch (routeErr) {
      console.error('Route lookup error:', routeErr);
    }

    const targetPartition = routeMatch ? `mbox:${toEmail}` : 'sunmedx-primary-inbound';
    const targetStub = routeMatch ? getMailboxStub(env, toEmail) : getInboundStub(env);
    const traceId = crypto.randomUUID();
    const receivedAt = new Date().toISOString();

    try {
      if (targetStub) {
        await targetStub.enqueueEmail({
          id: traceId,
          fromEmail: fromEmail || 'unknown@sender.invalid',
          fromName: fromName || 'External Sender',
          toEmail,
          subject: subject || '(No Subject)',
          bodyText,
          bodyHtml,
          attachments,
          isSpam: detectInboundSpam(message.headers, subject),
          receivedAt,
        });
      }
      if (registry) {
        await registry.recordInboundTrace({
          id: traceId,
          receivedAt,
          toEmail,
          fromEmail: fromEmail || 'unknown@sender.invalid',
          subject: subject || '(No Subject)',
          routeOwnerUid: routeMatch?.ownerUid || '',
          targetPartition,
          status: targetStub ? 'queued' : 'no_storage',
          detail: routeMatch ? `Matched route owner ${routeMatch.ownerUid}` : 'Queued in admin catch-all',
        });
      }
    } catch (enqueueErr) {
      console.error('Inbound enqueue error:', enqueueErr);
      if (registry) {
        await registry
          .recordInboundTrace({
            id: traceId,
            receivedAt,
            toEmail,
            fromEmail: fromEmail || 'unknown@sender.invalid',
            subject: subject || '(No Subject)',
            routeOwnerUid: routeMatch?.ownerUid || '',
            targetPartition,
            status: 'enqueue_error',
            detail: enqueueErr instanceof Error ? enqueueErr.message : 'DO enqueue error',
          })
          .catch(() => {});
      }
    }

    const forwardTarget = normalizeEmailAddress(env.INBOUND_FORWARD_EMAIL?.trim() || '');
    if (
      !routeMatch &&
      forwardTarget &&
      EMAIL_RE.test(forwardTarget) &&
      forwardTarget !== toEmail &&
      !forwardTarget.endsWith('@mail.sunmedx.sbs') &&
      !forwardTarget.endsWith('@sunmedx.sbs')
    ) {
      try {
        await message.forward(forwardTarget);
      } catch (fwdErr) {
        console.warn('Non-fatal inbound forward error:', fwdErr);
      }
    }
  },
} satisfies ExportedHandler<Env>;
