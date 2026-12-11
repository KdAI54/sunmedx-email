import React, { useEffect, useState } from 'react';
import {
  getRedirectResult,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
} from 'firebase/auth';
import {
  Calendar,
  CheckCircle2,
  Download,
  FolderKanban,
  Mail,
  ShieldCheck,
} from 'lucide-react';
import { auth } from '../lib/firebase';
import { submitWorkspaceEnquiry } from '../lib/workspaceService';
import { SunmedxLogo } from './SunmedxLogo';

interface SignInScreenProps {
  profileError?: string | null;
  pendingUserEmail?: string | null;
  onRetryProfile?: () => void;
  onSignOutPending?: () => void;
}

function formatAuthError(err: unknown): { message: string; canUseRedirect: boolean } {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code)
      : '';
  const rawMessage =
    err instanceof Error ? err.message : 'Unable to complete Google sign-in. Please try again.';

  if (code === 'auth/unauthorized-domain' || rawMessage.includes('auth/unauthorized-domain')) {
    return {
      message: `Domain "${window.location.hostname}" is not yet authorized in Firebase Auth. Add it under Firebase Console -> Authentication -> Settings -> Authorized domains.`,
      canUseRedirect: false,
    };
  }
  if (code === 'auth/popup-blocked' || rawMessage.includes('auth/popup-blocked')) {
    return {
      message: 'Your browser blocked the Google Sign-In popup. Allow popups or use Redirect Sign-In below.',
      canUseRedirect: true,
    };
  }
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return {
      message: 'Sign-in window was closed before completing authentication. Click below to try again.',
      canUseRedirect: true,
    };
  }
  if (code === 'auth/operation-not-allowed') {
    return {
      message: 'Google Sign-In is disabled on this Firebase project. Enable Google provider in Firebase Console -> Authentication.',
      canUseRedirect: false,
    };
  }
  return { message: rawMessage, canUseRedirect: true };
}

