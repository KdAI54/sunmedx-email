import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type } from '@google/genai';
import dotenv from 'dotenv';
import express from 'express';
import type { Request, Response } from 'express';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface LocalFirebaseConfig {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  firestoreDatabaseId?: string;
}

function loadLocalFirebaseConfig(): LocalFirebaseConfig {
  try {
    const cfgPath = path.resolve(__dirname, 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as LocalFirebaseConfig;
    }
  } catch {
    // Ignore missing/unreadable local config
  }
  return {};
}

const localFirebaseConfig = loadLocalFirebaseConfig();

function getDevFirebaseConfig() {
  const apiKey = (process.env.VITE_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY || localFirebaseConfig.apiKey || '').trim();
  const projectId = (process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || localFirebaseConfig.projectId || '').trim();
  const appId = (process.env.VITE_FIREBASE_APP_ID || process.env.FIREBASE_APP_ID || localFirebaseConfig.appId || '').trim();
  const authDomain = (
    process.env.VITE_FIREBASE_AUTH_DOMAIN ||
    process.env.FIREBASE_AUTH_DOMAIN ||
    localFirebaseConfig.authDomain ||
    (projectId ? `${projectId}.firebaseapp.com` : '')
  ).trim();
  const storageBucket = (
    process.env.VITE_FIREBASE_STORAGE_BUCKET ||
    process.env.FIREBASE_STORAGE_BUCKET ||
    localFirebaseConfig.storageBucket ||
    ''
  ).trim();
  const messagingSenderId = (
    process.env.VITE_FIREBASE_MESSAGING_SENDER_ID ||
    process.env.FIREBASE_MESSAGING_SENDER_ID ||
    localFirebaseConfig.messagingSenderId ||
    ''
  ).trim();
  const firestoreDatabaseId = (
    process.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID ||
    process.env.FIREBASE_FIRESTORE_DATABASE_ID ||
    localFirebaseConfig.firestoreDatabaseId ||
    '(default)'
  ).trim() || '(default)';
  return { apiKey, projectId, appId, authDomain, storageBucket, messagingSenderId, firestoreDatabaseId };
}

interface InboundAttachmentItem {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  contentText: string;
  truncated?: boolean;
}

interface InboundWebhookEvent {
  id: string;
  fromEmail: string;
  fromName: string;
  toEmail: string;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  attachments?: InboundAttachmentItem[];
  isSpam?: boolean;
  receivedAt: string;
}

