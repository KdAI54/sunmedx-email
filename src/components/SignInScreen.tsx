import React, { useEffect, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  getRedirectResult,
  GoogleAuthProvider,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  updatePassword,
  updateProfile,
} from 'firebase/auth';
import { ArrowRight, Check, CheckCircle2, Copy, Eye, EyeOff, KeyRound, Mail, X } from 'lucide-react';
import { auth } from '../lib/firebase';
import { formatPlanPrice, PLAN_CATALOG } from '../lib/plans';
import { DEFAULT_GATEWAY_CATALOG, fetchGatewayCatalog, submitDomainEnquiryDoc } from '../lib/workspaceService';
import type { BillingCurrency, GatewayCatalog, PlanTier } from '../types/workspace';
import { OfflineIndicator } from './OfflineIndicator';
import { PWAInstallButton } from './PWAInstallButton';
import { SunmedxLogo } from './SunmedxLogo';

interface SignInScreenProps {
  authUnavailable?: boolean;
  profileError?: string | null;
  pendingUserEmail?: string | null;
  needsEmailVerification?: boolean;
  onResendVerification?: () => Promise<void>;
  onRetryProfile?: () => void;
  onSignOutPending?: () => void;
}

type LandingTab = 'workspace' | 'features' | 'pricing';

function formatAuthError(err: unknown): { message: string; canUseRedirect: boolean } {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code)
      : '';
  const rawMessage =
    err instanceof Error ? err.message : 'Unable to complete sign-in. Please try again.';

  if (code === 'auth/unauthorized-domain' || rawMessage.includes('auth/unauthorized-domain')) {
    return {
      message: 'Sign-in is not currently permitted from this domain. Please contact your workspace administrator.',
      canUseRedirect: false,
    };
  }
  if (code === 'auth/popup-blocked' || rawMessage.includes('auth/popup-blocked')) {
    return {
      message: 'Browser blocked the Google Sign-In popup. Allow popups or use Redirect Sign-In below.',
      canUseRedirect: true,
    };
  }
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return {
      message: 'Sign-in window was closed before completing authentication.',
      canUseRedirect: true,
    };
  }
  if (code === 'auth/operation-not-allowed') {
    return {
      message:
        'Email sign-in is currently unavailable. Please use Google Sign-In or contact your administrator.',
      canUseRedirect: false,
    };
  }
  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
    return {
      message: 'Invalid email or password. Check your credentials or create an account.',
      canUseRedirect: false,
    };
  }
  if (code === 'auth/email-already-in-use') {
    return {
      message: 'An account with this email already exists. Switch to Email Sign In.',
      canUseRedirect: false,
    };
  }
  if (code === 'auth/weak-password') {
    return {
      message: 'Password must be at least 6 characters.',
      canUseRedirect: false,
    };
  }
  if (code === 'auth/requires-recent-login') {
    return {
      message: 'Please sign out and sign back in before changing your password.',
      canUseRedirect: false,
    };
  }
  if (code === 'auth/network-request-failed' || rawMessage.includes('auth/network-request-failed')) {
    return {
      message:
        'Network connection to Firebase Auth failed. Check your internet/VPN or disable blockers on googleapis.com, then retry.',
      canUseRedirect: false,
    };
  }
  return { message: rawMessage, canUseRedirect: true };
}

