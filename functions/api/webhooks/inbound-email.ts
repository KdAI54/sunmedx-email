interface Env {
  INBOUND_WEBHOOK_SECRET?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const onRequestPost = async (context: { request: Request; env: Env }) => {
  const expected = context.env.INBOUND_WEBHOOK_SECRET?.trim() || '';
  const provided = context.request.headers.get('x-webhook-secret')?.trim() || '';

  if (expected && expected !== provided) {
    return Response.json({ ok: false, error: 'Invalid webhook secret.' }, { status: 401 });
  }

  const body = (await context.request.json().catch(() => ({}))) as Record<string, unknown>;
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
};