interface BillingRecord {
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

interface ApprovedClaimRecord {
  applicantEmail: string;
  enquiryId: string;
  planTier: 'starter' | 'pro' | 'team';
  assignedEmail: string;
  isCustomDomain: boolean;
  updatedAt: string;
}

const inboundQueue: InboundWebhookEvent[] = [];
const routeRegistryMap = new Map<string, { ownerUid: string; isCustomDomain: boolean }>();
const billingLedgerMap = new Map<string, BillingRecord>();
const approvedClaimsMap = new Map<string, ApprovedClaimRecord>();
const enquiryPaymentsMap = new Map<
  string,
  { enquiryId: string; paymentLinkId: string; paymentId: string; planTier: string; paidAt: string }
>();
const campaignOptOutsMap = new Map<string, Map<string, string>>();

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

let cachedDevJwks: { keys: Array<JsonWebKey & { kid?: string }>; expiresAt: number } | null = null;

function decodeBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=');
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

function normalizeEmailAddress(raw: string): string {
  const cleaned = raw.trim();
  const angleMatch = cleaned.match(/<([^<>]+)>/);
  return (angleMatch ? angleMatch[1] : cleaned).trim().toLowerCase();
}

async function verifyDevFirebaseAuth(
  req: Request
): Promise<
  | { ok: true; uid: string; email: string; emailVerified: boolean; rawToken: string }
  | { ok: false; error: string }
> {
  const authHeader = req.header('authorization') || '';
  const token = authHeader.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || '';
  if (!token) return { ok: false, error: 'Authentication token required.' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, error: 'Invalid authentication token format.' };
  try {
    const header = JSON.parse(Buffer.from(decodeBase64Url(parts[0])).toString('utf8')) as {
      alg?: string;
      kid?: string;
    };
    const payload = JSON.parse(Buffer.from(decodeBase64Url(parts[1])).toString('utf8')) as {
      aud?: string;
      iss?: string;
      exp?: number;
      sub?: string;
      email?: string;
      email_verified?: boolean;
    };
    if (header.alg !== 'RS256' || !header.kid || !payload.sub || typeof payload.exp !== 'number') {
      return { ok: false, error: 'Invalid authentication token.' };
    }
    if (payload.exp <= Math.floor(Date.now() / 1000)) {
      return { ok: false, error: 'Authentication token expired.' };
    }
    const { projectId } = getDevFirebaseConfig();
    if (projectId && (payload.aud !== projectId || payload.iss !== `https://securetoken.google.com/${projectId}`)) {
      return { ok: false, error: 'Token does not match Firebase project.' };
    }
    const now = Date.now();
    if (!cachedDevJwks || cachedDevJwks.expiresAt <= now) {
      const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
      const data = (await r.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
      cachedDevJwks = { keys: Array.isArray(data.keys) ? data.keys : [], expiresAt: now + 30 * 60 * 1000 };
    }
    const jwk = cachedDevJwks.keys.find((k) => k.kid === header.kid);
    if (!jwk) return { ok: false, error: 'Matching signing key not found.' };
    const cryptoKey = await crypto.webcrypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const valid = await crypto.webcrypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      decodeBase64Url(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
    if (!valid) return { ok: false, error: 'Invalid token signature.' };
    return {
      ok: true,
      uid: payload.sub,
      email: (payload.email || '').trim().toLowerCase(),
      emailVerified: Boolean(payload.email_verified),
      rawToken: token,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Token verification failed.' };
  }
}

async function checkDevCallerIsAdmin(authCheck: {
  uid: string;
  email: string;
  emailVerified: boolean;
  rawToken: string;
}): Promise<boolean> {
  if (!authCheck.emailVerified) return false;
  if (BOOTSTRAP_ADMINS.includes(authCheck.email)) return true;
  const { projectId, firestoreDatabaseId: dbId } = getDevFirebaseConfig();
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

async function fetchDevUserMailboxRoutes(authCheck: {
  uid: string;
  rawToken: string;
}): Promise<Array<{ email: string; isCustomDomain: boolean }>> {
  const { projectId, firestoreDatabaseId: dbId } = getDevFirebaseConfig();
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

async function getCallerVisiblePredicate(authCheck: {
  uid: string;
  email: string;
  emailVerified: boolean;
  rawToken: string;
}): Promise<(ev: InboundWebhookEvent) => boolean> {
  const isAdmin = await checkDevCallerIsAdmin(authCheck);
  const owned = await fetchDevUserMailboxRoutes(authCheck);
  const ownedSet = new Set<string>();
  for (const r of owned) {
    routeRegistryMap.set(r.email, { ownerUid: authCheck.uid, isCustomDomain: r.isCustomDomain });
    ownedSet.add(r.email);
  }
  return (ev: InboundWebhookEvent) => {
    const recipient = normalizeEmailAddress(ev.toEmail);
    if (ownedSet.has(recipient)) return true;
    const reg = routeRegistryMap.get(recipient);
    if (reg) return reg.ownerUid === authCheck.uid;
    return isAdmin;
  };
}

function getRazorpayDevAuthHeader(): string | null {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim() || '';
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';
  if (!keyId || !keySecret) return null;
  return Buffer.from(`${keyId}:${keySecret}`, 'utf8').toString('base64');
}

function timingSafeMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sanitizeStr(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function sanitizeServerEmailHtml(rawHtml: unknown): string {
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

function wrapOutboundEmailHtml(cleanHtml: string): string {
  if (!cleanHtml) return '';
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:14px;line-height:1.65;color:#0f172a;max-width:640px;">${cleanHtml}</div>`;
}

function normalizeDevOutboundAttachment(item: {
  filename: string;
  contentText?: string;
  mimeType?: string;
}): { filename: string; base64Content: string; mimeType: string } | null {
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
      mimeType: sanitizeStr(dataMatch[1] || item.mimeType || 'application/octet-stream', 120),
    };
  }
  const textBuf = Buffer.from(raw || ' ', 'utf8');
  return {
    filename,
    base64Content: textBuf.toString('base64'),
    mimeType: sanitizeStr(item.mimeType || 'text/plain; charset=utf-8', 120),
  };
}

function getPayPalApiBase(): string {
  return (process.env.PAYPAL_MODE || 'sandbox').trim().toLowerCase() === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';
}

async function getPayPalAccessToken(): Promise<{ ok: true; token: string; apiBase: string } | { ok: false; error: string }> {
  const clientId = process.env.PAYPAL_CLIENT_ID?.trim() || '';
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET?.trim() || '';
  if (!clientId || !clientSecret) {
    return { ok: false, error: 'PayPal credentials are not configured.' };
  }
  const apiBase = getPayPalApiBase();
  const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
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

interface FirestoreFieldMap {
  [key: string]: {
    stringValue?: string;
    booleanValue?: boolean;
    integerValue?: string;
    doubleValue?: number;
  };
}

async function fetchPublicFirestoreDoc(collectionPath: string, docId: string): Promise<FirestoreFieldMap | null> {
  const { projectId, firestoreDatabaseId: dbId } = getDevFirebaseConfig();
  if (!projectId) return null;
  try {
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(dbId)}/documents/${collectionPath}/${encodeURIComponent(docId)}`
    );
    if (!res.ok) return null;
    const payload = (await res.json()) as { fields?: FirestoreFieldMap };
    return payload.fields || null;
  } catch {
    return null;
  }
}

async function fetchUserSubscriptionTierFromFirestore(authCheck: {
  uid: string;
  rawToken: string;
}): Promise<{ planTier: 'starter' | 'pro' | 'team'; billingStatus: string } | null> {
  const { projectId, firestoreDatabaseId: dbId } = getDevFirebaseConfig();
  if (!projectId) return null;
  try {
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(dbId)}/documents/subscriptions/${encodeURIComponent(authCheck.uid)}`,
      { headers: { Authorization: `Bearer ${authCheck.rawToken}` } }
    );
    if (!res.ok) return null;
    const payload = (await res.json()) as { fields?: FirestoreFieldMap };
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

async function resolveCatalogPricing() {
  const fields = await fetchPublicFirestoreDoc('gatewayCatalog', 'default');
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

async function createServer() {
  const app = express();
  const httpServer = http.createServer(app);
  app.set('trust proxy', 1);

  // Razorpay Webhook must receive raw request body BEFORE express.json() for HMAC-SHA256 verification
  app.post('/api/webhooks/razorpay', express.raw({ type: 'application/json', limit: '512kb' }), (req: Request, res: Response) => {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim() || '';
    const signature = (req.header('X-Razorpay-Signature') || '').trim();
    if (!webhookSecret || !signature) {
      res.status(400).json({ ok: false, error: 'Missing webhook secret or signature.' });
      return;
    }

    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : typeof req.body === 'string' ? req.body : '';
    const expectedSig = crypto.createHmac('sha256', webhookSecret).update(rawBody, 'utf8').digest('hex');
    if (!timingSafeMatch(expectedSig.toLowerCase(), signature.toLowerCase())) {
      res.status(400).json({ ok: false, error: 'Invalid Razorpay signature.' });
      return;
    }

    const evt = JSON.parse(rawBody || '{}') as {
      event?: string;
      payload?: {
        subscription?: { entity?: { id?: string; customer_id?: string; notes?: Record<string, string> } };
        payment?: { entity?: { id?: string; notes?: Record<string, string> } };
        payment_link?: { entity?: { id?: string; notes?: Record<string, string> } };
      };
    };

    const eventName = evt.event || '';
    const subEntity = evt.payload?.subscription?.entity;
    const payEntity = evt.payload?.payment?.entity;
    const plinkEntity = evt.payload?.payment_link?.entity;
    const notes = subEntity?.notes || plinkEntity?.notes || payEntity?.notes || {};

    const targetUid = sanitizeStr(notes.uid, 128);
    const tierRaw = sanitizeStr(notes.planTier, 16);
    const planTier = tierRaw === 'team' ? 'team' : 'pro';
    const limits = PLAN_LIMITS[planTier];

    if (targetUid && (eventName === 'subscription.activated' || eventName === 'subscription.charged' || eventName === 'payment_link.paid')) {
      billingLedgerMap.set(targetUid, {
        uid: targetUid,
        planTier,
        billingStatus: 'active',
        razorpayCustomerId: sanitizeStr(subEntity?.customer_id || '', 120),
        razorpaySubscriptionId: sanitizeStr(subEntity?.id || plinkEntity?.id || '', 120),
        razorpayPaymentId: sanitizeStr(payEntity?.id || '', 120),
        maxMailboxes: limits.maxMailboxes,
        maxCustomDomains: limits.maxCustomDomains,
        maxDriveBytes: limits.maxDriveBytes,
        updatedAt: new Date().toISOString(),
      });
    } else if (targetUid && (eventName === 'subscription.cancelled' || eventName === 'subscription.halted')) {
      const starter = PLAN_LIMITS.starter;
      billingLedgerMap.set(targetUid, {
        uid: targetUid,
        planTier: 'starter',
        billingStatus: eventName === 'subscription.halted' ? 'past_due' : 'cancelled',
        razorpayCustomerId: sanitizeStr(subEntity?.customer_id || '', 120),
        razorpaySubscriptionId: sanitizeStr(subEntity?.id || '', 120),
        razorpayPaymentId: sanitizeStr(payEntity?.id || '', 120),
        maxMailboxes: starter.maxMailboxes,
        maxCustomDomains: starter.maxCustomDomains,
        maxDriveBytes: starter.maxDriveBytes,
        updatedAt: new Date().toISOString(),
      });
    }

    const enquiryId = sanitizeStr(notes.enquiryId, 128);
    if (enquiryId && eventName === 'payment_link.paid') {
      enquiryPaymentsMap.set(enquiryId, {
        enquiryId,
        paymentLinkId: sanitizeStr(plinkEntity?.id || '', 120),
        paymentId: sanitizeStr(payEntity?.id || '', 120),
        planTier,
        paidAt: new Date().toISOString(),
      });
    }

    res.json({ status: 'ok' });
  });

  // Stripe Webhook must receive raw request body BEFORE express.json() for Stripe-Signature verification
  app.post('/api/webhooks/stripe', express.raw({ type: 'application/json', limit: '512kb' }), (req: Request, res: Response) => {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim() || '';
    const sigHeader = (req.header('Stripe-Signature') || '').trim();
    if (!webhookSecret || !sigHeader) {
      res.status(400).json({ ok: false, error: 'Missing Stripe webhook secret or signature.' });
      return;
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
      res.status(400).json({ ok: false, error: 'Invalid or expired Stripe signature timestamp.' });
      return;
    }

    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : typeof req.body === 'string' ? req.body : '';
    const expectedSig = crypto.createHmac('sha256', webhookSecret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
    if (!timingSafeMatch(expectedSig.toLowerCase(), v1.toLowerCase())) {
      res.status(400).json({ ok: false, error: 'Invalid Stripe webhook signature.' });
      return;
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

    if (targetUid && (evt.type === 'checkout.session.completed' || evt.type === 'invoice.paid')) {
      const limits = PLAN_LIMITS[planTier];
      billingLedgerMap.set(targetUid, {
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
    } else if (targetUid && (evt.type === 'customer.subscription.deleted' || evt.type === 'invoice.payment_failed')) {
      const starter = PLAN_LIMITS.starter;
      billingLedgerMap.set(targetUid, {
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

    res.json({ received: true });
  });

  app.use(express.json({ limit: '6mb' }));

  app.post('/api/webhooks/paypal', async (req: Request, res: Response) => {
    const webhookId = process.env.PAYPAL_WEBHOOK_ID?.trim() || '';
    if (!webhookId) {
      res.status(503).json({ ok: false, error: 'PayPal webhook ID is not configured.' });
      return;
    }
    const auth = await getPayPalAccessToken();
    if (!auth.ok) {
      res.status(503).json({ ok: false, error: auth.error });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const verifyRes = await fetch(`${auth.apiBase}/v1/notifications/verify-webhook-signature`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        transmission_id: req.header('paypal-transmission-id') || '',
        transmission_time: req.header('paypal-transmission-time') || '',
        cert_url: req.header('paypal-cert-url') || '',
        auth_algo: req.header('paypal-auth-algo') || '',
        transmission_sig: req.header('paypal-transmission-sig') || '',
        webhook_id: webhookId,
        webhook_event: body,
      }),
    });
    const verifyPayload = (await verifyRes.json().catch(() => ({}))) as { verification_status?: string };
    if (!verifyRes.ok || verifyPayload.verification_status !== 'SUCCESS') {
      res.status(400).json({ ok: false, error: 'Invalid PayPal webhook signature.' });
      return;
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

    if (
      targetUid &&
      (eventType === 'BILLING.SUBSCRIPTION.ACTIVATED' ||
        eventType === 'PAYMENT.SALE.COMPLETED' ||
        eventType === 'CHECKOUT.ORDER.COMPLETED')
    ) {
      const limits = PLAN_LIMITS[planTier];
      billingLedgerMap.set(targetUid, {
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
      targetUid &&
      (eventType === 'BILLING.SUBSCRIPTION.CANCELLED' || eventType === 'BILLING.SUBSCRIPTION.SUSPENDED')
    ) {
      const starter = PLAN_LIMITS.starter;
      billingLedgerMap.set(targetUid, {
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
    res.json({ ok: true });
  });

  // 0. Public Firebase web client configuration (for runtime env parity with Cloudflare Worker)
  app.get('/api/firebase-config', (_req: Request, res: Response) => {
    const cfg = getDevFirebaseConfig();
    res.json({
      configured: Boolean(cfg.apiKey && cfg.projectId && cfg.appId),
      apiKey: cfg.apiKey,
      authDomain: cfg.authDomain,
      projectId: cfg.projectId,
      storageBucket: cfg.storageBucket,
      messagingSenderId: cfg.messagingSenderId,
      appId: cfg.appId,
      firestoreDatabaseId: cfg.firestoreDatabaseId === '(default)' ? '' : cfg.firestoreDatabaseId,
    });
  });

  // 1. Provider & webhook configuration status (requires authenticated user; webhook topology only for admins)
  app.get('/api/mail/status', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    const isAdmin = await checkDevCallerIsAdmin(authCheck);
    res.json({
      resendConfigured: Boolean(process.env.RESEND_API_KEY?.trim()),
      brevoConfigured: Boolean(process.env.BREVO_API_KEY?.trim()),
      cloudflareEmailConfigured: false,
      inboundWebhookConfigured: isAdmin ? Boolean(process.env.INBOUND_WEBHOOK_SECRET?.trim()) : false,
      brevoWebhookConfigured: isAdmin ? Boolean(process.env.BREVO_WEBHOOK_SECRET?.trim()) : false,
      razorpayConfigured: Boolean(process.env.RAZORPAY_KEY_ID?.trim() && process.env.RAZORPAY_KEY_SECRET?.trim()),
      stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY?.trim()),
      paypalConfigured: Boolean(process.env.PAYPAL_CLIENT_ID?.trim() && process.env.PAYPAL_CLIENT_SECRET?.trim()),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
      appUrl: isAdmin ? process.env.APP_URL || '' : '',
    });
  });

  // 1b. Billing status & multi-gateway checkout (Razorpay, Stripe, PayPal)
  app.get('/api/billing/status', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    const razorpayConfigured = Boolean(process.env.RAZORPAY_KEY_ID?.trim() && process.env.RAZORPAY_KEY_SECRET?.trim());
    const stripeConfigured = Boolean(process.env.STRIPE_SECRET_KEY?.trim());
    const paypalConfigured = Boolean(process.env.PAYPAL_CLIENT_ID?.trim() && process.env.PAYPAL_CLIENT_SECRET?.trim());
    const anyLive = razorpayConfigured || stripeConfigured || paypalConfigured;
    res.json({
      razorpayConfigured,
      proPlanConfigured: Boolean(process.env.RAZORPAY_PRO_PLAN_ID?.trim()),
      teamPlanConfigured: Boolean(process.env.RAZORPAY_TEAM_PLAN_ID?.trim()),
      stripeConfigured,
      stripeProConfigured: Boolean(process.env.STRIPE_PRO_PRICE_ID?.trim()),
      stripeTeamConfigured: Boolean(process.env.STRIPE_TEAM_PRICE_ID?.trim()),
      paypalConfigured,
      paypalProConfigured: Boolean(process.env.PAYPAL_PRO_PLAN_ID?.trim()),
      paypalTeamConfigured: Boolean(process.env.PAYPAL_TEAM_PLAN_ID?.trim()),
      paypalMode: (process.env.PAYPAL_MODE || 'sandbox').trim().toLowerCase() === 'live' ? 'live' : 'sandbox',
      mode: anyLive ? 'live' : 'sandbox',
    });
  });

  app.get('/api/billing/me', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.' });
      return;
    }
    res.json({ ok: true, billing: billingLedgerMap.get(authCheck.uid) || null });
  });

  app.post('/api/billing/create-checkout', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const gatewayRaw = sanitizeStr(body.gateway || 'razorpay', 16).toLowerCase();
    const gateway = ['razorpay', 'stripe', 'paypal'].includes(gatewayRaw)
      ? (gatewayRaw as 'razorpay' | 'stripe' | 'paypal')
      : 'razorpay';
    const planTier = sanitizeStr(body.planTier, 16) as 'pro' | 'team';
    const currencyRaw = sanitizeStr(body.currency || (gateway === 'razorpay' ? 'INR' : 'USD'), 8).toUpperCase();
    const currency: 'INR' | 'USD' = currencyRaw === 'INR' ? 'INR' : 'USD';

    if (planTier !== 'pro' && planTier !== 'team') {
      res.status(400).json({ ok: false, error: 'Select Pro or Team plan to subscribe.' });
      return;
    }

    const catalog = await resolveCatalogPricing();
    const origin = `${req.protocol}://${req.get('host') || 'localhost:3000'}`;
    const appUrl = (process.env.APP_URL || origin).replace(/\/+$/, '');
    const inrMajor = planTier === 'team' ? catalog.teamMonthlyInr : catalog.proMonthlyInr;
    const usdMajor = planTier === 'team' ? catalog.teamMonthlyUsd : catalog.proMonthlyUsd;

    if (gateway === 'razorpay') {
      const basicAuth = getRazorpayDevAuthHeader();
      if (!basicAuth) {
        res.json({
          ok: true,
          mode: 'sandbox',
          gateway: 'razorpay',
          detail: 'Razorpay credentials are not configured yet. Submit a Domain Enquiry or contact Super Admin.',
        });
        return;
      }
      const planId =
        planTier === 'team'
          ? process.env.RAZORPAY_TEAM_PLAN_ID?.trim() || catalog.razorpayTeamPlanId
          : process.env.RAZORPAY_PRO_PLAN_ID?.trim() || catalog.razorpayProPlanId;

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
            res.status(502).json({ ok: false, error: payload.error?.description || 'Razorpay subscription failed.' });
            return;
          }
          res.json({
            ok: true,
            mode: 'live',
            gateway: 'razorpay',
            kind: 'subscription',
            subscriptionId: payload.id,
            shortUrl: payload.short_url || '',
            checkoutUrl: payload.short_url || '',
            keyId: process.env.RAZORPAY_KEY_ID?.trim() || '',
          });
          return;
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
          res.status(502).json({ ok: false, error: payload.error?.description || 'Razorpay payment link failed.' });
          return;
        }
        res.json({
          ok: true,
          mode: 'live',
          gateway: 'razorpay',
          kind: 'payment_link',
          paymentLinkId: payload.id,
          shortUrl: payload.short_url || '',
          checkoutUrl: payload.short_url || '',
        });
        return;
      } catch (err) {
        res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'Razorpay API error.' });
        return;
      }
    }

    if (gateway === 'stripe') {
      const stripeKey = process.env.STRIPE_SECRET_KEY?.trim() || '';
      if (!stripeKey) {
        res.json({
          ok: true,
          mode: 'sandbox',
          gateway: 'stripe',
          detail: 'Stripe secret key is not configured yet. Ask your administrator to set STRIPE_SECRET_KEY in environment secrets.',
        });
        return;
      }

      const stripePriceId =
        planTier === 'team'
          ? process.env.STRIPE_TEAM_PRICE_ID?.trim() || catalog.stripeTeamPriceId
          : process.env.STRIPE_PRO_PRICE_ID?.trim() || catalog.stripeProPriceId;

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
          res.status(502).json({ ok: false, error: payload.error?.message || 'Stripe checkout session creation failed.' });
          return;
        }
        res.json({
          ok: true,
          mode: 'live',
          gateway: 'stripe',
          kind: 'checkout_session',
          sessionId: payload.id,
          shortUrl: payload.url,
          checkoutUrl: payload.url,
        });
        return;
      } catch (err) {
        res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'Stripe API error.' });
        return;
      }
    }

    // PayPal
    const ppAuth = await getPayPalAccessToken();
    if (!ppAuth.ok) {
      res.json({
        ok: true,
        mode: 'sandbox',
        gateway: 'paypal',
        detail: 'PayPal credentials are not configured yet. Ask your administrator to set PAYPAL_CLIENT_ID & PAYPAL_CLIENT_SECRET.',
      });
      return;
    }

    const ppPlanId =
      planTier === 'team'
        ? process.env.PAYPAL_TEAM_PLAN_ID?.trim() || catalog.paypalTeamPlanId
        : process.env.PAYPAL_PRO_PLAN_ID?.trim() || catalog.paypalProPlanId;

    try {
      if (ppPlanId) {
        const ppRes = await fetch(`${ppAuth.apiBase}/v1/billing/subscriptions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ppAuth.token}`,
            'Content-Type': 'application/json',
          },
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
          res.status(502).json({ ok: false, error: payload.message || 'PayPal subscription creation failed.' });
          return;
        }
        res.json({
          ok: true,
          mode: 'live',
          gateway: 'paypal',
          kind: 'subscription',
          subscriptionId: payload.id,
          shortUrl: approveLink,
          checkoutUrl: approveLink,
        });
        return;
      }

      const orderRes = await fetch(`${ppAuth.apiBase}/v2/checkout/orders`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ppAuth.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          intent: 'CAPTURE',
          purchase_units: [
            {
              custom_id: `${authCheck.uid}|${planTier}`,
              description: `Sunmedx Email — ${PLAN_LIMITS[planTier].label}`,
              amount: {
                currency_code: 'USD',
                value: usdMajor.toFixed(2),
              },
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
        res.status(502).json({ ok: false, error: orderPayload.message || 'PayPal checkout order creation failed.' });
        return;
      }
      res.json({
        ok: true,
        mode: 'live',
        gateway: 'paypal',
        kind: 'order',
        orderId: orderPayload.id,
        shortUrl: approveLink,
        checkoutUrl: approveLink,
      });
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'PayPal API error.' });
    }
  });

  app.post('/api/billing/create-subscription', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const planTier = sanitizeStr(body.planTier, 16) as 'pro' | 'team';
    if (planTier !== 'pro' && planTier !== 'team') {
      res.status(400).json({ ok: false, error: 'Select Pro or Team plan to subscribe.' });
      return;
    }
    const basicAuth = getRazorpayDevAuthHeader();
    if (!basicAuth) {
      res.json({
        ok: true,
        mode: 'sandbox',
        detail: 'Live payment checkout is not enabled yet. Submit a Domain Enquiry or contact support for plan activation.',
      });
      return;
    }
    const catalog = await resolveCatalogPricing();
    const planId =
      planTier === 'team'
        ? process.env.RAZORPAY_TEAM_PLAN_ID?.trim() || catalog.razorpayTeamPlanId
        : process.env.RAZORPAY_PRO_PLAN_ID?.trim() || catalog.razorpayProPlanId;
    const origin = `${req.protocol}://${req.get('host') || 'localhost:3000'}`;
    const appUrl = (process.env.APP_URL || origin).replace(/\/+$/, '');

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
          res.status(502).json({ ok: false, error: payload.error?.description || 'Razorpay subscription creation failed.' });
          return;
        }
        res.json({
          ok: true,
          mode: 'live',
          kind: 'subscription',
          subscriptionId: payload.id,
          shortUrl: payload.short_url || '',
          keyId: process.env.RAZORPAY_KEY_ID?.trim() || '',
        });
        return;
      }

      const inrMajor = planTier === 'team' ? catalog.teamMonthlyInr : catalog.proMonthlyInr;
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
        res.status(502).json({ ok: false, error: payload.error?.description || 'Razorpay payment link failed.' });
        return;
      }
      res.json({ ok: true, mode: 'live', kind: 'payment_link', paymentLinkId: payload.id, shortUrl: payload.short_url || '' });
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'Razorpay API error.' });
    }
  });

  app.post('/api/billing/create-payment-link', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    const isAdmin = await checkDevCallerIsAdmin(authCheck);
    if (!isAdmin) {
      res.status(403).json({ ok: false, error: 'Admin privileges required.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const enquiryId = sanitizeStr(body.enquiryId, 128);
    const applicantName = sanitizeStr(body.applicantName, 100);
    const applicantEmail = sanitizeStr(body.applicantEmail, 254).toLowerCase();
    const requestedDomain = sanitizeStr(body.requestedDomain, 120).toLowerCase();
    const planTier = sanitizeStr(body.planTier, 16) as 'pro' | 'team';
    if (!enquiryId || !EMAIL_RE.test(applicantEmail) || (planTier !== 'pro' && planTier !== 'team')) {
      res.status(400).json({ ok: false, error: 'Valid enquiryId, applicantEmail, and paid planTier are required.' });
      return;
    }

    const basicAuth = getRazorpayDevAuthHeader();
    const origin = `${req.protocol}://${req.get('host') || 'localhost:3000'}`;
    const appUrl = (process.env.APP_URL || origin).replace(/\/+$/, '');
    if (!basicAuth) {
      res.json({
        ok: true,
        mode: 'sandbox',
        paymentLinkId: `rzp_test_plink_${enquiryId.slice(0, 16)}`,
        shortUrl: `${appUrl}/?billing=sandbox_preview&enquiry=${encodeURIComponent(enquiryId)}`,
        detail: 'Razorpay keys not configured yet; generated sandbox preview link for enquiry workflow testing.',
      });
      return;
    }

    const catalog = await resolveCatalogPricing();
    const inrMajor = planTier === 'team' ? catalog.teamMonthlyInr : catalog.proMonthlyInr;

    try {
      const rzpRes = await fetch('https://api.razorpay.com/v1/payment_links', {
        method: 'POST',
        headers: { Authorization: `Basic ${basicAuth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: Math.round(inrMajor * 100),
          currency: 'INR',
          accept_partial: false,
          description: `Sunmedx Custom Domain (${requestedDomain}) — ${PLAN_LIMITS[planTier].label}`,
          customer: { name: applicantName || undefined, email: applicantEmail },
          notify: { sms: false, email: true },
          callback_url: `${appUrl}/`,
          callback_method: 'get',
          notes: { enquiryId, applicantEmail, requestedDomain, planTier, source: 'domain_enquiry' },
        }),
      });
      const payload = (await rzpRes.json().catch(() => ({}))) as {
        id?: string;
        short_url?: string;
        error?: { description?: string };
      };
      if (!rzpRes.ok || !payload.id) {
        res.status(502).json({ ok: false, error: payload.error?.description || 'Failed to create Razorpay payment link.' });
        return;
      }
      res.json({ ok: true, mode: 'live', paymentLinkId: payload.id, shortUrl: payload.short_url || '' });
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'Razorpay link request failed.' });
    }
  });

  app.post('/api/billing/confirm', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const gateway = sanitizeStr(body.gateway || 'razorpay', 16).toLowerCase();
    const requestedTier = sanitizeStr(body.planTier, 16) as 'pro' | 'team';
    if (requestedTier !== 'pro' && requestedTier !== 'team') {
      res.status(400).json({ ok: false, error: 'Invalid planTier.' });
      return;
    }

    if (gateway === 'stripe') {
      const stripeKey = process.env.STRIPE_SECRET_KEY?.trim() || '';
      const sessionId = sanitizeStr(body.sessionId || body.stripe_session_id, 160);
      if (!stripeKey || !sessionId) {
        res.status(400).json({ ok: false, error: 'Missing Stripe session ID or server key.' });
        return;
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
          res.status(502).json({ ok: false, error: session.error?.message || 'Unable to verify Stripe session.' });
          return;
        }
        const ownerRef = session.metadata?.uid || session.client_reference_id || '';
        if (ownerRef && ownerRef !== authCheck.uid) {
          res.status(403).json({ ok: false, error: 'Stripe session does not belong to current user.' });
          return;
        }
        if (session.payment_status !== 'paid' && session.status !== 'complete') {
          res.status(402).json({ ok: false, error: 'Stripe payment has not settled yet.' });
          return;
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
        billingLedgerMap.set(authCheck.uid, record);
        res.json({ ok: true, billing: record });
        return;
      } catch (err) {
        res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'Stripe verification failed.' });
        return;
      }
    }

    if (gateway === 'paypal') {
      const ppAuth = await getPayPalAccessToken();
      if (!ppAuth.ok) {
        res.status(503).json({ ok: false, error: ppAuth.error });
        return;
      }
      const subscriptionId = sanitizeStr(body.paypal_subscription_id || body.subscriptionId || body.subscription_id, 160);
      const orderId = sanitizeStr(body.paypal_order_id || body.orderId || body.token, 160);
      if (!subscriptionId && !orderId) {
        res.status(400).json({ ok: false, error: 'Missing PayPal order or subscription ID.' });
        return;
      }
      try {
        let verifiedTier: 'pro' | 'team' = requestedTier;
        if (subscriptionId) {
          const subRes = await fetch(`${ppAuth.apiBase}/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`, {
            headers: { Authorization: `Bearer ${ppAuth.token}` },
          });
          const sub = (await subRes.json().catch(() => ({}))) as { status?: string; custom_id?: string; message?: string };
          if (!subRes.ok || !['ACTIVE', 'APPROVED'].includes((sub.status || '').toUpperCase())) {
            res.status(402).json({ ok: false, error: sub.message || 'PayPal subscription is not active.' });
            return;
          }
          const [ownerRef, metaTier] = (sub.custom_id || '').split('|');
          if (ownerRef && ownerRef !== authCheck.uid) {
            res.status(403).json({ ok: false, error: 'PayPal subscription belongs to another account.' });
            return;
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
            res.status(402).json({ ok: false, error: orderData.message || 'PayPal order is not completed.' });
            return;
          }
          const [ownerRef, metaTier] = (orderData.purchase_units?.[0]?.custom_id || '').split('|');
          if (ownerRef && ownerRef !== authCheck.uid) {
            res.status(403).json({ ok: false, error: 'PayPal order belongs to another account.' });
            return;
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
        billingLedgerMap.set(authCheck.uid, record);
        res.json({ ok: true, billing: record });
        return;
      } catch (err) {
        res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'PayPal verification failed.' });
        return;
      }
    }

    // Razorpay verification
    const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';
    const razorpayPaymentId = sanitizeStr(body.razorpay_payment_id, 120);
    const razorpaySubscriptionId = sanitizeStr(body.razorpay_subscription_id, 120);
    const paymentLinkId = sanitizeStr(body.razorpay_payment_link_id, 120);
    const paymentLinkRefId = sanitizeStr(body.razorpay_payment_link_reference_id, 120);
    const paymentLinkStatus = sanitizeStr(body.razorpay_payment_link_status, 40);
    const razorpaySignature = sanitizeStr(body.razorpay_signature, 200);

    if (!keySecret || !razorpayPaymentId || !razorpaySignature) {
      res.status(400).json({ ok: false, error: 'Missing Razorpay verification fields or server secret.' });
      return;
    }
    const payloadToSign = paymentLinkId
      ? `${paymentLinkId}|${paymentLinkRefId}|${paymentLinkStatus}|${razorpayPaymentId}`
      : `${razorpayPaymentId}|${razorpaySubscriptionId}`;
    const expectedSig = crypto.createHmac('sha256', keySecret).update(payloadToSign, 'utf8').digest('hex');
    if (!timingSafeMatch(expectedSig.toLowerCase(), razorpaySignature.toLowerCase())) {
      res.status(403).json({ ok: false, error: 'Invalid Razorpay signature.' });
      return;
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
    billingLedgerMap.set(authCheck.uid, record);
    res.json({ ok: true, billing: record });
  });

  // 1c. Public Paid Booking Deposit checkout & verification
  app.post('/api/bookings/create-checkout', async (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const slug = sanitizeStr(body.slug, 64).toLowerCase();
    const gatewayRaw = sanitizeStr(body.gateway || 'razorpay', 16).toLowerCase();
    const gateway = ['razorpay', 'stripe', 'paypal'].includes(gatewayRaw)
      ? (gatewayRaw as 'razorpay' | 'stripe' | 'paypal')
      : 'razorpay';
    const guestName = sanitizeStr(body.guestName, 100);
    const guestEmail = normalizeEmailAddress(sanitizeStr(body.guestEmail, 254));
    if (!slug || !guestName || !EMAIL_RE.test(guestEmail)) {
      res.status(400).json({ ok: false, error: 'Valid booking slug, guest name, and email are required.' });
      return;
    }

    const profileFields = await fetchPublicFirestoreDoc('bookingProfiles', slug);
    const depositEnabled = Boolean(profileFields?.depositEnabled?.booleanValue);
    const isActive = profileFields ? Boolean(profileFields.isActive?.booleanValue) : true;
    const rawAmount =
      typeof profileFields?.depositAmount?.doubleValue === 'number'
        ? profileFields.depositAmount.doubleValue
        : typeof profileFields?.depositAmount?.integerValue === 'string'
        ? Number(profileFields.depositAmount.integerValue)
        : 0;
    const depositAmount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : 0;
    const depositCurrency: 'INR' | 'USD' =
      profileFields?.depositCurrency?.stringValue === 'USD' ? 'USD' : 'INR';
    const clinicTitle = profileFields?.portalBrandName?.stringValue || profileFields?.title?.stringValue || 'Clinic Consultation';

    if (!isActive || !depositEnabled || depositAmount <= 0) {
      res.status(400).json({ ok: false, error: 'Paid deposit is not enabled on this booking link.' });
      return;
    }

    const origin = `${req.protocol}://${req.get('host') || 'localhost:3000'}`;
    const appUrl = (process.env.APP_URL || origin).replace(/\/+$/, '');

    if (gateway === 'razorpay') {
      const basicAuth = getRazorpayDevAuthHeader();
      if (!basicAuth) {
        res.json({
          ok: true,
          mode: 'sandbox',
          gateway: 'razorpay',
          amount: depositAmount,
          currency: depositCurrency,
          paymentReference: `sandbox_rzp_${crypto.randomUUID().slice(0, 12)}`,
          detail: 'Razorpay keys not configured yet; confirmed via Sandbox deposit preview.',
        });
        return;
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
        res.status(502).json({ ok: false, error: payload.error?.description || 'Razorpay booking deposit failed.' });
        return;
      }
      res.json({
        ok: true,
        mode: 'live',
        gateway: 'razorpay',
        amount: depositAmount,
        currency: depositCurrency,
        paymentLinkId: payload.id,
        shortUrl: payload.short_url || '',
        checkoutUrl: payload.short_url || '',
      });
      return;
    }

    if (gateway === 'stripe') {
      const stripeKey = process.env.STRIPE_SECRET_KEY?.trim() || '';
      if (!stripeKey) {
        res.json({
          ok: true,
          mode: 'sandbox',
          gateway: 'stripe',
          amount: depositAmount,
          currency: depositCurrency,
          paymentReference: `sandbox_str_${crypto.randomUUID().slice(0, 12)}`,
          detail: 'Stripe key not configured yet; confirmed via Sandbox deposit preview.',
        });
        return;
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
        res.status(502).json({ ok: false, error: payload.error?.message || 'Stripe deposit checkout failed.' });
        return;
      }
      res.json({
        ok: true,
        mode: 'live',
        gateway: 'stripe',
        amount: depositAmount,
        currency: depositCurrency,
        sessionId: payload.id,
        shortUrl: payload.url,
        checkoutUrl: payload.url,
      });
      return;
    }

    const ppAuth = await getPayPalAccessToken();
    if (!ppAuth.ok) {
      res.json({
        ok: true,
        mode: 'sandbox',
        gateway: 'paypal',
        amount: depositAmount,
        currency: depositCurrency,
        paymentReference: `sandbox_pp_${crypto.randomUUID().slice(0, 12)}`,
        detail: 'PayPal credentials not configured yet; confirmed via Sandbox deposit preview.',
      });
      return;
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
      res.status(502).json({ ok: false, error: orderPayload.message || 'PayPal deposit order failed.' });
      return;
    }
    res.json({
      ok: true,
      mode: 'live',
      gateway: 'paypal',
      amount: orderAmount,
      currency: orderCurrency,
      orderId: orderPayload.id,
      shortUrl: approveLink,
      checkoutUrl: approveLink,
    });
  });

  app.post('/api/bookings/confirm-payment', async (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const slug = sanitizeStr(body.slug, 64).toLowerCase();
    const gateway = sanitizeStr(body.gateway, 16).toLowerCase();

    if (!slug) {
      res.status(400).json({ ok: false, error: 'Booking slug is required.' });
      return;
    }

    if (gateway === 'stripe') {
      const stripeKey = process.env.STRIPE_SECRET_KEY?.trim() || '';
      const sessionId = sanitizeStr(body.sessionId || body.stripe_session_id, 160);
      if (!stripeKey || !sessionId) {
        res.status(400).json({ ok: false, error: 'Missing Stripe session ID.' });
        return;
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
        res.status(402).json({ ok: false, error: 'Stripe deposit is not paid yet.' });
        return;
      }
      const depositAmt = (session.amount_total || 0) / 100;
      const depositCur = (session.currency || 'USD').toUpperCase() === 'INR' ? 'INR' : 'USD';
      res.json({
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
      return;
    }

    if (gateway === 'paypal') {
      const ppAuth = await getPayPalAccessToken();
      const orderId = sanitizeStr(body.paypal_order_id || body.orderId || body.token, 160);
      if (!ppAuth.ok || !orderId) {
        res.status(400).json({ ok: false, error: 'Missing PayPal order ID or credentials.' });
        return;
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
        res.status(402).json({ ok: false, error: 'PayPal deposit order is not completed.' });
        return;
      }
      res.json({ ok: true, verified: true, gateway: 'paypal', paymentGateway: 'paypal', paymentReference: orderData.id || orderId });
      return;
    }

    const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';
    const paymentId = sanitizeStr(body.razorpay_payment_id, 120);
    const linkId = sanitizeStr(body.razorpay_payment_link_id, 120);
    const refId = sanitizeStr(body.razorpay_payment_link_reference_id, 120);
    const status = sanitizeStr(body.razorpay_payment_link_status, 40);
    const sig = sanitizeStr(body.razorpay_signature, 200);
    if (!keySecret || !paymentId || !linkId || !sig) {
      res.status(400).json({ ok: false, error: 'Missing Razorpay deposit verification parameters.' });
      return;
    }
    const expectedSig = crypto
      .createHmac('sha256', keySecret)
      .update(`${linkId}|${refId}|${status}|${paymentId}`, 'utf8')
      .digest('hex');
    if (!timingSafeMatch(expectedSig.toLowerCase(), sig.toLowerCase())) {
      res.status(403).json({ ok: false, error: 'Invalid Razorpay deposit signature.' });
      return;
    }
    res.json({ ok: true, verified: true, gateway: 'razorpay', paymentGateway: 'razorpay', paymentReference: paymentId });
  });

  app.post('/api/admin/enquiries/register-claim', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    const isAdmin = await checkDevCallerIsAdmin(authCheck);
    if (!isAdmin) {
      res.status(403).json({ ok: false, error: 'Admin privileges required.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const applicantEmail = normalizeEmailAddress(sanitizeStr(body.applicantEmail, 254));
    const enquiryId = sanitizeStr(body.enquiryId, 128);
    const planTier = sanitizeStr(body.planTier, 16) as 'starter' | 'pro' | 'team';
    const assignedEmail = normalizeEmailAddress(sanitizeStr(body.assignedEmail, 254));
    const isCustomDomain = Boolean(body.isCustomDomain);
    const targetUid = sanitizeStr(body.targetUid, 128);

    if (!EMAIL_RE.test(applicantEmail) || !EMAIL_RE.test(assignedEmail) || !PLAN_LIMITS[planTier]) {
      res.status(400).json({ ok: false, error: 'Invalid claim payload.' });
      return;
    }

    if (targetUid) {
      routeRegistryMap.set(assignedEmail, { ownerUid: targetUid, isCustomDomain });
      const limits = PLAN_LIMITS[planTier];
      billingLedgerMap.set(targetUid, {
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
      approvedClaimsMap.set(applicantEmail, {
        applicantEmail,
        enquiryId,
        planTier,
        assignedEmail,
        isCustomDomain,
        updatedAt: new Date().toISOString(),
      });
    }
    res.json({ ok: true });
  });

  app.post('/api/billing/claim-approved', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok || !authCheck.emailVerified) {
      res.status(401).json({ ok: false, error: 'Verified authentication required.' });
      return;
    }
    const claim = approvedClaimsMap.get(authCheck.email) || null;
    if (!claim) {
      res.json({ ok: true, claimed: null });
      return;
    }
    approvedClaimsMap.delete(authCheck.email);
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
    billingLedgerMap.set(authCheck.uid, billing);
    routeRegistryMap.set(claim.assignedEmail, { ownerUid: authCheck.uid, isCustomDomain: claim.isCustomDomain });
    res.json({ ok: true, claimed: claim, billing });
  });

  app.post('/api/mailbox/sync-route', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const action = sanitizeStr(body.action || 'register', 16);
    const email = normalizeEmailAddress(sanitizeStr(body.email, 254));
    if (!EMAIL_RE.test(email)) {
      res.status(400).json({ ok: false, error: 'Valid email is required.' });
      return;
    }
    const isAdmin = await checkDevCallerIsAdmin(authCheck);
    const owned = await fetchDevUserMailboxRoutes(authCheck);
    const isOwnedByCaller = owned.some((r) => r.email === email);
    if (!isAdmin && !isOwnedByCaller) {
      res.status(403).json({ ok: false, error: 'Address is not owned by this user in Firestore.' });
      return;
    }
    if (action === 'remove') {
      routeRegistryMap.delete(email);
    } else {
      const targetOwnerUid =
        isAdmin && typeof body.ownerUid === 'string' && body.ownerUid.trim() ? body.ownerUid.trim() : authCheck.uid;
      routeRegistryMap.set(email, { ownerUid: targetOwnerUid, isCustomDomain: Boolean(body.isCustomDomain) });
    }
    res.json({ ok: true });
  });

  // 2. Outbound mail dispatch (Resend or Brevo, with local sandbox fallback)
  app.post('/api/mail/send', async (req: Request, res: Response) => {
    try {
      const authCheck = await verifyDevFirebaseAuth(req);
      if (!authCheck.ok) {
        res.status(401).json({ ok: false, error: authCheck.error });
        return;
      }
      if (!authCheck.emailVerified) {
        res.status(403).json({ ok: false, error: 'Verified email address required before sending mail.' });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const requestedProvider = sanitizeStr(body.provider || 'auto', 16);
      const fromName = sanitizeStr(body.fromName || 'Sunmedx Mail', 100);
      const fromEmail = normalizeEmailAddress(sanitizeStr(body.fromEmail, 254));
      const to = normalizeEmailAddress(sanitizeStr(body.to, 254));
      const subject = sanitizeStr(body.subject, 240);
      const text = sanitizeStr(body.text, 50000);
      const html = sanitizeServerEmailHtml(body.html);

      if (!['auto', 'resend', 'brevo', 'cloudflare'].includes(requestedProvider)) {
        res.status(400).json({ ok: false, error: 'Unsupported mail provider selection.' });
        return;
      }
      if (!EMAIL_RE.test(to) || !EMAIL_RE.test(fromEmail)) {
        res.status(400).json({ ok: false, error: 'Valid sender and recipient email addresses are required.' });
        return;
      }
      if (fromEmail.endsWith('@sunmedx.sbs')) {
        res.status(403).json({ ok: false, error: 'Root domain sunmedx.sbs is reserved and cannot be used as a sender address.' });
        return;
      }
      if (!subject) {
        res.status(400).json({ ok: false, error: 'Subject is required.' });
        return;
      }

      const isAdmin = await checkDevCallerIsAdmin(authCheck);
      if (!isAdmin) {
        const owned = await fetchDevUserMailboxRoutes(authCheck);
        if (!owned.some((r) => r.email === fromEmail)) {
          res.status(403).json({ ok: false, error: 'You can only send from a mailbox address assigned to your account.' });
          return;
        }
      }

      const resendKey = process.env.RESEND_API_KEY?.trim() || '';
      const brevoKey = process.env.BREVO_API_KEY?.trim() || '';

      let chosen: 'resend' | 'brevo' | 'local_sandbox' = 'local_sandbox';
      if (requestedProvider === 'resend' && resendKey) chosen = 'resend';
      else if (requestedProvider === 'brevo' && brevoKey) chosen = 'brevo';
      else if (requestedProvider === 'auto') {
        if (resendKey) chosen = 'resend';
        else if (brevoKey) chosen = 'brevo';
      }

      const wrappedHtml = html ? wrapOutboundEmailHtml(html) : '';

      if (chosen === 'resend') {
        const effectiveFromEmail = process.env.RESEND_FROM_EMAIL?.trim() || fromEmail;
        const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
        const resendAttachments = rawAttachments
          .filter((item): item is { filename: string; contentText: string; mimeType?: string } =>
            Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).filename === 'string')
          )
          .map((item) => normalizeDevOutboundAttachment(item))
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
          res.status(502).json({
            ok: false,
            providerUsed: 'resend',
            error: typeof payload.message === 'string' ? payload.message : 'Resend rejected the outbound request.',
          });
          return;
        }

        res.json({
          ok: true,
          mode: 'live',
          providerUsed: 'resend',
          externalId: typeof payload.id === 'string' ? payload.id : undefined,
          detail: `Dispatched live via Resend to ${to}.`,
        });
        return;
      }

      if (chosen === 'brevo') {
        const effectiveFromEmail = fromEmail || process.env.BREVO_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs';
        const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
        const brevoAttachments = rawAttachments
          .filter((item): item is { filename: string; contentText: string; mimeType?: string } =>
            Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).filename === 'string')
          )
          .map((item) => normalizeDevOutboundAttachment(item))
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
          res.status(502).json({
            ok: false,
            providerUsed: 'brevo',
            error: typeof payload.message === 'string' ? payload.message : 'Brevo rejected the outbound request.',
          });
          return;
        }

        const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
        res.json({
          ok: true,
          mode: 'live',
          providerUsed: 'brevo',
          externalId: messageId || undefined,
          detail: `Accepted by Brevo (${effectiveFromEmail}) for ${to}${messageId ? ` · ID: ${messageId}` : ''}.`,
        });
        return;
      }

      // Graceful local sandbox fallback when provider API keys are not yet configured
      res.json({
        ok: true,
        mode: 'sandbox',
        providerUsed: 'local_sandbox',
        detail:
          requestedProvider === 'auto'
            ? 'No Resend or Brevo API key configured yet; saved in Sunmedx Sent folder (sandbox mode).'
            : `${requestedProvider.toUpperCase()} API key not configured; saved in Sunmedx Sent folder (sandbox mode).`,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to process outbound mail request.',
      });
    }
  });

  // 2b. Campaign batch relay + one-click unsubscribe (Phase 1 active: Brevo/Resend/Sandbox; Phase 2-3: Amazon SES / Cloudflare Paid)
  type DevCampaignRelayDriverId = 'resend' | 'brevo' | 'cloudflare' | 'local_sandbox';

  const escapeServerHtml = (str: string): string =>
    str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const getDevCampaignUnsubscribeSecret = (): string =>
    process.env.INBOUND_WEBHOOK_SECRET?.trim() ||
    process.env.BREVO_WEBHOOK_SECRET?.trim() ||
    process.env.VITE_FIREBASE_API_KEY?.trim() ||
    process.env.FIREBASE_API_KEY?.trim() ||
    'sunmedx-campaign-unsub-v1';

  const createDevUnsubscribeToken = (ownerUid: string, email: string, campaignId: string): string => {
    const encoded = Buffer.from(
      JSON.stringify({
        u: sanitizeStr(ownerUid, 128),
        e: normalizeEmailAddress(email),
        c: sanitizeStr(campaignId, 128),
      }),
      'utf8'
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', getDevCampaignUnsubscribeSecret()).update(encoded).digest('hex');
    return `${encoded}.${sig}`;
  };

  const verifyDevUnsubscribeToken = (
    token: string
  ): { ownerUid: string; email: string; campaignId: string } | null => {
    const parts = token.trim().split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const expectedSig = crypto
      .createHmac('sha256', getDevCampaignUnsubscribeSecret())
      .update(parts[0])
      .digest('hex');
    if (!timingSafeMatch(expectedSig, parts[1].toLowerCase())) return null;
    try {
      const parsed = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {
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
  };

  const interpolateDevCampaignTemplate = (
    templateStr: string,
    recipient: { email: string; name: string; company: string; senderName?: string },
    escapeValues: boolean
  ): string => {
    const rawName = recipient.name.trim() || 'there';
    const rawCompany = recipient.company.trim() || 'your team';
    const rawEmail = recipient.email.trim();
    const rawSender = (recipient.senderName || '').trim() || 'Sunmedx Care Team';
    const rawDate = new Date().toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    const safeName = escapeValues ? escapeServerHtml(rawName) : rawName;
    const safeCompany = escapeValues ? escapeServerHtml(rawCompany) : rawCompany;
    const safeEmail = escapeValues ? escapeServerHtml(rawEmail) : rawEmail;
    const safeSender = escapeValues ? escapeServerHtml(rawSender) : rawSender;
    const safeDate = escapeValues ? escapeServerHtml(rawDate) : rawDate;
    return templateStr
      .replace(/\{\{\s*name\s*\}\}/gi, safeName)
      .replace(/\{\{\s*company\s*\}\}/gi, safeCompany)
      .replace(/\{\{\s*email\s*\}\}/gi, safeEmail)
      .replace(/\{\{\s*sender_name\s*\}\}/gi, safeSender)
      .replace(/\{\{\s*date\s*\}\}/gi, safeDate);
  };

  const dispatchDevCampaignViaRelayDriver = async (params: {
    requestedProvider: 'auto' | 'resend' | 'brevo' | 'cloudflare';
    fromName: string;
    fromEmail: string;
    toEmail: string;
    subject: string;
    text: string;
    html: string;
    unsubscribeUrl: string;
  }): Promise<{
    ok: boolean;
    mode: 'live' | 'sandbox';
    providerUsed: DevCampaignRelayDriverId;
    externalId?: string;
    detail?: string;
    error?: string;
    planRestricted?: boolean;
  }> => {
    const resendKey = process.env.RESEND_API_KEY?.trim() || '';
    const brevoKey = process.env.BREVO_API_KEY?.trim() || '';

    let chosen: DevCampaignRelayDriverId = 'local_sandbox';
    if (params.requestedProvider === 'resend' && resendKey) chosen = 'resend';
    else if (params.requestedProvider === 'brevo' && brevoKey) chosen = 'brevo';
    else if (params.requestedProvider === 'auto') {
      if (brevoKey) chosen = 'brevo';
      else if (resendKey) chosen = 'resend';
    }

    const wrappedHtml = params.html ? wrapOutboundEmailHtml(params.html) : '';

    if (chosen === 'resend') {
      const effectiveFromEmail = process.env.RESEND_FROM_EMAIL?.trim() || params.fromEmail;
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
      const effectiveFromEmail = params.fromEmail || process.env.BREVO_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs';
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

    return {
      ok: true,
      mode: 'sandbox',
      providerUsed: 'local_sandbox',
      detail:
        params.requestedProvider === 'cloudflare'
          ? 'Cloudflare Email Sending binding runs in production Workers (saved in local sandbox mode).'
          : 'No live relay API key configured yet; recorded in sandbox campaign log.',
    };
  };

  const recentDevBookingConfirmations = new Map<string, number>();

  const formatDevSlotClock = (minutes: number): string => {
    const clamped = Math.max(0, Math.min(1439, Math.round(minutes)));
    const h = Math.floor(clamped / 60);
    const m = clamped % 60;
    const suffix = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
  };

  app.post('/api/bookings/send-confirmation', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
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
        res.status(400).json({ ok: false, error: 'Valid booking slug is required.' });
        return;
      }
      if (!/^[a-zA-Z0-9_-]{3,64}$/.test(bookingId)) {
        res.status(400).json({ ok: false, error: 'Valid booking reference is required.' });
        return;
      }
      if (!guestName || !EMAIL_RE.test(guestEmail)) {
        res.status(400).json({ ok: false, error: 'Valid guest name and email are required.' });
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        res.status(400).json({ ok: false, error: 'Valid appointment date is required.' });
        return;
      }
      if (!Number.isInteger(startMinutes) || startMinutes < 0 || startMinutes > 1439) {
        res.status(400).json({ ok: false, error: 'Valid appointment start time is required.' });
        return;
      }
      if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 120) {
        res.status(400).json({ ok: false, error: 'Valid appointment duration is required.' });
        return;
      }

      const now = Date.now();
      for (const [key, ts] of recentDevBookingConfirmations.entries()) {
        if (now - ts > 24 * 60 * 60 * 1000) recentDevBookingConfirmations.delete(key);
      }
      const dedupeKey = `${slug}:${bookingId}`;
      if (recentDevBookingConfirmations.has(dedupeKey)) {
        res.json({
          ok: true,
          deduped: true,
          mode: 'sandbox',
          detail: 'Confirmation email already queued for this booking.',
        });
        return;
      }

      const rawFrom =
        process.env.BREVO_FROM_EMAIL?.trim() ||
        process.env.RESEND_FROM_EMAIL?.trim() ||
        'noreply@mail.sunmedx.sbs';
      const fromEmail =
        rawFrom && EMAIL_RE.test(rawFrom) && !rawFrom.toLowerCase().endsWith('@sunmedx.sbs')
          ? rawFrom.toLowerCase()
          : 'noreply@mail.sunmedx.sbs';

      const clock = formatDevSlotClock(startMinutes);
      const endClock = formatDevSlotClock(startMinutes + durationMinutes);
      const paymentNote =
        paymentStatus === 'paid' && Number.isFinite(paymentAmount) && paymentAmount > 0
          ? `Paid ${paymentCurrency} ${Math.round(paymentAmount)}${paymentReference ? ` (${paymentReference})` : ''}`
          : '';

      const rows: Array<[string, string]> = [
        ['Appointment', escapeServerHtml(title)],
        ['Date', escapeServerHtml(dateStr)],
        ['Time', `${clock} – ${endClock} (${escapeServerHtml(guestTimezone)})`],
        ['Duration', `${durationMinutes} minutes`],
        ['Host', escapeServerHtml(hostName)],
        ['Reference', escapeServerHtml(bookingId)],
      ];
      if (paymentNote) rows.push(['Deposit', escapeServerHtml(paymentNote)]);
      if (notes) rows.push(['Notes', escapeServerHtml(notes)]);

      const rowsHtml = rows
        .map(
          ([label, value]) =>
            `<tr><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#64748b;font-size:13px;width:120px;">${label}</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#0f172a;font-size:13px;font-weight:600;">${value}</td></tr>`
        )
        .join('');

      const html = [
        `<p style="margin:0 0 12px 0;font-size:15px;font-weight:700;color:#211D70;">Appointment Confirmed</p>`,
        `<p style="margin:0 0 12px 0;color:#334155;">Hello ${escapeServerHtml(guestName)},</p>`,
        `<p style="margin:0 0 16px 0;color:#334155;">Your appointment with <strong>${escapeServerHtml(hostName)}</strong> is confirmed. We look forward to meeting you.</p>`,
        `<table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;margin:0 0 16px 0;">${rowsHtml}</table>`,
        `<p style="margin:0 0 12px 0;color:#475569;font-size:13px;">Please arrive or join <strong>5 minutes prior</strong> to your scheduled time. Reply directly to the clinic if you need to reschedule.</p>`,
        `<p style="margin:0;color:#334155;">Warm regards,<br/>${escapeServerHtml(hostName)}</p>`,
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
      const dispatch = await dispatchDevCampaignViaRelayDriver({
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
        recentDevBookingConfirmations.set(dedupeKey, now);
      }
      res.status(dispatch.ok ? 200 : 502).json({
        ok: dispatch.ok,
        mode: dispatch.mode,
        providerUsed: dispatch.providerUsed,
        detail: dispatch.detail,
        error: dispatch.error,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to send confirmation email.',
      });
    }
  });

  app.post('/api/campaigns/send-batch', async (req: Request, res: Response) => {
    try {
      const authCheck = await verifyDevFirebaseAuth(req);
      if (!authCheck.ok) {
        res.status(401).json({ ok: false, error: authCheck.error });
        return;
      }
      if (!authCheck.emailVerified) {
        res.status(403).json({ ok: false, error: 'Verified email address required before sending campaigns.' });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const requestedProviderRaw = sanitizeStr(body.provider || 'auto', 16);
      const requestedProvider = (['auto', 'resend', 'brevo', 'cloudflare'].includes(requestedProviderRaw)
        ? requestedProviderRaw
        : 'auto') as 'auto' | 'resend' | 'brevo' | 'cloudflare';
      const campaignId = sanitizeStr(body.campaignId || crypto.randomUUID(), 128);
      const fromName = sanitizeStr(body.fromName || 'Sunmedx Clinic', 100);
      const fromEmail = normalizeEmailAddress(sanitizeStr(body.fromEmail, 254));
      const subjectTemplate = sanitizeStr(body.subject, 240);
      const textTemplate = sanitizeStr(body.text, 50000);
      const htmlTemplate = sanitizeServerEmailHtml(body.html);
      const includeUnsubscribe = body.includeUnsubscribe !== false;

      if (!EMAIL_RE.test(fromEmail)) {
        res.status(400).json({ ok: false, error: 'Valid sender email address is required.' });
        return;
      }
      if (fromEmail.endsWith('@sunmedx.sbs')) {
        res.status(403).json({ ok: false, error: 'Root domain sunmedx.sbs is reserved and cannot be used as a sender address.' });
        return;
      }
      if (!subjectTemplate) {
        res.status(400).json({ ok: false, error: 'Campaign subject is required.' });
        return;
      }

      const isAdmin = await checkDevCallerIsAdmin(authCheck);
      if (!isAdmin) {
        const owned = await fetchDevUserMailboxRoutes(authCheck);
        if (!owned.some((r) => r.email === fromEmail)) {
          res.status(403).json({ ok: false, error: 'You can only send campaigns from a mailbox address assigned to your account.' });
          return;
        }
      }

      const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];
      if (rawRecipients.length === 0 || rawRecipients.length > 25) {
        res.status(400).json({ ok: false, error: 'Each campaign batch must contain between 1 and 25 recipients.' });
        return;
      }

      const optOutMap = campaignOptOutsMap.get(authCheck.uid);
      const proto = req.header('x-forwarded-proto') || req.protocol || 'http';
      const host = req.header('host') || 'localhost:3000';
      const baseAppUrl = (process.env.APP_URL?.trim() || `${proto}://${host}`).replace(/\/+$/, '');

      const seen = new Set<string>();
      const results: Array<{
        email: string;
        status: 'sent' | 'skipped_unsubscribed' | 'failed';
        mode?: 'live' | 'sandbox';
        providerUsed: DevCampaignRelayDriverId;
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

        if (optOutMap?.has(toEmail)) {
          results.push({
            email: toEmail,
            status: 'skipped_unsubscribed',
            providerUsed: 'local_sandbox',
            detail: 'Recipient previously unsubscribed via one-click link.',
          });
          continue;
        }

        const recipientCtx = { email: toEmail, name, company, senderName: fromName };
        const resolvedSubject = interpolateDevCampaignTemplate(subjectTemplate, recipientCtx, false);
        let resolvedText = interpolateDevCampaignTemplate(textTemplate, recipientCtx, false);
        let resolvedHtml = htmlTemplate ? interpolateDevCampaignTemplate(htmlTemplate, recipientCtx, true) : '';

        let unsubscribeUrl = '';
        if (includeUnsubscribe) {
          const token = createDevUnsubscribeToken(authCheck.uid, toEmail, campaignId);
          unsubscribeUrl = `${baseAppUrl}/api/campaigns/unsubscribe?token=${encodeURIComponent(token)}`;
          resolvedText = `${resolvedText}\n\n---\nUnsubscribe from future updates: ${unsubscribeUrl}`.trim();
          const baseInnerHtml =
            resolvedHtml ||
            `<p style="margin:0 0 12px 0;">${escapeServerHtml(interpolateDevCampaignTemplate(textTemplate, recipientCtx, false)).replace(/\n/g, '<br/>')}</p>`;
          resolvedHtml = `${baseInnerHtml}<hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0 14px 0;"/><p style="font-size:12px;color:#64748b;margin:0;">Sent by ${escapeServerHtml(fromName)} · <a href="${escapeServerHtml(unsubscribeUrl)}" style="color:#211D70;text-decoration:underline;">Unsubscribe from future emails</a></p>`;
        }

        const dispatchRes = await dispatchDevCampaignViaRelayDriver({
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

      res.json({
        ok: true,
        driverArchitecture: {
          activeProvider,
          phase: 'phase1_active',
          upgradeTargets: ['amazon_ses', 'cloudflare_paid'],
        },
        results,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Campaign batch dispatch failed.',
      });
    }
  });

  const handleDevCampaignUnsubscribe = (req: Request, res: Response) => {
    const token = sanitizeStr(req.query.token || '', 1024);
    const verified = verifyDevUnsubscribeToken(token);
    if (!verified) {
      res
        .status(400)
        .type('html')
        .send(
          `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><title>Invalid Unsubscribe Link</title></head><body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;padding:48px 20px;"><div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;"><h1 style="font-size:18px;margin:0 0 8px 0;color:#211D70;">Invalid or expired link</h1><p style="font-size:14px;color:#475569;margin:0;">This unsubscribe link could not be verified. Please reply directly to the sender to opt out.</p></div></body></html>`
        );
      return;
    }

    let ownerMap = campaignOptOutsMap.get(verified.ownerUid);
    if (!ownerMap) {
      ownerMap = new Map<string, string>();
      campaignOptOutsMap.set(verified.ownerUid, ownerMap);
    }
    ownerMap.set(verified.email, new Date().toISOString());

    res
      .status(200)
      .type('html')
      .send(
        `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><title>Unsubscribed — Sunmedx Email</title></head><body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;padding:48px 20px;"><div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;"><h1 style="font-size:18px;margin:0 0 8px 0;color:#211D70;">You have been unsubscribed</h1><p style="font-size:14px;color:#475569;margin:0 0 12px 0;"><strong>${escapeServerHtml(verified.email)}</strong> will no longer receive campaign updates from this sender.</p><p style="font-size:12px;color:#64748b;margin:0;">Preference saved immediately.</p></div></body></html>`
      );
  };

  app.get('/api/campaigns/unsubscribe', handleDevCampaignUnsubscribe);
  app.post('/api/campaigns/unsubscribe', handleDevCampaignUnsubscribe);

  app.get('/api/campaigns/opt-outs', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error, optOuts: [] });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.', optOuts: [] });
      return;
    }
    const ownerMap = campaignOptOutsMap.get(authCheck.uid);
    const optOuts = ownerMap
      ? Array.from(ownerMap.entries()).map(([email, unsubscribedAt]) => ({ email, unsubscribedAt }))
      : [];
    res.json({ ok: true, optOuts });
  });

  // 2d. Gemini AI Mail Copilot (Pro/Team + Super Admins)
  app.post('/api/ai/mail-assist', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified email address required.' });
      return;
    }

    const isAdmin = await checkDevCallerIsAdmin(authCheck);
    const memBilling = billingLedgerMap.get(authCheck.uid);
    const fsSub = await fetchUserSubscriptionTierFromFirestore(authCheck);
    const hasPaidPlan =
      isAdmin ||
      (memBilling && (memBilling.planTier === 'pro' || memBilling.planTier === 'team') && memBilling.billingStatus === 'active') ||
      (fsSub && (fsSub.planTier === 'pro' || fsSub.planTier === 'team') && fsSub.billingStatus === 'active');

    if (!hasPaidPlan) {
      res.status(403).json({
        ok: false,
        upgradeRequired: true,
        error: 'AI Mail Copilot (Smart Summaries, Reply Drafts & Priority Triage) is available on Pro and Team plans.',
      });
      return;
    }

    const geminiKey = process.env.GEMINI_API_KEY?.trim() || '';
    if (!geminiKey) {
      res.status(503).json({
        ok: false,
        error: 'GEMINI_API_KEY is not configured on the server. Add it in Settings -> Secrets to enable AI Mail Copilot.',
      });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const mode = sanitizeStr(body.task || body.mode, 24) as 'summarize' | 'draft_reply' | 'triage';
    const tone = sanitizeStr(body.tone || 'concise', 24) as 'concise' | 'clinical' | 'warm';
    const subject = sanitizeStr(body.subject, 240);
    const fromName = sanitizeStr(body.fromName, 100);
    const fromEmail = sanitizeStr(body.fromEmail, 254);
    const bodyText = sanitizeStr(body.bodyText, 15000);

    if (!['summarize', 'draft_reply', 'triage'].includes(mode)) {
      res.status(400).json({ ok: false, error: 'Unsupported AI mode.' });
      return;
    }
    if (!subject && !bodyText) {
      res.status(400).json({ ok: false, error: 'Email subject or body is required.' });
      return;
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
          res.status(502).json({ ok: false, error: 'Gemini returned an empty summary.' });
          return;
        }
        res.json({ ok: true, mode, summary });
        return;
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
        res.json({
          ok: true,
          mode,
          priority,
          category,
          summary: sanitizeStr(parsed.summary || '', 1000),
        });
        return;
      }

      // draft_reply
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
      res.json({
        ok: true,
        mode,
        subject: replySubject,
        replySubject,
        replyText: sanitizeStr(parsed.replyText || '', 50000),
        replyHtml: sanitizeServerEmailHtml(parsed.replyHtml || ''),
      });
    } catch (err) {
      res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Gemini AI Mail Copilot request failed.',
      });
    }
  });

  // 2b. Portal Enquiry / Domain Onboarding Request (logs to Super Admin inbox + optional relay confirmation)
  app.post('/api/enquiry', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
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
        res.status(400).json({ ok: false, error: 'Please enter a valid full name and email address.' });
        return;
      }
      if (domain === 'sunmedx.sbs') {
        res.status(400).json({ ok: false, error: 'Root domain sunmedx.sbs is reserved. Use mail.sunmedx.sbs or another custom domain.' });
        return;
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

      inboundQueue.unshift({
        id: crypto.randomUUID(),
        fromEmail: email,
        fromName: `${fullName} (Domain Enquiry)`,
        toEmail: 'alerts@mail.sunmedx.sbs',
        subject: `Domain Enquiry: ${requestedPrefix}@${domain} (${PLAN_LIMITS[requestedTier].label})`,
        bodyText: summaryText,
        isSpam: false,
        receivedAt: new Date().toISOString(),
      });
      if (inboundQueue.length > 50) inboundQueue.length = 50;

      const brevoKey = process.env.BREVO_API_KEY?.trim() || '';
      const resendKey = process.env.RESEND_API_KEY?.trim() || '';

      if (brevoKey) {
        const senderEmail = process.env.BREVO_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs';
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
          res.json({
            ok: true,
            mode: 'live',
            detail: `Enquiry submitted for review. Confirmation sent to ${email}.`,
          });
          return;
        }
      }

      if (resendKey) {
        const senderEmail = process.env.RESEND_FROM_EMAIL?.trim() || 'noreply@mail.sunmedx.sbs';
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
          res.json({
            ok: true,
            mode: 'live',
            detail: `Enquiry submitted for review. Confirmation sent to ${email}.`,
          });
          return;
        }
      }

      res.json({
        ok: true,
        mode: 'sandbox',
        detail: `Enquiry logged for manual review (${requestedPrefix}@${domain}).`,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to submit enquiry.',
      });
    }
  });

  const queryDevDnsRecords = async (name: string, type: 'TXT' | 'MX' | 'CNAME'): Promise<string[]> => {
    try {
      const r = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
        { headers: { Accept: 'application/dns-json' } }
      );
      if (!r.ok) return [];
      const json = (await r.json()) as { Answer?: Array<{ data?: string }> };
      if (!Array.isArray(json.Answer)) return [];
      return json.Answer.map((a) => String(a.data || '').replace(/^"|"$/g, '').replace(/"\s*"/g, '').trim()).filter(Boolean);
    } catch {
      return [];
    }
  };

  app.get('/api/mail/deliverability-check', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.' });
      return;
    }
    const domain = sanitizeStr(req.query.domain || 'mail.sunmedx.sbs', 120).toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) {
      res.status(400).json({ ok: false, error: 'Valid domain name required.' });
      return;
    }
    const isAdmin = await checkDevCallerIsAdmin(authCheck);
    if (!isAdmin) {
      const owned = await fetchDevUserMailboxRoutes(authCheck);
      if (!owned.some((r) => r.email.endsWith(`@${domain}`)) && domain !== 'mail.sunmedx.sbs') {
        res.status(403).json({ ok: false, error: 'Domain check requires ownership or admin access.' });
        return;
      }
    }

    const [txtRoot, mxRoot, dmarcTxt, dkim1Txt, dkim2Txt, dkim1Cname, dkim2Cname] = await Promise.all([
      queryDevDnsRecords(domain, 'TXT'),
      queryDevDnsRecords(domain, 'MX'),
      queryDevDnsRecords(`_dmarc.${domain}`, 'TXT'),
      queryDevDnsRecords(`brevo1._domainkey.${domain}`, 'TXT'),
      queryDevDnsRecords(`brevo2._domainkey.${domain}`, 'TXT'),
      queryDevDnsRecords(`brevo1._domainkey.${domain}`, 'CNAME'),
      queryDevDnsRecords(`brevo2._domainkey.${domain}`, 'CNAME'),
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

    const brevoKey = process.env.BREVO_API_KEY?.trim() || '';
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
          brevoDomainVerified = matched ? Boolean(matched.verified) : false;
          brevoDomainAuthenticated = matched ? Boolean(matched.authenticated) : false;
        }
        if (sndRes.ok) {
          const sndJson = (await sndRes.json()) as { senders?: Array<{ email?: string; active?: boolean }> };
          brevoSenders = (sndJson.senders || [])
            .filter((s) => s.email)
            .slice(0, 20)
            .map((s) => ({ email: String(s.email), active: Boolean(s.active) }));
        }
        brevoAccountStatus = accRes.ok ? 'active' : `http_${accRes.status}`;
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

    res.json({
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
  });

  // 2c. Brevo Outbound Transactional Events & Webhook receiver
  app.get('/api/mail/brevo-events', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error, events: [] });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.', events: [] });
      return;
    }
    const isAdmin = await checkDevCallerIsAdmin(authCheck);
    const ownedRoutes = isAdmin ? [] : await fetchDevUserMailboxRoutes(authCheck);
    if (!isAdmin && ownedRoutes.length === 0) {
      res.status(403).json({ ok: false, error: 'No active mailbox routes found for this account.', events: [] });
      return;
    }
    const brevoKey = process.env.BREVO_API_KEY?.trim() || '';
    if (!brevoKey) {
      res.status(400).json({
        ok: false,
        error: 'Brevo relay is not configured.',
        events: [],
      });
      return;
    }
    try {
      const filterEmail = normalizeEmailAddress(sanitizeStr(req.query.email || '', 254));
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
        res.status(502).json({
          ok: false,
          error: payload.message || 'Unable to fetch events from Brevo API.',
          events: [],
        });
        return;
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
      res.json({ ok: true, events });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Brevo events fetch failed.',
        events: [],
      });
    }
  });

  app.post('/api/webhooks/brevo', (req: Request, res: Response) => {
    const expectedSecret = process.env.BREVO_WEBHOOK_SECRET?.trim() || '';
    if (!expectedSecret) {
      res.status(503).json({ ok: false, error: 'Brevo webhook receiver is not enabled.' });
      return;
    }
    const authHeader = sanitizeStr(req.header('authorization') || '', 256).replace(/^Bearer\s+/i, '').trim();
    const provided =
      sanitizeStr(req.header('x-brevo-secret') || req.header('x-webhook-secret') || '', 256) ||
      authHeader;
    if (!provided || !timingSafeMatch(expectedSecret, provided)) {
      res.status(401).json({ ok: false, error: 'Invalid Brevo webhook secret.' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const event = sanitizeStr(body.event || 'unknown', 40);
    const email = sanitizeStr(body.email || '', 254);
    const subject = sanitizeStr(body.subject || '', 240);
    const messageId = sanitizeStr(body['message-id'] || body.messageId || '', 200);

    res.json({
      ok: true,
      received: true,
      event,
      email,
      subject,
      messageId,
      receivedAt: new Date().toISOString(),
    });
  });

  // 3. Inbound Cloudflare Email Routing Worker Webhook
  app.post('/api/webhooks/inbound-email', (req: Request, res: Response) => {
    const expectedSecret = process.env.INBOUND_WEBHOOK_SECRET?.trim() || '';
    const providedSecret = sanitizeStr(req.header('x-webhook-secret') || '', 256);

    if (!expectedSecret) {
      res.status(503).json({ ok: false, error: 'Inbound webhook receiver is not enabled.' });
      return;
    }
    if (!providedSecret || !timingSafeMatch(expectedSecret, providedSecret)) {
      res.status(401).json({ ok: false, error: 'Invalid webhook secret.' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const fromEmail = sanitizeStr(body.fromEmail || body.from, 254);
    const fromName = sanitizeStr(body.fromName || fromEmail.split('@')[0] || 'External Sender', 100);
    const toEmail = normalizeEmailAddress(sanitizeStr(body.toEmail || body.to, 254));
    const subject = sanitizeStr(body.subject || '(No Subject)', 240);
    const bodyText = sanitizeStr(body.bodyText || body.text || '', 50000);
    const bodyHtml = sanitizeServerEmailHtml(body.bodyHtml || body.html || '');
    const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
    const attachments: InboundAttachmentItem[] = rawAttachments
      .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
      .map((a) => ({
        filename: sanitizeStr(a.filename || 'attachment', 160) || 'attachment',
        mimeType: sanitizeStr(a.mimeType || 'application/octet-stream', 120) || 'application/octet-stream',
        sizeBytes: Math.max(0, Math.min(750000, Math.round(Number(a.sizeBytes || 0)))),
        contentText: typeof a.contentText === 'string' ? a.contentText.slice(0, 740000) : '',
        truncated: Boolean(a.truncated),
      }));

    if (!EMAIL_RE.test(fromEmail) || !EMAIL_RE.test(toEmail)) {
      res.status(400).json({ ok: false, error: 'Valid fromEmail and toEmail are required.' });
      return;
    }

    const event: InboundWebhookEvent = {
      id: crypto.randomUUID(),
      fromEmail,
      fromName,
      toEmail,
      subject,
      bodyText,
      bodyHtml,
      attachments,
      isSpam: /^\s*(\[spam\]|\*\*\*spam\*\*\*)/i.test(subject),
      receivedAt: new Date().toISOString(),
    };

    inboundQueue.unshift(event);
    if (inboundQueue.length > 50) {
      inboundQueue.length = 50;
    }

    res.status(202).json({ ok: true, id: event.id, queued: true });
  });

  app.post('/api/webhooks/test-inbound', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const fromEmail = sanitizeStr(body.fromEmail || 'referrals@partnerclinic.org', 254);
    const fromName = sanitizeStr(body.fromName || 'Partner Referral Desk', 100);
    const toEmail = normalizeEmailAddress(sanitizeStr(body.toEmail, 254));
    const subject = sanitizeStr(body.subject || 'Inbound Test', 240);
    const bodyText = sanitizeStr(body.bodyText || '', 50000);

    if (!EMAIL_RE.test(fromEmail) || !EMAIL_RE.test(toEmail)) {
      res.status(400).json({ ok: false, error: 'Valid fromEmail and toEmail are required.' });
      return;
    }

    const isAdmin = await checkDevCallerIsAdmin(authCheck);
    if (!isAdmin) {
      const owned = await fetchDevUserMailboxRoutes(authCheck);
      if (!owned.some((r) => r.email === toEmail)) {
        res.status(403).json({ ok: false, error: 'You can only test inbound delivery to your own assigned mailbox.' });
        return;
      }
    }

    const event: InboundWebhookEvent = {
      id: crypto.randomUUID(),
      fromEmail,
      fromName,
      toEmail,
      subject,
      bodyText,
      isSpam: /^\s*(\[spam\]|\*\*\*spam\*\*\*)/i.test(subject),
      receivedAt: new Date().toISOString(),
    };

    inboundQueue.unshift(event);
    if (inboundQueue.length > 50) {
      inboundQueue.length = 50;
    }

    res.status(202).json({ ok: true, id: event.id, queued: true });
  });

  app.get('/api/webhooks/inbound-events', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error, events: [] });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.', events: [] });
      return;
    }
    const isVisible = await getCallerVisiblePredicate(authCheck);
    res.json({ events: inboundQueue.filter(isVisible) });
  });

  app.post('/api/webhooks/inbound-events/ack', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.' });
      return;
    }
    const isVisible = await getCallerVisiblePredicate(authCheck);
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const idSet = new Set(ids.filter((id: unknown): id is string => typeof id === 'string'));
    for (let i = inboundQueue.length - 1; i >= 0; i--) {
      if (idSet.has(inboundQueue[i].id) && isVisible(inboundQueue[i])) {
        inboundQueue.splice(i, 1);
      }
    }
    res.json({ ok: true, remaining: inboundQueue.filter(isVisible).length });
  });

  app.get('/api/admin/inbound-diagnostics', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    if (!authCheck.emailVerified) {
      res.status(403).json({ ok: false, error: 'Verified authentication required.' });
      return;
    }
    const isAdmin = await checkDevCallerIsAdmin(authCheck);
    if (!isAdmin) {
      res.status(403).json({ ok: false, error: 'Super Admin access required.' });
      return;
    }
    const targetEmail = normalizeEmailAddress(sanitizeStr(req.query.email || 'info@mail.sunmedx.sbs', 254));
    const targetDomain = targetEmail.includes('@') ? targetEmail.split('@')[1] : 'mail.sunmedx.sbs';
    const [mxDomain, mxRoot] = await Promise.all([
      queryDevDnsRecords(targetDomain, 'MX'),
      targetDomain === 'sunmedx.sbs' ? Promise.resolve([]) : queryDevDnsRecords('sunmedx.sbs', 'MX'),
    ]);
    const routeMatch = targetEmail ? routeRegistryMap.get(targetEmail) || null : null;
    const hasCloudflareMx = mxDomain.some((m) => m.toLowerCase().includes('mx.cloudflare.net'));
    const matching = inboundQueue.filter((e) => normalizeEmailAddress(e.toEmail) === targetEmail);
    const issues: string[] = [];
    if (!hasCloudflareMx) {
      issues.push(`MX records for ${targetDomain} do not point to Cloudflare Email Routing (mx.cloudflare.net).`);
    }
    if (targetDomain.includes('.') && targetDomain.split('.').length >= 3) {
      issues.push(
        `${targetDomain} is a subdomain: Cloudflare Email Routing Catch-all ONLY covers the apex domain. Enable ${targetDomain} under Email Routing -> Settings -> Subdomains AND add an explicit Custom Address rule (${targetEmail} -> Send to a Worker: sunmedx-email).`
      );
    }
    if (matching.length === 0) {
      issues.push(
        `No queued inbound email for ${targetEmail} in local dev buffer (live Cloudflare Email Routing runs on your deployed sunmedx-email Worker).`
      );
    }
    res.json({
      ok: true,
      targetEmail,
      targetDomain,
      dns: { domainMx: mxDomain, rootMx: mxRoot, hasCloudflareMx },
      routeMatch,
      queues: {
        mailboxPendingCount: routeMatch ? matching.length : 0,
        mailboxPreview: routeMatch
          ? matching.slice(0, 10).map((e) => ({
              id: e.id,
              fromEmail: e.fromEmail,
              toEmail: e.toEmail,
              subject: e.subject,
              receivedAt: e.receivedAt,
            }))
          : [],
        catchallTotalCount: inboundQueue.length,
        catchallMatchingCount: routeMatch ? 0 : matching.length,
        catchallMatchingPreview: routeMatch
          ? []
          : matching.slice(0, 10).map((e) => ({
              id: e.id,
              fromEmail: e.fromEmail,
              toEmail: e.toEmail,
              subject: e.subject,
              receivedAt: e.receivedAt,
            })),
      },
      recentTrace: [],
      issues,
    });
  });

  // Vite dev middleware or production static assets
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ws: { server: httpServer },
        hmr: process.env.DISABLE_HMR === 'true' ? false : true,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`Sunmedx Email server listening on http://0.0.0.0:${port}`);
  });
}

createServer();
