import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  CreditCard,
  ExternalLink,
  Globe,
  Inbox,
  MailCheck,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
  Webhook,
} from 'lucide-react';
import { auth } from '../lib/firebase';
import { PLAN_CATALOG } from '../lib/plans';
import {
  BOOTSTRAP_ADMIN_EMAILS,
  claimSharedMailboxRoute,
  createAdminEnquiryPaymentLink,
  DEFAULT_GATEWAY_CATALOG,
  deleteDomainConfig,
  deleteMailboxRoute,
  dispatchMailViaApi,
  fetchAllSubscriptionsAdmin,
  fetchAllUsersAdmin,
  grantAdminAccess,
  isBootstrapAdminEmail,
  PRIMARY_ADMIN_EMAIL,
  PRIMARY_OWNER_NAME,
  provisionEnquiryWorkspace,
  recordDeliveryLog,
  revokeAdminAccess,
  runDeliverabilityCheck,
  runInboundDiagnostics,
  saveDomainConfig,
  saveGatewayCatalog,
  syncBrevoEventsToFirestore,
  toggleMailboxRouteStatus,
  updateDomainEnquiryAdmin,
  updateUserSubscriptionAdmin,
  updateWorkspaceProfile,
  type DeliverabilityCheckResult,
  type InboundDiagnosticsResult,
} from '../lib/workspaceService';
import { formatBytes, formatTimestamp, randomId, REGEX } from '../lib/validators';
import type {
  AdminUser,
  BillingCurrency,
  BillingServerStatus,
  BillingStatus,
  BookingRequest,
  CalendarEvent,
  DeliveryLog,
  DomainConfig,
  DomainEnquiry,
  DriveFile,
  EnquiryStatus,
  GatewayCatalog,
  MailboxRoute,
  MailMessage,
  MailServerStatus,
  OutboundProvider,
  PlanTier,
  UserProfile,
  WorkspaceSubscription,
} from '../types/workspace';
import { AdminDocsScopeSection } from './AdminDocsScopeSection';

interface AdminDashboardViewProps {
  profile: UserProfile;
  domains: DomainConfig[];
  messages: MailMessage[];
  events: CalendarEvent[];
  bookings: BookingRequest[];
  driveFiles: DriveFile[];
  deliveryLogs: DeliveryLog[];
  admins: AdminUser[];
  mailboxRoutes: MailboxRoute[];
  enquiries: DomainEnquiry[];
  subscription: WorkspaceSubscription;
  billingStatus: BillingServerStatus;
  gatewayCatalog?: GatewayCatalog;
  isAdmin: boolean;
  serverStatus: MailServerStatus;
  onSyncInbound: () => Promise<void>;
  onRefreshBilling: () => Promise<void>;
  onSaveGatewayCatalog?: (catalog: GatewayCatalog) => void;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

type AdminTab =
  | 'providers'
  | 'domains'
  | 'enquiries'
  | 'plans'
  | 'gateways'
  | 'docs'
  | 'cloudflare'
  | 'logs'
  | 'access';

export const AdminDashboardView: React.FC<AdminDashboardViewProps> = ({
  profile,
  domains,
  messages,
  events,
  bookings,
  driveFiles,
  deliveryLogs,
  admins,
  mailboxRoutes,
  enquiries,
  subscription,
  billingStatus,
  gatewayCatalog,
  isAdmin,
  serverStatus,
  onSyncInbound,
  onRefreshBilling,
  onSaveGatewayCatalog,
  onNotify,
}) => {
  const primaryDomain = domains[0];
  const [activeTab, setActiveTab] = useState<AdminTab>('providers');
  const effectiveTab: AdminTab =
    !isAdmin &&
    (activeTab === 'enquiries' ||
      activeTab === 'plans' ||
      activeTab === 'gateways' ||
      activeTab === 'docs' ||
      activeTab === 'access' ||
      activeTab === 'cloudflare')
      ? 'providers'
      : activeTab;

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
    primaryDomain?.preferredProvider ||
      (serverStatus.brevoConfigured
        ? 'brevo'
        : serverStatus.resendConfigured
        ? 'resend'
        : serverStatus.cloudflareEmailConfigured
        ? 'cloudflare'
        : 'auto')
  );
  const [cfRoutingEnabled, setCfRoutingEnabled] = useState(
    primaryDomain?.cfRoutingEnabled ?? true
  );
  const [savingDomain, setSavingDomain] = useState(false);

  // Add new domain form
  const [extraDomain, setExtraDomain] = useState('');
  const [addingDomain, setAddingDomain] = useState(false);

  // Test email / webhook simulation / Brevo event sync / DNS check
  const [testRecipient, setTestRecipient] = useState(profile.email);
  const [testingSend, setTestingSend] = useState(false);
  const [simulatingInbound, setSimulatingInbound] = useState(false);
  const [syncingBrevo, setSyncingBrevo] = useState(false);
  const [checkingDns, setCheckingDns] = useState(false);
  const [dnsReport, setDnsReport] = useState<DeliverabilityCheckResult | null>(null);
  const [inboundProbeEmail, setInboundProbeEmail] = useState('info@mail.sunmedx.sbs');
  const [checkingInbound, setCheckingInbound] = useState(false);
  const [inboundReport, setInboundReport] = useState<InboundDiagnosticsResult | null>(null);

  // Admin access form
  const [newAdminUid, setNewAdminUid] = useState('');
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const [newAdminRole, setNewAdminRole] = useState<'admin' | 'super_admin'>('admin');
  const [savingAdmin, setSavingAdmin] = useState(false);

  // Users roster + Domain Enquiries + Subscriber Routes
  const [usersList, setUsersList] = useState<UserProfile[]>([]);
  const [subscriptionsByUid, setSubscriptionsByUid] = useState<Record<string, WorkspaceSubscription>>({});
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [rosterError, setRosterError] = useState('');
  const [userSearch, setUserSearch] = useState('');
  const [userPlanFilter, setUserPlanFilter] = useState<'all' | PlanTier>('all');
  const [enquiryFilter, setEnquiryFilter] = useState<'all' | EnquiryStatus>('all');
  const [enquirySearch, setEnquirySearch] = useState('');
  const [selectedEnquiryId, setSelectedEnquiryId] = useState<string>('');
  const [editPrefix, setEditPrefix] = useState('');
  const [editDomain, setEditDomain] = useState('');
  const [editTier, setEditTier] = useState<PlanTier>('pro');
  const [editAssignedUid, setEditAssignedUid] = useState('');
  const [editAdminNotes, setEditAdminNotes] = useState('');
  const [enquiryBusy, setEnquiryBusy] = useState(false);

  // Manual Subscriber Plan & Route assignment state
  const [planTargetUid, setPlanTargetUid] = useState('');
  const [planTargetTier, setPlanTargetTier] = useState<PlanTier>('pro');
  const [planTargetStatus, setPlanTargetStatus] = useState<BillingStatus>('active');
  const [savingUserPlan, setSavingUserPlan] = useState(false);

  const [routeEmail, setRouteEmail] = useState('');
  const [routeOwnerUid, setRouteOwnerUid] = useState('');
  const [savingManualRoute, setSavingManualRoute] = useState(false);
  const planFormRef = useRef<HTMLFormElement | null>(null);
  const routeFormRef = useRef<HTMLFormElement | null>(null);

  // Payment Gateways Catalog state
  const [catalogDraft, setCatalogDraft] = useState<GatewayCatalog>(
    gatewayCatalog || DEFAULT_GATEWAY_CATALOG
  );
  const [savingCatalog, setSavingCatalog] = useState(false);

  useEffect(() => {
    if (gatewayCatalog) {
      setCatalogDraft(gatewayCatalog);
    }
  }, [gatewayCatalog]);

  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (!primaryDomain) return;
    setDomainName(primaryDomain.domainName || 'mail.sunmedx.sbs');
    setSenderPrefix(primaryDomain.senderPrefix || profile.senderLocalPart);
    setSenderName(primaryDomain.senderName || profile.displayName);
    setPreferredProvider(
      primaryDomain.preferredProvider ||
        (serverStatus.brevoConfigured
          ? 'brevo'
          : serverStatus.resendConfigured
          ? 'resend'
          : serverStatus.cloudflareEmailConfigured
          ? 'cloudflare'
          : 'auto')
    );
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
    if (domainName.trim().toLowerCase() === 'sunmedx.sbs') {
      onNotify('error', 'Root domain sunmedx.sbs is reserved and email-free. Keep mail.sunmedx.sbs or enter another custom domain.');
      return;
    }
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

  const loadAdminRoster = useCallback(
    async (showToast = false) => {
      if (!isAdmin) return;
      setLoadingUsers(true);
      setRosterError('');
      try {
        const [users, subs] = await Promise.all([
          fetchAllUsersAdmin(),
          fetchAllSubscriptionsAdmin(),
        ]);
        const subMap: Record<string, WorkspaceSubscription> = {};
        for (const s of subs) {
          if (s.uid) subMap[s.uid] = s;
        }
        setUsersList(users);
        setSubscriptionsByUid(subMap);
        if (users[0]) {
          setPlanTargetUid((prev) => prev || users[0].uid);
          setRouteOwnerUid((prev) => prev || users[0].uid);
        }
        if (showToast) {
          onNotify('success', `Refreshed ${users.length} registered user record${users.length === 1 ? '' : 's'}.`);
        }
      } catch (err) {
        setRosterError(err instanceof Error ? err.message : 'Unable to load registered users.');
      } finally {
        setLoadingUsers(false);
      }
    },
    [isAdmin, onNotify]
  );

