import React, { useState } from 'react';
import {
  BookOpen,
  CreditCard,
  Download,
  Globe,
  Layers,
  Printer,
  ShieldCheck,
  Sparkles,
  TrendingUp,
} from 'lucide-react';
import { formatPlanPrice, PLAN_CATALOG } from '../lib/plans';
import type { BillingServerStatus, GatewayCatalog, MailServerStatus } from '../types/workspace';

interface AdminDocsScopeSectionProps {
  billingStatus: BillingServerStatus;
  serverStatus: MailServerStatus;
  gatewayCatalog: GatewayCatalog;
  appBaseUrl: string;
}

const ROADMAP_STREAMS = [
  {
    stream: 'Booking Deposits & Pre-Pay Consultations',
    status: 'Live in Product',
    tier: 'Pro / Team',
    model: 'Collect INR/USD consultation deposits on /book/:slug via Razorpay, Stripe, or PayPal before slot confirmation.',
    impact: 'High immediate cashflow; eliminates no-show appointments for clinics.',
  },
  {
    stream: 'White-Label Clinic Portals',
    status: 'Live in Product',
    tier: 'Pro / Team',
    model: 'Custom logo, #hex accent color, clinic title, and Sunmedx footer removal on /book/:slug & /share/:slug.',
    impact: 'Raises clinic retention and justifies ₹1,499 / $24 Team upgrades.',
  },
  {
    stream: 'Gemini AI Mail Copilot (Summaries, Drafts & Triage)',
    status: 'Live in Product',
    tier: 'Pro / Team',
    model: 'Server-proxied gemini-4-hydrogen summaries, contextual reply drafts, and clinical/billing/scheduling triage.',
    impact: 'Strongest upgrade driver from free Starter mailboxes.',
  },
  {
    stream: 'Usage-Based Add-On Packs (Extra Domains / 100 GB Vault)',
    status: 'Planned Q2',
    tier: 'Add-on',
    model: 'Metered ₹299/$5 per extra domain or ₹499/$9 per 100 GB clinical archive expansion.',
    impact: 'Expands ARPU without forcing full enterprise contracts.',
  },
  {
    stream: 'Contacts, CSV Segmentation & Broadcast Campaigns',
    status: 'Live in Product',
    tier: 'All Tiers (<500)',
    model: 'Owner-scoped Contacts CRM with CSV import, tag filtering, {{name}}/{{company}} personalization, one-click unsubscribe, and upgradeable RelayDriver.',
    impact: 'Replaces external newsletter tools for clinic updates & lead follow-up using Brevo/Resend today and Amazon SES/Cloudflare Paid later.',
  },
  {
    stream: 'Verified Patient Intake Forms + WhatsApp/SMS Reminders',
    status: 'Planned Q3',
    tier: 'Team Add-on',
    model: 'Signed pre-visit intake PDFs stored in Drive plus automated appointment confirmation reminders.',
    impact: 'Deepens workflow lock-in for multi-doctor clinics.',
  },
] as const;

