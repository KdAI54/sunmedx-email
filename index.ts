import { DurableObject, type DurableObjectNamespace, type DurableObjectState } from 'cloudflare:workers';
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

export interface InboundQueueItem {
  id: string;
  fromEmail: string;
  fromName: string;
  toEmail: string;
  subject: string;
  bodyText: string;
  isSpam: boolean;
  receivedAt: string;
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
    .replace(/<\s*(br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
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
): Promise<{ ok: true; uid: string; email: string } | { ok: false; error: string }> {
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

    return { ok: true, uid: payload.sub, email: payload.email || '' };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to verify authentication token.',
    };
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
          is_spam INTEGER NOT NULL DEFAULT 0,
          received_at TEXT NOT NULL
        )
      `);
    });
  }

  async enqueueEmail(item: InboundQueueItem): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO inbound_emails (id, from_email, from_name, to_email, subject, body_text, is_spam, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      item.id,
      item.fromEmail,
      item.fromName,
      item.toEmail,
      item.subject,
      item.bodyText,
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
        `SELECT id, from_email, from_name, to_email, subject, body_text, is_spam, received_at
         FROM inbound_emails
         ORDER BY received_at DESC
         LIMIT 50`
      )
      .toArray();

    return rows.map((row) => ({
      id: String(row.id || ''),
      fromEmail: String(row.from_email || ''),
      fromName: String(row.from_name || 'External Sender'),
      toEmail: String(row.to_email || ''),
      subject: String(row.subject || '(No Subject)'),
      bodyText: String(row.body_text || ''),
      isSpam: Number(row.is_spam || 0) === 1,
      receivedAt: String(row.received_at || new Date().toISOString()),
    }));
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
}

function getInboundStub(env: Env): InboundInboxDO | null {
  if (!env.INBOUND_DO) return null;
  const id = env.INBOUND_DO.idFromName('sunmedx-primary-inbound');
  return env.INBOUND_DO.get(id);
}

async function handleMailSend(request: Request, env: Env): Promise<Response> {
  try {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const requestedProvider = sanitizeStr(body.provider || 'auto', 16);
    const fromName = sanitizeStr(body.fromName || 'SunMedx mail', 100);
    const fromEmail = sanitizeStr(body.fromEmail, 254);
    const to = sanitizeStr(body.to, 254);
    const subject = sanitizeStr(body.subject, 240);
    const text = sanitizeStr(body.text, 50000);

    if (!['auto', 'resend', 'brevo', 'cloudflare'].includes(requestedProvider)) {
      return Response.json({ ok: false, error: 'Unsupported mail provider selection.' }, { status: 400 });
    }
    if (!EMAIL_RE.test(to) || !EMAIL_RE.test(fromEmail)) {
      return Response.json(
        { ok: false, error: 'Valid sender and recipient email addresses are required.' },
        { status: 400 }
      );
    }
    if (!subject) {
      return Response.json({ ok: false, error: 'Subject is required.' }, { status: 400 });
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

    if (chosen === 'resend') {
      const effectiveFromEmail = env.RESEND_FROM_EMAIL?.trim() || fromEmail;
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
      const resendAttachments = rawAttachments
        .filter((item): item is { filename: string; contentText: string } =>
          Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).filename === 'string')
        )
        .map((item) => {
          const bytes = new TextEncoder().encode(sanitizeStr(item.contentText, 100000));
          let bin = '';
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          return {
            filename: sanitizeStr(item.filename, 160),
            content: btoa(bin),
          };
        });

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
      const effectiveFromEmail = fromEmail || env.BREVO_FROM_EMAIL?.trim() || 'info@sunmedx.sbs';
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
      const brevoAttachments = rawAttachments
        .filter((item): item is { filename: string; contentText: string } =>
          Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).filename === 'string')
        )
        .map((item) => {
          const bytes = new TextEncoder().encode(sanitizeStr(item.contentText, 100000));
          let bin = '';
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          return {
            name: sanitizeStr(item.filename, 160),
            content: btoa(bin),
          };
        });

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
        return Response.json(
          {
            ok: false,
            providerUsed: 'brevo',
            error: typeof payload.message === 'string' ? payload.message : 'Brevo rejected request.',
          },
          { status: 502 }
        );
      }
      return Response.json({
        ok: true,
        mode: 'live',
        providerUsed: 'brevo',
        externalId: typeof payload.messageId === 'string' ? payload.messageId : undefined,
        detail: `Dispatched live via Brevo (${effectiveFromEmail}) to ${to}.`,
      });
    }

    if (chosen === 'cloudflare' && env.EMAIL) {
      const configuredCfFrom = env.CLOUDFLARE_FROM_EMAIL?.trim() || 'info@mail.sunmedx.sbs';
      const effectiveFromEmail = fromEmail || configuredCfFrom;
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
      const cfAttachments = rawAttachments
        .filter((item): item is { filename: string; contentText: string } =>
          Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).filename === 'string')
        )
        .map((item) => ({
          filename: sanitizeStr(item.filename, 160),
          content: sanitizeStr(item.contentText, 50000),
          type: 'text/plain',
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
          html: `<div style="font-family: sans-serif; line-height: 1.5; color: #1e293b;">${escapedHtml}</div>`,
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
                'Cloudflare Workers Free Email Sending only sends to verified destination addresses. Verify the recipient in Cloudflare Email Routing or select Brevo/Resend.',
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

async function handleInboundWebhook(request: Request, env: Env): Promise<Response> {
  const expected = env.INBOUND_WEBHOOK_SECRET?.trim() || '';
  const provided = request.headers.get('x-webhook-secret')?.trim() || '';

  if (expected && expected !== provided) {
    return Response.json({ ok: false, error: 'Invalid webhook secret.' }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const fromEmail = sanitizeStr(body.fromEmail || body.from, 254);
  const fromName = sanitizeStr(body.fromName || fromEmail.split('@')[0] || 'External Sender', 100);
  const toEmail = sanitizeStr(body.toEmail || body.to, 254);
  const subject = sanitizeStr(body.subject || '(No Subject)', 240);
  const bodyText = sanitizeStr(body.bodyText || body.text || '', 50000);

  if (!EMAIL_RE.test(fromEmail) || !EMAIL_RE.test(toEmail)) {
    return Response.json({ ok: false, error: 'Valid fromEmail and toEmail are required.' }, { status: 400 });
  }

  const stub = getInboundStub(env);
  const item: InboundQueueItem = {
    id: crypto.randomUUID(),
    fromEmail,
    fromName,
    toEmail,
    subject,
    bodyText: bodyText || '(Empty message body)',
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
      toEmail,
      queued: Boolean(stub),
    },
    { status: 202 }
  );
}

async function handleBrevoWebhook(request: Request, env: Env): Promise<Response> {
  const expected = env.BREVO_WEBHOOK_SECRET?.trim() || '';
  if (expected) {
    const url = new URL(request.url);
    const bearer = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() || '';
    const provided =
      request.headers.get('x-brevo-secret')?.trim() ||
      request.headers.get('x-webhook-secret')?.trim() ||
      bearer ||
      url.searchParams.get('secret')?.trim() ||
      '';
    if (provided !== expected) {
      return Response.json({ ok: false, error: 'Invalid Brevo webhook secret.' }, { status: 401 });
    }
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

async function handleBrevoEvents(env: Env): Promise<Response> {
  const brevoKey = env.BREVO_API_KEY?.trim() || '';
  if (!brevoKey) {
    return Response.json(
      { ok: false, error: 'BREVO_API_KEY is not configured in Cloudflare Secrets.', events: [] },
      { status: 400 }
    );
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
      return Response.json(
        {
          ok: false,
          error: payload.message || 'Unable to fetch events from Brevo API.',
          events: [],
        },
        { status: 502 }
      );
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
    const email = sanitizeStr(body.email, 254);
    const phone = sanitizeStr(body.phone, 32);
    const domain = sanitizeStr(body.domain || 'sunmedx.sbs', 120);
    const experienceLevel = sanitizeStr(body.experienceLevel, 64);
    const qualification = sanitizeStr(body.qualification, 80);

    if (!fullName || !EMAIL_RE.test(email)) {
      return Response.json(
        { ok: false, error: 'Please enter a valid full name and email address.' },
        { status: 400 }
      );
    }

    const brevoKey = env.BREVO_API_KEY?.trim() || '';
    const resendKey = env.RESEND_API_KEY?.trim() || '';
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
      const senderEmail = env.BREVO_FROM_EMAIL?.trim() || 'info@sunmedx.sbs';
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
        return Response.json({
          ok: true,
          mode: 'live',
          detail: `Enquiry confirmed via Brevo to ${email}.`,
        });
      }
    }

    if (resendKey) {
      const senderEmail = env.RESEND_FROM_EMAIL?.trim() || 'info@sunmedx.sbs';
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
        return Response.json({
          ok: true,
          mode: 'live',
          detail: `Enquiry confirmed via Resend to ${email}.`,
        });
      }
    }

    return Response.json({
      ok: true,
      mode: 'sandbox',
      detail: `Enquiry recorded for ${fullName} (${email}).`,
    });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : 'Unable to submit enquiry.' },
      { status: 500 }
    );
  }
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
      return Response.json({
        resendConfigured: Boolean(env.RESEND_API_KEY?.trim()),
        brevoConfigured: Boolean(env.BREVO_API_KEY?.trim()),
        cloudflareEmailConfigured: Boolean(env.EMAIL),
        inboundWebhookConfigured: Boolean(env.INBOUND_DO || env.INBOUND_WEBHOOK_SECRET?.trim()),
        brevoWebhookConfigured: Boolean(env.BREVO_WEBHOOK_SECRET?.trim()),
        appUrl: env.APP_URL || '',
      });
    }

    if (url.pathname === '/api/mail/send' && request.method === 'POST') {
      return handleMailSend(request, env);
    }

    if (url.pathname === '/api/mail/cloudflare-test' && request.method === 'GET') {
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
          from: env.CLOUDFLARE_FROM_EMAIL?.trim() || 'welcome@mail.sunmedx.sbs',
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
      return handleBrevoEvents(env);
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
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const fromEmail = sanitizeStr(body.fromEmail || 'referrals@partnerclinic.org', 254);
      const fromName = sanitizeStr(body.fromName || 'Partner Referral Desk', 100);
      const toEmail = sanitizeStr(body.toEmail, 254);
      const subject = sanitizeStr(body.subject || 'Inbound Test', 240);
      const bodyText = sanitizeStr(body.bodyText || '', 50000);

      if (!EMAIL_RE.test(fromEmail) || !EMAIL_RE.test(toEmail)) {
        return Response.json({ ok: false, error: 'Valid fromEmail and toEmail are required.' }, { status: 400 });
      }

      const stub = getInboundStub(env);
      if (!stub) {
        return Response.json(
          { ok: false, error: 'INBOUND_DO Durable Object binding is not active on this Worker.' },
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
      await stub.enqueueEmail(item);
      return Response.json({ ok: true, id: item.id, queued: true }, { status: 202 });
    }

    if (url.pathname === '/api/webhooks/inbound-events' && request.method === 'GET') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error, events: [] }, { status: 401 });
      }
      const stub = getInboundStub(env);
      if (!stub) {
        return Response.json({ events: [] });
      }
      const events = await stub.listEvents();
      return Response.json({ events });
    }

    if (url.pathname === '/api/webhooks/inbound-events/ack' && request.method === 'POST') {
      const authCheck = await verifyFirebaseAuth(request, env);
      if (!authCheck.ok) {
        return Response.json({ ok: false, error: authCheck.error }, { status: 401 });
      }
      const stub = getInboundStub(env);
      if (!stub) {
        return Response.json({ ok: true, remaining: 0 });
      }
      const body = (await request.json().catch(() => ({}))) as { ids?: unknown };
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((id): id is string => typeof id === 'string')
        : [];
      const remaining = await stub.ackEvents(ids);
      return Response.json({ ok: true, remaining });
    }

    return env.ASSETS.fetch(request);
  },

  async email(message: InboundEmailMessage, env: Env): Promise<void> {
    let fromEmail = sanitizeStr(message.from, 254);
    let fromName = fromEmail.split('@')[0] || 'External Sender';
    const toEmail = sanitizeStr(message.to, 254);
    let subject = sanitizeStr(message.headers?.get('subject') || '(No Subject)', 240);
    let bodyText = '';

    try {
      const parsed = await PostalMime.parse(message.raw);
      if (parsed.from?.address && EMAIL_RE.test(parsed.from.address)) {
        fromEmail = sanitizeStr(parsed.from.address, 254);
      }
      if (parsed.from?.name) {
        fromName = sanitizeStr(parsed.from.name, 100);
      } else if (fromEmail) {
        fromName = sanitizeStr(fromEmail.split('@')[0] || 'External Sender', 100);
      }
      if (parsed.subject) {
        subject = sanitizeStr(parsed.subject, 240);
      }
      if (parsed.text && parsed.text.trim()) {
        bodyText = sanitizeStr(parsed.text, 50000);
      } else if (parsed.html && parsed.html.trim()) {
        bodyText = sanitizeStr(htmlToPlainText(parsed.html), 50000);
      }
    } catch (parseErr) {
      console.error('PostalMime parse error:', parseErr);
    }

    if (!bodyText) {
      bodyText = `(Inbound message received from ${fromEmail || 'unknown sender'})`;
    }

    const stub = getInboundStub(env);
    if (stub) {
      await stub.enqueueEmail({
        id: crypto.randomUUID(),
        fromEmail: fromEmail || 'unknown@sender.invalid',
        fromName: fromName || 'External Sender',
        toEmail: toEmail || 'info@mail.sunmedx.sbs',
        subject: subject || '(No Subject)',
        bodyText,
        isSpam: detectInboundSpam(message.headers, subject),
        receivedAt: new Date().toISOString(),
      });
    }

    const forwardTarget = env.INBOUND_FORWARD_EMAIL?.trim() || '';
    if (
      forwardTarget &&
      EMAIL_RE.test(forwardTarget) &&
      forwardTarget.toLowerCase() !== toEmail.toLowerCase()
    ) {
      try {
        await message.forward(forwardTarget);
      } catch (fwdErr) {
        console.warn('Non-fatal inbound forward error:', fwdErr);
      }
    }
  },
} satisfies ExportedHandler<Env>;