export const SignInScreen: React.FC<SignInScreenProps> = ({
  profileError,
  pendingUserEmail,
  onRetryProfile,
  onSignOutPending,
}) => {
  const [signingIn, setSigningIn] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showRedirectFallback, setShowRedirectFallback] = useState(false);

  // Enquiry form state (BITS Pilani WILP style portal intake)
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [domain, setDomain] = useState('sunmedx.sbs');
  const [experienceLevel, setExperienceLevel] = useState('');
  const [qualification, setQualification] = useState('');
  const [consent, setConsent] = useState(true);
  const [submittingEnquiry, setSubmittingEnquiry] = useState(false);
  const [enquiryStatus, setEnquiryStatus] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!auth) return;
    getRedirectResult(auth).catch((err) => {
      const formatted = formatAuthError(err);
      setErrorMsg(formatted.message);
    });
  }, []);

  const handleGoogleSignIn = async () => {
    if (!auth) {
      setErrorMsg('Firebase authentication is not initialized yet.');
      return;
    }
    setSigningIn(true);
    setErrorMsg(null);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await signInWithPopup(auth, provider);
    } catch (err) {
      const formatted = formatAuthError(err);
      setErrorMsg(formatted.message);
      setShowRedirectFallback(formatted.canUseRedirect);
      setSigningIn(false);
    }
  };

  const handleGoogleRedirectSignIn = async () => {
    if (!auth) return;
    setSigningIn(true);
    setErrorMsg(null);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await signInWithRedirect(auth, provider);
    } catch (err) {
      const formatted = formatAuthError(err);
      setErrorMsg(formatted.message);
      setSigningIn(false);
    }
  };

  const handleEnquirySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!consent) {
      setEnquiryStatus({ tone: 'error', text: 'Please confirm communication consent to continue.' });
      return;
    }
    setSubmittingEnquiry(true);
    setEnquiryStatus(null);
    try {
      const res = await submitWorkspaceEnquiry({
        fullName,
        email,
        phone,
        domain,
        experienceLevel,
        qualification,
      });
      if (!res.ok) {
        setEnquiryStatus({
          tone: 'error',
          text: res.error || 'Unable to submit enquiry. Check your details.',
        });
        return;
      }
      setEnquiryStatus({
        tone: 'success',
        text: res.detail || 'Thank you. Your Sunmedx workspace enquiry has been received.',
      });
      setFullName('');
      setEmail('');
      setPhone('');
    } catch {
      setEnquiryStatus({
        tone: 'error',
        text: 'Network error while submitting enquiry. Please retry.',
      });
    } finally {
      setSubmittingEnquiry(false);
    }
  };

  const handleDownloadBrief = () => {
    const brief = [
      '# Sunmedx Email — Architecture & Deployment Brief',
      '',
      'Domain: sunmedx.sbs',
      'Outbound Relays: Brevo API & Resend API',
      'Inbound Routing: Cloudflare Email Routing Worker -> /api/webhooks/inbound-email',
      'Persistence: Firebase Authentication & Cloud Firestore',
      'Modules:',
      '- Custom-Domain Inbox, Compose, Drafts, Reply & Drive Attachments',
      '- 7-Day Calendar & Public Booking Links (/book/:slug)',
      '- Lightweight Cloud Drive & Public Share Links (/share/:shareSlug)',
      '- Admin Control Dashboard with DNS Records, Delivery Logs & RBAC',
    ].join('\n');
    const blob = new Blob([brief], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'Sunmedx-Email-Architecture-Brief.md';
    a.click();
    URL.revokeObjectURL(url);
  };

  const activeError = profileError || errorMsg;

  return (
    <div className="min-h-screen bg-white text-slate-900 flex flex-col">
      {/* Top Fixed Institutional Header — 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-40 w-full bg-white border-b border-slate-200">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <a href="#top" className="whitespace-nowrap shrink-0">
            <SunmedxLogo variant="light" size="md" />
          </a>

          <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-700">
            <a
              href="#capabilities"
              className="hover:text-[#211D70] hover:underline underline-offset-4 whitespace-nowrap shrink-0 transition-colors"
            >
              Capabilities
            </a>
            <a
              href="#impact"
              className="hover:text-[#211D70] hover:underline underline-offset-4 whitespace-nowrap shrink-0 transition-colors"
            >
              Architecture
            </a>
            <a
              href="#modules"
              className="hover:text-[#211D70] hover:underline underline-offset-4 whitespace-nowrap shrink-0 transition-colors"
            >
              Modules
            </a>
            <a
              href="#portal-form"
              className="hover:text-[#211D70] hover:underline underline-offset-4 whitespace-nowrap shrink-0 transition-colors"
            >
              Enquire
            </a>
          </nav>

          <button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={signingIn}
            className="px-5 py-2 text-xs font-bold tracking-wide text-[#1E1B4B] bg-[#F8C72E] hover:bg-[#211D70] hover:text-white disabled:opacity-60 rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {signingIn ? 'Signing in...' : 'Sign in with Google'}
          </button>
        </div>
      </header>

      <main id="top" className="flex-1">
        {/* Hero Split Banner */}
        <section className="relative overflow-hidden border-b border-slate-200 bg-gradient-to-br from-slate-100 via-white to-slate-200">
          <img
            src="/src/assets/images/hero_workspace_banner_1796948753429.jpg"
            alt="Sunmedx institutional digital workspace"
            referrerPolicy="no-referrer"
            className="absolute inset-0 w-full h-full object-cover opacity-35"
          />
          <div className="absolute inset-0 bg-gradient-to-r from-white/90 via-white/80 to-white/60" />

          <div className="relative z-10 max-w-6xl mx-auto px-6 py-12 lg:py-16 grid grid-cols-1 lg:grid-cols-12 gap-10 items-stretch">
            {/* Left Institutional Hero Info */}
            <div className="lg:col-span-7 flex flex-col justify-center space-y-6">
              <div className="space-y-2">
                <h1 className="font-display text-4xl sm:text-5xl font-bold tracking-tight text-[#211D70] leading-tight [text-wrap:balance]">
                  Sunmedx Email
                </h1>
                <h2 className="font-display text-xl sm:text-2xl font-bold text-[#2F3A95] leading-snug">
                  Custom-Domain Workspace &amp; Cloud Relay
                </h2>
                <p className="text-base sm:text-lg italic text-[#2F3A95]/90">
                  for Healthcare, Clinical Teams &amp; Self-Hosted Operations
                </p>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-semibold text-[#211D70] tracking-wide">
                  Core Workspace Infrastructure
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <span className="px-2.5 py-1 text-xs font-semibold bg-[#F9C730] text-[#1E1B4B]">
                    Brevo &amp; Resend SMTP/API
                  </span>
                  <span className="px-2.5 py-1 text-xs font-semibold bg-[#F9C730] text-[#1E1B4B]">
                    Cloudflare Email Routing
                  </span>
                  <span className="px-2.5 py-1 text-xs font-semibold bg-[#F9C730] text-[#1E1B4B]">
                    Calendar &amp; Drive Vault
                  </span>
                </div>
              </div>

              <p className="text-sm sm:text-base text-slate-700 leading-relaxed max-w-xl">
                Operate branded <span className="font-mono font-semibold text-[#211D70]">@sunmedx.sbs</span>{' '}
                inboxes, manage weekly appointments with public booking links, share clinical documents
                through Drive, and govern delivery telemetry in one portal.
              </p>

              {/* Signature Two-Tone Status Box */}
              <div className="w-fit overflow-hidden border border-[#211D70]/15">
                <div className="bg-[#D13D47] px-6 py-1.5 text-center text-xs sm:text-sm font-bold text-white tracking-wide">
                  Active Domain Infrastructure
                </div>
                <div className="bg-[#F9C82D] px-6 py-2 text-center text-sm sm:text-base font-bold text-[#211D70]">
                  sunmedx.sbs · Brevo &amp; Cloudflare Ready
                </div>
              </div>
            </div>

            {/* Right Signature Dark Royal Navy Portal Card */}
            <div id="portal-form" className="lg:col-span-5 flex flex-col justify-center">
              <div className="bg-[#211D70] text-white p-6 sm:p-7 shadow-xl space-y-5">
                <div className="space-y-1">
                  <h2 className="font-display text-xl font-bold text-[#F9CB2F] tracking-wide">
                    Workspace Sign In &amp; Enquiry
                  </h2>
                  <p className="text-xs text-slate-200 leading-relaxed">
                    Sign in directly with Google to open your mailbox, or submit a domain onboarding enquiry.
                  </p>
                </div>

                {activeError && (
                  <div className="p-3 bg-red-950/60 border border-red-400/50 text-xs text-red-100 leading-relaxed space-y-2">
                    <div>{activeError}</div>
                    {showRedirectFallback && (
                      <button
                        type="button"
                        onClick={handleGoogleRedirectSignIn}
                        className="px-3 py-1.5 text-xs font-semibold bg-[#F8C72E] text-[#1E1B4B] hover:bg-amber-300 transition-colors cursor-pointer"
                      >
                        Use Redirect Sign-In Instead
                      </button>
                    )}
                    {pendingUserEmail && onRetryProfile && onSignOutPending && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <span className="text-[11px] text-slate-300">Signed in as {pendingUserEmail}</span>
                        <button
                          type="button"
                          onClick={onRetryProfile}
                          className="px-2.5 py-1 text-[11px] font-semibold bg-[#F8C72E] text-[#1E1B4B] cursor-pointer"
                        >
                          Retry Setup
                        </button>
                        <button
                          type="button"
                          onClick={onSignOutPending}
                          className="px-2.5 py-1 text-[11px] font-medium border border-white/30 text-white cursor-pointer"
                        >
                          Sign Out
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleGoogleSignIn}
                  disabled={signingIn}
                  className="w-full py-2.5 px-4 bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-60 text-[#1E1B4B] font-bold text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
                >
                  <span>{signingIn ? 'Connecting to Workspace...' : 'Continue with Google Sign-In'}</span>
                </button>

                <div className="flex items-center gap-3 text-[11px] text-slate-300">
                  <div className="flex-1 h-px bg-white/20" />
                  <span>Or request domain onboarding</span>
                  <div className="flex-1 h-px bg-white/20" />
                </div>

                {enquiryStatus && (
                  <div
                    className={`p-3 text-xs flex items-start gap-2 ${
                      enquiryStatus.tone === 'success'
                        ? 'bg-emerald-950/60 border border-emerald-400/50 text-emerald-100'
                        : 'bg-red-950/60 border border-red-400/50 text-red-100'
                    }`}
                  >
                    {enquiryStatus.tone === 'success' && (
                      <CheckCircle2 className="w-4 h-4 text-[#F8C72E] shrink-0 mt-0.5" />
                    )}
                    <span>{enquiryStatus.text}</span>
                  </div>
                )}

                <form onSubmit={handleEnquirySubmit} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <input
                      type="text"
                      required
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Full Name*"
                      className="w-full px-3 py-2 text-xs bg-white text-[#211D70] placeholder:text-slate-500 border border-slate-200 focus:outline-none focus:border-[#F8C72E]"
                    />
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="Work Email*"
                      className="w-full px-3 py-2 text-xs bg-white text-[#211D70] placeholder:text-slate-500 border border-slate-200 focus:outline-none focus:border-[#F8C72E]"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <input
                      type="tel"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="Phone Number"
                      className="w-full px-3 py-2 text-xs bg-white text-[#211D70] placeholder:text-slate-500 border border-slate-200 focus:outline-none focus:border-[#F8C72E]"
                    />
                    <input
                      type="text"
                      value={domain}
                      onChange={(e) => setDomain(e.target.value)}
                      placeholder="Custom Domain (e.g. sunmedx.sbs)"
                      className="w-full px-3 py-2 text-xs font-mono bg-white text-[#211D70] placeholder:text-slate-500 border border-slate-200 focus:outline-none focus:border-[#F8C72E]"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <select
                      value={experienceLevel}
                      onChange={(e) => setExperienceLevel(e.target.value)}
                      className="w-full px-3 py-2 text-xs bg-white text-[#211D70] border border-slate-200 focus:outline-none focus:border-[#F8C72E]"
                    >
                      <option value="">Mailbox Scale</option>
                      <option value="1-5 Addresses">1 - 5 Custom Addresses</option>
                      <option value="6-20 Addresses">6 - 20 Custom Addresses</option>
                      <option value="20+ Team">20+ Organization Accounts</option>
                    </select>
                    <select
                      value={qualification}
                      onChange={(e) => setQualification(e.target.value)}
                      className="w-full px-3 py-2 text-xs bg-white text-[#211D70] border border-slate-200 focus:outline-none focus:border-[#F8C72E]"
                    >
                      <option value="">Preferred Relay</option>
                      <option value="Brevo + Cloudflare">Brevo + Cloudflare</option>
                      <option value="Resend + Cloudflare">Resend + Cloudflare</option>
                      <option value="Dual Relay Failover">Dual Relay Failover</option>
                    </select>
                  </div>

                  <label className="flex items-start gap-2 text-[11px] text-slate-200 leading-snug cursor-pointer">
                    <input
                      type="checkbox"
                      checked={consent}
                      onChange={(e) => setConsent(e.target.checked)}
                      className="mt-0.5 accent-[#F8C72E]"
                    />
                    <span>
                      I agree to receive onboarding confirmation via Email from Sunmedx Workspace regarding sunmedx.sbs.
                    </span>
                  </label>

                  <button
                    type="submit"
                    disabled={submittingEnquiry}
                    className="w-full py-2.5 px-4 bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-60 text-[#1E1B4B] font-bold text-xs tracking-wider uppercase transition-colors cursor-pointer"
                  >
                    {submittingEnquiry ? 'Submitting...' : 'Submit Enquiry'}
                  </button>
                </form>
              </div>
            </div>
          </div>

          {/* Institutional Tri-Color Bottom Border Accent */}
          <div className="relative z-10 h-1.5 w-full grid grid-cols-3">
            <div className="bg-[#D13D47]" />
            <div className="bg-[#F8C72E]" />
            <div className="bg-[#211D70]" />
          </div>
        </section>

        {/* Section 2: Core Capabilities & Brief Download */}
        <section id="capabilities" className="py-12 px-6 bg-white">
          <div className="max-w-6xl mx-auto space-y-10">
            <div className="text-center space-y-2">
              <h2 className="font-display text-2xl sm:text-3xl font-bold text-[#211D70] [text-wrap:balance]">
                Essential Custom-Domain Workspace Capabilities
              </h2>
              <p className="text-sm text-slate-600 max-w-2xl mx-auto">
                Engineered for teams migrating off legacy suites onto Cloudflare Workers, Brevo/Resend, and Firebase.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
              <div className="border border-slate-200 p-5 bg-white space-y-2.5">
                <Mail className="w-6 h-6 text-[#211D70]" />
                <h3 className="text-sm font-bold text-[#211D70]">Custom-Domain Mail</h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Send via Brevo or Resend from <span className="font-mono">@sunmedx.sbs</span> and ingest inbound mail via Cloudflare Email Routing.
                </p>
              </div>

              <div className="border border-slate-200 p-5 bg-white space-y-2.5">
                <Calendar className="w-6 h-6 text-[#211D70]" />
                <h3 className="text-sm font-bold text-[#211D70]">Calendar &amp; Booking Links</h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Manage weekly clinic or team events and publish live <span className="font-mono">/book/:slug</span> scheduling pages.
                </p>
              </div>

              <div className="border border-slate-200 p-5 bg-white space-y-2.5">
                <FolderKanban className="w-6 h-6 text-[#211D70]" />
                <h3 className="text-sm font-bold text-[#211D70]">Lightweight Cloud Drive</h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Store markdown notes and attachments, publish public share links, and attach files directly in Mail.
                </p>
              </div>

              <div className="border border-slate-200 p-5 bg-white space-y-2.5">
                <ShieldCheck className="w-6 h-6 text-[#211D70]" />
                <h3 className="text-sm font-bold text-[#211D70]">Admin Control Center</h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Switch relays, inspect delivery audit logs, copy SPF/DKIM/DMARC DNS records, and govern admin roles.
                </p>
              </div>
            </div>

            <div className="text-center">
              <button
                type="button"
                onClick={handleDownloadBrief}
                className="inline-flex items-center gap-2 px-6 py-2.5 text-xs font-bold text-[#211D70] bg-[#F8C72E] hover:bg-[#211D70] hover:text-white transition-colors cursor-pointer"
              >
                <Download className="w-4 h-4" />
                <span>Download Architecture Brief</span>
              </button>
            </div>
          </div>
        </section>

        {/* Section 3: Impact Metrics Strip (Matching .bg-institute-eminence) */}
        <section id="impact" className="bg-slate-50 border-y border-slate-200 py-12 px-6">
          <div className="max-w-6xl mx-auto space-y-8">
            <div className="text-center space-y-2 max-w-3xl mx-auto">
              <h2 className="font-display text-sm font-bold tracking-wider uppercase text-[#211D70]">
                Sunmedx Infrastructure Standard
              </h2>
              <p className="text-xl sm:text-2xl font-display font-bold text-[#211D70]">
                Built for dependable custom-domain operations on Cloudflare &amp; Firebase
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-300 bg-white border border-slate-200">
              <div className="p-6 text-center space-y-1">
                <div className="font-display text-3xl font-bold text-[#211D70] tabular-nums">2</div>
                <div className="text-sm font-medium text-slate-600">Outbound Relays (Brevo &amp; Resend)</div>
              </div>
              <div className="p-6 text-center space-y-1">
                <div className="font-display text-3xl font-bold text-[#211D70] tabular-nums">100%</div>
                <div className="text-sm font-medium text-slate-600">Edge Workers &amp; Firestore Sync</div>
              </div>
              <div className="p-6 text-center space-y-1">
                <div className="font-display text-3xl font-bold text-[#211D70] tabular-nums">180 KB</div>
                <div className="text-sm font-medium text-slate-600">Instant Drive File Previews</div>
              </div>
              <div className="p-6 text-center space-y-1">
                <div className="font-display text-3xl font-bold text-[#211D70] tabular-nums">24/7</div>
                <div className="text-sm font-medium text-slate-600">Public Booking Availability</div>
              </div>
            </div>
          </div>
        </section>

        {/* Section 4: Institutional Section Header Bar + Module Breakdown */}
        <section id="modules" className="py-12 px-6 bg-white">
          <div className="max-w-5xl mx-auto space-y-8">
            <div className="text-center">
              <h2 className="inline-block bg-[#211D70] text-white font-display text-lg sm:text-xl font-semibold px-8 py-2.5">
                Workspace Modules &amp; Backend Pipeline
              </h2>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-sm text-slate-700">
              <div className="border border-slate-200 p-5 space-y-2">
                <h3 className="font-display font-bold text-[#211D70]">01. Outbound &amp; Inbound Mail Routing</h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Outbound messages dispatch securely through server-side <span className="font-mono">/api/mail/send</span> endpoints using Brevo or Resend API secrets, while Cloudflare Email Routing forwards incoming <span className="font-mono">@sunmedx.sbs</span> mail directly to your workspace webhook.
                </p>
              </div>
              <div className="border border-slate-200 p-5 space-y-2">
                <h3 className="font-display font-bold text-[#211D70]">02. Role-Governed Admin &amp; Audit Control</h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Every outbound dispatch and inbound webhook event is logged in Firestore with SPF, DKIM, and DMARC copy helpers and strict Firebase Security Rules protecting owner and admin data.
                </p>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* Deep Royal Navy Footer */}
      <footer className="bg-[#211D70] text-white py-6 px-6 border-t border-[#2F3A95]">
        <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-4 text-xs">
          <SunmedxLogo variant="dark" size="sm" />
          <div className="flex flex-wrap items-center gap-4 text-slate-300">
            <span>sunmedx.sbs</span>
            <span aria-hidden="true">·</span>
            <span>Firebase Auth &amp; Firestore</span>
            <span aria-hidden="true">·</span>
            <span>Cloudflare Workers &amp; Brevo</span>
          </div>
        </div>
      </footer>
    </div>
  );
};