export const AdminDocsScopeSection: React.FC<AdminDocsScopeSectionProps> = ({
  billingStatus,
  serverStatus,
  gatewayCatalog,
  appBaseUrl,
}) => {
  const [downloaded, setDownloaded] = useState(false);

  const buildMarkdownSpec = () => {
    return `# Sunmedx Email — Platform Scope & Operations Manual
Base URL: ${appBaseUrl}
Primary Mail Domain: mail.sunmedx.sbs
Reserved Email-Free Root Domain: sunmedx.sbs

## 1. Role & Tenant Isolation Scope
- Standard Subscribers: Strictly scoped to owned mailboxRoutes, users/{uid}/* subcollections, own Calendar/Bookings, and Drive files. Zero access to Admin Control or other tenants.
- Super Admins (gml87518@gmail.com, krishnadigitalai@gmail.com + Firestore /admins/{uid}): Full domain enquiry review, subscriber route/plan management, Payment Gateways catalog, Docs & Scope, and catch-all quarantine diagnostics.

## 2. Domain Isolation Architecture (mail.sunmedx.sbs vs sunmedx.sbs)
- Active email routing, DKIM/SPF/DMARC, and Cloudflare Worker parsing are scoped exclusively to mail.sunmedx.sbs and approved customer custom domains.
- Root domain sunmedx.sbs is blocked in UI validation, Worker/Express routes, and Firestore security rules so it remains completely free for your separate marketing or web application.

## 3. Plan Catalog & Pricing
- Starter: Free (${PLAN_CATALOG.starter.maxMailboxes} mailbox, ${PLAN_CATALOG.starter.driveLabel} Drive)
- Pro: ${formatPlanPrice('pro', 'INR', gatewayCatalog)}/mo (${formatPlanPrice('pro', 'USD', gatewayCatalog)}/mo USD) — ${PLAN_CATALOG.pro.maxMailboxes} mailboxes, ${PLAN_CATALOG.pro.maxCustomDomains} custom domain, ${PLAN_CATALOG.pro.driveLabel} Drive, AI Copilot, Booking Deposits, White-Label Portals
- Team / Clinic: ${formatPlanPrice('team', 'INR', gatewayCatalog)}/mo (${formatPlanPrice('team', 'USD', gatewayCatalog)}/mo USD) — ${PLAN_CATALOG.team.maxMailboxes} mailboxes, ${PLAN_CATALOG.team.maxCustomDomains} custom domains, ${PLAN_CATALOG.team.driveLabel} Drive

## 4. Contacts, CSV Campaigns & Upgradeable Delivery Engine
- Audience Capacity: Up to 500 contacts per owner in users/{uid}/contacts with tag segmentation, subscription toggle, and RFC-4180 CSV import/export.
- Campaign Engine: Paced batch dispatch (/api/campaigns/send-batch, max 25/batch) with signed one-click unsubscribe (/api/campaigns/unsubscribe) and DO opt-out persistence.
- Upgradeable RelayDriver: Phase 1 active on Brevo / Resend / Cloudflare; Phase 2-3 ready for Amazon SES (AWS_SES_*) or Cloudflare Workers Paid Email Service.

## 5. Server Environment Secrets & Webhook Endpoints
- Mail & Campaign Relay: RESEND_API_KEY, BREVO_API_KEY, INBOUND_WEBHOOK_SECRET, BREVO_WEBHOOK_SECRET
- Razorpay (India): RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET -> ${appBaseUrl}/api/webhooks/razorpay
- Stripe (Global): STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET -> ${appBaseUrl}/api/webhooks/stripe
- PayPal (Global): PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID, PAYPAL_MODE -> ${appBaseUrl}/api/webhooks/paypal
- Gemini AI Copilot: GEMINI_API_KEY (gemini-4-hydrogen, server-proxied /api/ai/mail-assist)
`;
  };

  const handleDownloadMarkdown = () => {
    const blob = new Blob([buildMarkdownSpec()], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'sunmedx-platform-scope-and-docs.md';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    setDownloaded(true);
    setTimeout(() => setDownloaded(false), 2000);
  };

  return (
    <div className="space-y-5">
      {/* Header & Export Controls */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-[#211D70]" />
            <h2 className="font-display text-base font-bold text-slate-900">
              Complete Platform Documentation, Scope &amp; SaaS Playbook
            </h2>
          </div>
          <p className="text-xs text-slate-500">
            Super Admin reference covering tenant isolation, domain reservation, payment webhooks, Gemini AI copilot, and monetization streams.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print Spec</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadMarkdown}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 rounded-lg cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{downloaded ? 'Downloaded .md' : 'Export Markdown'}</span>
          </button>
        </div>
      </div>

      {/* 1. Scope & Role Matrix */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-[#211D70]" />
          <h3 className="font-display text-sm font-semibold text-slate-900">
            1. Platform Scope &amp; Role Boundary Matrix
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <th className="py-2.5 px-3 font-semibold">Module / Surface</th>
                <th className="py-2.5 px-3 font-semibold">Starter / Pro / Team Subscriber</th>
                <th className="py-2.5 px-3 font-semibold">Super Admin (Owner Console)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700">
              <tr>
                <td className="py-2.5 px-3 font-medium text-slate-900">Mail &amp; Edge Partitions</td>
                <td className="py-2.5 px-3">Own claimed routes only (<code className="font-mono">mbox:&lt;address&gt;</code>), Themes, Labels, Snooze, Rich HTML.</td>
                <td className="py-2.5 px-3">Isolated Admin inbox + separate catch-all unclaimed quarantine inspection.</td>
              </tr>
              <tr>
                <td className="py-2.5 px-3 font-medium text-slate-900">Gemini AI Mail Copilot</td>
                <td className="py-2.5 px-3">Unlocked on Pro &amp; Team plans (Summaries, Reply Drafts, Priority Triage).</td>
                <td className="py-2.5 px-3">Full access + monitors <code className="font-mono">GEMINI_API_KEY</code> readiness.</td>
              </tr>
              <tr>
                <td className="py-2.5 px-3 font-medium text-slate-900">Billing &amp; Payment Gateways</td>
                <td className="py-2.5 px-3">Switch INR/USD, upgrade via Razorpay, Stripe, or PayPal, view own entitlements.</td>
                <td className="py-2.5 px-3">Configures gateway flags, INR/USD catalog prices, external Plan IDs, &amp; manual overrides.</td>
              </tr>
              <tr>
                <td className="py-2.5 px-3 font-medium text-slate-900">Bookings &amp; Cloud Drive</td>
                <td className="py-2.5 px-3">Public <code className="font-mono">/book/:slug</code> &amp; <code className="font-mono">/share/:slug</code>; Pro/Team unlock paid deposits &amp; white-label portals.</td>
                <td className="py-2.5 px-3">Full quota bypass + portal capabilities + admin audit visibility.</td>
              </tr>
              <tr>
                <td className="py-2.5 px-3 font-medium text-slate-900">Contacts &amp; CSV Campaigns</td>
                <td className="py-2.5 px-3">Own up to 500 contacts, tag segments, CSV import/export, one-click unsubscribe, and paced relay broadcasts.</td>
                <td className="py-2.5 px-3">Monitors DNS/SPF/DKIM/DMARC readiness checklist &amp; Phase 1 -&gt; Phase 2-3 relay driver upgrades.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      {/* 2. Domain Architecture & Integration Runbooks */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <div className="flex items-center gap-2">
            <Globe className="w-4 h-4 text-teal-600" />
            <h3 className="font-display text-sm font-semibold text-slate-900">
              2. Subdomain Isolation (<span className="font-mono">mail.sunmedx.sbs</span> vs <span className="font-mono">sunmedx.sbs</span>)
            </h3>
          </div>
          <ul className="text-xs text-slate-600 space-y-2 list-disc pl-4 leading-relaxed">
            <li>
              <strong>Mail Subdomain (<code className="font-mono text-slate-800">mail.sunmedx.sbs</code>):</strong> Handles Cloudflare Email Routing MX, SPF/DKIM/DMARC, Durable Object partitions, and shared user aliases.
            </li>
            <li>
              <strong>Reserved Root Domain (<code className="font-mono text-slate-800">sunmedx.sbs</code>):</strong> Explicitly blocked across UI forms, backend API validation, and <code className="font-mono">firestore.rules</code> so your main web domain stays 100% free of email records.
            </li>
            <li>
              <strong>Custom Tenant Domains:</strong> Pro (1 domain) &amp; Team (5 domains) onboard their own domain after admin DNS review.
            </li>
          </ul>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <div className="flex items-center gap-2">
            <CreditCard className="w-4 h-4 text-[#211D70]" />
            <h3 className="font-display text-sm font-semibold text-slate-900">
              3. Server Secrets &amp; Readiness Snapshot
            </h3>
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            {[
              ['Brevo Mail Relay', serverStatus.brevoConfigured],
              ['Resend Mail Relay', serverStatus.resendConfigured],
              ['Cloudflare EMAIL', Boolean(serverStatus.cloudflareEmailConfigured)],
              ['Gemini AI Key', Boolean(serverStatus.geminiConfigured)],
              ['Razorpay (INR)', billingStatus.razorpayConfigured],
              ['Stripe (Global)', Boolean(billingStatus.stripeConfigured)],
              ['PayPal (Global)', Boolean(billingStatus.paypalConfigured)],
              ['Inbound Secret', serverStatus.inboundWebhookConfigured],
            ].map(([name, ok]) => (
              <div
                key={String(name)}
                className="flex items-center justify-between px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
              >
                <span className="text-slate-700 font-medium">{name}</span>
                <span className={ok ? 'text-teal-700 font-semibold' : 'text-amber-700'}>
                  {ok ? 'Active' : 'Env Pending'}
                </span>
              </div>
            ))}
          </div>
          <p className="text-[11px] text-slate-500">
            Private API keys are stored strictly in Cloudflare Worker Secrets or server environment variables—never in Firestore or browser code.
          </p>
        </div>
      </div>

      {/* 4. Trending SaaS Revenue Playbook */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-[#211D70]" />
            <h3 className="font-display text-sm font-semibold text-slate-900">
              4. SaaS Revenue Roadmap &amp; Monetization Streams
            </h3>
          </div>
          <div className="inline-flex items-center gap-1.5 text-[11px] text-slate-500 font-mono tabular-nums">
            <Sparkles className="w-3.5 h-3.5 text-[#F8C72E]" />
            <span>
              Catalog: Pro {formatPlanPrice('pro', 'INR', gatewayCatalog)}/{formatPlanPrice('pro', 'USD', gatewayCatalog)} · Team{' '}
              {formatPlanPrice('team', 'INR', gatewayCatalog)}/{formatPlanPrice('team', 'USD', gatewayCatalog)}
            </span>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {ROADMAP_STREAMS.map((item) => (
            <div key={item.stream} className="p-4 border border-slate-200 rounded-xl bg-slate-50/70 space-y-2">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-[#211D70]">{item.tier}</span>
                <span
                  className={`font-medium ${
                    item.status === 'Live in Product' ? 'text-teal-700' : 'text-slate-500'
                  }`}
                >
                  {item.status}
                </span>
              </div>
              <h4 className="font-display text-xs font-bold text-slate-900">{item.stream}</h4>
              <p className="text-xs text-slate-600 leading-relaxed">{item.model}</p>
              <div className="pt-1.5 border-t border-slate-200 text-[11px] text-slate-500 flex items-start gap-1.5">
                <Layers className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                <span>{item.impact}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