  useEffect(() => {
    if (!isAdmin) return;
    void loadAdminRoster(false);
  }, [isAdmin, loadAdminRoster]);

  const timestampToMillis = (ts: unknown): number => {
    if (!ts) return 0;
    if (ts instanceof Date) return ts.getTime();
    if (
      typeof ts === 'object' &&
      ts !== null &&
      'toDate' in ts &&
      typeof (ts as { toDate: () => Date }).toDate === 'function'
    ) {
      return (ts as { toDate: () => Date }).toDate().getTime();
    }
    if (typeof ts === 'string' || typeof ts === 'number') {
      const parsed = new Date(ts).getTime();
      return Number.isNaN(parsed) ? 0 : parsed;
    }
    return 0;
  };

  const registeredUserRows = useMemo(() => {
    return usersList
      .map((u) => {
        const sub = subscriptionsByUid[u.uid] || null;
        const planTier: PlanTier = sub?.planTier ?? 'starter';
        const billingStatus: BillingStatus = sub?.billingStatus ?? 'free';
        const isRowAdmin =
          isBootstrapAdminEmail(u.email) ||
          admins.some(
            (a) => a.uid === u.uid || (a.email && a.email.toLowerCase() === u.email.toLowerCase())
          );
        const routes = mailboxRoutes.filter((r) => r.ownerUid === u.uid);
        const activeRouteCount = routes.filter((r) => r.status === 'active').length;
        const createdMs = timestampToMillis(u.createdAt);
        return {
          user: u,
          planTier,
          billingStatus,
          isRowAdmin,
          routes,
          activeRouteCount,
          primaryRoute: routes[0]?.email || '',
          createdMs,
        };
      })
      .sort((a, b) => b.createdMs - a.createdMs || a.user.email.localeCompare(b.user.email));
  }, [usersList, subscriptionsByUid, admins, mailboxRoutes]);

