import React, { useState } from 'react';
import {
  CheckCircle2,
  CreditCard,
  ExternalLink,
  Globe,
  Mail,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { formatPlanPrice, getPlanDefinition, PLAN_CATALOG } from '../lib/plans';
import { formatBytes, formatTimestamp, REGEX } from '../lib/validators';
import {
  claimSharedMailboxRoute,
  createUnifiedBillingCheckout,
  DEFAULT_GATEWAY_CATALOG,
  deleteMailboxRoute,
  toggleMailboxRouteStatus,
} from '../lib/workspaceService';
import type {
  BillingCurrency,
  BillingServerStatus,
  DomainConfig,
  DomainEnquiry,
  DriveFile,
  GatewayCatalog,
  MailboxRoute,
  PaymentGatewayId,
  PlanTier,
  UserProfile,
  WorkspaceSubscription,
} from '../types/workspace';

interface BillingViewProps {
  profile: UserProfile;
  isAdmin: boolean;
  emailVerified: boolean;
  subscription: WorkspaceSubscription;
  billingStatus: BillingServerStatus;
  gatewayCatalog?: GatewayCatalog;
  mailboxRoutes: MailboxRoute[];
  syncedRouteEmails: string[];
  routeSyncStatus: 'idle' | 'syncing' | 'synced' | 'error';
  routeSyncError: string | null;
  domains: DomainConfig[];
  driveFiles: DriveFile[];
  enquiries: DomainEnquiry[];
  onRefreshBilling: () => Promise<void>;
  onResyncRoute: (route: MailboxRoute) => Promise<void>;
  onOpenAdminDomains: () => void;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

const ENQUIRY_STATUS_LABELS: Record<DomainEnquiry['status'], string> = {
  pending_review: 'Pending Review',
  awaiting_payment: 'Awaiting Payment',
  approved: 'Approved',
  provisioned: 'Provisioned',
  rejected: 'Rejected',
};

export const BillingView: React.FC<BillingViewProps> = ({
  profile,
  isAdmin,
  emailVerified,
  subscription,
  billingStatus,
  gatewayCatalog,
  mailboxRoutes,
  syncedRouteEmails,
  routeSyncStatus,
  routeSyncError,
  domains,
  driveFiles,
  enquiries,
  onRefreshBilling,
  onResyncRoute,
  onOpenAdminDomains,
  onNotify,
}) => {
  const catalog = gatewayCatalog || DEFAULT_GATEWAY_CATALOG;
  const [newPrefix, setNewPrefix] = useState('');
  const [claimingRoute, setClaimingRoute] = useState(false);
  const [resyncingRouteId, setResyncingRouteId] = useState<string | null>(null);
  const [upgradingTier, setUpgradingTier] = useState<PlanTier | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [sandboxNotice, setSandboxNotice] = useState<string | null>(null);
  const [currency, setCurrency] = useState<BillingCurrency>(catalog.defaultCurrency || 'INR');
  const [selectedGateway, setSelectedGateway] = useState<PaymentGatewayId>(
    catalog.razorpayEnabled ? 'razorpay' : catalog.stripeEnabled ? 'stripe' : 'paypal'
  );

  const activePlan = getPlanDefinition(subscription.planTier);
  const totalDriveBytes = driveFiles.reduce((sum, f) => sum + (f.sizeBytes || 0), 0);
  const customDomainCount = domains.filter(
    (d) => d.domainName && d.domainName.toLowerCase() !== 'mail.sunmedx.sbs'
  ).length;
  const mailboxCount = mailboxRoutes.length;

  const mailboxPct = Math.min(100, Math.round((mailboxCount / Math.max(1, subscription.maxMailboxes)) * 100));
  const customDomainPct =
    subscription.maxCustomDomains > 0
      ? Math.min(100, Math.round((customDomainCount / subscription.maxCustomDomains) * 100))
      : customDomainCount > 0
      ? 100
      : 0;
  const drivePct = Math.min(100, Math.round((totalDriveBytes / Math.max(1, subscription.maxDriveBytes)) * 100));

  const atMailboxLimit = !isAdmin && mailboxCount >= subscription.maxMailboxes;

  const handleClaimAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!emailVerified) {
      onNotify('error', 'Please verify your email address before claiming a new mailbox route.');
      return;
    }
    if (atMailboxLimit) {
      onNotify(
        'error',
        `Your ${activePlan.name} plan allows up to ${subscription.maxMailboxes} mailbox address${
          subscription.maxMailboxes === 1 ? '' : 'es'
        }. Upgrade to add more.`
      );
      return;
    }
    const cleanLocal = newPrefix.trim().toLowerCase();
    if (!cleanLocal || !REGEX.LOCAL_PART.test(cleanLocal)) {
      onNotify('error', 'Enter a valid prefix using letters, numbers, dots, underscores, or hyphens.');
      return;
    }

    setClaimingRoute(true);
    try {
      const fullEmail = `${cleanLocal}@mail.sunmedx.sbs`;
      const claimed = await claimSharedMailboxRoute({
        email: fullEmail,
        ownerUid: profile.uid,
        ownerEmail: profile.email,
        assignedBy: profile.email,
        isCustomDomain: false,
      });
      setNewPrefix('');
      if (claimed.workerSyncOk === false) {
        onNotify(
          'error',
          claimed.workerSyncError ||
            `Claimed ${fullEmail} in database, but Worker edge sync failed. Click Re-sync Worker Route below.`
        );
      } else {
        onNotify('success', `Claimed ${fullEmail}. Inbound mail to this address now routes to your inbox.`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to claim mailbox address.');
    } finally {
      setClaimingRoute(false);
    }
  };

  const handleResyncSingle = async (route: MailboxRoute) => {
    setResyncingRouteId(route.id);
    try {
      await onResyncRoute(route);
    } finally {
      setResyncingRouteId(null);
    }
  };

  const handleUpgradeTier = async (tier: 'pro' | 'team') => {
    setUpgradingTier(tier);
    setSandboxNotice(null);
    try {
      const res = await createUnifiedBillingCheckout({
        gateway: selectedGateway,
        planTier: tier,
        currency,
      });
      if (!res.ok) {
        onNotify('error', res.error || `Unable to start ${selectedGateway} checkout.`);
        return;
      }
      const targetUrl = res.checkoutUrl || res.shortUrl;
      if (res.mode === 'sandbox' || !targetUrl) {
        setSandboxNotice(
          res.detail ||
            `${selectedGateway.toUpperCase()} keys are not configured yet. Configure the server secrets in your deployment environment to launch live ${currency} checkout.`
        );
        onNotify('info', `${selectedGateway.toUpperCase()} checkout is currently in sandbox mode.`);
        return;
      }
      try {
        window.sessionStorage.setItem('sunmedx_pending_plan_tier', tier);
        window.sessionStorage.setItem('sunmedx_pending_gateway', selectedGateway);
        window.sessionStorage.setItem('sunmedx_pending_currency', currency);
      } catch {
        // Ignore sessionStorage restrictions
      }
      window.location.href = targetUrl;
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to reach billing checkout API.');
    } finally {
      setUpgradingTier(null);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshBilling();
      onNotify('info', 'Refreshed plan and quota status.');
    } finally {
      setRefreshing(false);
    }
  };

  const allGatewayOptions: Array<{
    id: PaymentGatewayId;
    label: string;
    region: string;
    ready: boolean;
    enabled: boolean;
  }> = [
    {
      id: 'razorpay',
      label: 'Razorpay',
      region: 'India · UPI / Cards / NetBanking',
      ready: billingStatus.razorpayConfigured,
      enabled: catalog.razorpayEnabled,
    },
    {
      id: 'stripe',
      label: 'Stripe',
      region: 'International · Visa / MC / Amex / Apple Pay',
      ready: Boolean(billingStatus.stripeConfigured),
      enabled: catalog.stripeEnabled,
    },
    {
      id: 'paypal',
      label: 'PayPal',
      region: 'International · PayPal Wallet & Cards',
      ready: Boolean(billingStatus.paypalConfigured),
      enabled: catalog.paypalEnabled,
    },
  ];
  const gatewayOptions = allGatewayOptions.filter((g) => g.enabled);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto space-y-5 pr-0.5">
      {/* Plan Header */}
      <div className="bg-[#211D70] text-white border border-[#2F3A95] rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <CreditCard className="w-5 h-5 text-[#F8C72E]" />
            <h1 className="font-display text-lg font-bold text-white">
              Workspace Plan, Mailboxes &amp; Billing
            </h1>
          </div>
          <p className="text-xs text-slate-200">
            Active plan: <strong className="text-[#F8C72E]">{activePlan.name}</strong> (
            {formatPlanPrice(subscription.planTier, currency, catalog)}
            {subscription.planTier !== 'starter' ? '/mo' : ''}) ·{' '}
            {billingStatus.mode === 'live' ? 'Live Payment Checkout Ready' : 'Sandbox Preview Mode'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center p-0.5 bg-[#171454] border border-white/15 rounded-lg text-xs">
            {(['INR', 'USD'] as const).map((curr) => (
              <button
                key={curr}
                type="button"
                onClick={() => {
                  setCurrency(curr);
                  if (curr === 'USD' && selectedGateway === 'razorpay') {
                    if (catalog.stripeEnabled) setSelectedGateway('stripe');
                    else if (catalog.paypalEnabled) setSelectedGateway('paypal');
                  }
                }}
                className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer transition-colors ${
                  currency === curr ? 'bg-[#F8C72E] text-[#1E1B4B]' : 'text-slate-200 hover:text-white'
                }`}
              >
                {curr === 'INR' ? 'INR (₹)' : 'USD ($)'}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={refreshing}
            onClick={handleRefresh}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#2F3A95] hover:bg-[#3b47ad] border border-white/15 rounded-lg transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Sync Billing</span>
          </button>
        </div>
      </div>

      {/* Quota Usage Strip */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-500 font-medium">Active Mailboxes</span>
            <span className="font-mono tabular-nums font-semibold text-slate-900">
              {mailboxCount} / {isAdmin ? '∞' : subscription.maxMailboxes}
            </span>
          </div>
          <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                atMailboxLimit ? 'bg-amber-500' : 'bg-[#211D70]'
              }`}
              style={{ width: `${isAdmin ? Math.min(100, mailboxCount * 10) : mailboxPct}%` }}
            />
          </div>
          <div className="text-[11px] text-slate-500">
            Routed exclusively to your account via single-worker partitions.
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-500 font-medium">Custom Domains</span>
            <span className="font-mono tabular-nums font-semibold text-slate-900">
              {customDomainCount} / {isAdmin ? '∞' : subscription.maxCustomDomains}
            </span>
          </div>
          <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                !isAdmin && customDomainCount > subscription.maxCustomDomains ? 'bg-red-500' : 'bg-teal-600'
              }`}
              style={{ width: `${isAdmin ? Math.min(100, customDomainCount * 20) : customDomainPct}%` }}
            />
          </div>
          <div className="text-[11px] text-slate-500 flex items-center justify-between gap-2">
            <span>Own domain MX + DNS configuration.</span>
            <button
              type="button"
              onClick={onOpenAdminDomains}
              className="text-[#211D70] font-medium hover:underline cursor-pointer"
            >
              Manage DNS
            </button>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-500 font-medium">Cloud Drive Storage</span>
            <span className="font-mono tabular-nums font-semibold text-slate-900">
              {formatBytes(totalDriveBytes)} / {formatBytes(subscription.maxDriveBytes)}
            </span>
          </div>
          <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                drivePct >= 90 ? 'bg-red-500' : 'bg-[#211D70]'
              }`}
              style={{ width: `${drivePct}%` }}
            />
          </div>
          <div className="text-[11px] text-slate-500">
            {driveFiles.length} stored file{driveFiles.length === 1 ? '' : 's'} with share links.
          </div>
        </div>
      </div>

      {sandboxNotice && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-xs text-amber-900">
          {sandboxNotice}
        </div>
      )}

      {/* Gateway Checkout Selector */}
      {gatewayOptions.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-slate-900">Preferred Checkout Gateway</span>
            <span className="text-slate-500">
              Select India (Razorpay) or International (Stripe / PayPal)
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            {gatewayOptions.map((gw) => {
              const active = selectedGateway === gw.id;
              return (
                <button
                  key={gw.id}
                  type="button"
                  onClick={() => setSelectedGateway(gw.id)}
                  className={`text-left p-3 rounded-lg border transition-colors cursor-pointer ${
                    active
                      ? 'border-[#211D70] bg-slate-50 ring-1 ring-[#211D70]'
                      : 'border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-900">{gw.label}</span>
                    <span
                      className={`text-[11px] font-medium ${
                        gw.ready ? 'text-teal-700' : 'text-amber-700'
                      }`}
                    >
                      {gw.ready ? 'Ready' : 'Sandbox'}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">{gw.region}</div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 3-Tier Plan Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {Object.values(PLAN_CATALOG).map((plan) => {
          const isCurrent = subscription.planTier === plan.id;
          const isPaidTier = plan.id === 'pro' || plan.id === 'team';
          const isDowngrade =
            (subscription.planTier === 'team' && plan.id !== 'team') ||
            (subscription.planTier === 'pro' && plan.id === 'starter');
          const formattedPrice = formatPlanPrice(plan.id, currency, catalog);

          return (
            <div
              key={plan.id}
              className={`bg-white rounded-xl p-5 flex flex-col justify-between gap-4 border ${
                isCurrent ? 'border-[#211D70] ring-1 ring-[#211D70]' : 'border-slate-200'
              }`}
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-bold text-slate-900">{plan.name}</h2>
                    <p className="text-xs text-slate-500 mt-0.5">{plan.audience}</p>
                  </div>
                  {isCurrent && (
                    <span className="px-2 py-0.5 text-[11px] font-semibold text-[#211D70] bg-[#F8C72E]/30 rounded">
                      Current
                    </span>
                  )}
                </div>

                <div className="flex items-baseline gap-1.5">
                  <span className="text-2xl font-display font-bold text-slate-900 tabular-nums">
                    {formattedPrice}
                  </span>
                  <span className="text-xs text-slate-500">{plan.billingCadence}</span>
                </div>

                <ul className="space-y-2 text-xs text-slate-700 pt-1">
                  {plan.highlights.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <CheckCircle2 className="w-3.5 h-3.5 text-teal-600 shrink-0 mt-0.5" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div>
                {isCurrent ? (
                  <div className="w-full py-2 text-center text-xs font-semibold text-teal-700 bg-teal-50 border border-teal-200 rounded-lg">
                    Active Workspace Plan
                  </div>
                ) : isPaidTier && !isDowngrade ? (
                  <button
                    type="button"
                    disabled={upgradingTier !== null}
                    onClick={() => void handleUpgradeTier(plan.id as 'pro' | 'team')}
                    className="w-full py-2.5 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-[#211D70] hover:text-white disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                  >
                    {upgradingTier === plan.id
                      ? `Preparing ${selectedGateway.toUpperCase()}...`
                      : `Upgrade via ${selectedGateway.charAt(0).toUpperCase()}${selectedGateway.slice(1)}`}
                  </button>
                ) : (
                  <div className="w-full py-2 text-center text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg">
                    {isDowngrade ? 'Included in higher tier' : 'Default Free Plan'}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* My Mailbox Addresses Manager */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Mail className="w-4 h-4 text-[#211D70]" />
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900">
                My Mailbox Addresses ({mailboxRoutes.length})
              </h2>
              <p className="text-xs text-slate-500">
                Every inbound email to these addresses is routed privately to your inbox only.
              </p>
            </div>
          </div>
        </div>

        <form onSubmit={handleClaimAddress} className="flex flex-wrap items-center gap-2">
          <div className="flex items-center border border-slate-200 rounded-lg overflow-hidden bg-white focus-within:border-[#211D70]">
            <input
              type="text"
              value={newPrefix}
              onChange={(e) => setNewPrefix(e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ''))}
              placeholder="e.g. sara"
              disabled={atMailboxLimit}
              className="px-3 py-2 text-xs font-mono focus:outline-none w-44 disabled:bg-slate-50"
            />
            <span className="px-3 py-2 text-xs font-mono bg-slate-50 border-l border-slate-200 text-slate-600">
              @mail.sunmedx.sbs
            </span>
          </div>
          <button
            type="submit"
            disabled={claimingRoute || atMailboxLimit}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#211D70] hover:bg-[#2F3A95] disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{claimingRoute ? 'Claiming...' : 'Claim Shared Alias'}</span>
          </button>
          {atMailboxLimit && (
            <span className="text-xs text-amber-700">
              Mailbox cap reached ({subscription.maxMailboxes}). Upgrade to Pro or Team to add more addresses.
            </span>
          )}
        </form>

        {routeSyncError && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">
            Edge route sync warning: {routeSyncError}
          </div>
        )}

        {mailboxRoutes.length === 0 ? (
          <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-500">
            No mailbox routes registered yet. Claim your primary <code className="font-mono">@mail.sunmedx.sbs</code> address above.
          </div>
        ) : (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
            {mailboxRoutes.map((route) => {
              const isSynced =
                route.status === 'active' && syncedRouteEmails.includes(route.email.toLowerCase());
              const isSyncingRow = resyncingRouteId === route.id || (routeSyncStatus === 'syncing' && !isSynced);
              return (
                <div
                  key={route.id}
                  className="px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs bg-white hover:bg-slate-50"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Globe className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    <span className="font-mono font-medium text-slate-900 truncate">{route.email}</span>
                    <span className="text-slate-300" aria-hidden="true">·</span>
                    <span className="text-[11px] text-slate-500 whitespace-nowrap">
                      {route.isCustomDomain ? 'Custom Domain' : 'Shared Domain'}
                    </span>
                    <span className="text-slate-300" aria-hidden="true">·</span>
                    <span
                      className={`text-[11px] font-medium whitespace-nowrap ${
                        route.status !== 'active'
                          ? 'text-slate-400'
                          : isSynced
                          ? 'text-teal-700'
                          : 'text-amber-700'
                      }`}
                    >
                      {route.status !== 'active'
                        ? 'Routing Paused'
                        : isSynced
                        ? 'Worker Route Synced'
                        : isSyncingRow
                        ? 'Syncing Route...'
                        : 'Sync Needed'}
                    </span>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <button
                      type="button"
                      disabled={resyncingRouteId === route.id}
                      onClick={() => void handleResyncSingle(route)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-[#211D70] bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${resyncingRouteId === route.id ? 'animate-spin' : ''}`} />
                      <span>{resyncingRouteId === route.id ? 'Syncing...' : 'Re-sync Worker Route'}</span>
                    </button>
                    <span
                      className={`font-medium whitespace-nowrap ${
                        route.status === 'active' ? 'text-teal-700' : 'text-amber-700'
                      }`}
                    >
                      {route.status === 'active' ? 'Active' : 'Suspended'}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        void toggleMailboxRouteStatus(
                          route,
                          route.status === 'active' ? 'suspended' : 'active'
                        )
                      }
                      className="inline-flex items-center gap-1 text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {route.status === 'active' ? (
                        <>
                          <PauseCircle className="w-3.5 h-3.5" />
                          <span>Pause</span>
                        </>
                      ) : (
                        <>
                          <PlayCircle className="w-3.5 h-3.5" />
                          <span>Activate</span>
                        </>
                      )}
                    </button>
                    {mailboxRoutes.length > 1 && (
                      <button
                        type="button"
                        onClick={() => void deleteMailboxRoute(route)}
                        aria-label={`Remove ${route.email}`}
                        className="text-red-600 hover:text-red-700 shrink-0 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* User's Submitted Enquiries */}
      {enquiries.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <h2 className="font-display text-sm font-semibold text-slate-900">
            My Domain &amp; Onboarding Enquiries
          </h2>
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
            {enquiries.map((enq) => (
              <div
                key={enq.id}
                className="p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div className="space-y-0.5">
                  <div className="font-mono font-semibold text-slate-900">
                    {enq.requestedPrefix}@{enq.requestedDomain}
                  </div>
                  <div className="text-slate-500">
                    Plan: <span className="uppercase font-medium">{enq.requestedTier}</span> · Submitted{' '}
                    {formatTimestamp(enq.createdAt)}
                  </div>
                  {enq.adminNotes && (
                    <div className="text-slate-600 pt-0.5">Admin note: {enq.adminNotes}</div>
                  )}
                </div>
                <div className="flex items-center gap-3">
                  <span className="font-semibold text-[#211D70]">
                    {ENQUIRY_STATUS_LABELS[enq.status]}
                  </span>
                  {enq.status === 'awaiting_payment' && enq.razorpayPaymentLinkUrl && (
                    <a
                      href={enq.razorpayPaymentLinkUrl}
                      className="inline-flex items-center gap-1 px-3 py-1.5 font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-[#211D70] hover:text-white rounded-lg transition-colors"
                    >
                      <span>Pay via Razorpay</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
