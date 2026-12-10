/**
 * Cloudflare Email Routing Worker for Sunmedx Email
 * Deploy via Cloudflare Dashboard -> Email -> Email Routing -> Email Workers
 * Set environment variables on the Worker:
 *   - SUNMEDX_WEBHOOK_URL (e.g., https://mail.sunmedx.com/api/webhooks/inbound-email)
 *   - INBOUND_WEBHOOK_SECRET (matches Cloudflare Pages secret)
 */
export default {
  async email(message, env) {
    const rawEmail = await new Response(message.raw).text();
    const subject = message.headers.get('subject') || '(No Subject)';
    const splitIdx = rawEmail.indexOf('\r\n\r\n');
    const bodyText = splitIdx !== -1 ? rawEmail.slice(splitIdx + 4, splitIdx + 20000) : rawEmail.slice(0, 20000);

    const response = await fetch(env.SUNMEDX_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Secret': env.INBOUND_WEBHOOK_SECRET || '',
      },
      body: JSON.stringify({
        fromEmail: message.from,
        fromName: message.headers.get('from') || message.from,
        toEmail: message.to,
        subject,
        bodyText,
      }),
    });

    if (!response.ok) {
      message.setReject('Sunmedx webhook delivery failed');
    }
  },
};
