import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Calendar, CheckCircle2, Clock, Globe } from 'lucide-react';
import { fetchPublicBookingContext, submitPublicBooking } from '../lib/workspaceService';
import { formatMinutes, LIMITS, REGEX, todayDateStr } from '../lib/validators';
import { SunmedxLogo } from './SunmedxLogo';
import type { BookingProfile, BusySlot } from '../types/workspace';

interface PublicBookingViewProps {
  slug: string;
  onBackToWorkspace?: () => void;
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
  const [submitting, setSubmitting] = useState(false);
  const [confirmedId, setConfirmedId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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
      setConfirmedId(bookingId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to confirm booking.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      <header className="bg-white border-b border-slate-200 px-6 h-14 flex items-center justify-between">
        <SunmedxLogo variant="light" size="sm" />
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
        {loading ? (
          <div className="max-w-3xl w-full bg-white border border-slate-200 rounded-xl p-8 h-80 animate-pulse" />
        ) : !profile || !profile.isActive ? (
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 text-center space-y-2">
            <h1 className="font-display text-lg font-semibold text-slate-900">Booking Link Unavailable</h1>
            <p className="text-sm text-slate-500">
              This public booking link does not exist or is currently paused by the host.
            </p>
          </div>
        ) : confirmedId ? (
          <div className="max-w-lg w-full bg-white border border-slate-200 rounded-xl p-8 space-y-4">
            <div className="flex items-center gap-3 text-[#211D70]">
              <CheckCircle2 className="w-6 h-6 shrink-0" />
              <h1 className="font-display text-xl font-semibold text-slate-900">Appointment Confirmed</h1>
            </div>
            <p className="text-sm text-slate-600">
              Your session with <span className="font-medium text-slate-900">{profile.displayName}</span> has been scheduled.
            </p>
            <div className="border-t border-b border-slate-200 py-4 space-y-2 text-xs text-slate-600">
              <div className="flex justify-between">
                <span>Topic</span>
                <span className="font-medium text-slate-900">{profile.title}</span>
              </div>
              <div className="flex justify-between">
                <span>Date & Time</span>
                <span className="font-mono tabular-nums font-medium text-slate-900">
                  {selectedDate} · {selectedSlot !== null ? formatMinutes(selectedSlot) : ''}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Duration</span>
                <span className="font-mono tabular-nums text-slate-900">{profile.durationMinutes} min</span>
              </div>
              <div className="flex justify-between">
                <span>Reference</span>
                <span className="font-mono text-slate-900">{confirmedId}</span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setConfirmedId(null);
                setSelectedSlot(null);
                setGuestName('');
                setGuestEmail('');
                setNotes('');
              }}
              className="px-4 py-2 text-xs font-medium text-[#211D70] bg-teal-50 hover:bg-teal-100 rounded-lg cursor-pointer"
            >
              Book Another Slot
            </button>
          </div>
        ) : (
          <div className="max-w-4xl w-full bg-white border border-slate-200 rounded-xl grid grid-cols-1 md:grid-cols-12 overflow-hidden">
            <div className="md:col-span-5 p-6 border-b md:border-b-0 md:border-r border-slate-200 space-y-4 bg-slate-50/60">
              <div className="space-y-1">
                <p className="text-xs font-medium text-[#211D70]">{profile.displayName}</p>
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
                  {availableDates.map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => {
                        setSelectedDate(d);
                        setSelectedSlot(null);
                      }}
                      className={`px-3 py-1.5 text-xs font-mono tabular-nums rounded-lg border transition-colors cursor-pointer ${
                        selectedDate === d
                          ? 'bg-[#211D70] text-white border-[#211D70]'
                          : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {d}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <h2 className="text-xs font-semibold text-slate-700 mb-2">2. Available Times</h2>
                {openSlots.length === 0 ? (
                  <p className="text-xs text-slate-500">All slots are booked on {selectedDate}. Try another day.</p>
                ) : (
                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 max-h-40 overflow-y-auto">
                    {openSlots.map((slot) => (
                      <button
                        key={slot}
                        type="button"
                        onClick={() => setSelectedSlot(slot)}
                        className={`px-2.5 py-2 text-xs font-mono tabular-nums rounded-lg border transition-colors cursor-pointer ${
                          selectedSlot === slot
                            ? 'bg-[#211D70] text-white border-[#211D70]'
                            : 'bg-white text-slate-700 border-slate-200 hover:border-teal-400'
                        }`}
                      >
                        {formatMinutes(slot)}
                      </button>
                    ))}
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
                <button
                  type="submit"
                  disabled={submitting || selectedSlot === null}
                  className="w-full py-2.5 text-sm font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
                >
                  {submitting ? 'Confirming...' : 'Confirm Booking'}
                </button>
              </form>
            </div>
          </div>
        )}
      </main>
    </div>
  );
};
