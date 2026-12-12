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

interface InboundWebhookEvent {
  id: string;
  fromEmail: string;
  fromName: string;
  toEmail: string;
  subject: string;
  bodyText: string;
  isSpam: boolean;
  receivedAt: string;
}

const inboundQueue: InboundWebhookEvent[] = [];

let cachedDevJwks: { keys: Array<JsonWebKey & { kid?: string }>; expiresAt: number } | null = null;

function decodeBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=');
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

async function verifyDevFirebaseAuth(req: Request): Promise<{ ok: true; uid: string } | { ok: false; error: string }> {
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
    };
    if (header.alg !== 'RS256' || !header.kid || !payload.sub || typeof payload.exp !== 'number') {
      return { ok: false, error: 'Invalid authentication token.' };
    }
    if (payload.exp <= Math.floor(Date.now() / 1000)) {
      return { ok: false, error: 'Authentication token expired.' };
    }
    const projectId = (process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || '').trim();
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
    return { ok: true, uid: payload.sub };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Token verification failed.' };
  }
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
  app.use(express.json({ limit: '512kb' }));

  // 0. Public Firebase web client configuration (for runtime env parity with Cloudflare Worker)
  app.get('/api/firebase-config', (_req: Request, res: Response) => {
    const apiKey = (process.env.VITE_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY || '').trim();
    const projectId = (process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || '').trim();
    const appId = (process.env.VITE_FIREBASE_APP_ID || process.env.FIREBASE_APP_ID || '').trim();
    res.json({
      configured: Boolean(apiKey && projectId && appId),
      apiKey,
      authDomain: (
        process.env.VITE_FIREBASE_AUTH_DOMAIN ||
        process.env.FIREBASE_AUTH_DOMAIN ||
        (projectId ? `${projectId}.firebaseapp.com` : '')
      ).trim(),
      projectId,
      storageBucket: (process.env.VITE_FIREBASE_STORAGE_BUCKET || process.env.FIREBASE_STORAGE_BUCKET || '').trim(),
      messagingSenderId: (
        process.env.VITE_FIREBASE_MESSAGING_SENDER_ID ||
        process.env.FIREBASE_MESSAGING_SENDER_ID ||
        ''
      ).trim(),
      appId,
      firestoreDatabaseId: (
        process.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID ||
        process.env.FIREBASE_FIRESTORE_DATABASE_ID ||
        ''
      ).trim(),
    });
  });

  // 1. Provider & webhook configuration status (never exposes secrets)
  app.get('/api/mail/status', (_req: Request, res: Response) => {
    res.json({
      resendConfigured: Boolean(process.env.RESEND_API_KEY?.trim()),
      brevoConfigured: Boolean(process.env.BREVO_API_KEY?.trim()),
      cloudflareEmailConfigured: false,
      inboundWebhookConfigured: Boolean(process.env.INBOUND_WEBHOOK_SECRET?.trim()),
      brevoWebhookConfigured: Boolean(process.env.BREVO_WEBHOOK_SECRET?.trim()),
      appUrl: process.env.APP_URL || '',
    });
  });

  // 2. Outbound mail dispatch (Resend or Brevo, with local sandbox fallback)
  app.post('/api/mail/send', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const requestedProvider = sanitizeStr(body.provider || 'auto', 16);
      const fromName = sanitizeStr(body.fromName || 'Sunmedx Mail', 100);
      const fromEmail = sanitizeStr(body.fromEmail, 254);
      const to = sanitizeStr(body.to, 254);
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
      if (!subject) {
        res.status(400).json({ ok: false, error: 'Subject is required.' });
        return;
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
        const effectiveFromEmail = fromEmail || process.env.BREVO_FROM_EMAIL?.trim() || 'info@sunmedx.sbs';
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

  // 2b. Portal Enquiry / Workspace Access Request (Brevo/Resend notification or sandbox ack)
  app.post('/api/enquiry', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const fullName = sanitizeStr(body.fullName, 100);
      const email = sanitizeStr(body.email, 254);
      const phone = sanitizeStr(body.phone, 32);
      const domain = sanitizeStr(body.domain || 'sunmedx.sbs', 120);
      const experienceLevel = sanitizeStr(body.experienceLevel, 64);
      const qualification = sanitizeStr(body.qualification, 80);

      if (!fullName || !EMAIL_RE.test(email)) {
        res.status(400).json({ ok: false, error: 'Please enter a valid full name and email address.' });
        return;
      }

      const brevoKey = process.env.BREVO_API_KEY?.trim() || '';
      const resendKey = process.env.RESEND_API_KEY?.trim() || '';
      const summaryText = [
        `New Sunmedx Workspace Enquiry`,
        `Name: ${fullName}`,
        `Email: ${email}`,
        `Phone: ${phone || 'Not provided'}`,
        `Target Domain: ${domain}`,
        `Team / Experience: ${experienceLevel || 'Not specified'}`,
        `Track / Role: ${qualification || 'Not specified'}`,
      ].join('\n');

      if (brevoKey) {
        const senderEmail = process.env.BREVO_FROM_EMAIL?.trim() || 'info@sunmedx.sbs';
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
            subject: `Sunmedx Email Enquiry Confirmation — ${domain}`,
            textContent: `Hello ${fullName},\n\nThank you for your interest in Sunmedx Email (${domain}). Your enquiry has been logged.\n\n${summaryText}\n\nRegards,\nSunmedx Workspace Team`,
          }),
        });
        if (upstream.ok) {
          res.json({
            ok: true,
            mode: 'live',
            detail: `Enquiry confirmed via Brevo to ${email}.`,
          });
          return;
        }
      }

      if (resendKey) {
        const senderEmail = process.env.RESEND_FROM_EMAIL?.trim() || 'info@sunmedx.sbs';
        const upstream = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: `Sunmedx Email Portal <${senderEmail}>`,
            to: [email],
            subject: `Sunmedx Email Enquiry Confirmation — ${domain}`,
            text: `Hello ${fullName},\n\nThank you for your interest in Sunmedx Email (${domain}). Your enquiry has been logged.\n\n${summaryText}\n\nRegards,\nSunmedx Workspace Team`,
          }),
        });
        if (upstream.ok) {
          res.json({
            ok: true,
            mode: 'live',
            detail: `Enquiry confirmed via Resend to ${email}.`,
          });
          return;
        }
      }

      res.json({
        ok: true,
        mode: 'sandbox',
        detail: `Enquiry recorded for ${fullName} (${email}).`,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to submit enquiry.',
      });
    }
  });

  // 2c. Brevo Outbound Transactional Events & Webhook receiver
  app.get('/api/mail/brevo-events', async (_req: Request, res: Response) => {
    const brevoKey = process.env.BREVO_API_KEY?.trim() || '';
    if (!brevoKey) {
      res.status(400).json({
        ok: false,
        error: 'BREVO_API_KEY is not configured in environment variables.',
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
    if (expectedSecret) {
      const authHeader = sanitizeStr(req.header('authorization') || '', 256).replace(/^Bearer\s+/i, '').trim();
      const provided =
        sanitizeStr(req.header('x-brevo-secret') || req.header('x-webhook-secret') || '', 256) ||
        authHeader ||
        sanitizeStr(typeof req.query.secret === 'string' ? req.query.secret : '', 256);
      if (!provided || !timingSafeMatch(expectedSecret, provided)) {
        res.status(401).json({ ok: false, error: 'Invalid Brevo webhook secret.' });
        return;
      }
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

    if (expectedSecret) {
      if (!providedSecret || !timingSafeMatch(expectedSecret, providedSecret)) {
        res.status(401).json({ ok: false, error: 'Invalid webhook secret.' });
        return;
      }
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const fromEmail = sanitizeStr(body.fromEmail || body.from, 254);
    const fromName = sanitizeStr(body.fromName || fromEmail.split('@')[0] || 'External Sender', 100);
    const toEmail = sanitizeStr(body.toEmail || body.to, 254);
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
    if (inboundQueue.length > 25) {
      inboundQueue.length = 25;
    }

    res.status(202).json({ ok: true, id: event.id, queued: true });
  });

  app.post('/api/webhooks/test-inbound', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const fromEmail = sanitizeStr(body.fromEmail || 'referrals@partnerclinic.org', 254);
    const fromName = sanitizeStr(body.fromName || 'Partner Referral Desk', 100);
    const toEmail = sanitizeStr(body.toEmail, 254);
    const subject = sanitizeStr(body.subject || 'Inbound Test', 240);
    const bodyText = sanitizeStr(body.bodyText || '', 50000);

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
    if (inboundQueue.length > 25) {
      inboundQueue.length = 25;
    }

    res.status(202).json({ ok: true, id: event.id, queued: true });
  });

  app.get('/api/webhooks/inbound-events', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error, events: [] });
      return;
    }
    res.json({ events: inboundQueue });
  });

  app.post('/api/webhooks/inbound-events/ack', async (req: Request, res: Response) => {
    const authCheck = await verifyDevFirebaseAuth(req);
    if (!authCheck.ok) {
      res.status(401).json({ ok: false, error: authCheck.error });
      return;
    }
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const idSet = new Set(ids.filter((id: unknown): id is string => typeof id === 'string'));
    for (let i = inboundQueue.length - 1; i >= 0; i--) {
      if (idSet.has(inboundQueue[i].id)) {
        inboundQueue.splice(i, 1);
      }
    }
    res.json({ ok: true, remaining: inboundQueue.length });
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
