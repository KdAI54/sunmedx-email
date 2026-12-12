import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, sendEmailVerification, signOut, type User } from 'firebase/auth';
import {
  collection,
  limit,
  onSnapshot,
  orderBy,
  query,
  where,
} from 'firebase/firestore';
import {
  Archive,
  Calendar,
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
  X,
} from 'lucide-react';
import { AdminDashboardView } from './components/AdminDashboardView';
import { CalendarView } from './components/CalendarView';
import { ComposeModal } from './components/ComposeModal';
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
import { randomId } from './lib/validators';
import {
  createMailMessage,
  ensureWorkspaceProfile,
  fetchOwnerBookings,
  isBootstrapAdminEmail,
  recordDeliveryLog,
} from './lib/workspaceService';
import type {
  AdminUser,
  BookingProfile,
  BookingRequest,
  CalendarEvent,
  DeliveryLog,
  DomainConfig,
  DriveFile,
  MailFolder,
  MailMessage,
  MailServerStatus,
  ToastNotice,
  UserProfile,
  WorkspaceSection,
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
  const [deliveryLogs, setDeliveryLogs] = useState<DeliveryLog[]>([]);
  const [bookingProfile, setBookingProfile] = useState<BookingProfile | null>(null);
  const [bookings, setBookings] = useState<BookingRequest[]>([]);
  const [admins, setAdmins] = useState<AdminUser[]>([]);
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
    fetch('/api/mail/status')
      .then((r) => r.json())
      .then((d: MailServerStatus) => setServerStatus(d))
      .catch(() => {
        // Keep defaults
      });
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
    if (!firebaseReady || !authReady || !uid || !profileReady || !db) {
      setLoadingData(false);
      return;
    }

    setLoadingData(true);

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

    return () => {
      unsubProfile();
      unsubMsgs();
      unsubEvents();
      unsubDrive();
      unsubLogs();
      unsubBookingProfile();
      unsubAdmins();
    };
  }, [firebaseReady, authReady, uid, profileReady, user?.email]);

  const syncInFlightRef = useRef(false);
  const syncedInboundIdsRef = useRef<Set<string>>(new Set());

  const syncInboundQueue = useCallback(
    async (silent = false) => {
      if (!profile || !auth?.currentUser) return;
      if (syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch('/api/webhooks/inbound-events', {
          headers: { Authorization: `Bearer ${token}` },
        });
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
        for (const evt of queue) {
          syncedInboundIdsRef.current.add(evt.id);
          const isMarkedSpam = Boolean(evt.isSpam) || /^\s*(\[spam\]|\*\*\*spam\*\*\*)/i.test(evt.subject || '');
          await createMailMessage(profile.uid, {
            folder: isMarkedSpam ? 'spam' : 'inbox',
            threadId: randomId('thr'),
            fromEmail: evt.fromEmail,
            fromName: evt.fromName,
            toEmail: evt.toEmail,
            subject: evt.subject,
            snippet: evt.bodyText.replace(/\s+/g, ' '),
            bodyText: evt.bodyText,
            isRead: false,
            isStarred: false,
            deliveryStatus: 'received',
            attachmentNames: [],
            attachmentDriveIds: [],
          });
          await recordDeliveryLog(profile.uid, {
            provider: 'cloudflare_inbound',
            direction: 'inbound',
            recipient: evt.toEmail,
            subject: evt.subject,
            status: 'delivered',
            detail: `Received from ${evt.fromEmail} via Cloudflare Email Routing${isMarkedSpam ? ' (Spam)' : ''}.`,
          });
          ackIds.push(evt.id);
          if (isMarkedSpam) spamAdded += 1;
          else inboxAdded += 1;
        }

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
        notify('success', `Received ${queue.length} inbound email${queue.length > 1 ? 's' : ''} (${parts.join(', ')}).`);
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

  const handleSyncInboundFromAdmin = useCallback(async () => {
    await syncInboundQueue(false);
  }, [syncInboundQueue]);

  if (checkingFirebase) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        Loading Sunmedx Email...
      </div>
    );
  }

  if (!firebaseReady) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-xl w-full bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-5">
          <div className="space-y-1.5">
            <p className="text-xs font-semibold text-[#211D70]">Cloudflare Deployment Configuration</p>
            <h1 className="font-display text-xl font-bold text-slate-900">
              Connect Firebase Web Config to Open Sunmedx Email
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed">
              Because <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">firebase-applet-config.json</code> is excluded from Git, add your Firebase Web App config in Cloudflare Variables and Secrets.
            </p>
          </div>

          <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-2.5 text-xs text-slate-700">
            <div className="font-semibold text-slate-900">
              In Cloudflare Workers -&gt; sunmedx-email -&gt; Settings -&gt; Variables and Secrets:
            </div>
            <ul className="font-mono text-[11px] space-y-1 text-slate-700">
              <li>VITE_FIREBASE_API_KEY</li>
              <li>VITE_FIREBASE_AUTH_DOMAIN</li>
              <li>VITE_FIREBASE_PROJECT_ID</li>
              <li>VITE_FIREBASE_APP_ID</li>
              <li>VITE_FIREBASE_FIRESTORE_DATABASE_ID</li>
            </ul>
            <p className="text-slate-500 pt-1 leading-relaxed">
              Also add <code className="font-mono text-slate-700">{window.location.hostname}</code> to Firebase Console -&gt; Authentication -&gt; Settings -&gt; Authorized domains.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-[#211D70] hover:text-white rounded-lg transition-colors cursor-pointer"
            >
              Retry Connection
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (route.type === 'book') {
    return (
      <PublicBookingView
        slug={route.slug}
        onBackToWorkspace={user ? () => navigate('/') : undefined}
      />
    );
  }

  if (route.type === 'share') {
    return (
      <PublicShareView
        shareSlug={route.shareSlug}
        onBackToWorkspace={user ? () => navigate('/') : undefined}
      />
    );
  }

  if (!authReady) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        Loading Sunmedx Email...
      </div>
    );
  }

  if (!user || !profile) {
    return (
      <SignInScreen
        profileError={profileError}
        pendingUserEmail={user?.email || null}
        needsEmailVerification={false}
        onRetryProfile={user ? () => void loadUserProfile(user, false) : undefined}
        onSignOutPending={user && auth ? () => void signOut(auth) : undefined}
      />
    );
  }

  const unreadCount = messages.filter((m) => m.folder === 'inbox' && !m.isRead).length;
  const spamCount = messages.filter((m) => m.folder === 'spam').length;
  const activeDomain = domains[0]?.domainName || profile.activeDomain || 'sunmedx.sbs';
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
    { id: 'admin', label: 'Admin Control', icon: <ShieldCheck className="w-4 h-4" /> },
  ];

  const folderItems: Array<{ id: MailFolder; label: string; icon: React.ReactNode; count?: number }> = [
    { id: 'inbox', label: 'Inbox', icon: <Inbox className="w-3.5 h-3.5" />, count: unreadCount || undefined },
    { id: 'starred', label: 'Starred', icon: <Star className="w-3.5 h-3.5" /> },
    { id: 'sent', label: 'Sent', icon: <Send className="w-3.5 h-3.5" /> },
    { id: 'drafts', label: 'Drafts', icon: <FileEdit className="w-3.5 h-3.5" /> },
    { id: 'spam', label: 'Spam', icon: <ShieldAlert className="w-3.5 h-3.5" />, count: spamCount || undefined },
    { id: 'archive', label: 'Archive', icon: <Archive className="w-3.5 h-3.5" /> },
    { id: 'trash', label: 'Trash', icon: <Trash2 className="w-3.5 h-3.5" /> },
  ];

  const sidebarContent = (
    <div className="h-full flex flex-col justify-between p-4 bg-[#211D70] text-white border-r border-[#2F3A95] w-64">
      <div className="space-y-5">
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

      <div className="pt-4 border-t border-white/15 space-y-1 px-1">
        <div className="text-xs font-semibold text-white truncate">{profile.displayName}</div>
        <div className="text-[11px] font-mono text-[#F8C72E] truncate">
          {activePrefix}@{activeDomain}
        </div>
      </div>
    </div>
  );

  return (
    <div className="h-screen bg-slate-50 flex overflow-hidden">
      <aside className="hidden lg:block shrink-0">{sidebarContent}</aside>

      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="relative z-10">{sidebarContent}</div>
          <div
            className="flex-1 bg-slate-900/30"
            onClick={() => setMobileNavOpen(false)}
          />
        </div>
      )}

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between gap-4 shrink-0">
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
                {section === 'admin' ? 'Admin Control' : section}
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
                placeholder={`Search ${section}...`}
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
              onSelectFolder={setActiveFolder}
              onCompose={(opts) =>
                setComposeState({
                  open: true,
                  replyTo: opts?.replyTo || null,
                  draft: opts?.draft || null,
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
              searchQuery={searchQuery}
              loading={loadingData}
              onOpenPublicBooking={(slug) => navigate(`/book/${slug}`)}
              onNotify={notify}
            />
          )}

          {section === 'drive' && (
            <DriveView
              profile={profile}
              files={driveFiles}
              searchQuery={searchQuery}
              loading={loadingData}
              onSendViaMail={(file) =>
                setComposeState({ open: true, attachment: file })
              }
              onOpenPublicShare={(shareSlug) => navigate(`/share/${shareSlug}`)}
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
              isAdmin={isAdmin}
              serverStatus={serverStatus}
              onSyncInbound={handleSyncInboundFromAdmin}
              onNotify={notify}
            />
          )}
        </main>
      </div>

      {composeState.open && (
        <ComposeModal
          profile={profile}
          driveFiles={driveFiles}
          serverStatus={serverStatus}
          defaultProvider={preferredProvider}
          replyTo={composeState.replyTo}
          initialDraft={composeState.draft}
          initialAttachment={composeState.attachment}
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
