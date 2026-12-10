interface Env {
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  BREVO_API_KEY?: string;
  BREVO_FROM_EMAIL?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sanitizeStr(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

export const onRequestPost = async (context: { request: Request; env: Env }) => {
  try {
    const body = (await context.request.json().catch(() => ({}))) as Record<string, unknown>;
    const requestedProvider = sanitizeStr(body.provider || 'auto', 16);
    const fromName = sanitizeStr(body.fromName || 'Sunmedx Mail', 100);
    const fromEmail = sanitizeStr(body.fromEmail, 254);
    const to = sanitizeStr(body.to, 254);
    const subject = sanitizeStr(body.subject, 240);
    const text = sanitizeStr(body.text, 50000);

    if (!['auto', 'resend', 'brevo'].includes(requestedProvider)) {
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

    const resendKey = context.env.RESEND_API_KEY?.trim() || '';
    const brevoKey = context.env.BREVO_API_KEY?.trim() || '';

    let chosen: 'resend' | 'brevo' | 'local_sandbox' = 'local_sandbox';
    if (requestedProvider === 'resend' && resendKey) chosen = 'resend';
    else if (requestedProvider === 'brevo' && brevoKey) chosen = 'brevo';
    else if (requestedProvider === 'auto') {
      if (resendKey) chosen = 'resend';
      else if (brevoKey) chosen = 'brevo';
    }

    if (chosen === 'resend') {
      const effectiveFromEmail = context.env.RESEND_FROM_EMAIL?.trim() || fromEmail;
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
      const effectiveFromEmail = context.env.BREVO_FROM_EMAIL?.trim() || fromEmail;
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
        detail: `Dispatched live via Brevo to ${to}.`,
      });
    }

    return Response.json({
      ok: true,
      mode: 'sandbox',
      providerUsed: 'local_sandbox',
      detail: 'No Resend or Brevo API key configured in Cloudflare Secrets; saved in Sent folder.',
    });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : 'Outbound mail error.' },
      { status: 500 }
    );
  }
};
