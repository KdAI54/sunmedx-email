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
  forward(rcptTo: string): Promise<void>;
}

interface ExportedHandler<E> {
  fetch(request: Request, env: E): Promise<Response>;
  email?(message: InboundEmailMessage, env: E): Promise<void>;
}

export interface Env {
  ASSETS: AssetFetcher;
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
  const fromEmail = typeof body.fromEmail === 'string' ? body.fromEmail.trim() : '';
  const toEmail = typeof body.toEmail === 'string' ? body.toEmail.trim() : '';

  if (!EMAIL_RE.test(fromEmail) || !EMAIL_RE.test(toEmail)) {
    return Response.json({ ok: false, error: 'Valid fromEmail and toEmail are required.' }, { status: 400 });
  }

  return Response.json({
    ok: true,
    acceptedAt: new Date().toISOString(),
    fromEmail,
    toEmail,
  });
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
        inboundWebhookConfigured: Boolean(env.INBOUND_WEBHOOK_SECRET?.trim()),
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
      return Response.json(
        { ok: false, error: 'Inbound test queue runs in local Express dev mode; use Cloudflare Email Worker in production.' },
        { status: 501 }
      );
    }

    if (url.pathname === '/api/webhooks/inbound-events' && request.method === 'GET') {
      return Response.json({ events: [] });
    }

    if (url.pathname === '/api/webhooks/inbound-events/ack' && request.method === 'POST') {
      return Response.json({ ok: true, remaining: 0 });
    }

    return env.ASSETS.fetch(request);
  },

  async email(message: InboundEmailMessage, env: Env): Promise<void> {
    const forwardTarget = env.INBOUND_FORWARD_EMAIL?.trim() || '';
    if (
      forwardTarget &&
      EMAIL_RE.test(forwardTarget) &&
      forwardTarget.toLowerCase() !== (message.to || '').trim().toLowerCase()
    ) {
      await message.forward(forwardTarget);
    }
  },
} satisfies ExportedHandler<Env>;
