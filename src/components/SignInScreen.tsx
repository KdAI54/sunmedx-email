import React, { useState } from 'react';
import { GoogleAuthProvider, signInWithPopup } from 'firebase/auth';
import { Calendar, FolderKanban, Mail, ShieldCheck } from 'lucide-react';
import { auth } from '../lib/firebase';

export const SignInScreen: React.FC = () => {
  const [signingIn, setSigningIn] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleGoogleSignIn = async () => {
    setSigningIn(true);
    setErrorMsg(null);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await signInWithPopup(auth, provider);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to complete Google sign-in. Please try again.'
      );
      setSigningIn(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-between">
      <header className="w-full border-b border-slate-200 bg-white">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
            <svg width="26" height="26" viewBox="0 0 28 28" fill="none" aria-hidden="true">
              <rect width="28" height="28" rx="7" fill="#0D9488" />
              <path
                d="M7 9.5L14 14.5L21 9.5M7.5 8.5H20.5C21.3284 8.5 22 9.17157 22 10V18C22 18.8284 21.3284 19.5 20.5 19.5H7.5C6.67157 19.5 6 18.8284 6 18V10C6 9.17157 6.67157 8.5 7.5 8.5Z"
                stroke="#FFFFFF"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span className="font-display font-bold text-lg tracking-tight text-slate-900">
              Sunmedx Email
            </span>
          </div>

          <div className="flex items-center gap-6 text-sm text-slate-600">
            <span className="hidden sm:inline whitespace-nowrap">Self-Hosted Workspace</span>
            <button
              type="button"
              onClick={handleGoogleSignIn}
              disabled={signingIn}
              className="px-4 py-2 text-sm font-medium text-white bg-teal-600 hover:bg-teal-700 disabled:opacity-60 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {signingIn ? 'Signing in...' : 'Sign in with Google'}
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-6 py-14">
        <div className="max-w-5xl w-full grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
          <div className="lg:col-span-7 space-y-6">
            <p className="text-xs font-medium text-teal-700 tracking-wide">
              Custom-Domain Email · Calendar · Cloud Drive
            </p>
            <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 leading-tight [text-wrap:balance]">
              Essential custom-domain email and scheduling, built for your own Cloudflare stack.
            </h1>
            <p className="text-base text-slate-600 leading-relaxed max-w-xl">
              Sunmedx Email gives your team a clean inbox powered by Resend or Brevo and Cloudflare
              Email Routing, paired with a weekly calendar, public booking links, lightweight cloud
              drive, and an admin control center.
            </p>

            {errorMsg && (
              <div className="p-3.5 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
                {errorMsg}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-4 pt-2">
              <button
                type="button"
                onClick={handleGoogleSignIn}
                disabled={signingIn}
                className="inline-flex items-center gap-2.5 px-5 py-2.5 text-sm font-semibold text-white bg-teal-600 hover:bg-teal-700 disabled:opacity-60 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
              >
                <span>{signingIn ? 'Connecting to Workspace...' : 'Continue with Google'}</span>
              </button>
              <span className="text-xs text-slate-500">
                Firebase Firestore persistence · GitHub to Cloudflare Pages ready
              </span>
            </div>
          </div>

          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
            <div className="p-4 flex items-start gap-3.5">
              <Mail className="w-5 h-5 text-teal-600 shrink-0 mt-0.5" />
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Custom-Domain Inbox & Compose</h2>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                  Send via Resend or Brevo and receive inbound messages through Cloudflare Email Routing.
                </p>
              </div>
            </div>
            <div className="p-4 flex items-start gap-3.5">
              <Calendar className="w-5 h-5 text-teal-600 shrink-0 mt-0.5" />
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Calendar & Public Booking Links</h2>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                  Manage appointments and publish a clean booking page with live slot availability.
                </p>
              </div>
            </div>
            <div className="p-4 flex items-start gap-3.5">
              <FolderKanban className="w-5 h-5 text-teal-600 shrink-0 mt-0.5" />
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Lightweight Cloud Drive</h2>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                  Store documents, generate public share links, and attach files directly to outgoing mail.
                </p>
              </div>
            </div>
            <div className="p-4 flex items-start gap-3.5">
              <ShieldCheck className="w-5 h-5 text-teal-600 shrink-0 mt-0.5" />
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Admin Control Dashboard</h2>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                  Switch Resend or Brevo providers, copy DNS records, inspect delivery logs, and manage admins.
                </p>
              </div>
            </div>
          </div>
        </div>
      </main>

      <footer className="border-t border-slate-200 bg-white py-4 px-6">
        <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-4 text-xs text-slate-500">
          <span>Sunmedx Email Workspace</span>
          <span>Firebase Auth & Firestore · Cloudflare Pages & Email Routing</span>
        </div>
      </footer>
    </div>
  );
};
