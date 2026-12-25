import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Calendar, CheckCircle2, Clock, CreditCard, Globe, ShieldCheck } from 'lucide-react';
import {
  confirmBookingDepositPayment,
  createBookingDepositCheckout,
  fetchPublicBookingContext,
  sendPublicBookingConfirmationViaApi,
  submitPublicBooking,
} from '../lib/workspaceService';
import { formatMinutes, isValidOptionalHexColor, isValidOptionalHttpsUrl, LIMITS, REGEX, todayDateStr } from '../lib/validators';
import { SunmedxLogo } from './SunmedxLogo';
import type { BillingCurrency, BookingProfile, BusySlot, PaymentGatewayId } from '../types/workspace';

interface PublicBookingViewProps {
  slug: string;
  onBackToWorkspace?: () => void;
}

interface PendingBookingDraft {
  slug: string;
  guestName: string;
  guestEmail: string;
  notes: string;
  dateStr: string;
  startMinutes: number;
  guestTimezone: string;
  amount: number;
  currency: BillingCurrency;
}

function nextWorkingDates(workingDays: number[], count = 10): string[] {
  const results: string[] = [];
  const start = new Date();
  for (let i = 0; i < 30 && results.length < count; i++) {
    const dt = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    if (workingDays.includes(dt.getDay())) {
      const y = dt.getFullYear();
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const d = String(dt.getDate()).padStart(2, '0');
      results.push(`${y}-${m}-${d}`);
    }
  }
  return results;
}

