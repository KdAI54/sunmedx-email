interface Env {
  RESEND_API_KEY?: string;
  BREVO_API_KEY?: string;
  INBOUND_WEBHOOK_SECRET?: string;
  APP_URL?: string;
}

export const onRequestGet = async (context: { env: Env }) => {
  return Response.json({
    resendConfigured: Boolean(context.env.RESEND_API_KEY?.trim()),
    brevoConfigured: Boolean(context.env.BREVO_API_KEY?.trim()),
    inboundWebhookConfigured: Boolean(context.env.INBOUND_WEBHOOK_SECRET?.trim()),
    appUrl: context.env.APP_URL || '',
  });
};
