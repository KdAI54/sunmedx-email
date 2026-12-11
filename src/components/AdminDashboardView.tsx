import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Globe,
  MailCheck,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  UserPlus,
  Webhook,
} from 'lucide-react';
import {
  deleteDomainConfig,
  dispatchMailViaApi,
  grantAdminAccess,
  PRIMARY_ADMIN_EMAIL,
  recordDeliveryLog,
  revokeAdminAccess,
  saveDomainConfig,
  syncBrevoEventsToFirestore,
  updateWorkspaceProfile,
} from '../lib/workspaceService';
import { formatBytes, formatTimestamp, randomId, REGEX } from '../lib/validators';
import type {
  AdminUser,
  BookingRequest,
  CalendarEvent,
  DeliveryLog,
  DomainConfig,
  DriveFile,
  MailMessage,
  MailServerStatus,
  OutboundProvider,
  UserProfile,
} from '../types/workspace';

interface AdminDashboardViewProps {
  profile: UserProfile;
  domains: DomainConfig[];
  messages: MailMessage[];
  events: CalendarEvent[];
  bookings: BookingRequest[];
  driveFiles: DriveFile[];
  deliveryLogs: DeliveryLog[];
  admins: AdminUser[];
  isAdmin: boolean;
  serverStatus: MailServerStatus;
  onSyncInbound: () => Promise<void>;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

export const AdminDashboardView: React.FC<AdminDashboardViewProps> = ({
  profile,
  domains,
  messages,
  events,
  bookings,
  driveFiles,
  deliveryLogs,
  admins,
  isAdmin,
  serverStatus,
  onSyncInbound,
  onNotify,
}) => {
  const primaryDomain = domains[0];
  const [activeTab, setActiveTab] = useState<'providers' | 'domains' | 'logs' | 'cloudflare' | 'access'>(
    'providers'
  );

  // Domain settings form
  const [domainName, setDomainName] = useState(
    primaryDomain?.domainName && primaryDomain.domainName !== 'sunmedx.com'
      ? primaryDomain.domainName
      : 'mail.sunmedx.sbs'
  );
  const [senderPrefix, setSenderPrefix] = useState(
    primaryDomain?.senderPrefix || profile.senderLocalPart
  );
  const [senderName, setSenderName] = useState(primaryDomain?.senderName || profile.displayName);
  const [preferredProvider, setPreferredProvider] = useState<OutboundProvider>(
    primaryDomain?.preferredProvider && primaryDomain.preferredProvider !== 'auto'
      ? primaryDomain.preferredProvider
      : 'brevo'
  );
  const [cfRoutingEnabled, setCfRoutingEnabled] = useState(
    primaryDomain?.cfRoutingEnabled ?? true
  );
  const [savingDomain, setSavingDomain] = useState(false);

  // Add new domain form
  const [extraDomain, setExtraDomain] = useState('');
  const [addingDomain, setAddingDomain] = useState(false);

  // Test email / webhook simulation / Brevo event sync
  const [testRecipient, setTestRecipient] = useState(profile.email);
  const [testingSend, setTestingSend] = useState(false);
  const [simulatingInbound, setSimulatingInbound] = useState(false);
  const [syncingBrevo, setSyncingBrevo] = useState(false);

  // Admin access form
  const [newAdminUid, setNewAdminUid] = useState('');
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const [newAdminRole, setNewAdminRole] = useState<'admin' | 'super_admin'>('admin');
  const [savingAdmin, setSavingAdmin] = useState(false);

  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (!primaryDomain) return;
    setDomainName(primaryDomain.domainName || 'mail.sunmedx.sbs');
    setSenderPrefix(primaryDomain.senderPrefix || profile.senderLocalPart);
    setSenderName(primaryDomain.senderName || profile.displayName);
    setPreferredProvider(primaryDomain.preferredProvider || 'brevo');
    setCfRoutingEnabled(Boolean(primaryDomain.cfRoutingEnabled));
  }, [primaryDomain, profile.displayName, profile.senderLocalPart]);

  const appBaseUrl = (serverStatus.appUrl || window.location.origin).replace(/\/+$/, '');

  const totalDriveBytes = driveFiles.reduce((acc, f) => acc + (f.sizeBytes || 0), 0);

  const copyText = async (id: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    onNotify('info', 'Copied to clipboard.');
    setTimeout(() => setCopiedId(null), 1600);
  };

  const handleSavePrimaryConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingDomain(true);
    try {
      const targetId = primaryDomain?.id || 'primary_domain';
      await saveDomainConfig(
        profile.uid,
        targetId,
        {
          domainName,
          senderName,
          senderPrefix,
          preferredProvider,
          cfRoutingEnabled,
          providerVerified: serverStatus.resendConfigured || serverStatus.brevoConfigured,
          verificationStatus:
            serverStatus.resendConfigured || serverStatus.brevoConfigured ? 'verified' : 'sandbox',
        },
        !primaryDomain
      );
      await updateWorkspaceProfile(profile.uid, {
        displayName: senderName,
        activeDomain: domainName,
        senderLocalPart: senderPrefix,
        timezone: profile.timezone,
      });
      onNotify('success', 'Saved workspace domain and mail relay preferences.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to save domain settings.');
    } finally {
      setSavingDomain(false);
    }
  };

  const handleAddSecondaryDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = extraDomain.trim().toLowerCase();
    if (!REGEX.DOMAIN.test(clean)) {
      onNotify('error', 'Enter a valid domain such as clinic.sunmedx.com.');
      return;
    }
    setAddingDomain(true);
    try {
      await saveDomainConfig(
        profile.uid,
        randomId('dom'),
        {
          domainName: clean,
          senderName: profile.displayName,
          senderPrefix: profile.senderLocalPart,
          preferredProvider,
          cfRoutingEnabled: false,
          providerVerified: false,
          verificationStatus: 'pending',
        },
        true
      );
      setExtraDomain('');
      onNotify('success', `Added domain ${clean}.`);
    } finally {
      setAddingDomain(false);
    }
  };

  const handleRunTestSend = async () => {
    if (!REGEX.EMAIL.test(testRecipient.trim())) {
      onNotify('error', 'Enter a valid test recipient email.');
      return;
    }
    setTestingSend(true);
    try {
      const fromEmail = `${senderPrefix}@${domainName}`;
      const result = await dispatchMailViaApi({
        provider: preferredProvider,
        fromName: senderName,
        fromEmail,
        to: testRecipient.trim(),
        subject: `Sunmedx Relay Verification (${preferredProvider.toUpperCase()})`,
        text: `This is an outbound diagnostic test sent from Sunmedx Email (${fromEmail}) using provider preference: ${preferredProvider}.`,
      });
      if (!result.ok) {
        await recordDeliveryLog(profile.uid, {
          provider:
            preferredProvider === 'brevo'
              ? 'brevo'
              : preferredProvider === 'cloudflare'
              ? 'cloudflare'
              : 'resend',
          direction: 'outbound',
          recipient: testRecipient.trim(),
          subject: 'Sunmedx Relay Verification',
          status: 'failed',
          detail: result.error || 'Dispatch error',
        });
        onNotify('error', result.error || 'Relay test failed.');
        return;
      }
      await recordDeliveryLog(profile.uid, {
        provider: result.providerUsed || 'local_sandbox',
        direction: 'outbound',
        recipient: testRecipient.trim(),
        subject: `Sunmedx Relay Verification (${preferredProvider.toUpperCase()})`,
        status: result.mode === 'live' ? 'delivered' : 'sandbox',
        detail: result.detail || 'Test completed.',
      });
      onNotify('success', result.detail || 'Test email completed.');
    } finally {
      setTestingSend(false);
    }
  };

  const handleSimulateInboundWebhook = async () => {
    setSimulatingInbound(true);
    try {
      const targetEmail = `${senderPrefix}@${domainName}`;
      const res = await fetch('/api/webhooks/test-inbound', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fromEmail: 'referrals@partnerclinic.org',
          fromName: 'Partner Referral Desk',
          toEmail: targetEmail,
          subject: `Inbound Cloudflare Test to ${targetEmail}`,
          bodyText: `Hello ${senderName},\n\nThis message verifies your Cloudflare Email Routing -> Sunmedx webhook pipeline.\n\nTime: ${new Date().toISOString()}`,
        }),
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        onNotify('error', payload.error || 'Inbound webhook check returned non-2xx (check INBOUND_WEBHOOK_SECRET).');
        return;
      }
      await onSyncInbound();
    } catch {
      onNotify('error', 'Inbound webhook test failed.');
    } finally {
      setSimulatingInbound(false);
    }
  };

  const handleSyncBrevoEvents = async () => {
    setSyncingBrevo(true);
    try {
      const existingIds = new Set(deliveryLogs.map((l) => l.id));
      const res = await syncBrevoEventsToFirestore(profile.uid, existingIds);
      if (!res.ok) {
        onNotify('error', res.error || 'Unable to sync Brevo outbound events.');
        return;
      }
      onNotify(
        res.added > 0 ? 'success' : 'info',
        res.added > 0
          ? `Synced ${res.added} new Brevo delivery event(s) to Firestore.`
          : `Checked ${res.totalFetched} Brevo event(s); logs are up to date.`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to sync Brevo events.');
    } finally {
      setSyncingBrevo(false);
    }
  };

  const handleGrantAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingAdmin(true);
    try {
      await grantAdminAccess(profile.email, newAdminUid, newAdminEmail, newAdminRole);
      setNewAdminUid('');
      setNewAdminEmail('');
      onNotify('success', 'Granted admin access.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to grant admin access.');
    } finally {
      setSavingAdmin(false);
    }
  };

  const spfRecord =
    preferredProvider === 'brevo'
      ? 'v=spf1 include:spf.brevo.com include:_spf.mx.cloudflare.net ~all'
      : 'v=spf1 include:amazonses.com include:_spf.mx.cloudflare.net ~all';

  return (
    <div className="flex-1 min-h-0 overflow-y-auto space-y-5 pr-0.5">
      <div className="bg-[#211D70] text-white border border-[#2F3A95] rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-[#F8C72E]" />
            <h1 className="font-display text-lg font-bold text-white">
              Admin Control Center
            </h1>
          </div>
          <p className="text-xs text-slate-200">
            Manage Resend &amp; Brevo relays, custom-domain DNS, Cloudflare Email Routing webhooks, delivery logs, and admin access.
          </p>
        </div>
        <div className="text-xs text-[#F8C72E] font-mono font-medium">
          {isAdmin ? `Admin Verified · ${profile.email}` : `Workspace Owner · ${profile.email}`}
        </div>
      </div>

      {/* 4-column KPI strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Mailbox Messages</div>
          <div className="text-2xl font-display font-bold text-slate-900 tabular-nums mt-1">
            {messages.length}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 tabular-nums">
            {messages.filter((m) => !m.isRead).length} unread
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Configured Domains</div>
          <div className="text-2xl font-display font-bold text-slate-900 tabular-nums mt-1">
            {domains.length}
          </div>
          <div className="text-[11px] text-teal-700 font-mono truncate mt-1">
            {profile.activeDomain}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Calendar & Bookings</div>
          <div className="text-2xl font-display font-bold text-slate-900 tabular-nums mt-1">
            {events.length + bookings.length}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 tabular-nums">
            {bookings.length} public bookings
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Cloud Drive Storage</div>
          <div className="text-2xl font-display font-bold text-slate-900 tabular-nums mt-1">
            {formatBytes(totalDriveBytes)}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 tabular-nums">
            {driveFiles.length} stored files
          </div>
        </div>
      </div>

      {/* Segmented Admin Tabs */}
      <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-lg w-fit">
        {(
          [
            ['providers', 'Resend & Brevo'],
            ['domains', 'Domains & DNS'],
            ['cloudflare', 'Cloudflare & GitHub'],
            ['logs', 'Delivery Logs'],
            ['access', 'Admin Roster'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setActiveTab(key)}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === key
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {activeTab === 'providers' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form
            onSubmit={handleSavePrimaryConfig}
            className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-4"
          >
            <h2 className="font-display text-sm font-semibold text-slate-900">
              Outbound Relay & Sender Identity
            </h2>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {(
                [
                  {
                    id: 'auto' as const,
                    title: 'Auto Select',
                    desc: 'Resend -> Brevo -> Cloudflare Email -> Sandbox.',
                    ready:
                      serverStatus.resendConfigured ||
                      serverStatus.brevoConfigured ||
                      Boolean(serverStatus.cloudflareEmailConfigured),
                  },
                  {
                    id: 'brevo' as const,
                    title: 'Brevo API',
                    desc: 'BREVO_API_KEY secret.',
                    ready: serverStatus.brevoConfigured,
                  },
                  {
                    id: 'cloudflare' as const,
                    title: 'Cloudflare Email',
                    desc: 'Workers EMAIL binding (mail.sunmedx.sbs).',
                    ready: Boolean(serverStatus.cloudflareEmailConfigured),
                  },
                  {
                    id: 'resend' as const,
                    title: 'Resend API',
                    desc: 'RESEND_API_KEY secret.',
                    ready: serverStatus.resendConfigured,
                  },
                ]
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setPreferredProvider(opt.id)}
                  className={`text-left p-3.5 rounded-lg border transition-colors cursor-pointer ${
                    preferredProvider === opt.id
                      ? 'border-[#211D70] bg-slate-50'
                      : 'border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-900">{opt.title}</span>
                    <span
                      className={`text-[11px] font-medium ${
                        opt.ready ? 'text-green-700' : 'text-amber-700'
                      }`}
                    >
                      {opt.ready ? 'Ready' : 'Pending'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1">{opt.desc}</p>
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Sender Name</label>
                <input
                  type="text"
                  required
                  value={senderName}
                  onChange={(e) => setSenderName(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Prefix</label>
                <input
                  type="text"
                  required
                  value={senderPrefix}
                  onChange={(e) => setSenderPrefix(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Custom Domain</label>
                <input
                  type="text"
                  required
                  value={domainName}
                  onChange={(e) => setDomainName(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={cfRoutingEnabled}
                onChange={(e) => setCfRoutingEnabled(e.target.checked)}
                className="accent-teal-600"
              />
              <span>Cloudflare Email Routing worker active for inbound mail</span>
            </label>

            <div className="pt-2 border-t border-slate-200 flex items-center justify-between">
              <span className="text-xs font-mono text-slate-500">
                Active sender: {senderPrefix}@{domainName}
              </span>
              <button
                type="submit"
                disabled={savingDomain}
                className="px-4 py-2 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] disabled:opacity-60 rounded-lg cursor-pointer"
              >
                {savingDomain ? 'Saving...' : 'Save Relay Config'}
              </button>
            </div>
          </form>

          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h2 className="font-display text-sm font-semibold text-slate-900">
              Live Diagnostics & Webhook Tests
            </h2>

            <div className="space-y-2 text-xs border-b border-slate-200 pb-4">
              <div className="flex items-center justify-between">
                <span className="text-slate-600">BREVO_API_KEY</span>
                <span className={serverStatus.brevoConfigured ? 'text-green-700 font-medium' : 'text-amber-700'}>
                  {serverStatus.brevoConfigured ? 'Configured' : 'Not Set (Sandbox)'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600">Cloudflare EMAIL Binding</span>
                <span className={serverStatus.cloudflareEmailConfigured ? 'text-green-700 font-medium' : 'text-amber-700'}>
                  {serverStatus.cloudflareEmailConfigured ? 'Active on Worker' : 'Local Dev Only'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600">RESEND_API_KEY</span>
                <span className={serverStatus.resendConfigured ? 'text-green-700 font-medium' : 'text-amber-700'}>
                  {serverStatus.resendConfigured ? 'Configured' : 'Not Set (Sandbox)'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600">BREVO_WEBHOOK_SECRET</span>
                <span className={serverStatus.brevoWebhookConfigured ? 'text-green-700 font-medium' : 'text-slate-500'}>
                  {serverStatus.brevoWebhookConfigured ? 'Protected' : 'Optional / Open'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600">INBOUND_WEBHOOK_SECRET</span>
                <span className={serverStatus.inboundWebhookConfigured ? 'text-green-700 font-medium' : 'text-slate-500'}>
                  {serverStatus.inboundWebhookConfigured ? 'Protected' : 'Open (Dev Mode)'}
                </span>
              </div>
            </div>

            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between gap-2 text-[11px]">
              <div className="min-w-0">
                <div className="font-medium text-slate-700">Brevo Outbound Webhook URL</div>
                <div className="font-mono text-slate-500 truncate">
                  {appBaseUrl}/api/webhooks/brevo
                </div>
              </div>
              <button
                type="button"
                onClick={() => copyText('brevoHook', `${appBaseUrl}/api/webhooks/brevo`)}
                className="p-1.5 text-slate-500 hover:text-[#211D70] shrink-0 cursor-pointer"
                title="Copy Brevo Webhook URL"
              >
                {copiedId === 'brevoHook' ? <Check className="w-3.5 h-3.5 text-green-700" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-medium text-slate-600">
                Test Outbound Dispatch ({preferredProvider.toUpperCase()})
              </label>
              <div className="flex gap-2">
                <input
                  type="email"
                  value={testRecipient}
                  onChange={(e) => setTestRecipient(e.target.value)}
                  className="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
                <button
                  type="button"
                  disabled={testingSend}
                  onClick={handleRunTestSend}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg whitespace-nowrap cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{testingSend ? 'Testing...' : 'Test Send'}</span>
                </button>
              </div>
            </div>

            <div className="pt-2 border-t border-slate-200 flex items-center justify-between gap-3">
              <span className="text-xs text-slate-500">
                Verify Cloudflare Worker -&gt; Inbox ingestion
              </span>
              <button
                type="button"
                disabled={simulatingInbound}
                onClick={handleSimulateInboundWebhook}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap cursor-pointer"
              >
                <Webhook className="w-3.5 h-3.5" />
                <span>{simulatingInbound ? 'Simulating...' : 'Test Inbound Hook'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'domains' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h2 className="font-display text-sm font-semibold text-slate-900">Workspace Domains</h2>
            <form onSubmit={handleAddSecondaryDomain} className="flex gap-2">
              <input
                type="text"
                value={extraDomain}
                onChange={(e) => setExtraDomain(e.target.value)}
                placeholder="clinic.sunmedx.com"
                className="flex-1 px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
              />
              <button
                type="submit"
                disabled={addingDomain}
                className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add</span>
              </button>
            </form>

            <div className="divide-y divide-slate-100">
              {domains.map((dom) => (
                <div key={dom.id} className="py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Globe className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                      <span className="text-xs font-mono font-semibold text-slate-900 truncate">
                        {dom.domainName}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {dom.senderPrefix}@{dom.domainName} · {dom.preferredProvider} · {dom.verificationStatus}
                    </div>
                  </div>
                  {domains.length > 1 && (
                    <button
                      type="button"
                      onClick={() => deleteDomainConfig(profile.uid, dom.id)}
                      className="p-1.5 text-slate-400 hover:text-red-600 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h2 className="font-display text-sm font-semibold text-slate-900">
              Required DNS Records for {domainName}
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3">Type</th>
                    <th className="py-2 pr-3">Host</th>
                    <th className="py-2 pr-3">Value</th>
                    <th className="py-2 text-right">Copy</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono">
                  {[
                    {
                      id: 'mx1',
                      type: 'MX',
                      host: '@',
                      value: 'route1.mx.cloudflare.net (Priority 69)',
                    },
                    {
                      id: 'spf',
                      type: 'TXT',
                      host: '@',
                      value: spfRecord,
                    },
                    {
                      id: 'dkim',
                      type: 'TXT',
                      host: preferredProvider === 'brevo' ? 'mail._domainkey' : 'resend._domainkey',
                      value: `Paste DKIM key from ${preferredProvider === 'brevo' ? 'Brevo Senders & Domains' : 'Resend Domains dashboard'}`,
                    },
                    {
                      id: 'dmarc',
                      type: 'TXT',
                      host: '_dmarc',
                      value: `v=DMARC1; p=quarantine; rua=mailto:dmarc@${domainName}`,
                    },
                  ].map((rec) => (
                    <tr key={rec.id}>
                      <td className="py-2.5 pr-3 font-semibold text-[#211D70]">{rec.type}</td>
                      <td className="py-2.5 pr-3 text-slate-700">{rec.host}</td>
                      <td className="py-2.5 pr-3 text-slate-600 break-all">{rec.value}</td>
                      <td className="py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => copyText(rec.id, rec.value)}
                          className="p-1 text-slate-400 hover:text-[#211D70] cursor-pointer"
                        >
                          {copiedId === rec.id ? (
                            <Check className="w-3.5 h-3.5 text-teal-600" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'cloudflare' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <h2 className="font-display text-sm font-semibold text-slate-900">
              GitHub to Cloudflare Workers Deployment
            </h2>
            <ol className="text-xs text-slate-600 space-y-2 list-decimal pl-4 leading-relaxed">
              <li>Push this repository to your GitHub account.</li>
              <li>
                In Cloudflare Dashboard, connect your GitHub repo using <strong>Workers Builds</strong> with build command <code className="font-mono bg-slate-100 px-1.5 py-0.5 rounded">bun run build</code> and deploy command <code className="font-mono bg-slate-100 px-1.5 py-0.5 rounded">npx wrangler deploy</code>.
              </li>
              <li>
                Add encrypted Secrets under <strong>Settings -&gt; Variables and Secrets</strong>: <code className="font-mono">BREVO_API_KEY</code> (or <code className="font-mono">RESEND_API_KEY</code>), <code className="font-mono">BREVO_WEBHOOK_SECRET</code>, <code className="font-mono">INBOUND_FORWARD_EMAIL</code>, and <code className="font-mono">INBOUND_WEBHOOK_SECRET</code>. Note: this repo maps Cloudflare&apos;s example <code className="font-mono">index.ts</code> to <code className="font-mono">cloudflare/worker.ts</code> and <code className="font-mono">wrangler.jsonc</code> to <code className="font-mono">wrangler.toml</code>.
              </li>
              <li>
                Add your Firebase Web Config variables (<code className="font-mono">VITE_FIREBASE_API_KEY</code>, <code className="font-mono">VITE_FIREBASE_AUTH_DOMAIN</code>, <code className="font-mono">VITE_FIREBASE_PROJECT_ID</code>, <code className="font-mono">VITE_FIREBASE_APP_ID</code>, <code className="font-mono">VITE_FIREBASE_FIRESTORE_DATABASE_ID</code>) in Cloudflare <strong>Variables and Secrets</strong> (since <code className="font-mono">firebase-applet-config.json</code> is gitignored).
              </li>
              <li>
                Add your Cloudflare <code className="font-mono">*.workers.dev</code> and <code className="font-mono">{domainName}</code> hostnames to Firebase Console -&gt; Authentication -&gt; <strong>Authorized domains</strong> so Google Sign-In works in production.
              </li>
            </ol>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Cloudflare Email Routing Worker
              </h2>
              <button
                type="button"
                onClick={() =>
                  copyText(
                    'cfworker',
                    `export default {\n  async email(message, env) {\n    const raw = await new Response(message.raw).text();\n    const subject = message.headers.get('subject') || '(No Subject)';\n    const idx = raw.indexOf('\\r\\n\\r\\n');\n    const bodyText = idx !== -1 ? raw.slice(idx + 4, idx + 20000) : raw.slice(0, 20000);\n    await fetch(env.SUNMEDX_WEBHOOK_URL, {\n      method: 'POST',\n      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': env.INBOUND_WEBHOOK_SECRET },\n      body: JSON.stringify({ fromEmail: message.from, toEmail: message.to, subject, bodyText })\n    });\n  }\n};`
                  )
                }
                className="inline-flex items-center gap-1 text-xs font-medium text-[#211D70] cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>Copy Worker</span>
              </button>
            </div>
            <pre className="text-[11px] font-mono bg-slate-900 text-slate-100 p-3.5 rounded-lg overflow-x-auto leading-relaxed">
{`// Route *@${domainName} -> Email Worker
// Webhook URL: ${appBaseUrl}/api/webhooks/inbound-email
export default {
  async email(message, env) {
    const raw = await new Response(message.raw).text();
    const subject = message.headers.get('subject') || '(No Subject)';
    await fetch(env.SUNMEDX_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Secret': env.INBOUND_WEBHOOK_SECRET
      },
      body: JSON.stringify({
        fromEmail: message.from,
        toEmail: message.to,
        subject,
        bodyText: raw.slice(0, 20000)
      })
    });
  }
};`}
            </pre>
          </div>
        </div>
      )}

      {activeTab === 'logs' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <MailCheck className="w-4 h-4 text-[#211D70]" />
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Delivery &amp; Webhook Audit Log
              </h2>
              <span className="text-xs text-slate-500 tabular-nums">({deliveryLogs.length})</span>
            </div>
            <button
              type="button"
              disabled={syncingBrevo}
              onClick={handleSyncBrevoEvents}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-60 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncingBrevo ? 'animate-spin' : ''}`} />
              <span>{syncingBrevo ? 'Syncing Brevo...' : 'Sync Brevo Events'}</span>
            </button>
          </div>
          {deliveryLogs.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">
              No outbound or inbound delivery events logged yet. Send a test email above to populate logs.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                    <th className="py-2.5 px-4">Time</th>
                    <th className="py-2.5 px-3">Provider</th>
                    <th className="py-2.5 px-3">Direction</th>
                    <th className="py-2.5 px-3">Address</th>
                    <th className="py-2.5 px-3">Subject</th>
                    <th className="py-2.5 px-4">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {deliveryLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-slate-50">
                      <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                        {formatTimestamp(log.createdAt)}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-800">{log.provider}</td>
                      <td className="py-2.5 px-3 capitalize text-slate-600">{log.direction}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-700">{log.recipient}</td>
                      <td className="py-2.5 px-3 text-slate-800 max-w-[220px] truncate">
                        {log.subject}
                      </td>
                      <td className="py-2.5 px-4">
                        <span
                          className={`font-medium ${
                            log.status === 'delivered'
                              ? 'text-green-700'
                              : log.status === 'failed'
                              ? 'text-red-600'
                              : 'text-amber-700'
                          }`}
                        >
                          {log.status}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === 'access' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <h2 className="font-display text-sm font-semibold text-slate-900">
              Authorized Workspace Administrators
            </h2>
            <div className="divide-y divide-slate-100 text-xs">
              <div className="py-2.5 flex items-center justify-between">
                <div>
                  <div className="font-medium text-slate-900">{PRIMARY_ADMIN_EMAIL}</div>
                  <div className="text-slate-500">Bootstrapped Root Super Admin</div>
                </div>
                <span className="font-mono text-[#211D70] font-medium">super_admin</span>
              </div>
              {admins.map((adm) => (
                <div key={adm.id} className="py-2.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="font-medium text-slate-900">{adm.email}</div>
                    <div className="font-mono text-[11px] text-slate-500">
                      UID: {adm.uid} · Granted by {adm.grantedBy}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-slate-700">{adm.role}</span>
                    {isAdmin && adm.uid !== profile.uid && (
                      <button
                        type="button"
                        onClick={() => revokeAdminAccess(adm.uid)}
                        className="text-red-600 hover:underline cursor-pointer"
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <div className="flex items-center gap-2">
              <UserPlus className="w-4 h-4 text-teal-600" />
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Grant Admin Access
              </h2>
            </div>
            {!isAdmin ? (
              <p className="text-xs text-slate-500">
                Only verified workspace administrators can grant or revoke admin privileges. Your current UID is{' '}
                <code className="font-mono bg-slate-100 px-1 rounded">{profile.uid}</code>.
              </p>
            ) : (
              <form onSubmit={handleGrantAdmin} className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">User Firebase UID</label>
                  <input
                    type="text"
                    required
                    value={newAdminUid}
                    onChange={(e) => setNewAdminUid(e.target.value)}
                    placeholder="Firebase Auth UID"
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">User Email</label>
                  <input
                    type="email"
                    required
                    value={newAdminEmail}
                    onChange={(e) => setNewAdminEmail(e.target.value)}
                    placeholder="colleague@sunmedx.com"
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Role</label>
                  <select
                    value={newAdminRole}
                    onChange={(e) => setNewAdminRole(e.target.value as 'admin' | 'super_admin')}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="admin">Admin</option>
                    <option value="super_admin">Super Admin</option>
                  </select>
                </div>
                <button
                  type="submit"
                  disabled={savingAdmin}
                  className="w-full py-2 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg cursor-pointer"
                >
                  {savingAdmin ? 'Saving...' : 'Grant Admin Role'}
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
