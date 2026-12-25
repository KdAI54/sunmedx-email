import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, sendEmailVerification, signOut, type User } from 'firebase/auth';
import {
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  where,
} from 'firebase/firestore';
import {
  Archive,
  Calendar,
  Clock,
  CreditCard,
  FileEdit,
  FolderKanban,
  Inbox,
  LogOut,
  Mail,
  Menu,
  PenSquare,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { AdminDashboardView } from './components/AdminDashboardView';
import { BillingView } from './components/BillingView';
import { CalendarView } from './components/CalendarView';
import { ComposeModal } from './components/ComposeModal';
import { ContactsMarketingView } from './components/ContactsMarketingView';
import { DriveView } from './components/DriveView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { MailView } from './components/MailView';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PublicBookingView } from './components/PublicBookingView';
import { PublicShareView } from './components/PublicShareView';
import { PWAInstallButton } from './components/PWAInstallButton';
import { SignInScreen } from './components/SignInScreen';
import { SunmedxLogo } from './components/SunmedxLogo';
import {
  activeDatabaseId,
  auth,
  db,
  ensureFirebaseReady,
  handleFirestoreError,
  isFirebaseConfigured,
  OperationType,
} from './lib/firebase';
import { getPlanDefinition } from './lib/plans';
import { LIMITS, randomId } from './lib/validators';
import {
  claimApprovedEnquiryOnLogin,
  claimSharedMailboxRoute,
  confirmUnifiedBillingPayment,
  createDriveFile,
  createMailMessage,
  DEFAULT_GATEWAY_CATALOG,
  ensureSubscriptionDoc,
  ensureWorkspaceProfile,
  fetchBillingServerStatus,
  fetchCampaignOptOuts,
  fetchGatewayCatalog,
  fetchOwnerBookings,
  fetchServerBillingEntitlement,
  isBootstrapAdminEmail,
  reconcileCampaignOptOuts,
  recordDeliveryLog,
  resurfaceSnoozedMessages,
  syncMailboxRouteToWorker,
  syncUserRoutesToWorker,
} from './lib/workspaceService';
import type {
  AdminUser,
  BillingCurrency,
  BillingServerStatus,
  BookingProfile,
  BookingRequest,
  CalendarEvent,
  Campaign,
  Contact,
  DeliveryLog,
  DomainConfig,
  DomainEnquiry,
  DriveFile,
  EmailTemplate,
  GatewayCatalog,
  MailboxRoute,
  MailFolder,
  MailMessage,
  MailServerStatus,
  PaymentGatewayId,
  ToastNotice,
  UserProfile,
  WorkspaceSection,
  WorkspaceSubscription,
} from './types/workspace';

function parseSpecialRoute(pathname: string):
  | { type: 'workspace' }
  | { type: 'book'; slug: string }
  | { type: 'share'; shareSlug: string } {
  const bookMatch = pathname.match(/^\/book\/([a-z0-9-]+)\/?$/i);
  if (bookMatch) return { type: 'book', slug: bookMatch[1].toLowerCase() };
  const shareMatch = pathname.match(/^\/share\/([a-zA-Z0-9_-]+)\/?$/);
  if (shareMatch) return { type: 'share', shareSlug: shareMatch[1] };
  return { type: 'workspace' };
}

function SunmedxWorkspace() {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const route = useMemo(() => parseSpecialRoute(pathname), [pathname]);

  const [firebaseReady, setFirebaseReady] = useState<boolean>(isFirebaseConfigured);
  const [checkingFirebase, setCheckingFirebase] = useState<boolean>(!isFirebaseConfigured);
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);

  const [section, setSection] = useState<WorkspaceSection>('mail');
  const [activeFolder, setActiveFolder] = useState<MailFolder>('inbox');
  const [searchQuery, setSearchQuery] = useState('');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [messages, setMessages] = useState<MailMessage[]>([]);
  const [domains, setDomains] = useState<DomainConfig[]>([]);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [driveFiles, setDriveFiles] = useState<DriveFile[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [emailTemplates, setEmailTemplates] = useState<EmailTemplate[]>([]);
  const [deliveryLogs, setDeliveryLogs] = useState<DeliveryLog[]>([]);
  const [bookingProfile, setBookingProfile] = useState<BookingProfile | null>(null);
  const [bookings, setBookings] = useState<BookingRequest[]>([]);
  const [admins, setAdmins] = useState<AdminUser[]>([]);
  const [mailboxRoutes, setMailboxRoutes] = useState<MailboxRoute[]>([]);
  const [mailboxRoutesLoaded, setMailboxRoutesLoaded] = useState(false);
  const [syncedRouteEmails, setSyncedRouteEmails] = useState<string[]>([]);
  const [routeSyncStatus, setRouteSyncStatus] = useState<'idle' | 'syncing' | 'synced' | 'error'>('idle');
  const [routeSyncError, setRouteSyncError] = useState<string | null>(null);
  const [enquiries, setEnquiries] = useState<DomainEnquiry[]>([]);
  const [firestoreSubscription, setFirestoreSubscription] = useState<WorkspaceSubscription | null>(null);
  const [serverBilling, setServerBilling] = useState<WorkspaceSubscription | null>(null);
  const [billingStatus, setBillingStatus] = useState<BillingServerStatus>({
    razorpayConfigured: false,
    proPlanConfigured: false,
    teamPlanConfigured: false,
    mode: 'sandbox',
  });
  const [gatewayCatalog, setGatewayCatalog] = useState<GatewayCatalog>(DEFAULT_GATEWAY_CATALOG);
  const [loadingData, setLoadingData] = useState(true);

  const [serverStatus, setServerStatus] = useState<MailServerStatus>({
    resendConfigured: false,
    brevoConfigured: false,
    inboundWebhookConfigured: false,
    appUrl: '',
  });

  const [composeState, setComposeState] = useState<{
    open: boolean;
    replyTo?: MailMessage | null;
    draft?: MailMessage | null;
    attachment?: DriveFile | null;
    initialToEmail?: string;
    initialSubject?: string;
    initialBodyText?: string;
    initialBodyHtml?: string;
  }>({ open: false });

  const [toasts, setToasts] = useState<ToastNotice[]>([]);

  const notify = useCallback((tone: 'success' | 'info' | 'error', message: string) => {
    const id = randomId('toast');
    setToasts((prev) => [...prev.slice(-3), { id, tone, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3600);
  }, []);

  const navigate = useCallback((nextPath: string) => {
    window.history.pushState({}, '', nextPath);
    setPathname(nextPath);
  }, []);

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);


  useEffect(() => {
    if (firebaseReady) {
      setCheckingFirebase(false);
      return;
    }
    let active = true;
    ensureFirebaseReady().then((ok) => {
      if (!active) return;
      setFirebaseReady(ok);
      setCheckingFirebase(false);
    });
    return () => {
      active = false;
    };
  }, [firebaseReady]);

  const [needsEmailVerification, setNeedsEmailVerification] = useState(false);
  const [dismissVerifyBanner, setDismissVerifyBanner] = useState(false);

  const loadUserProfile = useCallback(async (targetUser: User, forceReload = false) => {
    setProfileError(null);
    if (forceReload) {
      try {
        await targetUser.reload();
        if (targetUser.emailVerified) {
          await targetUser.getIdToken(true);
        }
      } catch (reloadErr) {
        console.warn('Non-fatal Auth reload error:', reloadErr);
        // If already in workspace, notify without disconnecting inbox
        setProfile((current) => {
          if (current) {
            notify('error', 'Network error refreshing verification status. Staying connected to inbox.');
          }
          return current;
        });
      }
    }
    try {
      setNeedsEmailVerification(!targetUser.emailVerified);
      if (forceReload && targetUser.emailVerified) {
        autoClaimedRouteUidRef.current = '';
        syncedRouteSigRef.current = '';
      }
      const prof = await ensureWorkspaceProfile(targetUser);
      setProfile(prof);
    } catch (err) {
      console.error(err);
      let msg = err instanceof Error ? err.message : 'Unable to initialize your workspace profile.';
      try {
        const parsed = JSON.parse(msg) as { error?: string };
        if (parsed.error) msg = parsed.error;
      } catch {
        // Keep string message
      }
      if (msg.toLowerCase().includes('client is offline')) {
        msg = `${msg} (Database target: ${activeDatabaseId || 'unknown'}. Verify VITE_FIREBASE_FIRESTORE_DATABASE_ID is your Firestore database ID, not a storageBucket.)`;
      } else if (msg.includes('auth/network-request-failed')) {
        msg = 'Network request to Firebase Auth failed. Check your connection or browser blocker and click Retry.';
      }
      setProfileError(msg);
      if (!forceReload) {
        setProfile(null);
      }
    }
  }, [notify]);

  useEffect(() => {
    if (!firebaseReady || !auth) return;
    const unsub = onAuthStateChanged(auth, async (nextUser) => {
      setUser(nextUser);
      if (nextUser) {
        await loadUserProfile(nextUser);
      } else {
        setProfile(null);
        setProfileError(null);
      }
      setAuthReady(true);
    });
    return unsub;
  }, [firebaseReady, loadUserProfile]);

  const uid = user?.uid || '';
  const profileReady = Boolean(profile);
  const isAdmin = useMemo(() => {
    if (!user?.email || !user.emailVerified) return false;
    if (isBootstrapAdminEmail(user.email)) return true;
    return admins.some((a) => a.uid === user.uid);
  }, [user, admins]);

  useEffect(() => {
    if (!firebaseReady || !authReady || !uid || !auth?.currentUser) return;
    let active = true;
    auth.currentUser
      .getIdToken()
      .then((token) =>
        fetch('/api/mail/status', {
          headers: { Authorization: `Bearer ${token}` },
        })
      )
      .then((r) => (r.ok ? r.json() : null))
      .then((d: MailServerStatus | null) => {
        if (active && d) setServerStatus(d);
      })
      .catch(() => {
        // Keep defaults
      });
    return () => {
      active = false;
    };
  }, [firebaseReady, authReady, uid]);

  useEffect(() => {
    const isMidnight = profile?.themeMode === 'midnight' && route.type === 'workspace';
    document.documentElement.classList.toggle('dark', Boolean(isMidnight));
    return () => {
      document.documentElement.classList.remove('dark');
    };
  }, [profile?.themeMode, route.type]);

  useEffect(() => {
    if (!firebaseReady || !authReady || !uid || !profileReady || !db) {
      setLoadingData(false);
      return;
    }

    setLoadingData(true);

    const unsubUserDoc = onSnapshot(
      doc(db, 'users', uid),
      (snap) => {
        if (snap.exists()) {
          setProfile(snap.data() as UserProfile);
        }
      },
      () => {
        // Non-fatal
      }
    );

    const unsubProfile = onSnapshot(
      query(collection(db, 'users', uid, 'domains'), limit(20)),
      (snap) => {
        setDomains(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<DomainConfig, 'id'>) })));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/domains`)
    );

    const unsubMsgs = onSnapshot(
      query(collection(db, 'users', uid, 'messages'), orderBy('createdAt', 'desc'), limit(60)),
      (snap) => {
        setMessages(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MailMessage, 'id'>) })));
        setLoadingData(false);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/messages`)
    );

    const unsubEvents = onSnapshot(
      query(collection(db, 'users', uid, 'calendarEvents'), orderBy('dateStr', 'asc'), limit(60)),
      (snap) => {
        setEvents(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<CalendarEvent, 'id'>) })));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/calendarEvents`)
    );

    const unsubDrive = onSnapshot(
      query(collection(db, 'users', uid, 'driveFiles'), orderBy('updatedAt', 'desc'), limit(60)),
      (snap) => {
        setDriveFiles(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<DriveFile, 'id'>) })));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/driveFiles`)
    );

    const unsubContacts = onSnapshot(
      query(collection(db, 'users', uid, 'contacts'), limit(LIMITS.MAX_CONTACTS_CAP)),
      (snap) => {
        const list = snap.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<Contact, 'id'>) }))
          .sort((a, b) => a.name.localeCompare(b.name));
        setContacts(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/contacts`)
    );

    const unsubCampaigns = onSnapshot(
      query(collection(db, 'users', uid, 'campaigns'), orderBy('createdAt', 'desc'), limit(40)),
      (snap) => {
        setCampaigns(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Campaign, 'id'>) })));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/campaigns`)
    );

    const unsubTemplates = onSnapshot(
      query(collection(db, 'users', uid, 'emailTemplates'), orderBy('updatedAt', 'desc'), limit(LIMITS.MAX_TEMPLATES_CAP)),
      (snap) => {
        setEmailTemplates(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<EmailTemplate, 'id'>) })));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/emailTemplates`)
    );

    const unsubLogs = onSnapshot(
      query(collection(db, 'users', uid, 'deliveryLogs'), orderBy('createdAt', 'desc'), limit(40)),
      (snap) => {
        setDeliveryLogs(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<DeliveryLog, 'id'>) })));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `users/${uid}/deliveryLogs`)
    );

    const unsubBookingProfile = onSnapshot(
      query(collection(db, 'bookingProfiles'), where('ownerUid', '==', uid), limit(1)),
      async (snap) => {
        const bp = snap.docs[0]?.data() as BookingProfile | undefined;
        setBookingProfile(bp || null);
        if (bp) {
          const list = await fetchOwnerBookings(uid, bp.slug);
          setBookings(list);
        } else {
          setBookings([]);
        }
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'bookingProfiles')
    );

    let unsubAdmins = () => {};
    if (user?.emailVerified && isBootstrapAdminEmail(user?.email)) {
      unsubAdmins = onSnapshot(
        query(collection(db, 'admins'), limit(30)),
        (snap) => {
          setAdmins(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<AdminUser, 'id'>) })));
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'admins')
      );
    }

    const unsubSubscription = onSnapshot(
      doc(db, 'subscriptions', uid),
      (snap) => {
        setFirestoreSubscription(
          snap.exists() ? (snap.data() as WorkspaceSubscription) : null
        );
      },
      (err) => handleFirestoreError(err, OperationType.GET, `subscriptions/${uid}`)
    );

    const routesQuery = isAdmin
      ? query(collection(db, 'mailboxRoutes'), limit(100))
      : query(collection(db, 'mailboxRoutes'), where('ownerUid', '==', uid), limit(50));
    const unsubRoutes = onSnapshot(
      routesQuery,
      (snap) => {
        setMailboxRoutes(
          snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MailboxRoute, 'id'>) }))
        );
        setMailboxRoutesLoaded(true);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'mailboxRoutes')
    );

    let unsubEnquiries = () => {};
    if (isAdmin) {
      unsubEnquiries = onSnapshot(
        query(collection(db, 'domainEnquiries'), orderBy('createdAt', 'desc'), limit(60)),
        (snap) => {
          setEnquiries(
            snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<DomainEnquiry, 'id'>) }))
          );
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'domainEnquiries')
      );
    } else if (user?.emailVerified && user?.email) {
      unsubEnquiries = onSnapshot(
        query(
          collection(db, 'domainEnquiries'),
          where('applicantEmail', '==', user.email.toLowerCase()),
          limit(20)
        ),
        (snap) => {
          setEnquiries(
            snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<DomainEnquiry, 'id'>) }))
          );
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'domainEnquiries')
      );
    } else {
      setEnquiries([]);
    }

    return () => {
      unsubUserDoc();
      unsubProfile();
      unsubMsgs();
      unsubEvents();
      unsubDrive();
      unsubContacts();
      unsubCampaigns();
      unsubTemplates();
      unsubLogs();
      unsubBookingProfile();
      unsubAdmins();
      unsubSubscription();
      unsubRoutes();
      unsubEnquiries();
    };
  }, [firebaseReady, authReady, uid, profileReady, user?.email, user?.emailVerified, isAdmin]);

  const refreshBilling = useCallback(async () => {
    if (!uid) return;
    try {
      const [statusRes, ledgerRes, catalogRes] = await Promise.all([
        fetchBillingServerStatus().catch(() => null),
        fetchServerBillingEntitlement().catch(() => null),
        fetchGatewayCatalog().catch(() => null),
      ]);
      if (statusRes) setBillingStatus(statusRes);
      if (catalogRes) setGatewayCatalog(catalogRes);
      setServerBilling(ledgerRes);
    } catch {
      // Non-fatal
    }
  }, [uid]);

  useEffect(() => {
    if (!firebaseReady || !authReady || !uid || !profileReady) return;
    ensureSubscriptionDoc(uid).catch(() => {
      // Non-fatal fallback to starter defaults
    });
    void refreshBilling();
  }, [firebaseReady, authReady, uid, profileReady, refreshBilling]);

  const claimedUidRef = useRef<string>('');
  const autoClaimedRouteUidRef = useRef<string>('');
  const syncedRouteSigRef = useRef<string>('');
  const handledRazorpayRef = useRef<string>('');

  useEffect(() => {
    if (!firebaseReady || !authReady || !uid || !profileReady || !user?.emailVerified) return;
    if (claimedUidRef.current === uid) return;
    claimedUidRef.current = uid;

    claimApprovedEnquiryOnLogin()
      .then(async (res) => {
        if (!res.claimed) return;
        if (res.billing) setServerBilling(res.billing);
        if (res.claimed.assignedEmail) {
          if (res.claimed.assignedEmail.endsWith('@mail.sunmedx.sbs') || isAdmin) {
            await claimSharedMailboxRoute({
              email: res.claimed.assignedEmail,
              ownerUid: uid,
              ownerEmail: user.email || '',
              assignedBy: 'admin_approved_claim',
              isCustomDomain: res.claimed.isCustomDomain,
            }).catch(() => {});
          }
          notify('success', `Activated approved mailbox ${res.claimed.assignedEmail}!`);
        }
      })
      .catch(() => {
        // Non-fatal
      });
  }, [firebaseReady, authReady, uid, profileReady, user?.emailVerified, user?.email, isAdmin, notify]);

  useEffect(() => {
    if (!firebaseReady || !authReady || !uid || !profile || !user?.emailVerified || !mailboxRoutesLoaded) {
      return;
    }
    const owned = mailboxRoutes.filter((r) => r.ownerUid === uid);
    if (owned.length === 0 && autoClaimedRouteUidRef.current !== uid) {
      autoClaimedRouteUidRef.current = uid;
      const defaultAddr = `${profile.senderLocalPart}@mail.sunmedx.sbs`;
      claimSharedMailboxRoute({
        email: defaultAddr,
        ownerUid: uid,
        ownerEmail: profile.email,
        assignedBy: profile.email,
        isCustomDomain: false,
      })
        .then((claimed) => {
          if (claimed.workerSyncOk === false) {
            setRouteSyncStatus('error');
            setRouteSyncError(claimed.workerSyncError || 'Worker route sync failed.');
            notify(
              'error',
              claimed.workerSyncError || `Claimed ${defaultAddr}, but edge route sync failed.`
            );
          } else {
            setSyncedRouteEmails((prev) =>
              prev.includes(claimed.email.toLowerCase()) ? prev : [...prev, claimed.email.toLowerCase()]
            );
          }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : 'Unable to register private mailbox route.';
          if (!msg.includes('already assigned')) {
            autoClaimedRouteUidRef.current = '';
          }
          setRouteSyncStatus('error');
          setRouteSyncError(msg);
          notify('error', msg);
        });
    }
  }, [firebaseReady, authReady, uid, profile, user?.emailVerified, mailboxRoutesLoaded, mailboxRoutes, notify]);

  useEffect(() => {
    if (!firebaseReady || !authReady || !uid || !mailboxRoutesLoaded) return;
    const ownedActive = mailboxRoutes.filter((r) => r.ownerUid === uid && r.status === 'active');
    const sig = ownedActive.map((r) => r.email).sort().join(',');
    if (!sig) {
      syncedRouteSigRef.current = '';
      setSyncedRouteEmails([]);
      setRouteSyncStatus('idle');
      setRouteSyncError(null);
      return;
    }
    if (syncedRouteSigRef.current === sig) return;
    let cancelled = false;
    setRouteSyncStatus('syncing');
    setRouteSyncError(null);
    void syncUserRoutesToWorker(ownedActive).then((res) => {
      if (cancelled) return;
      setSyncedRouteEmails(res.syncedEmails);
      if (res.ok) {
        syncedRouteSigRef.current = sig;
        setRouteSyncStatus('synced');
        setRouteSyncError(null);
      } else {
        setRouteSyncStatus('error');
        setRouteSyncError(res.error || 'Worker edge route sync failed.');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [firebaseReady, authReady, uid, mailboxRoutesLoaded, mailboxRoutes]);

  const resyncMailboxRoute = useCallback(
    async (targetRoute: MailboxRoute) => {
      setRouteSyncStatus('syncing');
      setRouteSyncError(null);
      const res = await syncMailboxRouteToWorker({
        action: targetRoute.status === 'active' ? 'register' : 'remove',
        email: targetRoute.email,
        ownerUid: targetRoute.ownerUid,
        isCustomDomain: targetRoute.isCustomDomain,
      });
      const normalized = targetRoute.email.toLowerCase();
      if (res.ok) {
        setSyncedRouteEmails((prev) => {
          if (targetRoute.status === 'active') {
            return prev.includes(normalized) ? prev : [...prev, normalized];
          }
          return prev.filter((e) => e !== normalized);
        });
        setRouteSyncStatus('synced');
        notify('success', `Worker route synced for ${targetRoute.email}.`);
      } else {
        setRouteSyncStatus('error');
        setRouteSyncError(res.error || 'Worker route sync failed.');
        notify('error', res.error || `Unable to sync route for ${targetRoute.email}.`);
      }
    },
    [notify]
  );

  useEffect(() => {
    if (!firebaseReady || !authReady || !uid || !profileReady) return;
    const params = new URLSearchParams(window.location.search);
    const gatewayParam = params.get('gateway') || '';
    const paymentId = params.get('razorpay_payment_id') || '';
    const signature = params.get('razorpay_signature') || '';
    const stripeSessionId = params.get('stripe_session_id') || '';
    const paypalToken = params.get('token') || '';
    const paypalSubId = params.get('subscription_id') || '';
    const isCancel = params.get('billing_cancel') === '1';

    if (isCancel) {
      notify('info', 'Checkout cancelled.');
      setSection('billing');
      window.history.replaceState({}, '', window.location.pathname);
      return;
    }

    let gateway: PaymentGatewayId | null = null;
    let idempotencyKey = '';
    if (paymentId && signature) {
      gateway = 'razorpay';
      idempotencyKey = `rzp_${paymentId}`;
    } else if (gatewayParam === 'stripe' && stripeSessionId) {
      gateway = 'stripe';
      idempotencyKey = `stripe_${stripeSessionId}`;
    } else if (gatewayParam === 'paypal' && (paypalToken || paypalSubId)) {
      gateway = 'paypal';
      idempotencyKey = `paypal_${paypalSubId || paypalToken}`;
    }

    if (!gateway || !idempotencyKey || handledRazorpayRef.current === idempotencyKey) return;
    handledRazorpayRef.current = idempotencyKey;

    let pendingTier: 'pro' | 'team' = params.get('planTier') === 'team' ? 'team' : 'pro';
    let pendingCurrency: BillingCurrency = params.get('currency') === 'USD' ? 'USD' : 'INR';
    try {
      const savedTier = window.sessionStorage.getItem('sunmedx_pending_plan_tier');
      if (savedTier === 'team' || savedTier === 'pro') pendingTier = savedTier;
      const savedCurr = window.sessionStorage.getItem('sunmedx_pending_currency');
      if (savedCurr === 'USD' || savedCurr === 'INR') pendingCurrency = savedCurr;
    } catch {
      // Default
    }

    confirmUnifiedBillingPayment({
      gateway,
      planTier: pendingTier,
      currency: pendingCurrency,
      stripe_session_id: stripeSessionId || undefined,
      paypal_order_id: paypalToken || undefined,
      paypal_subscription_id: paypalSubId || undefined,
      razorpay_payment_id: paymentId || undefined,
      razorpay_subscription_id: params.get('razorpay_subscription_id') || undefined,
      razorpay_payment_link_id: params.get('razorpay_payment_link_id') || undefined,
      razorpay_payment_link_reference_id: params.get('razorpay_payment_link_reference_id') || undefined,
      razorpay_payment_link_status: params.get('razorpay_payment_link_status') || undefined,
      razorpay_signature: signature || undefined,
    })
      .then((res) => {
        if (res.ok && res.billing) {
          setServerBilling(res.billing);
          notify('success', `${gateway?.toUpperCase()} payment confirmed! ${pendingTier.toUpperCase()} plan is now active.`);
          setSection('billing');
        } else {
          notify('error', res.error || `Unable to verify ${gateway} payment.`);
        }
      })
      .catch(() => {
        notify('error', `Failed to confirm ${gateway} payment.`);
      })
      .finally(() => {
        try {
          window.sessionStorage.removeItem('sunmedx_pending_plan_tier');
          window.sessionStorage.removeItem('sunmedx_pending_gateway');
          window.sessionStorage.removeItem('sunmedx_pending_currency');
        } catch {
          // Ignore
        }
        window.history.replaceState({}, '', window.location.pathname);
      });
  }, [firebaseReady, authReady, uid, profileReady, notify]);

  const effectiveSubscription = useMemo<WorkspaceSubscription>(() => {
    const starter = getPlanDefinition('starter');
    const base: WorkspaceSubscription = firestoreSubscription || {
      uid: uid || 'default',
      planTier: 'starter',
      billingStatus: 'free',
      razorpayCustomerId: '',
      razorpaySubscriptionId: '',
      razorpayPaymentId: '',
      maxMailboxes: starter.maxMailboxes,
      maxCustomDomains: starter.maxCustomDomains,
      maxDriveBytes: starter.maxDriveBytes,
    };
    if (
      serverBilling &&
      serverBilling.billingStatus === 'active' &&
      (serverBilling.planTier === 'team' ||
        (serverBilling.planTier === 'pro' && base.planTier !== 'team'))
    ) {
      return serverBilling;
    }
    return base;
  }, [firestoreSubscription, serverBilling, uid]);

  const userOwnedRoutes = useMemo(
    () => mailboxRoutes.filter((r) => r.ownerUid === uid),
    [mailboxRoutes, uid]
  );
  const activePlan = getPlanDefinition(effectiveSubscription.planTier);

  const syncInFlightRef = useRef(false);
  const syncedInboundIdsRef = useRef<Set<string>>(new Set());

  const syncInboundQueue = useCallback(
    async (silent = false) => {
      if (!profile || !auth?.currentUser) return;
      if (syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      try {
        let token = await auth.currentUser.getIdToken();
        let res = await fetch('/api/webhooks/inbound-events', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.status === 401) {
          token = await auth.currentUser.getIdToken(true);
          res = await fetch('/api/webhooks/inbound-events', {
            headers: { Authorization: `Bearer ${token}` },
          });
        }
        if (!res.ok) {
          if (!silent) {
            notify('error', 'Unable to check inbound mail queue.');
          }
          return;
        }
        const data = (await res.json()) as {
          events?: Array<{
            id: string;
            fromEmail: string;
            fromName: string;
            toEmail: string;
            subject: string;
            bodyText: string;
            bodyHtml?: string;
            attachments?: Array<{
              filename: string;
              mimeType: string;
              sizeBytes: number;
              contentText: string;
              truncated?: boolean;
            }>;
            isSpam?: boolean;
          }>;
        };
        const queue = (data.events || []).filter((evt) => !syncedInboundIdsRef.current.has(evt.id));
        if (queue.length === 0) {
          if (!silent) {
            notify('info', 'No pending inbound emails in queue.');
          }
          return;
        }

        const ackIds: string[] = [];
        let inboxAdded = 0;
        let spamAdded = 0;
        let failedCount = 0;
        let lastErrorMsg = '';
        for (const evt of queue) {
          syncedInboundIdsRef.current.add(evt.id);
          try {
            const isMarkedSpam = Boolean(evt.isSpam) || /^\s*(\[spam\]|\*\*\*spam\*\*\*)/i.test(evt.subject || '');
            const attachmentNames: string[] = [];
            const attachmentDriveIds: string[] = [];
            const incomingAtts = Array.isArray(evt.attachments) ? evt.attachments.slice(0, 5) : [];
            for (const att of incomingAtts) {
              if (!att?.filename) continue;
              const safeName = att.filename.slice(0, LIMITS.FILE_NAME_MAX);
              attachmentNames.push(safeName);
              const fallbackNote = `Attachment "${safeName}" (${Math.max(1, Math.round((att.sizeBytes || 0) / 1024))} KB) exceeded inline preview storage limits.`;
              const contentText = (att.contentText || fallbackNote).slice(0, LIMITS.FILE_CONTENT_MAX);
              try {
                const driveId = await createDriveFile(profile.uid, {
                  name: safeName,
                  folder: 'Mail Attachments',
                  mimeType: (att.mimeType || 'application/octet-stream').slice(0, LIMITS.MIME_MAX),
                  sizeBytes: Math.min(LIMITS.FILE_BYTES_MAX, Math.max(0, Number(att.sizeBytes || contentText.length))),
                  contentText,
                  isPublic: false,
                });
                attachmentDriveIds.push(driveId);
              } catch {
                // Keep attachmentName recorded even if Drive save fails
              }
            }

            await createMailMessage(profile.uid, {
              folder: isMarkedSpam ? 'spam' : 'inbox',
              threadId: randomId('thr'),
              fromEmail: evt.fromEmail || 'unknown@sender.invalid',
              fromName: evt.fromName || 'External Sender',
              toEmail: evt.toEmail || 'alerts@mail.sunmedx.sbs',
              subject: evt.subject || '(No Subject)',
              snippet: (evt.bodyText || '').replace(/\s+/g, ' '),
              bodyText: evt.bodyText || '(Empty message body)',
              bodyHtml: evt.bodyHtml || '',
              isRead: false,
              isStarred: false,
              deliveryStatus: 'received',
              attachmentNames,
              attachmentDriveIds,
            });
            try {
              await recordDeliveryLog(profile.uid, {
                provider: 'cloudflare_inbound',
                direction: 'inbound',
                recipient: evt.toEmail || 'alerts@mail.sunmedx.sbs',
                subject: evt.subject || '(No Subject)',
                status: 'delivered',
                detail: `Received from ${evt.fromEmail} via Cloudflare Email Routing${isMarkedSpam ? ' (Spam)' : ''}.`,
              });
            } catch {
              // Non-fatal: do not block inbox sync or ack if delivery log fails
            }
            ackIds.push(evt.id);
            if (isMarkedSpam) spamAdded += 1;
            else inboxAdded += 1;
          } catch (evtErr) {
            failedCount += 1;
            lastErrorMsg = evtErr instanceof Error ? evtErr.message : 'Unable to save inbound email.';
            syncedInboundIdsRef.current.delete(evt.id);
          }
        }

        if (ackIds.length > 0) {
          await fetch('/api/webhooks/inbound-events/ack', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ ids: ackIds }),
          });
          const parts: string[] = [];
          if (inboxAdded > 0) parts.push(`${inboxAdded} to Inbox`);
          if (spamAdded > 0) parts.push(`${spamAdded} to Spam`);
          notify('success', `Received ${ackIds.length} inbound email${ackIds.length > 1 ? 's' : ''} (${parts.join(', ')}).`);
        } else if (failedCount > 0 && !silent) {
          notify('error', lastErrorMsg || 'Unable to save pending inbound email.');
        }
      } catch (err) {
        if (!silent) {
          notify('error', err instanceof Error ? err.message : 'Failed to sync inbound emails.');
        }
      } finally {
        syncInFlightRef.current = false;
      }
    },
    [profile, notify]
  );

  useEffect(() => {
    if (!firebaseReady || !authReady || !uid || !profileReady) return;
    void syncInboundQueue(true);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void syncInboundQueue(true);
      }
    }, 15000);

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void syncInboundQueue(true);
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [firebaseReady, authReady, uid, profileReady, syncInboundQueue]);

  useEffect(() => {
    if (!firebaseReady || !authReady || !uid || !profileReady) return;
    void resurfaceSnoozedMessages(uid, messages).then((count) => {
      if (count > 0) {
        notify('info', `${count} snoozed message${count > 1 ? 's' : ''} returned to Inbox.`);
      }
    });
    const timer = window.setInterval(() => {
      void resurfaceSnoozedMessages(uid, messages);
    }, 60000);
    return () => window.clearInterval(timer);
  }, [firebaseReady, authReady, uid, profileReady, messages, notify]);

  const handleSyncInboundFromAdmin = useCallback(async () => {
    await syncInboundQueue(false);
  }, [syncInboundQueue]);

  const syncedOptOutCountRef = useRef<string>('');
  const syncCampaignOptOuts = useCallback(
    async (silent = false) => {
      if (!uid || !user?.emailVerified || contacts.length === 0) return;
      const optOuts = await fetchCampaignOptOuts();
      const updatedCount = await reconcileCampaignOptOuts(uid, contacts, optOuts);
      if (updatedCount > 0) {
        notify('info', `Updated ${updatedCount} contact${updatedCount === 1 ? '' : 's'} unsubscribed via link.`);
      } else if (!silent) {
        notify('info', `Opt-out list synced (${optOuts.length} total opt-outs).`);
      }
    },
    [uid, user?.emailVerified, contacts, notify]
  );

  useEffect(() => {
    if (!uid || !user?.emailVerified || contacts.length === 0) return;
    const key = `${uid}:${contacts.length}`;
    if (syncedOptOutCountRef.current === key) return;
    syncedOptOutCountRef.current = key;
    void syncCampaignOptOuts(true);
  }, [uid, user?.emailVerified, contacts.length, syncCampaignOptOuts]);

  if (checkingFirebase) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        Loading Sunmedx Email...
      </div>
    );
  }

  if (route.type === 'book') {
    if (!firebaseReady) {
      return (
        <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 text-center space-y-2">
            <h1 className="font-display text-lg font-semibold text-slate-900">Booking Temporarily Unavailable</h1>
            <p className="text-sm text-slate-500">Please try again shortly.</p>
          </div>
        </div>
      );
    }
    return (
      <PublicBookingView
        slug={route.slug}
        onBackToWorkspace={user ? () => navigate('/') : undefined}
      />
    );
  }

  if (route.type === 'share') {
    if (!firebaseReady) {
      return (
        <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 text-center space-y-2">
            <h1 className="font-display text-lg font-semibold text-slate-900">Share Link Unavailable</h1>
            <p className="text-sm text-slate-500">Please try again shortly.</p>
          </div>
        </div>
      );
    }
    return (
      <PublicShareView
        shareSlug={route.shareSlug}
        onBackToWorkspace={user ? () => navigate('/') : undefined}
      />
    );
  }

  if (firebaseReady && !authReady) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        Loading Sunmedx Email...
      </div>
    );
  }

  if (!firebaseReady || !user || !profile) {
    return (
      <SignInScreen
        authUnavailable={!firebaseReady}
        profileError={profileError}
        pendingUserEmail={user?.email || null}
        needsEmailVerification={false}
        onRetryProfile={user ? () => void loadUserProfile(user, false) : undefined}
        onSignOutPending={user && auth ? () => void signOut(auth) : undefined}
      />
    );
  }

  const unreadCount = messages.filter(
    (m) => m.folder === 'inbox' && !m.isRead && !(m.snoozedUntil && Date.parse(m.snoozedUntil) > Date.now())
  ).length;
  const snoozedCount = messages.filter(
    (m) => m.snoozedUntil && Date.parse(m.snoozedUntil) > Date.now() && m.folder !== 'trash' && m.folder !== 'spam'
  ).length;
  const spamCount = messages.filter((m) => m.folder === 'spam').length;
  const activeDomain = domains[0]?.domainName || profile.activeDomain || 'mail.sunmedx.sbs';
  const activePrefix = domains[0]?.senderPrefix || profile.senderLocalPart;
  const storedProvider = domains[0]?.preferredProvider;
  const preferredProvider =
    !storedProvider ||
    (storedProvider === 'brevo' && !serverStatus.brevoConfigured) ||
    (storedProvider === 'resend' && !serverStatus.resendConfigured)
      ? 'auto'
      : storedProvider;

  const navItems: Array<{ id: WorkspaceSection; label: string; icon: React.ReactNode }> = [
    { id: 'mail', label: 'Mail', icon: <Mail className="w-4 h-4" /> },
    { id: 'calendar', label: 'Calendar', icon: <Calendar className="w-4 h-4" /> },
    { id: 'drive', label: 'Drive', icon: <FolderKanban className="w-4 h-4" /> },
    { id: 'contacts', label: 'Contacts', icon: <Users className="w-4 h-4" /> },
    { id: 'billing', label: 'Plans & Billing', icon: <CreditCard className="w-4 h-4" /> },
    { id: 'admin', label: isAdmin ? 'Admin Control' : 'Domain & Relay', icon: <ShieldCheck className="w-4 h-4" /> },
  ];

  const folderItems: Array<{ id: MailFolder; label: string; icon: React.ReactNode; count?: number }> = [
    { id: 'inbox', label: 'Inbox', icon: <Inbox className="w-3.5 h-3.5" />, count: unreadCount || undefined },
    { id: 'starred', label: 'Starred', icon: <Star className="w-3.5 h-3.5" /> },
    { id: 'snoozed', label: 'Snoozed', icon: <Clock className="w-3.5 h-3.5" />, count: snoozedCount || undefined },
    { id: 'sent', label: 'Sent', icon: <Send className="w-3.5 h-3.5" /> },
    { id: 'drafts', label: 'Drafts', icon: <FileEdit className="w-3.5 h-3.5" /> },
    { id: 'spam', label: 'Spam', icon: <ShieldAlert className="w-3.5 h-3.5" />, count: spamCount || undefined },
    { id: 'archive', label: 'Archive', icon: <Archive className="w-3.5 h-3.5" /> },
    { id: 'trash', label: 'Trash', icon: <Trash2 className="w-3.5 h-3.5" /> },
  ];

  const sidebarContent = (
    <div className="h-full flex flex-col p-4 bg-[#211D70] text-white border-r border-[#2F3A95] w-64 overflow-hidden">
      <div className="shrink-0 space-y-4 pb-4">
        <div className="flex items-center justify-between px-1">
          <SunmedxLogo variant="dark" size="sm" />
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="lg:hidden p-1 text-slate-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <button
          type="button"
          onClick={() => {
            setComposeState({ open: true });
            setMobileNavOpen(false);
          }}
          className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
        >
          <PenSquare className="w-4 h-4" />
          <span>Compose</span>
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto pr-1 space-y-4 pb-3">
        <nav className="space-y-1">
          {navItems.map((item) => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setSection(item.id);
                  setMobileNavOpen(false);
                }}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-white text-[#211D70] font-semibold'
                    : 'text-slate-200 hover:text-white hover:bg-[#2F3A95]/70'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {section === 'mail' && (
          <div className="pt-3 border-t border-white/15 space-y-1">
            <div className="px-3 pb-1 text-[11px] font-semibold text-slate-300/80">Folders</div>
            {folderItems.map((f) => {
              const active = activeFolder === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => {
                    setActiveFolder(f.id);
                    setMobileNavOpen(false);
                  }}
                  className={`w-full flex items-center justify-between px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-[#2F3A95] text-[#F8C72E]'
                      : 'text-slate-200 hover:text-white hover:bg-[#2F3A95]/50'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    {f.icon}
                    <span>{f.label}</span>
                  </span>
                  {f.count !== undefined && (
                    <span className="font-mono tabular-nums text-[#F8C72E] font-semibold">
                      {f.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="shrink-0 pt-3.5 mt-1 border-t border-white/15 space-y-1.5 px-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-white truncate">{profile.displayName}</span>
          <span className="text-[10px] font-semibold uppercase tracking-wide text-[#F8C72E] shrink-0">
            {isAdmin ? 'Super Admin' : activePlan.name}
          </span>
        </div>
        <div className="text-[11px] font-mono text-slate-200 truncate">
          {userOwnedRoutes[0]?.email || `${activePrefix}@${activeDomain}`}
        </div>
      </div>
    </div>
  );

  return (
    <div className="h-screen bg-slate-50 flex overflow-hidden">
      <aside className="hidden lg:block h-full shrink-0">{sidebarContent}</aside>

      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="relative z-10 h-full">{sidebarContent}</div>
          <div
            className="flex-1 bg-slate-900/30"
            onClick={() => setMobileNavOpen(false)}
          />
        </div>
      )}

      <div className="flex-1 min-w-0 flex flex-col bg-slate-50 dark:bg-slate-950">
        <header className="h-14 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-1.5 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-xs sm:text-sm font-medium text-slate-500 truncate whitespace-nowrap">
              <span className="text-slate-900 font-semibold">Sunmedx</span>
              <span className="mx-2 text-slate-300">/</span>
              <span className="capitalize text-slate-700">
                {section === 'admin'
                  ? isAdmin
                    ? 'Admin Control'
                    : 'Domain & Relay'
                  : section === 'billing'
                  ? 'Plans & Billing'
                  : section}
              </span>
              {section === 'mail' && (
                <>
                  <span className="mx-2 text-slate-300">/</span>
                  <span className="capitalize text-slate-500">{activeFolder}</span>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="relative hidden sm:block w-64">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  section === 'admin'
                    ? isAdmin
                      ? 'Search admin...'
                      : 'Search domain & relay...'
                    : `Search ${section}...`
                }
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-600 focus:bg-white"
              />
            </div>

            <PWAInstallButton />

            <button
              type="button"
              onClick={() => signOut(auth)}
              title="Sign out"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Sign Out</span>
            </button>
          </div>
        </header>

        {needsEmailVerification && !dismissVerifyBanner && (
          <div className="bg-amber-50 border-b border-amber-200 px-4 sm:px-6 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900">
            <span>
              <strong>{user.email}</strong> is not email-verified yet (add Cloudflare MX routing for{' '}
              <code className="font-mono">mail.sunmedx.sbs</code> to receive verification mail).
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={async () => {
                  try {
                    await sendEmailVerification(user);
                    notify('info', `Verification link sent to ${user.email}.`);
                  } catch (err) {
                    notify('error', err instanceof Error ? err.message : 'Unable to send verification link.');
                  }
                }}
                className="px-2.5 py-1 bg-white border border-amber-300 text-amber-900 font-medium rounded hover:bg-amber-100 cursor-pointer"
              >
                Resend Link
              </button>
              <button
                type="button"
                onClick={() => void loadUserProfile(user, true)}
                className="px-2.5 py-1 bg-[#211D70] text-white font-medium rounded hover:bg-[#2F3A95] cursor-pointer"
              >
                Refresh Status
              </button>
              <button
                type="button"
                onClick={() => setDismissVerifyBanner(true)}
                aria-label="Dismiss banner"
                className="p-1 text-amber-700 hover:text-amber-950 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        <main className="flex-1 min-h-0 p-4 sm:p-5 flex flex-col overflow-hidden">
          {section === 'mail' && (
            <MailView
              profile={profile}
              messages={messages}
              driveFiles={driveFiles}
              activeFolder={activeFolder}
              searchQuery={searchQuery}
              loading={loadingData}
              isAdmin={isAdmin}
              planTier={effectiveSubscription.planTier}
              onSelectFolder={setActiveFolder}
              onOpenBilling={() => setSection('billing')}
              onProfilePrefsUpdated={(prefs) =>
                setProfile((prev) => (prev ? { ...prev, ...prefs } : prev))
              }
              onCompose={(opts) =>
                setComposeState({
                  open: true,
                  replyTo: opts?.replyTo || null,
                  draft: opts?.draft || null,
                  initialSubject: opts?.initialSubject,
                  initialBodyText: opts?.initialBodyText,
                  initialBodyHtml: opts?.initialBodyHtml,
                })
              }
              onSyncInbound={handleSyncInboundFromAdmin}
              onNotify={notify}
            />
          )}

          {section === 'calendar' && (
            <CalendarView
              profile={profile}
              events={events}
              bookingProfile={bookingProfile}
              bookings={bookings}
              mailboxRoutes={userOwnedRoutes}
              contacts={contacts}
              defaultProvider={preferredProvider}
              searchQuery={searchQuery}
              loading={loadingData}
              isAdmin={isAdmin}
              planTier={effectiveSubscription.planTier}
              onOpenPublicBooking={(slug) => navigate(`/book/${slug}`)}
              onComposeToGuest={(opts) =>
                setComposeState({
                  open: true,
                  initialToEmail: opts.toEmail,
                  initialSubject: opts.subject,
                  initialBodyHtml: opts.bodyHtml,
                  initialBodyText: opts.bodyText,
                })
              }
              onNotify={notify}
            />
          )}

          {section === 'drive' && (
            <DriveView
              profile={profile}
              files={driveFiles}
              bookingProfile={bookingProfile}
              searchQuery={searchQuery}
              loading={loadingData}
              onSendViaMail={(file) =>
                setComposeState({ open: true, attachment: file })
              }
              onOpenPublicShare={(shareSlug) => navigate(`/share/${shareSlug}`)}
              onNotify={notify}
            />
          )}

          {section === 'contacts' && (
            <ContactsMarketingView
              profile={profile}
              contacts={contacts}
              campaigns={campaigns}
              templates={emailTemplates}
              mailboxRoutes={mailboxRoutes}
              serverStatus={serverStatus}
              searchQuery={searchQuery}
              loading={loadingData}
              onSyncOptOuts={() => syncCampaignOptOuts(false)}
              onNotify={notify}
            />
          )}

          {section === 'billing' && (
            <BillingView
              profile={profile}
              isAdmin={isAdmin}
              emailVerified={Boolean(user.emailVerified)}
              subscription={effectiveSubscription}
              billingStatus={billingStatus}
              gatewayCatalog={gatewayCatalog}
              mailboxRoutes={userOwnedRoutes}
              syncedRouteEmails={syncedRouteEmails}
              routeSyncStatus={routeSyncStatus}
              routeSyncError={routeSyncError}
              domains={domains}
              driveFiles={driveFiles}
              enquiries={enquiries}
              onRefreshBilling={refreshBilling}
              onResyncRoute={resyncMailboxRoute}
              onOpenAdminDomains={() => setSection('admin')}
              onNotify={notify}
            />
          )}

          {section === 'admin' && (
            <AdminDashboardView
              profile={profile}
              domains={domains}
              messages={messages}
              events={events}
              bookings={bookings}
              driveFiles={driveFiles}
              deliveryLogs={deliveryLogs}
              admins={admins}
              mailboxRoutes={mailboxRoutes}
              enquiries={enquiries}
              subscription={effectiveSubscription}
              billingStatus={billingStatus}
              gatewayCatalog={gatewayCatalog}
              isAdmin={isAdmin}
              serverStatus={serverStatus}
              onSyncInbound={handleSyncInboundFromAdmin}
              onRefreshBilling={refreshBilling}
              onSaveGatewayCatalog={setGatewayCatalog}
              onNotify={notify}
            />
          )}
        </main>
      </div>

      {composeState.open && (
        <ComposeModal
          profile={profile}
          mailboxRoutes={userOwnedRoutes}
          driveFiles={driveFiles}
          templates={emailTemplates}
          contacts={contacts}
          serverStatus={serverStatus}
          defaultProvider={preferredProvider}
          replyTo={composeState.replyTo}
          initialDraft={composeState.draft}
          initialAttachment={composeState.attachment}
          initialToEmail={composeState.initialToEmail}
          initialSubject={composeState.initialSubject}
          initialBodyText={composeState.initialBodyText}
          initialBodyHtml={composeState.initialBodyHtml}
          onProfileSignatureSaved={(signatureHtml, displayName) =>
            setProfile((prev) =>
              prev
                ? {
                    ...prev,
                    signatureHtml,
                    ...(displayName ? { displayName } : {}),
                  }
                : prev
            )
          }
          onClose={() => setComposeState({ open: false })}
          onNotify={notify}
        />
      )}

      {toasts.length > 0 && (
        <div className="fixed bottom-4 right-4 z-50 space-y-2 max-w-sm">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`px-4 py-2.5 rounded-lg border text-xs font-medium shadow-md bg-white ${
                t.tone === 'error'
                  ? 'border-red-200 text-red-700'
                  : t.tone === 'success'
                  ? 'border-teal-200 text-teal-800'
                  : 'border-slate-200 text-slate-700'
              }`}
            >
              {t.message}
            </div>
          ))}
        </div>
      )}
      <OfflineIndicator />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <SunmedxWorkspace />
    </ErrorBoundary>
  );
}