  const filteredRegisteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    return registeredUserRows.filter((row) => {
      if (userPlanFilter !== 'all' && row.planTier !== userPlanFilter) return false;
      if (!q) return true;
      return (
        row.user.displayName.toLowerCase().includes(q) ||
        row.user.email.toLowerCase().includes(q) ||
        row.user.uid.toLowerCase().includes(q) ||
        row.routes.some((r) => r.email.toLowerCase().includes(q))
      );
    });
  }, [registeredUserRows, userPlanFilter, userSearch]);

  const rosterStats = useMemo(() => {
    let paidActive = 0;
    let activeRoutes = 0;
    let superAdmins = 0;
    for (const row of registeredUserRows) {
      if (row.planTier !== 'starter' && row.billingStatus === 'active') paidActive += 1;
      if (row.activeRouteCount > 0) activeRoutes += 1;
      if (row.isRowAdmin) superAdmins += 1;
    }
    return {
      total: registeredUserRows.length,
      paidActive,
      activeRoutes,
      superAdmins,
    };
  }, [registeredUserRows]);

  const handleJumpToManagePlan = (row: (typeof registeredUserRows)[number]) => {
    setPlanTargetUid(row.user.uid);
    setPlanTargetTier(row.planTier);
    setPlanTargetStatus(row.billingStatus);
    planFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    onNotify('info', `Loaded ${row.user.email} into plan editor.`);
  };

  const handleJumpToAssignRoute = (row: (typeof registeredUserRows)[number]) => {
    setRouteOwnerUid(row.user.uid);
    routeFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    onNotify('info', `Selected ${row.user.email} for inbound route assignment.`);
  };

  const selectedEnquiry = useMemo(
    () => enquiries.find((e) => e.id === selectedEnquiryId) || enquiries[0] || null,
    [enquiries, selectedEnquiryId]
  );

  useEffect(() => {
    if (!selectedEnquiry) return;
    setEditPrefix(selectedEnquiry.requestedPrefix);
    setEditDomain(selectedEnquiry.requestedDomain);
    setEditTier(selectedEnquiry.requestedTier);
    setEditAdminNotes(selectedEnquiry.adminNotes || '');
    const matchedUser = usersList.find(
      (u) => u.email.toLowerCase() === selectedEnquiry.applicantEmail.toLowerCase()
    );
    setEditAssignedUid(selectedEnquiry.assignedUid || matchedUser?.uid || '');
  }, [selectedEnquiry, usersList]);

  const filteredEnquiries = useMemo(() => {
    const q = enquirySearch.trim().toLowerCase();
    return enquiries.filter((item) => {
      if (enquiryFilter !== 'all' && item.status !== enquiryFilter) return false;
      if (!q) return true;
      return (
        item.applicantName.toLowerCase().includes(q) ||
        item.applicantEmail.toLowerCase().includes(q) ||
        item.requestedDomain.toLowerCase().includes(q) ||
        item.requestedPrefix.toLowerCase().includes(q)
      );
    });
  }, [enquiries, enquiryFilter, enquirySearch]);

  const pendingEnquiryCount = useMemo(
    () => enquiries.filter((e) => e.status === 'pending_review').length,
    [enquiries]
  );

  const handleAddSecondaryDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = extraDomain.trim().toLowerCase();
    if (!REGEX.DOMAIN.test(clean)) {
      onNotify('error', 'Enter a valid domain such as clinic.com.');
      return;
    }
    if (clean === 'sunmedx.sbs') {
      onNotify('error', 'Root domain sunmedx.sbs is reserved and email-free. Use mail.sunmedx.sbs or another custom domain.');
      return;
    }
    const customDomainCount = domains.filter(
      (d) => d.domainName && d.domainName.toLowerCase() !== 'mail.sunmedx.sbs'
    ).length;
    if (!isAdmin && clean !== 'mail.sunmedx.sbs' && customDomainCount >= subscription.maxCustomDomains) {
      onNotify(
        'error',
        `Your current plan allows ${subscription.maxCustomDomains} custom domain${
          subscription.maxCustomDomains === 1 ? '' : 's'
        }. Upgrade in Plans & Billing to add more.`
      );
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

  const handleSendPaymentLinkForEnquiry = async () => {
    if (!selectedEnquiry) return;
    if (editTier === 'starter') {
      onNotify('error', 'Select Pro or Team plan to generate a Razorpay payment link.');
      return;
    }
    setEnquiryBusy(true);
    try {
      const res = await createAdminEnquiryPaymentLink({
        enquiryId: selectedEnquiry.id,
        applicantName: selectedEnquiry.applicantName,
        applicantEmail: selectedEnquiry.applicantEmail,
        requestedDomain: editDomain,
        planTier: editTier,
      });
      if (!res.ok || !res.shortUrl) {
        onNotify('error', res.error || 'Unable to generate Razorpay payment link.');
        return;
      }
      await updateDomainEnquiryAdmin(selectedEnquiry.id, profile.email, {
        requestedDomain: editDomain,
        requestedPrefix: editPrefix,
        requestedTier: editTier,
        status: 'awaiting_payment',
        adminNotes: editAdminNotes,
        razorpayPaymentLinkUrl: res.shortUrl,
        razorpayPaymentLinkId: res.paymentLinkId || '',
        assignedUid: editAssignedUid,
      });
      onNotify(
        res.mode === 'sandbox' ? 'info' : 'success',
        res.mode === 'sandbox'
          ? 'Generated sandbox payment preview link and marked enquiry awaiting payment.'
          : `Razorpay payment link sent to ${selectedEnquiry.applicantEmail}.`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to send payment link.');
    } finally {
      setEnquiryBusy(false);
    }
  };

  const handleProvisionSelectedEnquiry = async () => {
    if (!selectedEnquiry) return;
    setEnquiryBusy(true);
    try {
      const result = await provisionEnquiryWorkspace({
        enquiry: selectedEnquiry,
        adminEmail: profile.email,
        targetUid: editAssignedUid,
        assignedPrefix: editPrefix,
        assignedDomain: editDomain,
        planTier: editTier,
        adminNotes: editAdminNotes,
      });
      await onRefreshBilling();
      onNotify(
        'success',
        result.preSignupQueued
          ? `Approved ${result.assignedEmail}. Route and plan will auto-claim when ${selectedEnquiry.applicantEmail} signs in.`
          : `Provisioned ${result.assignedEmail} and upgraded workspace plan.`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to provision workspace.');
    } finally {
      setEnquiryBusy(false);
    }
  };

  const handleRejectSelectedEnquiry = async () => {
    if (!selectedEnquiry) return;
    setEnquiryBusy(true);
    try {
      await updateDomainEnquiryAdmin(selectedEnquiry.id, profile.email, {
        status: 'rejected',
        adminNotes: editAdminNotes || 'Declined by administrator.',
      });
      onNotify('info', `Marked enquiry from ${selectedEnquiry.applicantEmail} as rejected.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to reject enquiry.');
    } finally {
      setEnquiryBusy(false);
    }
  };

  const handleAssignUserPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!planTargetUid) return;
    setSavingUserPlan(true);
    try {
      await updateUserSubscriptionAdmin(planTargetUid, planTargetTier, planTargetStatus);
      const targetUser = usersList.find((u) => u.uid === planTargetUid);
      if (targetUser) {
        const primaryRoute =
          mailboxRoutes.find((r) => r.ownerUid === targetUser.uid)?.email ||
          `${targetUser.senderLocalPart}@${targetUser.activeDomain}`;
        const token = await auth?.currentUser?.getIdToken();
        if (token) {
          await fetch('/api/admin/enquiries/register-claim', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              applicantEmail: targetUser.email,
              enquiryId: `admin_manual_${targetUser.uid}`,
              planTier: planTargetTier,
              assignedEmail: primaryRoute,
              isCustomDomain: !primaryRoute.endsWith('@mail.sunmedx.sbs'),
              targetUid: targetUser.uid,
            }),
          });
        }
      }
      await Promise.all([onRefreshBilling(), loadAdminRoster(false)]);
      onNotify('success', `Updated subscription tier to ${planTargetTier.toUpperCase()}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to update subscriber plan.');
    } finally {
      setSavingUserPlan(false);
    }
  };

  const handleAssignManualRoute = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetUser = usersList.find((u) => u.uid === routeOwnerUid);
    if (!targetUser) {
      onNotify('error', 'Select a target workspace user first.');
      return;
    }
    setSavingManualRoute(true);
    try {
      await claimSharedMailboxRoute({
        email: routeEmail,
        ownerUid: targetUser.uid,
        ownerEmail: targetUser.email,
        assignedBy: profile.email,
      });
      setRouteEmail('');
      onNotify('success', `Assigned ${routeEmail.trim().toLowerCase()} to ${targetUser.email}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to assign mailbox route.');
    } finally {
      setSavingManualRoute(false);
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
      const token = await auth?.currentUser?.getIdToken();
      const res = await fetch('/api/webhooks/test-inbound', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          fromEmail: 'referrals@partnerclinic.org',
          fromName: 'Partner Referral Desk',
          toEmail: targetEmail,
          subject: `Inbound Cloudflare Test to ${targetEmail}`,
          bodyText: `Hello ${senderName},\n\nThis message verifies your Cloudflare Email Routing -> Sunmedx Worker -> Inbox pipeline.\n\nTime: ${new Date().toISOString()}`,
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

  const handleRunDeliverabilityCheck = async () => {
    setCheckingDns(true);
    try {
      const res = await runDeliverabilityCheck(domainName || 'mail.sunmedx.sbs');
      setDnsReport(res);
      if (!res.ok) {
        onNotify('error', res.error || 'Deliverability check failed.');
      } else if (res.issues && res.issues.length > 0) {
        onNotify('info', `Found ${res.issues.length} DNS/Brevo issue(s) on ${res.domain}.`);
      } else {
        onNotify('success', `All DNS & Brevo checks passed for ${res.domain}.`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to check DNS & Brevo status.');
    } finally {
      setCheckingDns(false);
    }
  };

  const handleRunInboundDiagnostics = async () => {
    setCheckingInbound(true);
    try {
      const res = await runInboundDiagnostics(inboundProbeEmail);
      setInboundReport(res);
      if (!res.ok) {
        onNotify('error', res.error || 'Inbound pipeline check failed.');
      } else {
        onNotify('info', `Checked inbound Worker pipeline for ${res.targetEmail}.`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to inspect inbound pipeline.');
    } finally {
      setCheckingInbound(false);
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

  const handleSaveGatewayCatalogForm = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingCatalog(true);
    try {
      await saveGatewayCatalog(catalogDraft, profile.email);
      onSaveGatewayCatalog?.({ ...catalogDraft, updatedBy: profile.email });
      onNotify('success', 'Saved multi-gateway catalog & INR/USD plan pricing.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to save payment gateway catalog.');
    } finally {
      setSavingCatalog(false);
    }
  };

  const spfRecord =
    preferredProvider === 'brevo' || preferredProvider === 'auto'
      ? 'v=spf1 include:spf.brevo.com include:_spf.mx.cloudflare.net ~all'
      : 'v=spf1 include:amazonses.com include:_spf.mx.cloudflare.net ~all';

  return (
    <div className="flex-1 min-h-0 overflow-y-auto space-y-5 pr-0.5">
      <div className="bg-[#211D70] text-white border border-[#2F3A95] rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-[#F8C72E]" />
            <h1 className="font-display text-lg font-bold text-white">
              {isAdmin ? 'Isolated Super Admin Control' : 'Domain & Relay Configuration'}
            </h1>
          </div>
          <p className="text-xs text-slate-200">
            {isAdmin
              ? 'Manage Domain Enquiries, tenant mailbox routes, Super Admin roster, outbound relays, and DNS diagnostics.'
              : 'Configure your outbound relay (Resend, Brevo, or Cloudflare), custom domain DNS records, and personal delivery logs.'}
          </p>
        </div>
        <div className="text-xs text-[#F8C72E] font-mono font-medium">
          {isAdmin ? `Super Admin · ${profile.email}` : `Workspace Member · ${profile.email}`}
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
            ...(isAdmin
              ? ([
                  [
                    'enquiries',
                    pendingEnquiryCount > 0
                      ? `Domain Enquiries (${pendingEnquiryCount})`
                      : 'Domain Enquiries',
                  ],
                  ['plans', 'Subscribers & Routes'],
                  ['gateways', 'Payment Gateways'],
                  ['docs', 'Docs & Scope'],
                  ['cloudflare', 'Cloudflare & GitHub'],
                ] as const)
              : []),
            ['logs', 'Delivery Logs'],
            ...(isAdmin ? ([['access', 'Admin Roster']] as const) : []),
          ] as ReadonlyArray<readonly [AdminTab, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setActiveTab(key)}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              effectiveTab === key
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {effectiveTab === 'providers' && (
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

            {isAdmin ? (
              <>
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
                    <span className={serverStatus.brevoWebhookConfigured ? 'text-green-700 font-medium' : 'text-amber-700'}>
                      {serverStatus.brevoWebhookConfigured ? 'Protected' : 'Not Set (Disabled)'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">INBOUND_WEBHOOK_SECRET</span>
                    <span className={serverStatus.inboundWebhookConfigured ? 'text-green-700 font-medium' : 'text-amber-700'}>
                      {serverStatus.inboundWebhookConfigured ? 'Protected' : 'Not Set (Disabled)'}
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
              </>
            ) : (
              <div className="space-y-2 text-xs border-b border-slate-200 pb-4">
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">Outbound Mail Relay</span>
                  <span className={serverStatus.brevoConfigured || serverStatus.resendConfigured || serverStatus.cloudflareEmailConfigured ? 'text-green-700 font-medium' : 'text-amber-700'}>
                    {serverStatus.brevoConfigured || serverStatus.resendConfigured || serverStatus.cloudflareEmailConfigured ? 'Live Relay Active' : 'Sandbox Mode'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">Inbound Mailbox Routing</span>
                  <span className="text-green-700 font-medium">Isolated to Your Routes</span>
                </div>
              </div>
            )}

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

          {/* Outbound & Provider Readiness Checklist */}
          <div className="lg:col-span-12 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-sm font-semibold text-slate-900">
                  Outbound &amp; Provider Readiness Checklist (Phase 1 -&gt; Phase 2-3 Upgradeable)
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Evaluate sender formatting, ESP onboarding blocks, Workers Free vs Paid Email Sending, and DNS authentication before sending campaigns.
                </p>
              </div>
              <button
                type="button"
                disabled={checkingDns}
                onClick={() => void handleRunDeliverabilityCheck()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#211D70] bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-lg cursor-pointer"
              >
                <Activity className={`w-3.5 h-3.5 ${checkingDns ? 'animate-pulse' : ''}`} />
                <span>{checkingDns ? 'Checking...' : `Check Live DNS (${domainName})`}</span>
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              {(() => {
                const activeAddr = `${senderPrefix}@${domainName}`.toLowerCase();
                const isRootBlocked = domainName.trim().toLowerCase() === 'sunmedx.sbs';
                const isRolePrefix = ['leads', 'info', 'noreply', 'no-reply', 'support', 'admin', 'sales'].includes(
                  senderPrefix.trim().toLowerCase()
                );
                const isSbsTld = domainName.trim().toLowerCase().endsWith('.sbs');
                const hasApiRelay = serverStatus.brevoConfigured || serverStatus.resendConfigured;

                return (
                  <>
                    <div
                      className={`p-3.5 rounded-lg border space-y-1 ${
                        isRootBlocked
                          ? 'bg-red-50 border-red-200 text-red-900'
                          : isRolePrefix || isSbsTld
                          ? 'bg-amber-50 border-amber-200 text-amber-950'
                          : 'bg-emerald-50 border-emerald-200 text-emerald-950'
                      }`}
                    >
                      <div className="font-semibold">1. Sender &amp; ESP Signup Hygiene</div>
                      <div className="font-mono text-[11px]">{activeAddr}</div>
                      <p className="text-[11px] leading-relaxed">
                        {isRootBlocked
                          ? 'sunmedx.sbs is reserved and email-free. Switch to mail.sunmedx.sbs.'
                          : isRolePrefix || isSbsTld
                          ? 'Role prefixes (leads@, info@) and .sbs domains trigger automated ESP signup blocks (e.g. SendGrid). Sign up with a personal/Google login and add leads@mail.sunmedx.sbs as a verified sender.'
                          : 'Sender identity passes domain reservation and role-prefix checks.'}
                      </p>
                    </div>

                    <div
                      className={`p-3.5 rounded-lg border space-y-1 ${
                        hasApiRelay
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                          : 'bg-amber-50 border-amber-200 text-amber-950'
                      }`}
                    >
                      <div className="font-semibold">2. Relay Driver (Free vs Paid)</div>
                      <div className="font-mono text-[11px]">
                        {serverStatus.brevoConfigured
                          ? 'Phase 1: Brevo Active'
                          : serverStatus.resendConfigured
                          ? 'Phase 1: Resend Active'
                          : 'Relay Key Pending'}
                      </div>
                      <p className="text-[11px] leading-relaxed">
                        Brevo &amp; Resend send to arbitrary contacts on Cloudflare Workers Free. Native Cloudflare EMAIL restricts Free workers (E_RECIPIENT_PLAN_RESTRICTED) until Workers Paid ($5/mo) or Amazon SES is plugged in.
                      </p>
                    </div>

                    <div
                      className={`p-3.5 rounded-lg border space-y-1 ${
                        dnsReport?.dns?.hasBrevoSpf && dnsReport?.dns?.hasBrevoDkim1 && dnsReport?.dns?.hasBrevoDkim2
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                          : 'bg-slate-50 border-slate-200 text-slate-800'
                      }`}
                    >
                      <div className="font-semibold">3. SPF, DKIM &amp; DMARC Warm-up</div>
                      <div className="font-mono text-[11px]">
                        {dnsReport?.dns
                          ? `SPF: ${dnsReport.dns.hasBrevoSpf ? 'OK' : 'Missing'} · DKIM: ${
                              dnsReport.dns.hasBrevoDkim1 && dnsReport.dns.hasBrevoDkim2 ? 'OK' : 'Pending'
                            } · p=${dnsReport.dns.dmarcPolicy}`
                          : 'Run Live DNS Check'}
                      </div>
                      <p className="text-[11px] leading-relaxed">
                        Include <code className="font-mono">include:spf.brevo.com</code>, verify both DKIM records, and keep DMARC at <code className="font-mono">p=none</code> or <code className="font-mono">p=quarantine</code> before moving to <code className="font-mono">p=reject</code>.
                      </p>
                    </div>

                    <div className="p-3.5 rounded-lg border bg-slate-50 border-slate-200 text-slate-800 space-y-1">
                      <div className="font-semibold">4. Subdomain Inbound Routing</div>
                      <div className="font-mono text-[11px]">
                        {dnsReport?.dns?.hasCloudflareMx ? 'Cloudflare MX Active' : 'Custom Address -> sunmedx-email'}
                      </div>
                      <p className="text-[11px] leading-relaxed">
                        On subdomains like <code className="font-mono">mail.sunmedx.sbs</code>, create an explicit Custom Address rule pointing to Worker <code className="font-mono">sunmedx-email</code> rather than Destination Addresses.
                      </p>
                    </div>
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {effectiveTab === 'domains' && (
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
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Required DNS Records for {domainName}
              </h2>
              <button
                type="button"
                disabled={checkingDns}
                onClick={() => void handleRunDeliverabilityCheck()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] disabled:opacity-60 rounded-lg cursor-pointer"
              >
                <Activity className={`w-3.5 h-3.5 ${checkingDns ? 'animate-pulse' : ''}`} />
                <span>{checkingDns ? 'Checking DNS & Brevo...' : 'Run Live DNS & Brevo Check'}</span>
              </button>
            </div>

            {dnsReport && (
              <div className="p-3.5 border border-slate-200 rounded-lg bg-slate-50 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 font-semibold text-slate-900">
                  <span>Live Diagnostics for {dnsReport.domain}</span>
                  {dnsReport.brevo?.configured && (
                    <span className="font-mono text-[11px] text-slate-600">
                      Brevo Domain Auth:{' '}
                      {dnsReport.brevo.domainAuthenticated === true
                        ? 'Authenticated'
                        : dnsReport.brevo.domainAuthenticated === false
                        ? 'Not Authenticated'
                        : 'Checked via Admin'}
                    </span>
                  )}
                </div>
                {dnsReport.dns && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                    <div className={`p-2 rounded border ${dnsReport.dns.hasBrevoSpf ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-red-50 border-red-200 text-red-900'}`}>
                      <div className="font-semibold">Brevo SPF</div>
                      <div>{dnsReport.dns.hasBrevoSpf ? 'Included' : 'Missing include:spf.brevo.com'}</div>
                    </div>
                    <div className={`p-2 rounded border ${dnsReport.dns.hasBrevoDkim1 && dnsReport.dns.hasBrevoDkim2 ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-amber-50 border-amber-200 text-amber-900'}`}>
                      <div className="font-semibold">Brevo DKIM 1 & 2</div>
                      <div>{dnsReport.dns.hasBrevoDkim1 && dnsReport.dns.hasBrevoDkim2 ? 'Active' : 'Incomplete'}</div>
                    </div>
                    <div className={`p-2 rounded border ${dnsReport.dns.dmarcPolicy === 'reject' && !dnsReport.dns.hasBrevoSpf ? 'bg-red-50 border-red-200 text-red-900' : 'bg-white border-slate-200 text-slate-800'}`}>
                      <div className="font-semibold">DMARC Policy</div>
                      <div>p={dnsReport.dns.dmarcPolicy}</div>
                    </div>
                    <div className={`p-2 rounded border ${dnsReport.dns.hasCloudflareMx ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-amber-50 border-amber-200 text-amber-900'}`}>
                      <div className="font-semibold">Cloudflare MX</div>
                      <div>{dnsReport.dns.hasCloudflareMx ? 'Active' : 'Missing'}</div>
                    </div>
                  </div>
                )}
                {dnsReport.issues && dnsReport.issues.length > 0 ? (
                  <div className="p-2.5 bg-amber-50 border border-amber-200 rounded space-y-1 text-amber-950">
                    <div className="font-semibold flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      <span>Action Required for Reliable Delivery</span>
                    </div>
                    <ul className="list-disc pl-4 space-y-1 text-[11px]">
                      {dnsReport.issues.map((issue, idx) => (
                        <li key={idx}>{issue}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <div className="text-emerald-700 font-medium">
                    No DNS or Brevo domain configuration errors detected.
                  </div>
                )}
              </div>
            )}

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
                      host: domainName === 'mail.sunmedx.sbs' ? 'mail' : '@',
                      value: 'route1.mx.cloudflare.net (Priority 69)',
                    },
                    {
                      id: 'spf',
                      type: 'TXT',
                      host: domainName === 'mail.sunmedx.sbs' ? 'mail' : '@',
                      value: spfRecord,
                    },
                    {
                      id: 'dkim',
                      type: 'CNAME / TXT',
                      host:
                        preferredProvider === 'brevo' || preferredProvider === 'auto'
                          ? domainName === 'mail.sunmedx.sbs'
                            ? 'brevo1._domainkey.mail / brevo2._domainkey.mail'
                            : 'brevo1._domainkey / brevo2._domainkey'
                          : domainName === 'mail.sunmedx.sbs'
                          ? 'resend._domainkey.mail'
                          : 'resend._domainkey',
                      value: `Paste DKIM values from ${preferredProvider === 'resend' ? 'Resend Domains dashboard' : 'Brevo Senders & Domains -> Authenticate Domain'}`,
                    },
                    {
                      id: 'dmarc',
                      type: 'TXT',
                      host: domainName === 'mail.sunmedx.sbs' ? '_dmarc.mail' : '_dmarc',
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

            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-700 space-y-1">
              <div className="font-semibold text-slate-900">
                Relay Architecture Note: Cloudflare Native vs Single API Relay
              </div>
              <p className="text-[11px] leading-relaxed text-slate-600">
                Keep <strong className="text-slate-800">Brevo or Resend</strong> active for outbound campaigns on Workers Free (supports up to 500 contacts without <code className="font-mono">E_RECIPIENT_PLAN_RESTRICTED</code>). When ready to scale, swap in <strong className="text-slate-800">Amazon SES</strong> or <strong className="text-slate-800">Cloudflare Workers Paid Email Service</strong> inside the server RelayDriver without changing Contacts or Campaigns.
              </p>
            </div>
          </div>
        </div>
      )}

      {effectiveTab === 'enquiries' && isAdmin && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white border border-slate-200 rounded-xl p-3.5">
              <div className="text-[11px] text-slate-500">Pending Review</div>
              <div className="text-xl font-display font-bold text-[#211D70] tabular-nums mt-0.5">
                {pendingEnquiryCount}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-3.5">
              <div className="text-[11px] text-slate-500">Awaiting Payment</div>
              <div className="text-xl font-display font-bold text-amber-700 tabular-nums mt-0.5">
                {enquiries.filter((e) => e.status === 'awaiting_payment').length}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-3.5">
              <div className="text-[11px] text-slate-500">Approved / Provisioned</div>
              <div className="text-xl font-display font-bold text-teal-700 tabular-nums mt-0.5">
                {enquiries.filter((e) => e.status === 'approved' || e.status === 'provisioned').length}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-3.5">
              <div className="text-[11px] text-slate-500">Razorpay Integration</div>
              <div className="text-sm font-semibold text-slate-900 mt-1">
                {billingStatus.razorpayConfigured ? 'Live Keys Active' : 'Sandbox Preview'}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col">
              <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  {(['all', 'pending_review', 'awaiting_payment', 'approved', 'provisioned', 'rejected'] as const).map(
                    (st) => (
                      <button
                        key={st}
                        type="button"
                        onClick={() => setEnquiryFilter(st)}
                        className={`px-2.5 py-1 text-[11px] font-medium rounded-md cursor-pointer ${
                          enquiryFilter === st
                            ? 'bg-[#211D70] text-white'
                            : 'bg-slate-100 text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {st === 'all' ? 'All' : st.replace('_', ' ')}
                      </button>
                    )
                  )}
                </div>
                <div className="relative w-48">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="search"
                    value={enquirySearch}
                    onChange={(e) => setEnquirySearch(e.target.value)}
                    placeholder="Filter enquiries..."
                    className="w-full pl-8 pr-2.5 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
              </div>

              {filteredEnquiries.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  No domain onboarding enquiries match the current filter.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                        <th className="py-2.5 px-4">Applicant</th>
                        <th className="py-2.5 px-3">Requested Mailbox</th>
                        <th className="py-2.5 px-3">Tier</th>
                        <th className="py-2.5 px-3">Status</th>
                        <th className="py-2.5 px-4">Submitted</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredEnquiries.map((enq) => {
                        const isSel = selectedEnquiry?.id === enq.id;
                        return (
                          <tr
                            key={enq.id}
                            onClick={() => setSelectedEnquiryId(enq.id)}
                            className={`cursor-pointer ${
                              isSel ? 'bg-[#211D70]/5' : 'hover:bg-slate-50'
                            }`}
                          >
                            <td className="py-2.5 px-4">
                              <div className="font-medium text-slate-900">{enq.applicantName}</div>
                              <div className="text-[11px] text-slate-500 truncate max-w-[160px]">
                                {enq.applicantEmail}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 font-mono text-slate-800">
                              {enq.requestedPrefix}@{enq.requestedDomain}
                            </td>
                            <td className="py-2.5 px-3 uppercase font-medium text-slate-700">
                              {enq.requestedTier}
                            </td>
                            <td className="py-2.5 px-3">
                              <span
                                className={`font-medium capitalize ${
                                  enq.status === 'provisioned' || enq.status === 'approved'
                                    ? 'text-teal-700'
                                    : enq.status === 'rejected'
                                    ? 'text-red-600'
                                    : enq.status === 'awaiting_payment'
                                    ? 'text-amber-700'
                                    : 'text-[#211D70]'
                                }`}
                              >
                                {enq.status.replace('_', ' ')}
                              </span>
                            </td>
                            <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                              {formatTimestamp(enq.createdAt)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
              {!selectedEnquiry ? (
                <div className="text-xs text-slate-500 py-8 text-center">
                  Select an enquiry from the list to review, send a Razorpay link, or provision mailbox routing.
                </div>
              ) : (
                <>
                  <div className="flex items-start justify-between gap-2 pb-3 border-b border-slate-200">
                    <div>
                      <h2 className="font-display text-sm font-semibold text-slate-900">
                        Review: {selectedEnquiry.applicantName}
                      </h2>
                      <div className="text-xs text-slate-500 font-mono">
                        {selectedEnquiry.applicantEmail}
                        {selectedEnquiry.phone ? ` · ${selectedEnquiry.phone}` : ''}
                      </div>
                    </div>
                    <span className="text-[11px] font-semibold uppercase text-[#211D70]">
                      {selectedEnquiry.status.replace('_', ' ')}
                    </span>
                  </div>

                  {selectedEnquiry.notes && (
                    <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-700">
                      {selectedEnquiry.notes}
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">
                        Mailbox Prefix
                      </label>
                      <input
                        type="text"
                        value={editPrefix}
                        onChange={(e) => setEditPrefix(e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ''))}
                        className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">
                        Domain
                      </label>
                      <input
                        type="text"
                        value={editDomain}
                        onChange={(e) => setEditDomain(e.target.value.trim().toLowerCase())}
                        className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">
                        Plan Tier
                      </label>
                      <select
                        value={editTier}
                        onChange={(e) => setEditTier(e.target.value as PlanTier)}
                        className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                      >
                        {Object.values(PLAN_CATALOG).map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.priceDisplay}
                            {p.priceMonthlyInr > 0 ? '/mo' : ''})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">
                        Match Workspace User
                      </label>
                      <select
                        value={editAssignedUid}
                        onChange={(e) => setEditAssignedUid(e.target.value)}
                        className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                      >
                        <option value="">Pre-Signup Claim (User not signed in yet)</option>
                        {usersList.map((u) => (
                          <option key={u.uid} value={u.uid}>
                            {u.email} ({u.displayName})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Admin Review Notes
                    </label>
                    <textarea
                      rows={2}
                      value={editAdminNotes}
                      onChange={(e) => setEditAdminNotes(e.target.value)}
                      placeholder="DNS onboarding notes or approval reason..."
                      className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                    />
                  </div>

                  {selectedEnquiry.razorpayPaymentLinkUrl && (
                    <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg flex items-center justify-between gap-2 text-xs">
                      <a
                        href={selectedEnquiry.razorpayPaymentLinkUrl}
                        className="font-mono text-amber-900 truncate hover:underline inline-flex items-center gap-1"
                      >
                        <span>{selectedEnquiry.razorpayPaymentLinkUrl}</span>
                        <ExternalLink className="w-3 h-3 shrink-0" />
                      </a>
                      <button
                        type="button"
                        onClick={() => copyText('rzpLink', selectedEnquiry.razorpayPaymentLinkUrl)}
                        className="p-1 text-amber-800 hover:text-amber-950 shrink-0 cursor-pointer"
                      >
                        {copiedId === 'rzpLink' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  )}

                  {selectedEnquiry.status !== 'rejected' && (
                    <div className="space-y-2 pt-1">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <button
                          type="button"
                          disabled={enquiryBusy || editTier === 'starter'}
                          onClick={handleSendPaymentLinkForEnquiry}
                          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-50 rounded-lg cursor-pointer"
                        >
                          <CreditCard className="w-3.5 h-3.5" />
                          <span>Send Razorpay Link</span>
                        </button>
                        <button
                          type="button"
                          disabled={enquiryBusy}
                          onClick={handleProvisionSelectedEnquiry}
                          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-[#211D70] hover:bg-[#2F3A95] disabled:opacity-50 rounded-lg cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>Approve &amp; Provision</span>
                        </button>
                      </div>
                      <button
                        type="button"
                        disabled={enquiryBusy}
                        onClick={handleRejectSelectedEnquiry}
                        className="w-full py-1.5 text-xs font-medium text-red-600 border border-red-200 hover:bg-red-50 rounded-lg cursor-pointer"
                      >
                        Reject Enquiry
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {effectiveTab === 'plans' && isAdmin && (
        <div className="space-y-5">
          {/* KPI Snapshot */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3">
              <div className="text-[11px] font-medium text-slate-500">Registered Users</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono text-xl font-semibold text-slate-900 tabular-nums">
                  {rosterStats.total}
                </span>
                <span className="text-[11px] text-slate-400">
                  {rosterStats.total >= 100 ? 'cap 100 reached' : 'of 100 loaded'}
                </span>
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3">
              <div className="text-[11px] font-medium text-slate-500">Paid Active Plans</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono text-xl font-semibold text-[#211D70] tabular-nums">
                  {rosterStats.paidActive}
                </span>
                <span className="text-[11px] text-slate-400">Pro / Team</span>
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3">
              <div className="text-[11px] font-medium text-slate-500">Active Mailbox Owners</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono text-xl font-semibold text-teal-700 tabular-nums">
                  {rosterStats.activeRoutes}
                </span>
                <span className="text-[11px] text-slate-400">with route</span>
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3">
              <div className="text-[11px] font-medium text-slate-500">Super Admins</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono text-xl font-semibold text-slate-900 tabular-nums">
                  {rosterStats.superAdmins}
                </span>
                <span className="text-[11px] text-slate-400">unlimited quota</span>
              </div>
            </div>
          </div>

          {/* Dedicated Registered Users Table */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex items-center gap-2 min-w-0">
                <Users className="w-4 h-4 text-[#211D70] shrink-0" />
                <div>
                  <h2 className="font-display text-sm font-semibold text-slate-900">
                    Registered Users ({filteredRegisteredUsers.length}
                    {filteredRegisteredUsers.length !== rosterStats.total ? ` of ${rosterStats.total}` : ''})
                  </h2>
                  <p className="text-[11px] text-slate-500">
                    New Google and email sign-ups appear here from Firestore <code className="font-mono">users</code> · joined with <code className="font-mono">subscriptions</code> &amp; <code className="font-mono">mailboxRoutes</code>.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1 sm:flex-initial">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    placeholder="Search name, email, UID, route..."
                    className="w-full sm:w-56 pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <select
                  value={userPlanFilter}
                  onChange={(e) => setUserPlanFilter(e.target.value as 'all' | PlanTier)}
                  aria-label="Filter users by plan"
                  className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-700"
                >
                  <option value="all">All Plans</option>
                  <option value="starter">Starter</option>
                  <option value="pro">Pro</option>
                  <option value="team">Team</option>
                </select>
                <button
                  type="button"
                  onClick={() => void loadAdminRoster(true)}
                  disabled={loadingUsers}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingUsers ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
              </div>
            </div>

            {rosterError ? (
              <div className="p-6 text-center text-xs text-red-600">{rosterError}</div>
            ) : loadingUsers && usersList.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">Loading registered users...</div>
            ) : filteredRegisteredUsers.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                {usersList.length === 0
                  ? 'No registered user profiles found yet.'
                  : 'No users match the current search or plan filter.'}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                      <th className="py-2.5 px-4 font-medium">User</th>
                      <th className="py-2.5 px-3 font-medium">Role</th>
                      <th className="py-2.5 px-3 font-medium">Plan &amp; Status</th>
                      <th className="py-2.5 px-3 font-medium">Mailboxes</th>
                      <th className="py-2.5 px-3 font-medium">Route Status</th>
                      <th className="py-2.5 px-3 font-medium">Signed Up</th>
                      <th className="py-2.5 px-4 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredRegisteredUsers.map((row) => {
                      const uidCopyKey = `uid_${row.user.uid}`;
                      const hasSuspendedOnly = row.routes.length > 0 && row.activeRouteCount === 0;
                      return (
                        <tr key={row.user.uid} className="hover:bg-slate-50/80 align-top">
                          <td className="py-3 px-4 min-w-[200px]">
                            <div className="font-medium text-slate-900">
                              {row.user.displayName || 'Workspace Member'}
                            </div>
                            <div className="text-[11px] text-slate-600">{row.user.email}</div>
                            <div className="mt-0.5 flex items-center gap-1 text-[10px] font-mono text-slate-400">
                              <span>{row.user.uid.slice(0, 12)}...</span>
                              <button
                                type="button"
                                onClick={() => void copyText(uidCopyKey, row.user.uid)}
                                title="Copy full UID"
                                className="hover:text-[#211D70] cursor-pointer"
                              >
                                {copiedId === uidCopyKey ? (
                                  <Check className="w-3 h-3 text-teal-600" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                              </button>
                            </div>
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap">
                            <span
                              className={`font-medium ${
                                row.isRowAdmin ? 'text-[#211D70]' : 'text-slate-600'
                              }`}
                            >
                              {row.isRowAdmin ? 'Super Admin' : 'Subscriber'}
                            </span>
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`font-semibold uppercase tracking-wide text-[11px] ${
                                  row.planTier === 'team'
                                    ? 'text-[#211D70]'
                                    : row.planTier === 'pro'
                                    ? 'text-indigo-700'
                                    : 'text-slate-700'
                                }`}
                              >
                                {row.planTier}
                              </span>
                              <span className="text-slate-300">·</span>
                              <span
                                className={
                                  row.billingStatus === 'active'
                                    ? 'text-teal-700 font-medium'
                                    : row.billingStatus === 'past_due'
                                    ? 'text-amber-700 font-medium'
                                    : 'text-slate-500'
                                }
                              >
                                {row.billingStatus}
                              </span>
                            </div>
                            {row.isRowAdmin && (
                              <div className="text-[10px] text-slate-400">Unlimited quota</div>
                            )}
                          </td>
                          <td className="py-3 px-3 min-w-[170px]">
                            <div className="text-slate-700 tabular-nums">
                              {row.routes.length === 0
                                ? '0 routes'
                                : `${row.routes.length} route${row.routes.length === 1 ? '' : 's'}`}
                            </div>
                            {row.primaryRoute ? (
                              <div className="font-mono text-[11px] text-slate-500 truncate max-w-[210px]">
                                {row.primaryRoute}
                              </div>
                            ) : (
                              <div className="text-[11px] text-slate-400">None claimed yet</div>
                            )}
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap">
                            <span
                              className={`font-medium ${
                                row.activeRouteCount > 0
                                  ? 'text-teal-700'
                                  : hasSuspendedOnly
                                  ? 'text-amber-700'
                                  : 'text-slate-500'
                              }`}
                            >
                              {row.activeRouteCount > 0
                                ? 'Route Active'
                                : hasSuspendedOnly
                                ? 'Route Suspended'
                                : 'Pending Route'}
                            </span>
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap text-slate-600 tabular-nums">
                            {row.user.createdAt ? formatTimestamp(row.user.createdAt) : '—'}
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-3">
                              <button
                                type="button"
                                onClick={() => handleJumpToManagePlan(row)}
                                className="font-medium text-[#211D70] hover:underline cursor-pointer"
                              >
                                Manage Plan
                              </button>
                              <button
                                type="button"
                                onClick={() => handleJumpToAssignRoute(row)}
                                className="font-medium text-teal-700 hover:underline cursor-pointer"
                              >
                                Assign Route
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <div className="px-5 py-2.5 border-t border-slate-100 bg-slate-50/60 text-[11px] text-slate-500">
              Non-admin accounts must verify their email before claiming a mailbox route (<span className="font-medium text-slate-600">Route Active</span>). For raw Auth verification flags or accounts beyond the first 100 profiles, open Firebase Console → Authentication → Users.
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <form
              ref={planFormRef}
              onSubmit={handleAssignUserPlan}
              className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-5 space-y-3"
            >
              <div className="flex items-center gap-2">
                <Users className="w-4 h-4 text-[#211D70]" />
                <h2 className="font-display text-sm font-semibold text-slate-900">
                  Assign Subscriber Plan Tier
                </h2>
              </div>
              <p className="text-xs text-slate-500">
                Upgrade or adjust a subscriber&apos;s mailbox, custom domain, and Drive storage limits.
              </p>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">
                  Workspace User {loadingUsers ? '(Loading...)' : ''}
                </label>
                <select
                  value={planTargetUid}
                  onChange={(e) => setPlanTargetUid(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                >
                  {usersList.map((u) => (
                    <option key={u.uid} value={u.uid}>
                      {u.email} — {u.displayName}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Plan Tier</label>
                  <select
                    value={planTargetTier}
                    onChange={(e) => setPlanTargetTier(e.target.value as PlanTier)}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                  >
                    {Object.values(PLAN_CATALOG).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.priceDisplay}
                        {p.priceMonthlyInr > 0 ? '/mo' : ''})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Billing Status</label>
                  <select
                    value={planTargetStatus}
                    onChange={(e) => setPlanTargetStatus(e.target.value as BillingStatus)}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="active">active</option>
                    <option value="free">free</option>
                    <option value="past_due">past_due</option>
                    <option value="cancelled">cancelled</option>
                  </select>
                </div>
              </div>
              <button
                type="submit"
                disabled={savingUserPlan || !planTargetUid}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#211D70] hover:bg-[#2F3A95] disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {savingUserPlan ? 'Updating...' : 'Apply Plan Entitlement'}
              </button>
            </form>

            <form
              ref={routeFormRef}
              onSubmit={handleAssignManualRoute}
              className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-5 space-y-3"
            >
              <div className="flex items-center gap-2">
                <Inbox className="w-4 h-4 text-teal-600" />
                <h2 className="font-display text-sm font-semibold text-slate-900">
                  Assign Inbound Mailbox Route
                </h2>
              </div>
              <p className="text-xs text-slate-500">
                Route any shared <code className="font-mono">@mail.sunmedx.sbs</code> or custom-domain email exclusively to a specific user&apos;s inbox inside the single Cloudflare Worker.
              </p>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Target Email Address</label>
                <input
                  type="email"
                  required
                  value={routeEmail}
                  onChange={(e) => setRouteEmail(e.target.value)}
                  placeholder="sara@mail.sunmedx.sbs or doctor@clinic.com"
                  className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Owner Account</label>
                <select
                  value={routeOwnerUid}
                  onChange={(e) => setRouteOwnerUid(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white"
                >
                  {usersList.map((u) => (
                    <option key={u.uid} value={u.uid}>
                      {u.email} ({u.uid.slice(0, 8)}...)
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="submit"
                disabled={savingManualRoute || !routeOwnerUid}
                className="px-4 py-2 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {savingManualRoute ? 'Registering...' : 'Register Mailbox Route'}
              </button>
            </form>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Active Worker Mailbox Routes ({mailboxRoutes.length})
              </h2>
            </div>
            {mailboxRoutes.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                No per-recipient routes registered yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                      <th className="py-2.5 px-4">Mailbox Address</th>
                      <th className="py-2.5 px-3">Owner Account</th>
                      <th className="py-2.5 px-3">Type</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {mailboxRoutes.map((r) => (
                      <tr key={r.id} className="hover:bg-slate-50">
                        <td className="py-2.5 px-4 font-mono font-medium text-slate-900">{r.email}</td>
                        <td className="py-2.5 px-3 text-slate-700">{r.ownerEmail}</td>
                        <td className="py-2.5 px-3 text-slate-500">
                          {r.isCustomDomain ? 'Custom Domain' : 'Shared Domain'}
                        </td>
                        <td className="py-2.5 px-3">
                          <span
                            className={`font-medium ${
                              r.status === 'active' ? 'text-teal-700' : 'text-amber-700'
                            }`}
                          >
                            {r.status}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-right space-x-3">
                          <button
                            type="button"
                            onClick={() =>
                              void toggleMailboxRouteStatus(
                                r,
                                r.status === 'active' ? 'suspended' : 'active'
                              )
                            }
                            className="text-[#211D70] hover:underline cursor-pointer"
                          >
                            {r.status === 'active' ? 'Suspend' : 'Activate'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void deleteMailboxRoute(r)}
                            className="text-red-600 hover:underline cursor-pointer"
                          >
                            Delete
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {effectiveTab === 'gateways' && isAdmin && (
        <div className="space-y-5">
          {/* Readiness Snapshot — strictly non-secret server env status */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[
              {
                name: 'Razorpay (India · INR)',
                configured: billingStatus.razorpayConfigured,
                enabled: catalogDraft.razorpayEnabled,
                envVars: 'RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET',
                hookId: 'hook_rzp',
                hookUrl: `${appBaseUrl}/api/webhooks/razorpay`,
              },
              {
                name: 'Stripe (Global · USD/Cards)',
                configured: Boolean(billingStatus.stripeConfigured),
                enabled: catalogDraft.stripeEnabled,
                envVars: 'STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET',
                hookId: 'hook_stripe',
                hookUrl: `${appBaseUrl}/api/webhooks/stripe`,
              },
              {
                name: 'PayPal (Global · USD/Wallets)',
                configured: Boolean(billingStatus.paypalConfigured),
                enabled: catalogDraft.paypalEnabled,
                envVars: `PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID (${billingStatus.paypalMode || 'sandbox'})`,
                hookId: 'hook_paypal',
                hookUrl: `${appBaseUrl}/api/webhooks/paypal`,
              },
            ].map((gw) => (
              <div key={gw.name} className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-xs font-bold text-slate-900">{gw.name}</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      Catalog: {gw.enabled ? 'Enabled in UI' : 'Hidden'}
                    </div>
                  </div>
                  <span
                    className={`text-[11px] font-semibold ${
                      gw.configured ? 'text-teal-700' : 'text-amber-700'
                    }`}
                  >
                    {gw.configured ? 'Keys Active' : 'Sandbox Preview'}
                  </span>
                </div>
                <div className="text-[11px] font-mono text-slate-500 bg-slate-50 border border-slate-200 rounded p-2 break-all">
                  Env: {gw.envVars}
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px] bg-slate-50 border border-slate-200 rounded p-2">
                  <span className="font-mono text-slate-600 truncate">{gw.hookUrl}</span>
                  <button
                    type="button"
                    onClick={() => copyText(gw.hookId, gw.hookUrl)}
                    className="p-1 text-slate-500 hover:text-[#211D70] shrink-0 cursor-pointer"
                    title="Copy Webhook URL"
                  >
                    {copiedId === gw.hookId ? (
                      <Check className="w-3.5 h-3.5 text-teal-600" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>
            ))}
          </div>

          <form
            onSubmit={handleSaveGatewayCatalogForm}
            className="bg-white border border-slate-200 rounded-xl p-5 space-y-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-200">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <CreditCard className="w-4 h-4 text-[#211D70]" />
                  <h2 className="font-display text-sm font-semibold text-slate-900">
                    Multi-Gateway Catalog, Currency &amp; External Plan IDs
                  </h2>
                </div>
                <p className="text-xs text-slate-500">
                  Stores only public toggles, INR/USD plan prices, and external Plan/Price IDs in Firestore. Private secrets always stay in server environment secrets.
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-600 font-medium">Default Currency:</span>
                <select
                  value={catalogDraft.defaultCurrency}
                  onChange={(e) =>
                    setCatalogDraft((prev) => ({
                      ...prev,
                      defaultCurrency: e.target.value as BillingCurrency,
                    }))
                  }
                  className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white font-semibold"
                >
                  <option value="INR">INR (₹)</option>
                  <option value="USD">USD ($)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">
                  Pro Monthly (INR ₹)
                </label>
                <input
                  type="number"
                  min={0}
                  max={1000000}
                  value={catalogDraft.proMonthlyInr}
                  onChange={(e) =>
                    setCatalogDraft((prev) => ({
                      ...prev,
                      proMonthlyInr: Number(e.target.value) || 0,
                    }))
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">
                  Team Monthly (INR ₹)
                </label>
                <input
                  type="number"
                  min={0}
                  max={1000000}
                  value={catalogDraft.teamMonthlyInr}
                  onChange={(e) =>
                    setCatalogDraft((prev) => ({
                      ...prev,
                      teamMonthlyInr: Number(e.target.value) || 0,
                    }))
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">
                  Pro Monthly (USD $)
                </label>
                <input
                  type="number"
                  min={0}
                  max={100000}
                  value={catalogDraft.proMonthlyUsd}
                  onChange={(e) =>
                    setCatalogDraft((prev) => ({
                      ...prev,
                      proMonthlyUsd: Number(e.target.value) || 0,
                    }))
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">
                  Team Monthly (USD $)
                </label>
                <input
                  type="number"
                  min={0}
                  max={100000}
                  value={catalogDraft.teamMonthlyUsd}
                  onChange={(e) =>
                    setCatalogDraft((prev) => ({
                      ...prev,
                      teamMonthlyUsd: Number(e.target.value) || 0,
                    }))
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums border border-slate-200 rounded-lg"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="p-4 border border-slate-200 rounded-lg space-y-3 bg-slate-50/50">
                <label className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-900 cursor-pointer">
                  <span>Enable Razorpay (India)</span>
                  <input
                    type="checkbox"
                    checked={catalogDraft.razorpayEnabled}
                    onChange={(e) =>
                      setCatalogDraft((prev) => ({ ...prev, razorpayEnabled: e.target.checked }))
                    }
                    className="accent-[#211D70]"
                  />
                </label>
                <div>
                  <label className="block text-[11px] text-slate-600 mb-1">Razorpay Pro Plan ID</label>
                  <input
                    type="text"
                    value={catalogDraft.razorpayProPlanId}
                    onChange={(e) =>
                      setCatalogDraft((prev) => ({ ...prev, razorpayProPlanId: e.target.value }))
                    }
                    placeholder="plan_... (optional override)"
                    className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded bg-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-600 mb-1">Razorpay Team Plan ID</label>
                  <input
                    type="text"
                    value={catalogDraft.razorpayTeamPlanId}
                    onChange={(e) =>
                      setCatalogDraft((prev) => ({ ...prev, razorpayTeamPlanId: e.target.value }))
                    }
                    placeholder="plan_... (optional override)"
                    className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded bg-white"
                  />
                </div>
              </div>

              <div className="p-4 border border-slate-200 rounded-lg space-y-3 bg-slate-50/50">
                <label className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-900 cursor-pointer">
                  <span>Enable Stripe (International)</span>
                  <input
                    type="checkbox"
                    checked={catalogDraft.stripeEnabled}
                    onChange={(e) =>
                      setCatalogDraft((prev) => ({ ...prev, stripeEnabled: e.target.checked }))
                    }
                    className="accent-[#211D70]"
                  />
                </label>
                <div>
                  <label className="block text-[11px] text-slate-600 mb-1">Stripe Pro Price ID</label>
                  <input
                    type="text"
                    value={catalogDraft.stripeProPriceId}
                    onChange={(e) =>
                      setCatalogDraft((prev) => ({ ...prev, stripeProPriceId: e.target.value }))
                    }
                    placeholder="price_... (or inline price)"
                    className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded bg-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-600 mb-1">Stripe Team Price ID</label>
                  <input
                    type="text"
                    value={catalogDraft.stripeTeamPriceId}
                    onChange={(e) =>
                      setCatalogDraft((prev) => ({ ...prev, stripeTeamPriceId: e.target.value }))
                    }
                    placeholder="price_... (or inline price)"
                    className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded bg-white"
                  />
                </div>
              </div>

              <div className="p-4 border border-slate-200 rounded-lg space-y-3 bg-slate-50/50">
                <label className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-900 cursor-pointer">
                  <span>Enable PayPal (International)</span>
                  <input
                    type="checkbox"
                    checked={catalogDraft.paypalEnabled}
                    onChange={(e) =>
                      setCatalogDraft((prev) => ({ ...prev, paypalEnabled: e.target.checked }))
                    }
                    className="accent-[#211D70]"
                  />
                </label>
                <div>
                  <label className="block text-[11px] text-slate-600 mb-1">PayPal Pro Plan ID</label>
                  <input
                    type="text"
                    value={catalogDraft.paypalProPlanId}
                    onChange={(e) =>
                      setCatalogDraft((prev) => ({ ...prev, paypalProPlanId: e.target.value }))
                    }
                    placeholder="P-... (or Orders v2 fallback)"
                    className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded bg-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-600 mb-1">PayPal Team Plan ID</label>
                  <input
                    type="text"
                    value={catalogDraft.paypalTeamPlanId}
                    onChange={(e) =>
                      setCatalogDraft((prev) => ({ ...prev, paypalTeamPlanId: e.target.value }))
                    }
                    placeholder="P-... (or Orders v2 fallback)"
                    className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded bg-white"
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 pt-2 border-t border-slate-200">
              <span className="text-[11px] text-slate-500">
                Last updated by {catalogDraft.updatedBy || PRIMARY_ADMIN_EMAIL}
              </span>
              <button
                type="submit"
                disabled={savingCatalog}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-[#211D70] hover:text-white disabled:opacity-60 rounded-lg cursor-pointer transition-colors"
              >
                <BookOpen className="w-3.5 h-3.5" />
                <span>{savingCatalog ? 'Saving Catalog...' : 'Save Payment Gateway Catalog'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {effectiveTab === 'docs' && isAdmin && (
        <AdminDocsScopeSection
          billingStatus={billingStatus}
          serverStatus={serverStatus}
          gatewayCatalog={catalogDraft}
          appBaseUrl={appBaseUrl}
        />
      )}

      {effectiveTab === 'cloudflare' && isAdmin && (
        <div className="space-y-5">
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
                  Add encrypted Secrets under <strong>Settings -&gt; Variables and Secrets</strong>: <code className="font-mono">BREVO_API_KEY</code> (or <code className="font-mono">RESEND_API_KEY</code>), <code className="font-mono">BREVO_WEBHOOK_SECRET</code>, <code className="font-mono">INBOUND_FORWARD_EMAIL</code>, and <code className="font-mono">INBOUND_WEBHOOK_SECRET</code>. Worker config lives in <code className="font-mono">wrangler.jsonc</code> and <code className="font-mono">index.ts</code>.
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
                  Cloudflare Subdomain Email Routing ({domainName})
                </h2>
                <span className="text-[11px] font-medium text-green-700 bg-green-50 border border-green-200 px-2 py-0.5 rounded">
                  Worker: sunmedx-email
                </span>
              </div>
              <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 leading-relaxed">
                <strong>Important Subdomain Rule:</strong> Cloudflare&apos;s Catch-all only matches the root domain (<code className="font-mono">*@sunmedx.sbs</code>). Subdomain mailboxes like <code className="font-mono">info@mail.sunmedx.sbs</code> <strong>require an explicit Custom Address rule</strong> — and should <strong>not</strong> be added to Destination Addresses (Destination Addresses are only for external forwarding inboxes like Gmail).
              </div>
              <ol className="text-xs text-slate-600 space-y-2 list-decimal pl-4 leading-relaxed">
                <li>
                  Open <strong>Cloudflare Dashboard -&gt; sunmedx.sbs -&gt; Email -&gt; Email Routing -&gt; Settings -&gt; Subdomains</strong> and ensure <code className="font-mono bg-slate-100 px-1 py-0.5 rounded">{domainName}</code> is added.
                </li>
                <li>
                  Go to <strong>Routing rules -&gt; Custom addresses -&gt; Create address</strong> and enter the exact mailbox (for example <code className="font-mono bg-slate-100 px-1 py-0.5 rounded">info@mail.sunmedx.sbs</code> or <code className="font-mono bg-slate-100 px-1 py-0.5 rounded">leads@mail.sunmedx.sbs</code>).
                </li>
                <li>
                  Set <strong>Action</strong> to <strong>Send to a Worker</strong> and choose <code className="font-mono bg-slate-100 px-1 py-0.5 rounded">sunmedx-email</code>.
                </li>
                <li>
                  No verification link is needed to receive directly inside Sunmedx Inbox. Verification emails only happen if you add an address under <strong>Destination addresses</strong> (which still requires the Custom Address -&gt; Worker rule first if pointing to <code className="font-mono">@mail.sunmedx.sbs</code>).
                </li>
              </ol>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-sm font-semibold text-slate-900">
                  Live Inbound Pipeline &amp; Queue Inspector
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Verify whether incoming Cloudflare emails reached the <code className="font-mono">sunmedx-email</code> Worker, which owner UID holds the route, and inspect pending queue items.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="email"
                  value={inboundProbeEmail}
                  onChange={(e) => setInboundProbeEmail(e.target.value)}
                  placeholder="info@mail.sunmedx.sbs"
                  className="px-3 py-1.5 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70] w-56"
                />
                <button
                  type="button"
                  disabled={checkingInbound}
                  onClick={handleRunInboundDiagnostics}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#211D70] hover:bg-[#2F3A95] disabled:opacity-60 rounded-lg cursor-pointer whitespace-nowrap"
                >
                  <Inbox className="w-3.5 h-3.5" />
                  <span>{checkingInbound ? 'Checking...' : 'Inspect Inbound'}</span>
                </button>
              </div>
            </div>

            {inboundReport && (
              <div className="space-y-3 border-t border-slate-200 pt-4 text-xs">
                {inboundReport.issues && inboundReport.issues.length > 0 && (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg space-y-1.5 text-amber-900">
                    <div className="font-semibold flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      <span>Inbound Checklist &amp; Findings</span>
                    </div>
                    <ul className="list-disc pl-4 space-y-1">
                      {inboundReport.issues.map((issue, idx) => (
                        <li key={idx}>{issue}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                    <div className="text-[11px] font-semibold text-slate-500 uppercase">MX DNS ({inboundReport.targetDomain})</div>
                    <div className="font-mono text-slate-800">
                      {inboundReport.dns?.hasCloudflareMx ? 'Cloudflare MX Active' : 'Missing Cloudflare MX'}
                    </div>
                    <div className="text-[11px] text-slate-500 break-all">
                      {(inboundReport.dns?.domainMx || []).join(', ') || 'None'}
                    </div>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                    <div className="text-[11px] font-semibold text-slate-500 uppercase">Worker Route Owner</div>
                    <div className="font-mono text-slate-800 truncate">
                      {inboundReport.routeMatch ? inboundReport.routeMatch.ownerUid : 'Unclaimed (Admin Catch-all)'}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      {inboundReport.routeMatch ? 'Stored in private mailbox partition' : 'Stored in sunmedx-primary-inbound'}
                    </div>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                    <div className="text-[11px] font-semibold text-slate-500 uppercase">Pending DO Queue</div>
                    <div className="font-mono text-slate-800 tabular-nums">
                      Mailbox: {inboundReport.queues?.mailboxPendingCount ?? 0} · Catch-all match: {inboundReport.queues?.catchallMatchingCount ?? 0}
                    </div>
                    <div className="text-[11px] text-slate-500 tabular-nums">
                      Total catch-all pending: {inboundReport.queues?.catchallTotalCount ?? 0}
                    </div>
                  </div>
                </div>

                {inboundReport.recentTrace && inboundReport.recentTrace.length > 0 && (
                  <div className="border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 font-semibold text-slate-700">
                      Recent Worker email() Executions ({inboundReport.recentTrace.length})
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-[11px]">
                        <thead>
                          <tr className="border-b border-slate-200 text-slate-500">
                            <th className="py-2 px-3">Time</th>
                            <th className="py-2 px-3">To</th>
                            <th className="py-2 px-3">From</th>
                            <th className="py-2 px-3">Subject</th>
                            <th className="py-2 px-3">Partition / Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {inboundReport.recentTrace.map((tr) => (
                            <tr key={tr.id}>
                              <td className="py-1.5 px-3 font-mono text-slate-500 whitespace-nowrap">{formatTimestamp(tr.receivedAt)}</td>
                              <td className="py-1.5 px-3 font-mono text-slate-800">{tr.toEmail}</td>
                              <td className="py-1.5 px-3 font-mono text-slate-600">{tr.fromEmail}</td>
                              <td className="py-1.5 px-3 text-slate-800 max-w-[200px] truncate">{tr.subject}</td>
                              <td className="py-1.5 px-3 text-slate-600">{tr.status} · {tr.detail}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {effectiveTab === 'logs' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <MailCheck className="w-4 h-4 text-[#211D70]" />
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Delivery &amp; Webhook Audit Log
              </h2>
              <span className="text-xs text-slate-500 tabular-nums">({deliveryLogs.length})</span>
            </div>
            {isAdmin && (
              <button
                type="button"
                disabled={syncingBrevo}
                onClick={handleSyncBrevoEvents}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-60 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncingBrevo ? 'animate-spin' : ''}`} />
                <span>{syncingBrevo ? 'Syncing Brevo...' : 'Sync Brevo Events'}</span>
              </button>
            )}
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
                    <th className="py-2.5 px-3">Detail / Reason</th>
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
                      <td className="py-2.5 px-3 text-slate-800 max-w-[200px] truncate">
                        {log.subject}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 max-w-[280px] break-words">
                        {log.detail || '—'}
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

      {effectiveTab === 'access' && isAdmin && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <h2 className="font-display text-sm font-semibold text-slate-900">
              Isolated Super Admins &amp; Roster
            </h2>
            <p className="text-xs text-slate-500">
              Project Owner Super Admins are strictly isolated from standard subscriber mailboxes like <code className="font-mono">info@mail.sunmedx.sbs</code> and <code className="font-mono">leads@mail.sunmedx.sbs</code>. Revoke any legacy delegated admin entry below if needed.
            </p>
            <div className="divide-y divide-slate-100 text-xs">
              {BOOTSTRAP_ADMIN_EMAILS.map((admEmail) => (
                <div key={admEmail} className="py-2.5 flex items-center justify-between">
                  <div>
                    <div className="font-medium text-slate-900">
                      {admEmail === PRIMARY_ADMIN_EMAIL ? `${PRIMARY_OWNER_NAME} <${admEmail}>` : admEmail}
                    </div>
                    <div className="text-slate-500">Project Owner · Bootstrap Super Admin</div>
                  </div>
                  <span className="font-mono text-[#211D70] font-medium">super_admin</span>
                </div>
              ))}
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
                    {adm.uid !== profile.uid && (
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