export const PublicBookingView: React.FC<PublicBookingViewProps> = ({
  slug,
  onBackToWorkspace,
}) => {
  const [profile, setProfile] = useState<BookingProfile | null>(null);
  const [busySlots, setBusySlots] = useState<BusySlot[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedDate, setSelectedDate] = useState(todayDateStr());
  const [selectedSlot, setSelectedSlot] = useState<number | null>(null);
  const [guestName, setGuestName] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [notes, setNotes] = useState('');
  const [selectedGateway, setSelectedGateway] = useState<PaymentGatewayId>('razorpay');
  const [submitting, setSubmitting] = useState(false);
  const [verifyingReturn, setVerifyingReturn] = useState(false);
  const [confirmedId, setConfirmedId] = useState<string | null>(null);
  const [confirmedPaymentRef, setConfirmedPaymentRef] = useState<string | null>(null);
  const [confirmedDate, setConfirmedDate] = useState<string | null>(null);
  const [confirmedSlot, setConfirmedSlot] = useState<number | null>(null);
  const [confirmationEmailNote, setConfirmationEmailNote] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const returnProcessedRef = useRef(false);

  const dispatchConfirmationEmail = async (params: {
    bp: BookingProfile;
    bookingId: string;
    guestName: string;
    guestEmail: string;
    notes: string;
    dateStr: string;
    startMinutes: number;
    guestTimezone: string;
    paymentStatus?: 'not_required' | 'paid' | 'pending';
    paymentAmount?: number;
    paymentCurrency?: BillingCurrency;
    paymentReference?: string;
  }) => {
    if (params.bp.autoConfirmEmail === false) {
      setConfirmationEmailNote(null);
      return;
    }
    try {
      const res = await sendPublicBookingConfirmationViaApi({
        slug: params.bp.slug,
        bookingId: params.bookingId,
        guestName: params.guestName,
        guestEmail: params.guestEmail,
        dateStr: params.dateStr,
        startMinutes: params.startMinutes,
        durationMinutes: params.bp.durationMinutes,
        guestTimezone: params.guestTimezone,
        title: params.bp.title,
        hostName: params.bp.portalBrandName?.trim() || params.bp.displayName,
        notes: params.notes,
        paymentStatus: params.paymentStatus,
        paymentAmount: params.paymentAmount,
        paymentCurrency: params.paymentCurrency,
        paymentReference: params.paymentReference,
      });
      if (res.ok) {
        setConfirmationEmailNote(
          res.mode === 'live'
            ? `Confirmation email sent to ${params.guestEmail}.`
            : `Confirmation email prepared for ${params.guestEmail} (relay sandbox mode).`
        );
      } else {
        setConfirmationEmailNote('Booking confirmed; email confirmation could not be delivered right now.');
      }
    } catch {
      setConfirmationEmailNote('Booking confirmed; email confirmation could not be delivered right now.');
    }
  };

  const guestTimezone = useMemo(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    []
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchPublicBookingContext(slug)
      .then((res) => {
        if (!active) return;
        setProfile(res.profile);
        setBusySlots(res.busySlots);
        if (res.profile) {
          const dates = nextWorkingDates(res.profile.workingDays, 1);
          if (dates[0]) setSelectedDate(dates[0]);
          if (res.profile.depositCurrency === 'USD') {
            setSelectedGateway('stripe');
          }
        }
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load booking page.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [slug]);

  useEffect(() => {
    if (!profile || returnProcessedRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const depositGateway = params.get('deposit_gateway') || '';
    const stripeSessionId = params.get('stripe_session_id') || '';
    const paypalToken = params.get('token') || '';
    const rzpPaymentId = params.get('razorpay_payment_id') || '';
    const rzpLinkId = params.get('razorpay_payment_link_id') || '';
    const rzpLinkRefId = params.get('razorpay_payment_link_reference_id') || '';
    const rzpLinkStatus = params.get('razorpay_payment_link_status') || '';
    const rzpSig = params.get('razorpay_signature') || '';

    const gateway: PaymentGatewayId | null =
      depositGateway === 'stripe' || stripeSessionId
        ? 'stripe'
        : depositGateway === 'paypal' || paypalToken
        ? 'paypal'
        : (depositGateway === 'razorpay' && rzpPaymentId) || (rzpPaymentId && rzpSig)
        ? 'razorpay'
        : null;

    if (!gateway) return;
    returnProcessedRef.current = true;

    let draft: PendingBookingDraft | null = null;
    try {
      const raw = window.sessionStorage.getItem(`sunmedx_pending_booking_${profile.slug}`);
      if (raw) {
        draft = JSON.parse(raw) as PendingBookingDraft;
      }
    } catch {
      // Ignore storage read errors
    }

    setVerifyingReturn(true);
    setErrorMsg(null);
    confirmBookingDepositPayment({
      slug: profile.slug,
      gateway,
      stripe_session_id: stripeSessionId || undefined,
      paypal_order_id: paypalToken || undefined,
      razorpay_payment_id: rzpPaymentId || undefined,
      razorpay_payment_link_id: rzpLinkId || undefined,
      razorpay_payment_link_reference_id: rzpLinkRefId || undefined,
      razorpay_payment_link_status: rzpLinkStatus || undefined,
      razorpay_signature: rzpSig || undefined,
    })
      .then(async (res) => {
        if (!res.ok || !res.verified || !res.paymentReference) {
          throw new Error(res.error || 'Deposit verification failed.');
        }
        if (!draft) {
          throw new Error(
            `Payment verified (${res.paymentReference}), but your browser session expired. Please re-select your slot or contact the clinic.`
          );
        }
        const bookingId = await submitPublicBooking({
          profile,
          guestName: draft.guestName,
          guestEmail: draft.guestEmail,
          notes: draft.notes,
          dateStr: draft.dateStr,
          startMinutes: draft.startMinutes,
          guestTimezone: draft.guestTimezone || guestTimezone,
          paymentStatus: 'paid',
          paymentGateway: res.paymentGateway || gateway,
          paymentAmount: res.paymentAmount ?? draft.amount ?? profile.depositAmount ?? 0,
          paymentCurrency: res.paymentCurrency ?? draft.currency ?? profile.depositCurrency ?? 'INR',
          paymentReference: res.paymentReference,
        });
        try {
          window.sessionStorage.removeItem(`sunmedx_pending_booking_${profile.slug}`);
        } catch {
          // Ignore
        }
        setBusySlots((prev) => [
          ...prev,
          {
            id: bookingId,
            ownerUid: profile.ownerUid,
            slug: profile.slug,
            dateStr: draft.dateStr,
            startMinutes: draft.startMinutes,
            durationMinutes: profile.durationMinutes,
            status: 'confirmed',
          },
        ]);
        setConfirmedDate(draft.dateStr);
        setConfirmedSlot(draft.startMinutes);
        setConfirmedPaymentRef(res.paymentReference);
        setConfirmedId(bookingId);
        void dispatchConfirmationEmail({
          bp: profile,
          bookingId,
          guestName: draft.guestName,
          guestEmail: draft.guestEmail,
          notes: draft.notes,
          dateStr: draft.dateStr,
          startMinutes: draft.startMinutes,
          guestTimezone: draft.guestTimezone || guestTimezone,
          paymentStatus: 'paid',
          paymentAmount: res.paymentAmount ?? draft.amount ?? profile.depositAmount ?? 0,
          paymentCurrency: res.paymentCurrency ?? draft.currency ?? profile.depositCurrency ?? 'INR',
          paymentReference: res.paymentReference,
        });
      })
      .catch((err) => {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to verify deposit payment.');
      })
      .finally(() => {
        window.history.replaceState({}, '', `/book/${profile.slug}`);
        setVerifyingReturn(false);
      });
  }, [profile, guestTimezone]);

  const availableDates = useMemo(() => {
    if (!profile) return [];
    return nextWorkingDates(profile.workingDays, 10);
  }, [profile]);

  const openSlots = useMemo(() => {
    if (!profile) return [];
    const slots: number[] = [];
    const startMins = profile.startHour * 60;
    const endMins = profile.endHour * 60;
    for (let m = startMins; m + profile.durationMinutes <= endMins; m += profile.durationMinutes) {
      const taken = busySlots.some(
        (b) => b.status === 'confirmed' && b.dateStr === selectedDate && b.startMinutes === m
      );
      if (!taken) slots.push(m);
    }
    return slots;
  }, [profile, busySlots, selectedDate]);

  const depositRequired = Boolean(profile?.depositEnabled && (profile.depositAmount || 0) > 0);
  const depositAmount = Number(profile?.depositAmount || 0);
  const depositCurrency: BillingCurrency = profile?.depositCurrency === 'USD' ? 'USD' : 'INR';
  const currencySymbol = depositCurrency === 'USD' ? '$' : '₹';

  const accentColor =
    profile?.portalAccentColor && isValidOptionalHexColor(profile.portalAccentColor)
      ? profile.portalAccentColor
      : '#211D70';
  const hasCustomLogo = Boolean(profile?.portalLogoUrl && isValidOptionalHttpsUrl(profile.portalLogoUrl));
  const portalName = profile?.portalBrandName?.trim() || '';

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile || selectedSlot === null) return;
    if (!guestName.trim() || !REGEX.EMAIL.test(guestEmail.trim())) {
      setErrorMsg('Please enter your full name and a valid email address.');
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      if (depositRequired) {
        const checkout = await createBookingDepositCheckout({
          slug: profile.slug,
          gateway: selectedGateway,
          guestName: guestName.trim(),
          guestEmail: guestEmail.trim(),
          dateStr: selectedDate,
          startMinutes: selectedSlot,
        });
        if (!checkout.ok) {
          throw new Error(checkout.error || 'Unable to start deposit checkout.');
        }

        const redirectUrl = checkout.checkoutUrl || checkout.shortUrl;
        if (checkout.mode === 'live' && redirectUrl) {
          const pendingDraft: PendingBookingDraft = {
            slug: profile.slug,
            guestName: guestName.trim(),
            guestEmail: guestEmail.trim(),
            notes: notes.trim(),
            dateStr: selectedDate,
            startMinutes: selectedSlot,
            guestTimezone,
            amount: checkout.amount ?? depositAmount,
            currency: checkout.currency ?? depositCurrency,
          };
          try {
            window.sessionStorage.setItem(
              `sunmedx_pending_booking_${profile.slug}`,
              JSON.stringify(pendingDraft)
            );
          } catch {
            // Ignore storage errors
          }
          window.location.href = redirectUrl;
          return;
        }

        const sandboxRef = checkout.paymentReference || `bk_sbx_${Date.now().toString(36)}`;
        const bookingId = await submitPublicBooking({
          profile,
          guestName: guestName.trim(),
          guestEmail: guestEmail.trim(),
          notes: notes.trim(),
          dateStr: selectedDate,
          startMinutes: selectedSlot,
          guestTimezone,
          paymentStatus: 'paid',
          paymentGateway: 'sandbox',
          paymentAmount: checkout.amount ?? depositAmount,
          paymentCurrency: checkout.currency ?? depositCurrency,
          paymentReference: sandboxRef,
        });
        setBusySlots((prev) => [
          ...prev,
          {
            id: bookingId,
            ownerUid: profile.ownerUid,
            slug: profile.slug,
            dateStr: selectedDate,
            startMinutes: selectedSlot,
            durationMinutes: profile.durationMinutes,
            status: 'confirmed',
          },
        ]);
        setConfirmedDate(selectedDate);
        setConfirmedSlot(selectedSlot);
        setConfirmedPaymentRef(sandboxRef);
        setConfirmedId(bookingId);
        void dispatchConfirmationEmail({
          bp: profile,
          bookingId,
          guestName: guestName.trim(),
          guestEmail: guestEmail.trim(),
          notes: notes.trim(),
          dateStr: selectedDate,
          startMinutes: selectedSlot,
          guestTimezone,
          paymentStatus: 'paid',
          paymentAmount: checkout.amount ?? depositAmount,
          paymentCurrency: checkout.currency ?? depositCurrency,
          paymentReference: sandboxRef,
        });
        return;
      }

      const bookingId = await submitPublicBooking({
        profile,
        guestName: guestName.trim(),
        guestEmail: guestEmail.trim(),
        notes: notes.trim(),
        dateStr: selectedDate,
        startMinutes: selectedSlot,
        guestTimezone,
      });
      setBusySlots((prev) => [
        ...prev,
        {
          id: bookingId,
          ownerUid: profile.ownerUid,
          slug: profile.slug,
          dateStr: selectedDate,
          startMinutes: selectedSlot,
          durationMinutes: profile.durationMinutes,
          status: 'confirmed',
        },
      ]);
      setConfirmedDate(selectedDate);
      setConfirmedSlot(selectedSlot);
      setConfirmedId(bookingId);
      void dispatchConfirmationEmail({
        bp: profile,
        bookingId,
        guestName: guestName.trim(),
        guestEmail: guestEmail.trim(),
        notes: notes.trim(),
        dateStr: selectedDate,
        startMinutes: selectedSlot,
        guestTimezone,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to confirm booking.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      <header className="bg-white border-b border-slate-200 px-6 h-14 flex items-center justify-between">
        <div className="flex items-center gap-3 min-w-0">
          {hasCustomLogo && (
            <img
              src={profile?.portalLogoUrl}
              alt={portalName || profile?.displayName || 'Clinic Logo'}
              className="h-7 w-auto object-contain rounded"
            />
          )}
          {portalName ? (
            <span className="font-display text-sm font-bold text-slate-900 truncate">
              {portalName}
            </span>
          ) : (
            !profile?.hidePlatformBranding && <SunmedxLogo variant="light" size="sm" />
          )}
          {portalName && !profile?.hidePlatformBranding && (
            <span className="hidden sm:inline text-[11px] text-slate-400">
              Powered by Sunmedx
            </span>
          )}
        </div>
        {onBackToWorkspace && (
          <button
            type="button"
            onClick={onBackToWorkspace}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Workspace</span>
          </button>
        )}
      </header>

      <main className="flex-1 flex items-center justify-center p-6">
        {loading || verifyingReturn ? (
          <div className="max-w-3xl w-full bg-white border border-slate-200 rounded-xl p-8 h-80 flex items-center justify-center">
            <span className="text-sm text-slate-500">
              {verifyingReturn ? 'Verifying deposit payment & confirming slot...' : 'Loading booking schedule...'}
            </span>
          </div>
        ) : !profile || !profile.isActive ? (
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 text-center space-y-2">
            <h1 className="font-display text-lg font-semibold text-slate-900">Booking Link Unavailable</h1>
            <p className="text-sm text-slate-500">
              This public booking link does not exist or is currently paused by the host.
            </p>
          </div>
        ) : confirmedId ? (
          <div className="max-w-lg w-full bg-white border border-slate-200 rounded-xl p-8 space-y-4">
            <div className="flex items-center gap-3" style={{ color: accentColor }}>
              <CheckCircle2 className="w-6 h-6 shrink-0" />
              <h1 className="font-display text-xl font-semibold text-slate-900">Appointment Confirmed</h1>
            </div>
            <p className="text-sm text-slate-600">
              Your session with{' '}
              <span className="font-medium text-slate-900">{portalName || profile.displayName}</span>{' '}
              has been scheduled.
            </p>
            <div className="border-t border-b border-slate-200 py-4 space-y-2 text-xs text-slate-600">
              <div className="flex justify-between">
                <span>Topic</span>
                <span className="font-medium text-slate-900">{profile.title}</span>
              </div>
              <div className="flex justify-between">
                <span>Date & Time</span>
                <span className="font-mono tabular-nums font-medium text-slate-900">
                  {confirmedDate || selectedDate} ·{' '}
                  {confirmedSlot !== null
                    ? formatMinutes(confirmedSlot)
                    : selectedSlot !== null
                    ? formatMinutes(selectedSlot)
                    : ''}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Duration</span>
                <span className="font-mono tabular-nums text-slate-900">{profile.durationMinutes} min</span>
              </div>
              {confirmedPaymentRef && (
                <div className="flex justify-between">
                  <span>Deposit Receipt</span>
                  <span className="font-mono tabular-nums text-emerald-700 font-medium">
                    Paid {currencySymbol}
                    {depositAmount} ({confirmedPaymentRef})
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span>Reference</span>
                <span className="font-mono text-slate-900">{confirmedId}</span>
              </div>
            </div>
            {confirmationEmailNote && (
              <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
                {confirmationEmailNote}
              </p>
            )}
            <button
              type="button"
              onClick={() => {
                setConfirmedId(null);
                setConfirmedPaymentRef(null);
                setConfirmedDate(null);
                setConfirmedSlot(null);
                setConfirmationEmailNote(null);
                setSelectedSlot(null);
                setGuestName('');
                setGuestEmail('');
                setNotes('');
              }}
              className="px-4 py-2 text-xs font-medium text-white rounded-lg cursor-pointer"
              style={{ backgroundColor: accentColor }}
            >
              Book Another Slot
            </button>
          </div>
        ) : (
          <div className="max-w-4xl w-full bg-white border border-slate-200 rounded-xl grid grid-cols-1 md:grid-cols-12 overflow-hidden">
            <div className="md:col-span-5 p-6 border-b md:border-b-0 md:border-r border-slate-200 space-y-4 bg-slate-50/60">
              <div className="space-y-1">
                <p className="text-xs font-semibold" style={{ color: accentColor }}>
                  {portalName || profile.displayName}
                </p>
                <h1 className="font-display text-xl font-bold text-slate-900 [text-wrap:balance]">
                  {profile.title}
                </h1>
              </div>
              <p className="text-sm text-slate-600 leading-relaxed">{profile.description}</p>
              <div className="pt-3 border-t border-slate-200 space-y-2 text-xs text-slate-600">
                <div className="flex items-center gap-2">
                  <Clock className="w-4 h-4 text-slate-400" />
                  <span className="tabular-nums">{profile.durationMinutes} minutes</span>
                </div>
                <div className="flex items-center gap-2">
                  <Globe className="w-4 h-4 text-slate-400" />
                  <span>{guestTimezone}</span>
                </div>
                <div className="flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-slate-400" />
                  <span>Host timezone: {profile.timezone}</span>
                </div>
                {depositRequired && (
                  <div className="flex items-center gap-2 font-medium text-slate-800 pt-1">
                    <CreditCard className="w-4 h-4 text-slate-500" />
                    <span className="tabular-nums">
                      Booking deposit: {currencySymbol}
                      {depositAmount} ({depositCurrency})
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="md:col-span-7 p-6 space-y-5">
              {errorMsg && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                  {errorMsg}
                </div>
              )}

              <div>
                <h2 className="text-xs font-semibold text-slate-700 mb-2">1. Select a Date</h2>
                <div className="flex flex-wrap gap-2">
                  {availableDates.map((d) => {
                    const isSelected = selectedDate === d;
                    return (
                      <button
                        key={d}
                        type="button"
                        onClick={() => {
                          setSelectedDate(d);
                          setSelectedSlot(null);
                        }}
                        style={
                          isSelected
                            ? { backgroundColor: accentColor, borderColor: accentColor, color: '#ffffff' }
                            : undefined
                        }
                        className={`px-3 py-1.5 text-xs font-mono tabular-nums rounded-lg border transition-colors cursor-pointer ${
                          isSelected
                            ? ''
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        {d}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <h2 className="text-xs font-semibold text-slate-700 mb-2">2. Available Times</h2>
                {openSlots.length === 0 ? (
                  <p className="text-xs text-slate-500">All slots are booked on {selectedDate}. Try another day.</p>
                ) : (
                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 max-h-40 overflow-y-auto">
                    {openSlots.map((slot) => {
                      const isSelected = selectedSlot === slot;
                      return (
                        <button
                          key={slot}
                          type="button"
                          onClick={() => setSelectedSlot(slot)}
                          style={
                            isSelected
                              ? { backgroundColor: accentColor, borderColor: accentColor, color: '#ffffff' }
                              : undefined
                          }
                          className={`px-2.5 py-2 text-xs font-mono tabular-nums rounded-lg border transition-colors cursor-pointer ${
                            isSelected
                              ? ''
                              : 'bg-white text-slate-700 border-slate-200 hover:border-slate-400'
                          }`}
                        >
                          {formatMinutes(slot)}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <form onSubmit={handleConfirm} className="space-y-3 pt-2 border-t border-slate-200">
                <h2 className="text-xs font-semibold text-slate-700">3. Your Details</h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    type="text"
                    required
                    maxLength={LIMITS.NAME_MAX}
                    value={guestName}
                    onChange={(e) => setGuestName(e.target.value)}
                    placeholder="Full name"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                  <input
                    type="email"
                    required
                    maxLength={LIMITS.EMAIL_MAX}
                    value={guestEmail}
                    onChange={(e) => setGuestEmail(e.target.value)}
                    placeholder="you@example.com"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <textarea
                  rows={2}
                  maxLength={LIMITS.BOOKING_NOTES_MAX}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Optional topic or intake notes..."
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />

                {depositRequired && (
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-slate-700 inline-flex items-center gap-1.5">
                        <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                        <span>Deposit Required</span>
                      </span>
                      <span className="font-mono tabular-nums font-bold text-slate-900">
                        {currencySymbol}
                        {depositAmount} {depositCurrency}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      {(
                        [
                          { id: 'razorpay', label: 'Razorpay (INR)' },
                          { id: 'stripe', label: 'Stripe (Card)' },
                          { id: 'paypal', label: 'PayPal' },
                        ] as Array<{ id: PaymentGatewayId; label: string }>
                      ).map((gw) => (
                        <button
                          key={gw.id}
                          type="button"
                          onClick={() => setSelectedGateway(gw.id)}
                          className={`px-2 py-1.5 text-[11px] font-medium rounded border transition-colors cursor-pointer ${
                            selectedGateway === gw.id
                              ? 'bg-slate-900 text-white border-slate-900'
                              : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                          }`}
                        >
                          {gw.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting || selectedSlot === null}
                  className="w-full py-2.5 text-sm font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-50 rounded-lg transition-colors cursor-pointer tabular-nums"
                >
                  {submitting
                    ? depositRequired
                      ? 'Preparing Deposit Checkout...'
                      : 'Confirming...'
                    : depositRequired
                    ? `Pay ${currencySymbol}${depositAmount} Deposit & Book Slot`
                    : 'Confirm Booking'}
                </button>
              </form>
            </div>
          </div>
        )}
      </main>
    </div>
  );
};
