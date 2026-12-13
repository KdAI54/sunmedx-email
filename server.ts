import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

interface InboundWebhookEvent {
  id: string;
  fromEmail: string;
  fromName: string;
  toEmail: string;
  subject: string;
  bodyText: string;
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

const BOOTSTRAP_ADMINS = ['gml87518@gmail.com', 'krishnadigitalai@gmail.com'];

const PLAN_LIMITS: Record<
  'starter' | 'pro' | 'team',
  { maxMailboxes: number; maxCustomDomains: number; maxDriveBytes: number; pricePaise: number; label: string }
> = {
  starter: { maxMailboxes: 1, maxCustomDomains: 0, maxDriveBytes: 500 * 1024 * 1024, pricePaise: 0, label: 'Starter' },
  pro: { maxMailboxes: 5, maxCustomDomains: 1, maxDriveBytes: 10 * 1024 * 1024 * 1024, pricePaise: 49900, label: 'Pro Monthly' },
  team: { maxMailboxes: 25, maxCustomDomains: 5, maxDriveBytes: 50 * 1024 * 1024 * 1024, pricePaise: 149900, label: 'Team / Clinic Monthly' },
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

  app.use(express.json({ limit: '512kb' }));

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
      appUrl: isAdmin ? process.env.APP_URL || '' : '',
    });
  });

  // 1b. Billing status & Razorpay Subscription / Payment Link endpoints
  app.get('/api/billing/status', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    const razorpayConfigured = Boolean(process.env.RAZORPAY_KEY_ID?.trim() && process.env.RAZORPAY_KEY_SECRET?.trim());
    res.json({
      razorpayConfigured,
      proPlanConfigured: Boolean(process.env.RAZORPAY_PRO_PLAN_ID?.trim()),
      teamPlanConfigured: Boolean(process.env.RAZORPAY_TEAM_PLAN_ID?.trim()),
      mode: razorpayConfigured ? 'live' : 'sandbox',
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
    const planId = planTier === 'team' ? process.env.RAZORPAY_TEAM_PLAN_ID?.trim() : process.env.RAZORPAY_PRO_PLAN_ID?.trim();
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

      const rzpRes = await fetch('https://api.razorpay.com/v1/payment_links', {
        method: 'POST',
        headers: { Authorization: `Basic ${basicAuth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: PLAN_LIMITS[planTier].pricePaise,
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

    try {
      const rzpRes = await fetch('https://api.razorpay.com/v1/payment_links', {
        method: 'POST',
        headers: { Authorization: `Basic ${basicAuth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: PLAN_LIMITS[planTier].pricePaise,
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
    const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';
    const body = (req.body || {}) as Record<string, unknown>;
    const planTier = sanitizeStr(body.planTier, 16) as 'pro' | 'team';
    const razorpayPaymentId = sanitizeStr(body.razorpay_payment_id, 120);
    const razorpaySubscriptionId = sanitizeStr(body.razorpay_subscription_id, 120);
    const paymentLinkId = sanitizeStr(body.razorpay_payment_link_id, 120);
    const paymentLinkRefId = sanitizeStr(body.razorpay_payment_link_reference_id, 120);
    const paymentLinkStatus = sanitizeStr(body.razorpay_payment_link_status, 40);
    const razorpaySignature = sanitizeStr(body.razorpay_signature, 200);

    if (planTier !== 'pro' && planTier !== 'team') {
      res.status(400).json({ ok: false, error: 'Invalid planTier.' });
      return;
    }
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
    const limits = PLAN_LIMITS[planTier];
    const record: BillingRecord = {
      uid: authCheck.uid,
      planTier,
      billingStatus: 'active',
      razorpayCustomerId: '',
      razorpaySubscriptionId: razorpaySubscriptionId || paymentLinkId,
      razorpayPaymentId,
      maxMailboxes: limits.maxMailboxes,
      maxCustomDomains: limits.maxCustomDomains,
      maxDriveBytes: limits.maxDriveBytes,
      updatedAt: new Date().toISOString(),
    };
    billingLedgerMap.set(authCheck.uid, record);
    res.json({ ok: true, billing: record });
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

      if (chosen === 'resend') {
        const effectiveFromEmail = process.env.RESEND_FROM_EMAIL?.trim() || fromEmail;
        const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
        const resendAttachments = rawAttachments
          .filter((item): item is { filename: string; contentText: string } =>
            Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).filename === 'string')
          )
          .map((item) => ({
            filename: sanitizeStr(item.filename, 160),
            content: Buffer.from(sanitizeStr(item.contentText, 100000), 'utf8').toString('base64'),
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
          .filter((item): item is { filename: string; contentText: string } =>
            Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).filename === 'string')
          )
          .map((item) => ({
            name: sanitizeStr(item.filename, 160),
            content: Buffer.from(sanitizeStr(item.contentText, 100000), 'utf8').toString('base64'),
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

        res.json({
          ok: true,
          mode: 'live',
          providerUsed: 'brevo',
          externalId: typeof payload.messageId === 'string' ? payload.messageId : undefined,
          detail: `Dispatched live via Brevo (${effectiveFromEmail}) to ${to}.`,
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

  // 2c. Brevo Outbound Transactional Events & Webhook receiver
  app.get('/api/mail/brevo-events', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error, events: [] });
      return;
    }
    const isAdmin = await checkDevCallerIsAdmin(authCheck);
    if (!isAdmin) {
      res.status(403).json({ ok: false, error: 'Admin privileges required.', events: [] });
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
      const upstream = await fetch('https://api.brevo.com/v3/smtp/statistics/events?days=14&limit=25', {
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
      const events = Array.isArray(payload.events)
        ? payload.events.map((evt) => ({
            event: sanitizeStr(evt.event || 'unknown', 40),
            email: sanitizeStr(evt.email || '', 254),
            subject: sanitizeStr(evt.subject || '(No Subject)', 240),
            messageId: sanitizeStr(evt.messageId || evt['message-id'] || '', 200),
            date: sanitizeStr(evt.date || '', 64),
            from: sanitizeStr(evt.from || '', 254),
          }))
        : [];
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