export const SignInScreen: React.FC<SignInScreenProps> = ({
  authUnavailable = false,
  profileError,
  pendingUserEmail,
  needsEmailVerification,
  onResendVerification,
  onRetryProfile,
  onSignOutPending,
}) => {
  const [landingTab, setLandingTab] = useState<LandingTab>('workspace');
  const [authTab, setAuthTab] = useState<'google' | 'email'>('google');
  const [emailMode, setEmailMode] = useState<'signin' | 'signup'>('signin');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authName, setAuthName] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [copiedPassword, setCopiedPassword] = useState(false);

  const [signingIn, setSigningIn] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [showRedirectFallback, setShowRedirectFallback] = useState(false);
  const [resendingVerify, setResendingVerify] = useState(false);
  const [showPendingPasswordBox, setShowPendingPasswordBox] = useState(false);
  const [pendingNewPassword, setPendingNewPassword] = useState('');
  const [updatingPendingPw, setUpdatingPendingPw] = useState(false);
  const [enquiryOpen, setEnquiryOpen] = useState(false);
  const [pricingCatalog, setPricingCatalog] = useState<GatewayCatalog>(DEFAULT_GATEWAY_CATALOG);
  const [pricingCurrency, setPricingCurrency] = useState<BillingCurrency>('INR');

  useEffect(() => {
    fetchGatewayCatalog()
      .then((cat) => {
        setPricingCatalog(cat);
        setPricingCurrency(cat.defaultCurrency || 'INR');
      })
      .catch(() => {
        // Fallback to defaults
      });
  }, []);

  const generateStrongPassword = () => {
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const lower = 'abcdefghijkmnopqrstuvwxyz';
    const digits = '23456789';
    const symbols = '!@#$%^&*-_';
    const all = upper + lower + digits + symbols;
    const buf = new Uint32Array(16);
    window.crypto.getRandomValues(buf);
    const chars = [
      upper[buf[0] % upper.length],
      lower[buf[1] % lower.length],
      digits[buf[2] % digits.length],
      symbols[buf[3] % symbols.length],
    ];
    for (let i = 4; i < 16; i++) {
      chars.push(all[buf[i] % all.length]);
    }
    const shuffleBuf = new Uint32Array(chars.length);
    window.crypto.getRandomValues(shuffleBuf);
    for (let i = chars.length - 1; i > 0; i--) {
      const j = shuffleBuf[i] % (i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    setAuthPassword(chars.join(''));
    setShowPassword(true);
    setCopiedPassword(false);
  };

  const handleCopyPassword = async () => {
    if (!authPassword) return;
    try {
      await navigator.clipboard.writeText(authPassword);
      setCopiedPassword(true);
      setTimeout(() => setCopiedPassword(false), 2000);
    } catch {
      // Clipboard fallback omitted
    }
  };

  // Domain Enquiry Modal State
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [domain, setDomain] = useState('mail.sunmedx.sbs');
  const [requestedPrefix, setRequestedPrefix] = useState('clinic');
  const [requestedTier, setRequestedTier] = useState<PlanTier>('pro');
  const [notes, setNotes] = useState('');
  const [experienceLevel, setExperienceLevel] = useState('');
  const [qualification, setQualification] = useState('');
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

  const switchLandingTab = (tab: LandingTab) => {
    setLandingTab(tab);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openEnquiryWithTier = (tier: PlanTier = 'pro') => {
    setRequestedTier(tier);
    setEnquiryStatus(null);
    setEnquiryOpen(true);
  };

  const goToEmailSignup = () => {
    setAuthTab('email');
    setEmailMode('signup');
    setErrorMsg(null);
    setLandingTab('workspace');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleGoogleSignIn = async () => {
    if (authUnavailable || !auth) {
      setErrorMsg('Workspace sign-in is temporarily unavailable. Please try again shortly.');
      return;
    }
    setSigningIn(true);
    setErrorMsg(null);
    setInfoMsg(null);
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
    if (authUnavailable || !auth) return;
    setSigningIn(true);
    setErrorMsg(null);
    setInfoMsg(null);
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

  const handleEmailAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    if (authUnavailable || !auth) {
      setErrorMsg('Workspace sign-in is temporarily unavailable. Please try again shortly.');
      return;
    }
    setSigningIn(true);
    setErrorMsg(null);
    setInfoMsg(null);
    setShowRedirectFallback(false);
    try {
      if (emailMode === 'signup') {
        const cred = await createUserWithEmailAndPassword(auth, authEmail.trim(), authPassword);
        if (authName.trim()) {
          await updateProfile(cred.user, { displayName: authName.trim() });
        }
        await sendEmailVerification(cred.user);
        setInfoMsg('Verification email sent. Check your inbox, verify your email, then click Retry.');
      } else {
        await signInWithEmailAndPassword(auth, authEmail.trim(), authPassword);
      }
    } catch (err) {
      const formatted = formatAuthError(err);
      setErrorMsg(formatted.message);
    } finally {
      setSigningIn(false);
    }
  };

  const handlePasswordReset = async () => {
    if (!auth || !authEmail.trim()) {
      setErrorMsg('Enter your email address above first to reset your password.');
      return;
    }
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      await sendPasswordResetEmail(auth, authEmail.trim());
      setInfoMsg(`Password reset email sent to ${authEmail.trim()}.`);
    } catch (err) {
      setErrorMsg(formatAuthError(err).message);
    }
  };

  const handleResendVerificationClick = async () => {
    if (!onResendVerification) return;
    setResendingVerify(true);
    setInfoMsg(null);
    try {
      await onResendVerification();
      setInfoMsg('Verification email re-sent. Open the link in your inbox, then click Retry.');
    } catch (err) {
      setErrorMsg(formatAuthError(err).message);
    } finally {
      setResendingVerify(false);
    }
  };

  const handlePendingResetEmail = async () => {
    if (!auth || !pendingUserEmail) return;
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      await sendPasswordResetEmail(auth, pendingUserEmail);
      setInfoMsg(`Password reset email sent to ${pendingUserEmail}.`);
    } catch (err) {
      setErrorMsg(formatAuthError(err).message);
    }
  };

  const handleUpdatePendingPassword = async () => {
    if (!auth?.currentUser || pendingNewPassword.length < 6) {
      setErrorMsg('Enter a new password (at least 6 characters).');
      return;
    }
    setUpdatingPendingPw(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      await updatePassword(auth.currentUser, pendingNewPassword);
      setInfoMsg(`Password updated for ${pendingUserEmail || 'your account'}.`);
      setShowPendingPasswordBox(false);
    } catch (err) {
      setErrorMsg(formatAuthError(err).message);
    } finally {
      setUpdatingPendingPw(false);
    }
  };

  const handleEnquirySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmittingEnquiry(true);
    setEnquiryStatus(null);
    try {
      const res = await submitDomainEnquiryDoc({
        fullName,
        email,
        phone,
        requestedDomain: domain,
        requestedPrefix,
        requestedTier,
        notes,
        experienceLevel,
        qualification,
      });
      if (!res.ok) {
        setEnquiryStatus({
          tone: 'error',
          text: res.error || 'Unable to submit enquiry.',
        });
        return;
      }
      setEnquiryStatus({
        tone: 'success',
        text:
          res.detail ||
          'Enquiry received. Our team will review your request and send your onboarding link or provisioning update.',
      });
      setFullName('');
      setEmail('');
      setPhone('');
      setNotes('');
    } catch (err) {
      setEnquiryStatus({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to submit domain enquiry.',
      });
    } finally {
      setSubmittingEnquiry(false);
    }
  };

  const activeError = profileError || errorMsg;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Clean 3-Zone Institutional Header */}
      <header className="w-full bg-white border-b border-slate-200 sticky top-0 z-30">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <button
            type="button"
            onClick={() => switchLandingTab('workspace')}
            className="whitespace-nowrap shrink-0 cursor-pointer text-left"
          >
            <SunmedxLogo variant="light" size="md" />
          </button>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-700">
            <button
              type="button"
              onClick={() => switchLandingTab('workspace')}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer py-1 border-b-2 ${
                landingTab === 'workspace'
                  ? 'border-[#211D70] text-[#211D70] font-semibold'
                  : 'border-transparent hover:text-[#211D70]'
              }`}
            >
              Workspace
            </button>
            <button
              type="button"
              onClick={() => switchLandingTab('features')}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer py-1 border-b-2 ${
                landingTab === 'features'
                  ? 'border-[#211D70] text-[#211D70] font-semibold'
                  : 'border-transparent hover:text-[#211D70]'
              }`}
            >
              Features
            </button>
            <button
              type="button"
              onClick={() => switchLandingTab('pricing')}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer py-1 border-b-2 ${
                landingTab === 'pricing'
                  ? 'border-[#211D70] text-[#211D70] font-semibold'
                  : 'border-transparent hover:text-[#211D70]'
              }`}
            >
              Pricing
            </button>
            <button
              type="button"
              onClick={() => openEnquiryWithTier('pro')}
              className="whitespace-nowrap shrink-0 transition-colors cursor-pointer py-1 border-b-2 border-transparent hover:text-[#211D70]"
            >
              Domain Enquiry
            </button>
          </nav>

          <div className="flex items-center gap-2.5 shrink-0">
            <PWAInstallButton />
            <button
              type="button"
              onClick={() => {
                if (landingTab !== 'workspace') {
                  switchLandingTab('workspace');
                } else {
                  void handleGoogleSignIn();
                }
              }}
              disabled={signingIn}
              className="px-5 py-2 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-[#211D70] hover:text-white disabled:opacity-60 rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {signingIn ? 'Signing in...' : 'Sign In'}
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Tab Strip (kept out of top bar to keep header strictly 1-row & compact) */}
      <div className="md:hidden bg-white border-b border-slate-200 px-4 py-2 flex items-center gap-4 overflow-x-auto text-xs font-medium text-slate-700">
        <button
          type="button"
          onClick={() => switchLandingTab('workspace')}
          className={`whitespace-nowrap shrink-0 py-1 border-b-2 cursor-pointer ${
            landingTab === 'workspace' ? 'border-[#211D70] text-[#211D70] font-semibold' : 'border-transparent'
          }`}
        >
          Workspace
        </button>
        <button
          type="button"
          onClick={() => switchLandingTab('features')}
          className={`whitespace-nowrap shrink-0 py-1 border-b-2 cursor-pointer ${
            landingTab === 'features' ? 'border-[#211D70] text-[#211D70] font-semibold' : 'border-transparent'
          }`}
        >
          Features
        </button>
        <button
          type="button"
          onClick={() => switchLandingTab('pricing')}
          className={`whitespace-nowrap shrink-0 py-1 border-b-2 cursor-pointer ${
            landingTab === 'pricing' ? 'border-[#211D70] text-[#211D70] font-semibold' : 'border-transparent'
          }`}
        >
          Pricing
        </button>
        <button
          type="button"
          onClick={() => openEnquiryWithTier('pro')}
          className="whitespace-nowrap shrink-0 py-1 text-slate-700 cursor-pointer"
        >
          Domain Enquiry
        </button>
      </div>

      {/* Tab 1: Workspace Hero & Sign-In */}
      {landingTab === 'workspace' && (
        <main id="top" className="flex-1 relative flex items-center overflow-hidden bg-slate-50">
          <img
            src="/src/assets/images/hero_workspace_banner_1796948753429.jpg"
            alt="Sunmedx institutional workspace"
            referrerPolicy="no-referrer"
            className="absolute inset-0 w-full h-full object-cover opacity-20"
          />
          <div className="absolute inset-0 bg-gradient-to-r from-white/95 via-white/88 to-white/75" />

          <div className="relative z-10 max-w-6xl mx-auto w-full px-6 py-12 lg:py-16 grid grid-cols-1 lg:grid-cols-12 gap-10 items-center">
            {/* Left Proposition Block */}
            <div className="lg:col-span-7 space-y-6">
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-600">
                  <span>Custom-Domain Workspace</span>
                  <span aria-hidden="true">·</span>
                  <span>Per-Mailbox Isolation</span>
                  <span aria-hidden="true">·</span>
                  <span>Calendar &amp; Drive</span>
                </div>
                <h1 className="font-display text-4xl sm:text-5xl font-bold tracking-tight text-[#211D70] leading-tight [text-wrap:balance]">
                  Private Custom-Domain Email Built for Clinics and Teams
                </h1>
                <p className="text-base sm:text-lg text-slate-600 leading-relaxed max-w-xl">
                  Run isolated <span className="font-mono font-semibold text-[#211D70]">@mail.sunmedx.sbs</span>{' '}
                  or custom-domain addresses with Brevo, Resend, and Cloudflare routing, public appointment links, and shared Cloud Drive storage.
                </p>
              </div>

              <div className="w-fit overflow-hidden border border-[#211D70]/15 bg-white">
                <div className="bg-[#D13D47] px-5 py-1 text-xs font-bold text-white tracking-wide">
                  Active Mail Domain
                </div>
                <div className="bg-[#F9C82D] px-5 py-1.5 text-sm font-bold text-[#211D70] font-mono">
                  mail.sunmedx.sbs
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-6 pt-1 text-sm font-semibold text-[#211D70]">
                <button
                  type="button"
                  onClick={() => switchLandingTab('features')}
                  className="inline-flex items-center gap-1.5 hover:underline underline-offset-4 cursor-pointer whitespace-nowrap"
                >
                  <span>Explore Platform Features</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => switchLandingTab('pricing')}
                  className="inline-flex items-center gap-1.5 text-slate-700 hover:text-[#211D70] hover:underline underline-offset-4 cursor-pointer whitespace-nowrap"
                >
                  <span>Compare Plans &amp; Pricing</span>
                </button>
              </div>
            </div>

            {/* Right Standalone Sign-In Window */}
            <div className="lg:col-span-5">
              <div className="bg-[#211D70] text-white p-7 shadow-xl space-y-5 border border-[#2F3A95]">
                <div className="flex items-center justify-between gap-4">
                  <h2 className="font-display text-xl font-bold text-[#F9CB2F]">
                    Workspace Sign In
                  </h2>
                  <div className="flex items-center gap-1 p-0.5 bg-[#171454] rounded text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        setAuthTab('google');
                        setErrorMsg(null);
                      }}
                      className={`px-2.5 py-1 rounded font-medium transition-colors cursor-pointer ${
                        authTab === 'google'
                          ? 'bg-[#F8C72E] text-[#1E1B4B]'
                          : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      Google
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAuthTab('email');
                        setErrorMsg(null);
                      }}
                      className={`px-2.5 py-1 rounded font-medium transition-colors cursor-pointer ${
                        authTab === 'email'
                          ? 'bg-[#F8C72E] text-[#1E1B4B]'
                          : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      Email
                    </button>
                  </div>
                </div>

                {infoMsg && (
                  <div className="p-3 bg-emerald-950/70 border border-emerald-400/50 text-xs text-emerald-100 leading-relaxed">
                    {infoMsg}
                  </div>
                )}

                {activeError && (
                  <div className="p-3.5 bg-red-950/70 border border-red-400/50 text-xs text-red-100 leading-relaxed space-y-2.5">
                    <div>{activeError}</div>
                    {authTab === 'google' && showRedirectFallback && (
                      <button
                        type="button"
                        onClick={handleGoogleRedirectSignIn}
                        className="px-3 py-1.5 text-xs font-semibold bg-[#F8C72E] text-[#1E1B4B] hover:bg-amber-300 transition-colors cursor-pointer"
                      >
                        Use Redirect Sign-In Instead
                      </button>
                    )}
                    {pendingUserEmail && onRetryProfile && onSignOutPending && (
                      <div className="space-y-2 pt-1.5 border-t border-white/15">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[11px] text-slate-300">Signed in as {pendingUserEmail}</span>
                          {needsEmailVerification && onResendVerification && (
                            <button
                              type="button"
                              disabled={resendingVerify}
                              onClick={handleResendVerificationClick}
                              className="px-2.5 py-1 text-[11px] font-semibold bg-white text-[#211D70] cursor-pointer"
                            >
                              {resendingVerify ? 'Sending...' : 'Resend Link'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setShowPendingPasswordBox((v) => !v)}
                            className="px-2.5 py-1 text-[11px] font-medium border border-white/30 text-white cursor-pointer"
                          >
                            {showPendingPasswordBox ? 'Hide Password' : 'Reset Password'}
                          </button>
                          <button
                            type="button"
                            onClick={onRetryProfile}
                            className="px-2.5 py-1 text-[11px] font-semibold bg-[#F8C72E] text-[#1E1B4B] cursor-pointer"
                          >
                            Retry
                          </button>
                          <button
                            type="button"
                            onClick={onSignOutPending}
                            className="px-2.5 py-1 text-[11px] font-medium border border-white/30 text-white cursor-pointer"
                          >
                            Sign Out
                          </button>
                        </div>

                        {showPendingPasswordBox && (
                          <div className="p-2.5 bg-[#171454] border border-white/15 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] text-slate-200 font-medium">
                                Update password for {pendingUserEmail}
                              </span>
                              <button
                                type="button"
                                onClick={handlePendingResetEmail}
                                className="text-[11px] text-[#F8C72E] hover:underline cursor-pointer"
                              >
                                Send Reset Email
                              </button>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                value={pendingNewPassword}
                                onChange={(e) => setPendingNewPassword(e.target.value)}
                                placeholder="New password (min 6 chars)"
                                className="flex-1 min-w-0 px-2.5 py-1.5 text-xs bg-white text-[#211D70] placeholder:text-slate-500 border border-slate-200 focus:outline-none"
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
                                  const lower = 'abcdefghijkmnopqrstuvwxyz';
                                  const digits = '23456789';
                                  const symbols = '!@#$%^&*-_';
                                  const all = upper + lower + digits + symbols;
                                  const buf = new Uint32Array(16);
                                  window.crypto.getRandomValues(buf);
                                  const chars = [
                                    upper[buf[0] % upper.length],
                                    lower[buf[1] % lower.length],
                                    digits[buf[2] % digits.length],
                                    symbols[buf[3] % symbols.length],
                                  ];
                                  for (let i = 4; i < 16; i++) chars.push(all[buf[i] % all.length]);
                                  setPendingNewPassword(chars.join(''));
                                }}
                                className="px-2 py-1.5 text-[11px] font-medium bg-white/10 text-[#F8C72E] border border-white/20 cursor-pointer whitespace-nowrap"
                              >
                                Generate
                              </button>
                              <button
                                type="button"
                                disabled={updatingPendingPw}
                                onClick={handleUpdatePendingPassword}
                                className="px-2.5 py-1.5 text-[11px] font-semibold bg-[#F8C72E] text-[#1E1B4B] cursor-pointer whitespace-nowrap"
                              >
                                {updatingPendingPw ? 'Saving...' : 'Save'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {authTab === 'google' ? (
                  <div className="space-y-4">
                    <p className="text-xs text-slate-200 leading-relaxed">
                      Sign in with your Google account to open Mail, Calendar, Drive, and custom domain routing.
                    </p>
                    <button
                      type="button"
                      onClick={handleGoogleSignIn}
                      disabled={signingIn}
                      className="w-full py-3 px-4 bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-60 text-[#1E1B4B] font-bold text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
                    >
                      <span>{signingIn ? 'Connecting to Workspace...' : 'Continue with Google'}</span>
                    </button>
                  </div>
                ) : (
                  <form onSubmit={handleEmailAuth} className="space-y-3">
                    <div className="flex items-center justify-between gap-2 text-xs text-slate-300">
                      <span>{emailMode === 'signin' ? 'Sign in with Email' : 'Create Email Account'}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setEmailMode((m) => (m === 'signin' ? 'signup' : 'signin'));
                          setErrorMsg(null);
                        }}
                        className="text-[#F8C72E] hover:underline cursor-pointer"
                      >
                        {emailMode === 'signin' ? 'Create Account' : 'Sign In Instead'}
                      </button>
                    </div>

                    {emailMode === 'signup' && (
                      <input
                        type="text"
                        value={authName}
                        onChange={(e) => setAuthName(e.target.value)}
                        placeholder="Full Name (e.g. Dr. Priya Nair)"
                        className="w-full px-3 py-2 text-xs bg-white text-[#211D70] placeholder:text-slate-500 border border-slate-200 focus:outline-none focus:border-[#F8C72E]"
                      />
                    )}

                    <input
                      type="email"
                      required
                      value={authEmail}
                      onChange={(e) => setAuthEmail(e.target.value)}
                      placeholder="you@mail.sunmedx.sbs"
                      className="w-full px-3 py-2 text-xs bg-white text-[#211D70] placeholder:text-slate-500 border border-slate-200 focus:outline-none focus:border-[#F8C72E]"
                    />

                    <div className="space-y-1.5">
                      <div className="relative flex items-center">
                        <input
                          type={showPassword ? 'text' : 'password'}
                          required
                          minLength={6}
                          value={authPassword}
                          onChange={(e) => setAuthPassword(e.target.value)}
                          placeholder="Password (min 6 chars)"
                          className="w-full pl-3 pr-16 py-2 text-xs bg-white text-[#211D70] placeholder:text-slate-500 border border-slate-200 focus:outline-none focus:border-[#F8C72E]"
                        />
                        <div className="absolute right-2 flex items-center gap-1">
                          {authPassword && (
                            <button
                              type="button"
                              onClick={handleCopyPassword}
                              title="Copy password"
                              className="p-1 text-slate-500 hover:text-[#211D70] cursor-pointer"
                            >
                              <Copy className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setShowPassword((prev) => !prev)}
                            title={showPassword ? 'Hide password' : 'Show password'}
                            className="p-1 text-slate-500 hover:text-[#211D70] cursor-pointer"
                          >
                            {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                          </button>
                        </div>
                      </div>

                      {emailMode === 'signup' && (
                        <div className="flex items-center justify-between text-[11px]">
                          <button
                            type="button"
                            onClick={generateStrongPassword}
                            className="inline-flex items-center gap-1 text-[#F8C72E] hover:underline cursor-pointer"
                          >
                            <KeyRound className="w-3 h-3" />
                            <span>Generate Strong Password</span>
                          </button>
                          {copiedPassword && (
                            <span className="text-emerald-300">Password copied</span>
                          )}
                        </div>
                      )}
                    </div>

                    <button
                      type="submit"
                      disabled={signingIn}
                      className="w-full py-2.5 px-4 bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-60 text-[#1E1B4B] font-bold text-xs tracking-wide transition-colors cursor-pointer"
                    >
                      {signingIn
                        ? 'Please wait...'
                        : emailMode === 'signin'
                        ? 'Sign In with Email'
                        : 'Create Account'}
                    </button>

                    {emailMode === 'signin' && (
                      <div className="text-right">
                        <button
                          type="button"
                          onClick={handlePasswordReset}
                          className="text-[11px] text-slate-300 hover:text-[#F8C72E] cursor-pointer"
                        >
                          Forgot password?
                        </button>
                      </div>
                    )}
                  </form>
                )}

                <div className="pt-3 border-t border-white/15 flex items-center justify-between text-xs text-slate-300">
                  <span>Need domain setup or onboarding?</span>
                  <button
                    type="button"
                    onClick={() => openEnquiryWithTier('pro')}
                    className="text-[#F8C72E] font-semibold hover:underline cursor-pointer whitespace-nowrap"
                  >
                    Open Enquiry
                  </button>
                </div>
              </div>
            </div>
          </div>
        </main>
      )}

      {/* Tab 2: Features Architecture & Capabilities */}
      {landingTab === 'features' && (
        <main className="flex-1 bg-slate-50 py-12 lg:py-16">
          <div className="max-w-6xl mx-auto px-6 space-y-12">
            {/* Proposition Intro */}
            <div className="max-w-3xl space-y-3">
              <div className="text-xs font-semibold text-[#211D70]">Platform Capabilities</div>
              <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 leading-tight [text-wrap:balance]">
                Isolated Mailboxes, Multi-Relay Dispatch, Scheduling, and Drive in One Hub
              </h1>
              <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
                Every mailbox address is partitioned at the edge Worker and verified against Firestore ownership so individual team members, clinics, and departments operate in strictly private inboxes.
              </p>
            </div>

            {/* Asymmetric Bento Grid */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 sm:p-7 flex flex-col justify-between gap-5">
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold text-slate-500 font-mono">01. Inbound Isolation</div>
                  <h2 className="font-display text-xl font-bold text-[#211D70]">
                    Private Per-Address Durable Object Partitions
                  </h2>
                  <p className="text-sm text-slate-600 leading-relaxed">
                    Incoming mail parsed by the Cloudflare Worker checks the live route registry and routes directly into an address-scoped partition (<code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">mbox:&lt;address&gt;</code>). Verified users only fetch emails belonging to their claimed addresses, preventing cross-inbox exposure.
                  </p>
                </div>
                <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center gap-3 text-xs text-slate-600 font-mono tabular-nums">
                  <span>0 cross-tenant leaks</span>
                  <span aria-hidden="true">·</span>
                  <span>15s background inbox sync</span>
                  <span aria-hidden="true">·</span>
                  <span>1-click edge route re-sync</span>
                </div>
              </div>

              <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 sm:p-7 flex flex-col justify-between gap-5">
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold text-slate-500 font-mono">02. Outbound Delivery</div>
                  <h2 className="font-display text-xl font-bold text-[#211D70]">
                    Brevo, Resend &amp; Cloudflare Relay Choice
                  </h2>
                  <p className="text-sm text-slate-600 leading-relaxed">
                    Switch seamlessly between Brevo API, Resend API, and Cloudflare Email Sending per domain, with built-in MX, SPF, DKIM, and DMARC copy helpers plus live delivery event logs.
                  </p>
                </div>
                <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center gap-3 text-xs text-slate-600 font-mono">
                  <span>SPF / DKIM / DMARC ready</span>
                  <span aria-hidden="true">·</span>
                  <span>Auto failover</span>
                </div>
              </div>

              <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 sm:p-7 flex flex-col justify-between gap-5">
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold text-slate-500 font-mono">03. Appointment Links</div>
                  <h2 className="font-display text-xl font-bold text-[#211D70]">
                    Calendar &amp; Public Booking Pages
                  </h2>
                  <p className="text-sm text-slate-600 leading-relaxed">
                    Publish a scheduling link at <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">/book/your-slug</code> with working hours, slot durations, and atomic double-booking prevention without exposing guest contact details publicly.
                  </p>
                </div>
                <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center gap-3 text-xs text-slate-600 font-mono tabular-nums">
                  <span>15–120 min slots</span>
                  <span aria-hidden="true">·</span>
                  <span>Timezone-aware</span>
                </div>
              </div>

              <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 sm:p-7 flex flex-col justify-between gap-5">
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold text-slate-500 font-mono">04. Cloud Drive Vault</div>
                  <h2 className="font-display text-xl font-bold text-[#211D70]">
                    Document Vault, Mail Attachments &amp; Share Toggles
                  </h2>
                  <p className="text-sm text-slate-600 leading-relaxed">
                    Store intake forms, patient templates, and operational records in organized folders. Attach up to 5 Drive files directly inside the Mail composer or toggle read-only public links at <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">/share/slug</code> anytime.
                  </p>
                </div>
                <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center gap-3 text-xs text-slate-600 font-mono tabular-nums">
                  <span>500 MB – 50 GB tiers</span>
                  <span aria-hidden="true">·</span>
                  <span>Instant public/private revoke</span>
                </div>
              </div>
            </div>

            {/* Role Separation Proof Row */}
            <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 grid grid-cols-1 md:grid-cols-2 gap-8">
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-500">Standard Subscriber Workspace</div>
                <h3 className="font-display text-lg font-bold text-slate-900">
                  Team &amp; Role Mailboxes (info@, leads@, clinic@)
                </h3>
                <p className="text-sm text-slate-600 leading-relaxed">
                  Receives only mail addressed to the account&apos;s own registered routes, manages personal Calendar, Drive, Plans &amp; Billing, and personal Domain &amp; Relay settings—with zero access to tenant rosters or enquiries.
                </p>
              </div>
              <div className="space-y-2 md:border-l md:border-slate-200 md:pl-8">
                <div className="text-xs font-semibold text-[#211D70]">Isolated Super Admin Console</div>
                <h3 className="font-display text-lg font-bold text-slate-900">
                  Dedicated Project Owner Console
                </h3>
                <p className="text-sm text-slate-600 leading-relaxed">
                  Reviews incoming Domain Enquiries, dispatches Razorpay payment links, provisions custom domains or pre-signup address claims, and monitors unclaimed catch-all traffic separately from daily mailboxes.
                </p>
              </div>
            </div>

            {/* Conversion Action Bar */}
            <div className="bg-[#211D70] text-white rounded-xl p-6 sm:p-8 flex flex-wrap items-center justify-between gap-6">
              <div className="space-y-1 max-w-xl">
                <h2 className="font-display text-xl font-bold text-white">
                  Ready to set up your custom-domain mailbox?
                </h2>
                <p className="text-xs sm:text-sm text-slate-200">
                  Start with a free Starter workspace immediately or submit a Domain Enquiry for custom DNS and multi-seat plans.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3 shrink-0">
                <button
                  type="button"
                  onClick={goToEmailSignup}
                  className="px-5 py-2.5 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                >
                  Create Free Account
                </button>
                <button
                  type="button"
                  onClick={() => openEnquiryWithTier('pro')}
                  className="px-5 py-2.5 text-xs font-semibold text-white border border-white/30 hover:bg-white/10 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                >
                  Submit Domain Enquiry
                </button>
              </div>
            </div>
          </div>
        </main>
      )}

      {/* Tab 3: Pricing Tiers & Comparison Matrix */}
      {landingTab === 'pricing' && (
        <main className="flex-1 bg-slate-50 py-12 lg:py-16">
          <div className="max-w-6xl mx-auto px-6 space-y-12">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="max-w-2xl space-y-3">
                <div className="text-xs font-semibold text-[#211D70]">Subscription Plans</div>
                <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 leading-tight [text-wrap:balance]">
                  Simple Monthly Pricing for Personal Mailboxes and Clinics
                </h1>
                <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
                  Start free on <span className="font-mono font-medium text-slate-800">@mail.sunmedx.sbs</span> or upgrade via Razorpay (INR), Stripe, or PayPal (USD) for custom domains, Gemini AI Mail Copilot, paid booking deposits, and white-label portals.
                </p>
              </div>
              <div className="inline-flex items-center p-1 bg-slate-200/80 rounded-lg text-xs">
                {(['INR', 'USD'] as const).map((curr) => (
                  <button
                    key={curr}
                    type="button"
                    onClick={() => setPricingCurrency(curr)}
                    className={`px-3 py-1.5 rounded-md font-semibold cursor-pointer transition-colors ${
                      pricingCurrency === curr ? 'bg-white text-[#211D70] shadow-xs' : 'text-slate-600'
                    }`}
                  >
                    {curr === 'INR' ? 'INR (₹ India)' : 'USD ($ Global)'}
                  </button>
                ))}
              </div>
            </div>

            {/* 3 Plan Cards from PLAN_CATALOG */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
              {Object.values(PLAN_CATALOG).map((plan) => {
                const isFeatured = plan.id === 'pro';
                return (
                  <div
                    key={plan.id}
                    className={`bg-white rounded-xl p-6 flex flex-col justify-between gap-6 border ${
                      isFeatured ? 'border-[#211D70] ring-1 ring-[#211D70]' : 'border-slate-200'
                    }`}
                  >
                    <div className="space-y-4">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <h2 className="font-display text-lg font-bold text-slate-900">{plan.name}</h2>
                          {isFeatured && (
                            <span className="text-xs font-semibold text-[#211D70]">Recommended</span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500">{plan.audience}</p>
                      </div>

                      <div className="flex items-baseline gap-1.5 pb-4 border-b border-slate-100">
                        <span className="font-display text-3xl font-bold text-slate-900 tabular-nums">
                          {formatPlanPrice(plan.id, pricingCurrency, pricingCatalog)}
                        </span>
                        <span className="text-xs text-slate-500">{plan.billingCadence}</span>
                      </div>

                      <ul className="space-y-2.5 text-xs text-slate-700">
                        {plan.highlights.map((item) => (
                          <li key={item} className="flex items-start gap-2">
                            <Check className="w-4 h-4 text-teal-600 shrink-0 mt-0.5" />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    {plan.id === 'starter' ? (
                      <button
                        type="button"
                        onClick={goToEmailSignup}
                        className="w-full py-2.5 px-4 text-xs font-bold text-[#211D70] bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                      >
                        Start Free Workspace
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => openEnquiryWithTier(plan.id)}
                        className={`w-full py-2.5 px-4 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                          isFeatured
                            ? 'text-[#1E1B4B] bg-[#F8C72E] hover:bg-[#211D70] hover:text-white'
                            : 'text-white bg-[#211D70] hover:bg-[#2F3A95]'
                        }`}
                      >
                        Request {plan.name} Plan
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Structured Comparison Matrix */}
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-base font-bold text-slate-900">
                  Plan Quotas &amp; Technical Limits
                </h2>
                <span className="text-xs text-slate-500">
                  Accepted Gateways: Razorpay (INR) · Stripe &amp; PayPal (International)
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs sm:text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                      <th className="py-3 px-6 font-semibold">Capability</th>
                      <th className="py-3 px-4 font-semibold text-right">Starter</th>
                      <th className="py-3 px-4 font-semibold text-right text-[#211D70]">Pro</th>
                      <th className="py-3 px-6 font-semibold text-right">Team / Clinic</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    <tr>
                      <td className="py-3 px-6 text-slate-700">Isolated Mailbox Addresses</td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900">
                        {PLAN_CATALOG.starter.maxMailboxes}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-[#211D70]">
                        {PLAN_CATALOG.pro.maxMailboxes}
                      </td>
                      <td className="py-3 px-6 text-right font-mono tabular-nums text-slate-900">
                        {PLAN_CATALOG.team.maxMailboxes}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-3 px-6 text-slate-700">Custom Domains (MX / DKIM / SPF)</td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-500">
                        {PLAN_CATALOG.starter.maxCustomDomains}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-[#211D70]">
                        {PLAN_CATALOG.pro.maxCustomDomains}
                      </td>
                      <td className="py-3 px-6 text-right font-mono tabular-nums text-slate-900">
                        {PLAN_CATALOG.team.maxCustomDomains}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-3 px-6 text-slate-700">Cloud Drive Storage Vault</td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900">
                        {PLAN_CATALOG.starter.driveLabel}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-[#211D70]">
                        {PLAN_CATALOG.pro.driveLabel}
                      </td>
                      <td className="py-3 px-6 text-right font-mono tabular-nums text-slate-900">
                        {PLAN_CATALOG.team.driveLabel}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-3 px-6 text-slate-700">Monthly Price ({pricingCurrency})</td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900">Free</td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-[#211D70]">
                        {formatPlanPrice('pro', pricingCurrency, pricingCatalog)}
                      </td>
                      <td className="py-3 px-6 text-right font-mono tabular-nums text-slate-900">
                        {formatPlanPrice('team', pricingCurrency, pricingCatalog)}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-3 px-6 text-slate-700">Gemini AI Copilot, Paid Deposits &amp; Clinic Portals</td>
                      <td className="py-3 px-4 text-right text-slate-500">Upgradeable</td>
                      <td className="py-3 px-4 text-right font-medium text-[#211D70]">Included</td>
                      <td className="py-3 px-6 text-right text-slate-700">Included + SLA</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </main>
      )}

      {/* Quiet Institutional Footer */}
      <footer className="bg-[#211D70] text-white py-5 px-6 border-t border-[#2F3A95]">
        <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-4 text-xs">
          <SunmedxLogo variant="dark" size="sm" />
          <div className="flex flex-wrap items-center gap-3 text-slate-300">
            <span>mail.sunmedx.sbs</span>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => switchLandingTab('features')}
              className="hover:text-white cursor-pointer"
            >
              Features
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => switchLandingTab('pricing')}
              className="hover:text-white cursor-pointer"
            >
              Pricing
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => openEnquiryWithTier('pro')}
              className="text-[#F8C72E] hover:underline cursor-pointer"
            >
              Domain Enquiry
            </button>
          </div>
        </div>
      </footer>

      {/* Separate Domain Enquiry Modal Window */}
      {enquiryOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 w-full max-w-md shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
            <div className="bg-[#211D70] text-white px-6 py-4 flex items-center justify-between gap-4 shrink-0">
              <div className="flex items-center gap-2">
                <Mail className="w-4 h-4 text-[#F8C72E]" />
                <h3 className="font-display text-base font-bold text-white">
                  Domain Onboarding Enquiry
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setEnquiryOpen(false)}
                aria-label="Close enquiry window"
                className="p-1 text-slate-300 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleEnquirySubmit} className="p-6 space-y-3.5 overflow-y-auto">
              {enquiryStatus && (
                <div
                  className={`p-3 text-xs flex items-start gap-2 border ${
                    enquiryStatus.tone === 'success'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-red-50 border-red-200 text-red-700'
                  }`}
                >
                  {enquiryStatus.tone === 'success' && (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  )}
                  <span>{enquiryStatus.text}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Full Name *</label>
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Your full name"
                  className="w-full px-3 py-2 text-xs border border-slate-200 focus:outline-none focus:border-[#211D70]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Email *</label>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@domain.com"
                    className="w-full px-3 py-2 text-xs border border-slate-200 focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Phone</label>
                  <input
                    type="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="Optional"
                    className="w-full px-3 py-2 text-xs border border-slate-200 focus:outline-none focus:border-[#211D70]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Desired Address Prefix *
                  </label>
                  <input
                    type="text"
                    required
                    value={requestedPrefix}
                    onChange={(e) => setRequestedPrefix(e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ''))}
                    placeholder="clinic"
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Domain *</label>
                  <input
                    type="text"
                    required
                    value={domain}
                    onChange={(e) => setDomain(e.target.value.trim().toLowerCase())}
                    placeholder="mail.sunmedx.sbs or clinic.com"
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 focus:outline-none focus:border-[#211D70]"
                  />
                </div>
              </div>

              <div className="px-3 py-2 bg-slate-50 border border-slate-200 text-[11px] text-slate-600 flex items-center justify-between gap-2">
                <span>Requested Mailbox:</span>
                <span className="font-mono font-semibold text-[#211D70]">
                  {(requestedPrefix || 'clinic')}@{(domain || 'mail.sunmedx.sbs')}
                </span>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Subscription Plan
                </label>
                <select
                  value={requestedTier}
                  onChange={(e) => setRequestedTier(e.target.value as PlanTier)}
                  className="w-full px-3 py-2 text-xs border border-slate-200 bg-white focus:outline-none focus:border-[#211D70]"
                >
                  {Object.values(PLAN_CATALOG).map((plan) => (
                    <option key={plan.id} value={plan.id}>
                      {plan.name} — {plan.priceDisplay}
                      {plan.priceMonthlyInr > 0 ? '/mo' : ''} ({plan.maxMailboxes} mailbox
                      {plan.maxMailboxes > 1 ? 'es' : ''}, {plan.maxCustomDomains} custom domain
                      {plan.maxCustomDomains === 1 ? '' : 's'})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <select
                  value={experienceLevel}
                  onChange={(e) => setExperienceLevel(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-200 bg-white focus:outline-none focus:border-[#211D70]"
                >
                  <option value="">Mailbox Scale</option>
                  <option value="1-5 Addresses">1 - 5 Addresses</option>
                  <option value="6-20 Addresses">6 - 20 Addresses</option>
                  <option value="20+ Organization">20+ Organization</option>
                </select>
                <select
                  value={qualification}
                  onChange={(e) => setQualification(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-200 bg-white focus:outline-none focus:border-[#211D70]"
                >
                  <option value="">Preferred Relay</option>
                  <option value="Brevo + Cloudflare">Brevo + Cloudflare</option>
                  <option value="Cloudflare Email Sending">Cloudflare Email Sending</option>
                  <option value="Resend + Cloudflare">Resend + Cloudflare</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Notes for Admin Review
                </label>
                <textarea
                  rows={2}
                  maxLength={500}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Share clinic/team details or custom DNS requirements..."
                  className="w-full px-3 py-2 text-xs border border-slate-200 focus:outline-none focus:border-[#211D70]"
                />
              </div>

              <p className="text-[11px] text-slate-500">
                Submissions are held for manual review by a Sunmedx Administrator before domain provisioning or billing activation.
              </p>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEnquiryOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingEnquiry}
                  className="px-5 py-2 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-[#211D70] hover:text-white disabled:opacity-60 transition-colors cursor-pointer"
                >
                  {submittingEnquiry ? 'Submitting...' : 'Submit Enquiry'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      <OfflineIndicator />
    </div>
  );
};
