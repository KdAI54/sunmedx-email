import React, { useEffect, useMemo, useState } from 'react';
import {
  Calendar as CalendarIcon,
  Check,
  Clock,
  Copy,
  ExternalLink,
  Link2,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import {
  deleteCalendarEvent,
  saveBookingProfile,
  saveCalendarEvent,
  syncPublicShareBranding,
} from '../lib/workspaceService';
import {
  formatMinutes,
  isValidOptionalHexColor,
  isValidOptionalHttpsUrl,
  LIMITS,
  slugify,
  todayDateStr,
} from '../lib/validators';
import type {
  BillingCurrency,
  BookingProfile,
  BookingRequest,
  CalendarEvent,
  PlanTier,
  UserProfile,
} from '../types/workspace';

interface CalendarViewProps {
  profile: UserProfile;
  events: CalendarEvent[];
  bookingProfile: BookingProfile | null;
  bookings: BookingRequest[];
  searchQuery: string;
  loading: boolean;
  isAdmin?: boolean;
  planTier?: PlanTier;
  onOpenPublicBooking: (slug: string) => void;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function addDays(dateStr: string, offset: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + offset);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

export const CalendarView: React.FC<CalendarViewProps> = ({
  profile,
  events,
  bookingProfile,
  bookings,
  searchQuery,
  loading,
  isAdmin = false,
  planTier = 'starter',
  onOpenPublicBooking,
  onNotify,
}) => {
  const hasProFeatures = isAdmin || planTier === 'pro' || planTier === 'team';
  const [anchorDate, setAnchorDate] = useState(todayDateStr());
  const [showEventModal, setShowEventModal] = useState(false);
  const [editingEvent, setEditingEvent] = useState<CalendarEvent | null>(null);
  const [showBookingModal, setShowBookingModal] = useState(false);

  // Event form state
  const [evtTitle, setEvtTitle] = useState('');
  const [evtDate, setEvtDate] = useState(todayDateStr());
  const [evtStartMinutes, setEvtStartMinutes] = useState(540);
  const [evtDuration, setEvtDuration] = useState(30);
  const [evtAttendeeName, setEvtAttendeeName] = useState('');
  const [evtAttendeeEmail, setEvtAttendeeEmail] = useState('');
  const [evtDescription, setEvtDescription] = useState('');
  const [savingEvt, setSavingEvt] = useState(false);

  // Booking link form state
  const [bpSlug, setBpSlug] = useState(
    bookingProfile?.slug || slugify(profile.senderLocalPart || 'sunmedx')
  );
  const [bpTitle, setBpTitle] = useState(
    bookingProfile?.title || '30-Minute Telehealth & Workspace Consult'
  );
  const [bpDesc, setBpDesc] = useState(
    bookingProfile?.description ||
      'Pick an available time slot in your local timezone. Confirmation is recorded immediately.'
  );
  const [bpDuration, setBpDuration] = useState(bookingProfile?.durationMinutes || 30);
  const [bpStartHour, setBpStartHour] = useState(bookingProfile?.startHour ?? 9);
  const [bpEndHour, setBpEndHour] = useState(bookingProfile?.endHour ?? 17);
  const [bpWorkingDays, setBpWorkingDays] = useState<number[]>(
    bookingProfile?.workingDays || [1, 2, 3, 4, 5]
  );
  const [bpActive, setBpActive] = useState(bookingProfile?.isActive ?? true);

  // Paid deposits & white-label clinic portal state (Pro / Team / Admin)
  const [bpDepositEnabled, setBpDepositEnabled] = useState(Boolean(bookingProfile?.depositEnabled));
  const [bpDepositAmount, setBpDepositAmount] = useState(Number(bookingProfile?.depositAmount ?? 500));
  const [bpDepositCurrency, setBpDepositCurrency] = useState<BillingCurrency>(
    bookingProfile?.depositCurrency === 'USD' ? 'USD' : 'INR'
  );
  const [bpPortalBrandName, setBpPortalBrandName] = useState(bookingProfile?.portalBrandName || '');
  const [bpPortalLogoUrl, setBpPortalLogoUrl] = useState(bookingProfile?.portalLogoUrl || '');
  const [bpPortalAccentColor, setBpPortalAccentColor] = useState(
    bookingProfile?.portalAccentColor || '#211D70'
  );
  const [bpHideBranding, setBpHideBranding] = useState(Boolean(bookingProfile?.hidePlatformBranding));

  const [savingBp, setSavingBp] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  useEffect(() => {
    if (!bookingProfile) return;
    setBpSlug(bookingProfile.slug);
    setBpTitle(bookingProfile.title);
    setBpDesc(bookingProfile.description);
    setBpDuration(bookingProfile.durationMinutes);
    setBpStartHour(bookingProfile.startHour);
    setBpEndHour(bookingProfile.endHour);
    setBpWorkingDays(bookingProfile.workingDays);
    setBpActive(bookingProfile.isActive);
    setBpDepositEnabled(Boolean(bookingProfile.depositEnabled));
    setBpDepositAmount(Number(bookingProfile.depositAmount ?? 500));
    setBpDepositCurrency(bookingProfile.depositCurrency === 'USD' ? 'USD' : 'INR');
    setBpPortalBrandName(bookingProfile.portalBrandName || '');
    setBpPortalLogoUrl(bookingProfile.portalLogoUrl || '');
    setBpPortalAccentColor(bookingProfile.portalAccentColor || '#211D70');
    setBpHideBranding(Boolean(bookingProfile.hidePlatformBranding));
  }, [bookingProfile]);

  const weekDates = useMemo(() => {
    const [y, m, d] = anchorDate.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    const startOffset = -dt.getDay();
    return Array.from({ length: 7 }, (_, i) => addDays(anchorDate, startOffset + i));
  }, [anchorDate]);

  const combinedItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const mappedEvents = events
      .filter((e) => e.status !== 'cancelled')
      .map((e) => ({
        id: e.id,
        kind: 'event' as const,
        title: e.title,
        dateStr: e.dateStr,
        startMinutes: e.startMinutes,
        durationMinutes: e.durationMinutes,
        attendee: e.attendeeName || e.attendeeEmail,
        paymentNote: '',
        rawEvent: e,
      }));

    const mappedBookings = bookings
      .filter((b) => b.status === 'confirmed')
      .map((b) => ({
        id: `bk-${b.id}`,
        kind: 'booking' as const,
        title: `Booking: ${b.guestName}`,
        dateStr: b.dateStr,
        startMinutes: b.startMinutes,
        durationMinutes: b.durationMinutes,
        attendee: b.guestEmail,
        paymentNote:
          b.paymentStatus === 'paid' && (b.paymentAmount || 0) > 0
            ? `Paid ${b.paymentCurrency || 'INR'} ${b.paymentAmount}`
            : '',
        rawEvent: null,
      }));

    return [...mappedEvents, ...mappedBookings]
      .filter((item) => {
        if (!q) return true;
        return (
          item.title.toLowerCase().includes(q) ||
          item.attendee.toLowerCase().includes(q) ||
          item.dateStr.includes(q)
        );
      })
      .sort((a, b) => a.dateStr.localeCompare(b.dateStr) || a.startMinutes - b.startMinutes);
  }, [events, bookings, searchQuery]);

  const openNewEvent = (dateStr = todayDateStr(), startMins = 540) => {
    setEditingEvent(null);
    setEvtTitle('');
    setEvtDate(dateStr);
    setEvtStartMinutes(startMins);
    setEvtDuration(30);
    setEvtAttendeeName('');
    setEvtAttendeeEmail('');
    setEvtDescription('');
    setShowEventModal(true);
  };

  const openEditEvent = (evt: CalendarEvent) => {
    setEditingEvent(evt);
    setEvtTitle(evt.title);
    setEvtDate(evt.dateStr);
    setEvtStartMinutes(evt.startMinutes);
    setEvtDuration(evt.durationMinutes);
    setEvtAttendeeName(evt.attendeeName);
    setEvtAttendeeEmail(evt.attendeeEmail);
    setEvtDescription(evt.description);
    setShowEventModal(true);
  };

  const handleSaveEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!evtTitle.trim()) return;
    setSavingEvt(true);
    try {
      await saveCalendarEvent(
        profile.uid,
        {
          title: evtTitle,
          description: evtDescription,
          dateStr: evtDate,
          startMinutes: evtStartMinutes,
          durationMinutes: evtDuration,
          timezone: profile.timezone,
          attendeeEmail: evtAttendeeEmail,
          attendeeName: evtAttendeeName,
          source: 'manual',
          status: 'confirmed',
        },
        editingEvent?.id
      );
      onNotify('success', editingEvent ? 'Updated calendar event.' : 'Added event to Calendar.');
      setShowEventModal(false);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to save calendar event.');
    } finally {
      setSavingEvt(false);
    }
  };

  const handleSaveBookingProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedLogo = bpPortalLogoUrl.trim();
    const trimmedAccent = bpPortalAccentColor.trim();
    if (hasProFeatures && trimmedLogo && !isValidOptionalHttpsUrl(trimmedLogo)) {
      onNotify('error', 'Clinic portal logo URL must start with https://');
      return;
    }
    if (hasProFeatures && trimmedAccent && !isValidOptionalHexColor(trimmedAccent)) {
      onNotify('error', 'Portal accent color must be a #RRGGBB hex value.');
      return;
    }
    setSavingBp(true);
    try {
      const portalBrandName = hasProFeatures ? bpPortalBrandName.trim() : '';
      const portalLogoUrl = hasProFeatures ? trimmedLogo : '';
      const portalAccentColor = hasProFeatures ? trimmedAccent : '';
      const hidePlatformBranding = hasProFeatures ? bpHideBranding : false;

      const savedSlug = await saveBookingProfile(profile.uid, {
        slug: bpSlug,
        displayName: profile.displayName,
        title: bpTitle,
        description: bpDesc,
        durationMinutes: bpDuration,
        timezone: profile.timezone,
        startHour: bpStartHour,
        endHour: bpEndHour,
        workingDays: bpWorkingDays,
        isActive: bpActive,
        depositEnabled: hasProFeatures ? bpDepositEnabled : false,
        depositAmount: hasProFeatures && bpDepositEnabled ? Math.max(0, Math.round(bpDepositAmount)) : 0,
        depositCurrency: bpDepositCurrency,
        portalBrandName,
        portalLogoUrl,
        portalAccentColor,
        hidePlatformBranding,
      });
      await syncPublicShareBranding(profile.uid, {
        portalBrandName,
        portalLogoUrl,
        portalAccentColor,
        hidePlatformBranding,
      });
      setBpSlug(savedSlug);
      onNotify('success', 'Saved public booking link & clinic portal settings.');
      setShowBookingModal(false);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to save booking page settings.');
    } finally {
      setSavingBp(false);
    }
  };

  const activeSlug = bookingProfile?.slug || bpSlug;
  const publicUrl = `${window.location.origin}/book/${activeSlug}`;

  const copyBookingLink = async () => {
    await navigator.clipboard.writeText(publicUrl);
    setCopiedLink(true);
    onNotify('info', 'Copied public booking URL.');
    setTimeout(() => setCopiedLink(false), 1800);
  };

  if (loading) {
    return (
      <div className="flex-1 bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="h-10 bg-slate-100 rounded-lg animate-pulse" />
        <div className="grid grid-cols-7 gap-3">
          {[1, 2, 3, 4, 5, 6, 7].map((n) => (
            <div key={n} className="h-64 bg-slate-100 rounded-lg animate-pulse" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setAnchorDate(todayDateStr())}
            className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
          >
            Today
          </button>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setAnchorDate((d) => addDays(d, -7))}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
            >
              Prev Week
            </button>
            <button
              type="button"
              onClick={() => setAnchorDate((d) => addDays(d, 7))}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
            >
              Next Week
            </button>
          </div>
          <span className="text-sm font-semibold text-slate-900 font-mono tabular-nums">
            {weekDates[0]} — {weekDates[6]}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {bookingProfile && (
            <div className="flex items-center gap-1.5 border border-slate-200 rounded-lg px-2.5 py-1.5 bg-slate-50 text-xs">
              <Link2 className="w-3.5 h-3.5 text-[#211D70] shrink-0" />
              <span className="font-mono text-slate-700 truncate max-w-[180px]">
                /book/{bookingProfile.slug}
              </span>
              <button
                type="button"
                onClick={copyBookingLink}
                className="text-[#2F3A95] hover:text-teal-900 font-medium whitespace-nowrap cursor-pointer ml-1"
              >
                {copiedLink ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                onClick={() => onOpenPublicBooking(bookingProfile.slug)}
                title="Open Public Booking Page"
                className="text-slate-500 hover:text-slate-900 cursor-pointer ml-1"
              >
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowBookingModal(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
          >
            <CalendarIcon className="w-3.5 h-3.5" />
            <span>{bookingProfile ? 'Booking Settings' : 'Create Booking Link'}</span>
          </button>

          <button
            type="button"
            onClick={() => openNewEvent()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg transition-colors whitespace-nowrap cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Event</span>
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 bg-white border border-slate-200 rounded-xl grid grid-cols-1 md:grid-cols-7 divide-y md:divide-y-0 md:divide-x divide-slate-200 overflow-hidden">
        {weekDates.map((dateStr, idx) => {
          const dayItems = combinedItems.filter((item) => item.dateStr === dateStr);
          const isToday = dateStr === todayDateStr();
          return (
            <div key={dateStr} className="flex flex-col min-h-[260px]">
              <div
                className={`px-3 py-2.5 border-b border-slate-200 flex items-center justify-between ${
                  isToday ? 'bg-teal-50/70' : 'bg-slate-50/60'
                }`}
              >
                <div>
                  <span className="text-xs font-medium text-slate-500">{WEEKDAY_NAMES[idx]}</span>
                  <div
                    className={`text-sm font-semibold font-mono tabular-nums ${
                      isToday ? 'text-[#2F3A95]' : 'text-slate-900'
                    }`}
                  >
                    {dateStr.slice(5)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => openNewEvent(dateStr, 540)}
                  title={`Add event on ${dateStr}`}
                  className="p-1 text-slate-400 hover:text-[#2F3A95] hover:bg-white rounded cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="flex-1 p-2 space-y-2 overflow-y-auto">
                {dayItems.length === 0 ? (
                  <p className="text-xs text-slate-400 px-1 py-2">Open</p>
                ) : (
                  dayItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        if (item.rawEvent) openEditEvent(item.rawEvent);
                      }}
                      className={`w-full text-left p-2.5 rounded-lg border transition-colors ${
                        item.kind === 'booking'
                          ? 'bg-teal-50/60 border-teal-200 text-slate-900'
                          : 'bg-slate-50 border-slate-200 hover:border-teal-300 text-slate-900 cursor-pointer'
                      }`}
                    >
                      <div className="text-xs font-semibold truncate">{item.title}</div>
                      <div className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5">
                        {formatMinutes(item.startMinutes)} · {item.durationMinutes}m
                      </div>
                      {item.attendee && (
                        <div className="text-[11px] text-slate-500 truncate mt-0.5">
                          {item.attendee}
                        </div>
                      )}
                      {item.paymentNote && (
                        <div className="text-[10px] font-mono tabular-nums font-semibold text-emerald-700 mt-1">
                          {item.paymentNote}
                        </div>
                      )}
                    </button>
                  ))
                )}
              </div>
            </div>
          );
        })}
      </div>

      {showEventModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/25 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md shadow-xl">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                {editingEvent ? 'Edit Event' : 'New Calendar Event'}
              </h3>
              <button
                type="button"
                onClick={() => setShowEventModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveEvent} className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Title</label>
                <input
                  type="text"
                  required
                  maxLength={LIMITS.EVENT_TITLE_MAX}
                  value={evtTitle}
                  onChange={(e) => setEvtTitle(e.target.value)}
                  placeholder="Patient Follow-Up Call"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-1">
                  <label className="block text-xs font-medium text-slate-600 mb-1">Date</label>
                  <input
                    type="date"
                    required
                    value={evtDate}
                    onChange={(e) => setEvtDate(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Start</label>
                  <select
                    value={evtStartMinutes}
                    onChange={(e) => setEvtStartMinutes(Number(e.target.value))}
                    className="w-full px-2.5 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-[#211D70]"
                  >
                    {Array.from({ length: 28 }, (_, i) => (7 * 60) + i * 30).map((mins) => (
                      <option key={mins} value={mins}>
                        {formatMinutes(mins)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Duration</label>
                  <select
                    value={evtDuration}
                    onChange={(e) => setEvtDuration(Number(e.target.value))}
                    className="w-full px-2.5 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-[#211D70]"
                  >
                    <option value={15}>15 min</option>
                    <option value={30}>30 min</option>
                    <option value={45}>45 min</option>
                    <option value={60}>60 min</option>
                    <option value={90}>90 min</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Guest Name</label>
                  <input
                    type="text"
                    maxLength={LIMITS.NAME_MAX}
                    value={evtAttendeeName}
                    onChange={(e) => setEvtAttendeeName(e.target.value)}
                    placeholder="Optional"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Guest Email</label>
                  <input
                    type="email"
                    maxLength={LIMITS.EMAIL_MAX}
                    value={evtAttendeeEmail}
                    onChange={(e) => setEvtAttendeeEmail(e.target.value)}
                    placeholder="guest@example.com"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Notes</label>
                <textarea
                  rows={3}
                  maxLength={LIMITS.EVENT_DESC_MAX}
                  value={evtDescription}
                  onChange={(e) => setEvtDescription(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>

              <div className="pt-2 border-t border-slate-200 flex items-center justify-between gap-3">
                {editingEvent ? (
                  <button
                    type="button"
                    onClick={async () => {
                      await deleteCalendarEvent(profile.uid, editingEvent.id);
                      onNotify('info', 'Deleted calendar event.');
                      setShowEventModal(false);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-600 hover:bg-red-50 rounded-lg cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete</span>
                  </button>
                ) : (
                  <span />
                )}
                <button
                  type="submit"
                  disabled={savingEvt}
                  className="px-4 py-2 text-sm font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                >
                  {savingEvt ? 'Saving...' : 'Save Event'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showBookingModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/25 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-lg max-h-[90vh] overflow-y-auto shadow-xl">
            <div className="sticky top-0 bg-white px-5 py-3.5 border-b border-slate-200 flex items-center justify-between z-10">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Public Booking Link &amp; Clinic Portal
              </h3>
              <button
                type="button"
                onClick={() => setShowBookingModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveBookingProfile} className="p-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Booking URL Slug</label>
                  <input
                    type="text"
                    required
                    disabled={Boolean(bookingProfile)}
                    value={bpSlug}
                    onChange={(e) => setBpSlug(slugify(e.target.value))}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg disabled:bg-slate-50 focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Slot Duration</label>
                  <select
                    value={bpDuration}
                    onChange={(e) => setBpDuration(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-[#211D70]"
                  >
                    <option value={15}>15 minutes</option>
                    <option value={30}>30 minutes</option>
                    <option value={45}>45 minutes</option>
                    <option value={60}>60 minutes</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Appointment Title</label>
                <input
                  type="text"
                  required
                  maxLength={LIMITS.BOOKING_TITLE_MAX}
                  value={bpTitle}
                  onChange={(e) => setBpTitle(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Description</label>
                <textarea
                  rows={2}
                  maxLength={LIMITS.BOOKING_DESC_MAX}
                  value={bpDesc}
                  onChange={(e) => setBpDesc(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Start Hour</label>
                  <select
                    value={bpStartHour}
                    onChange={(e) => setBpStartHour(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg bg-white"
                  >
                    {Array.from({ length: 16 }, (_, i) => i + 6).map((h) => (
                      <option key={h} value={h}>
                        {h.toString().padStart(2, '0')}:00
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">End Hour</label>
                  <select
                    value={bpEndHour}
                    onChange={(e) => setBpEndHour(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg bg-white"
                  >
                    {Array.from({ length: 16 }, (_, i) => i + 8).map((h) => (
                      <option key={h} value={h}>
                        {h.toString().padStart(2, '0')}:00
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1.5">Working Days</label>
                <div className="flex flex-wrap gap-1.5">
                  {WEEKDAY_NAMES.map((label, dayIdx) => {
                    const active = bpWorkingDays.includes(dayIdx);
                    return (
                      <button
                        key={label}
                        type="button"
                        onClick={() => {
                          setBpWorkingDays((prev) =>
                            prev.includes(dayIdx)
                              ? prev.length > 1
                                ? prev.filter((d) => d !== dayIdx)
                                : prev
                              : [...prev, dayIdx].sort()
                          );
                        }}
                        className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer ${
                          active
                            ? 'bg-[#211D70] text-white border-[#211D70]'
                            : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={bpActive}
                  onChange={(e) => setBpActive(e.target.checked)}
                  className="accent-[#211D70]"
                />
                <span>Public booking link is active and accepting guest slots</span>
              </label>

              <div className="pt-3 border-t border-slate-200 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-900">Paid Booking Deposit</span>
                  {!hasProFeatures && (
                    <span className="text-[11px] font-medium text-slate-500">Pro / Team Plan</span>
                  )}
                </div>
                {!hasProFeatures ? (
                  <p className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-3">
                    Upgrade to Pro or Team under Plans &amp; Billing to collect Razorpay (INR), Stripe, or PayPal consultation deposits before slot confirmation.
                  </p>
                ) : (
                  <div className="space-y-2.5 bg-slate-50 border border-slate-200 rounded-lg p-3">
                    <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={bpDepositEnabled}
                        onChange={(e) => setBpDepositEnabled(e.target.checked)}
                        className="accent-[#211D70]"
                      />
                      <span>Require upfront deposit before confirming booking slot</span>
                    </label>
                    {bpDepositEnabled && (
                      <div className="grid grid-cols-2 gap-3 pt-1">
                        <div>
                          <label className="block text-[11px] font-medium text-slate-600 mb-1">
                            Deposit Amount
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={1000000}
                            value={bpDepositAmount}
                            onChange={(e) => setBpDepositAmount(Number(e.target.value))}
                            className="w-full px-3 py-1.5 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium text-slate-600 mb-1">
                            Currency
                          </label>
                          <select
                            value={bpDepositCurrency}
                            onChange={(e) =>
                              setBpDepositCurrency(e.target.value === 'USD' ? 'USD' : 'INR')
                            }
                            className="w-full px-3 py-1.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                          >
                            <option value="INR">INR (₹)</option>
                            <option value="USD">USD ($)</option>
                          </select>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="pt-3 border-t border-slate-200 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-900">White-Label Clinic Portal</span>
                  {!hasProFeatures && (
                    <span className="text-[11px] font-medium text-slate-500">Pro / Team Plan</span>
                  )}
                </div>
                {!hasProFeatures ? (
                  <p className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-3">
                    Upgrade to Pro or Team to customize clinic brand name, HTTPS logo, accent hex color, and hide Sunmedx branding on your booking and shared Drive pages.
                  </p>
                ) : (
                  <div className="space-y-3 bg-slate-50 border border-slate-200 rounded-lg p-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">
                          Clinic Brand Name
                        </label>
                        <input
                          type="text"
                          maxLength={LIMITS.NAME_MAX}
                          value={bpPortalBrandName}
                          onChange={(e) => setBpPortalBrandName(e.target.value)}
                          placeholder="Northside Heart Clinic"
                          className="w-full px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">
                          Portal Accent Color (#RRGGBB)
                        </label>
                        <div className="flex items-center gap-2">
                          <input
                            type="color"
                            value={
                              isValidOptionalHexColor(bpPortalAccentColor) && bpPortalAccentColor
                                ? bpPortalAccentColor
                                : '#211D70'
                            }
                            onChange={(e) => setBpPortalAccentColor(e.target.value)}
                            className="h-8 w-10 rounded border border-slate-200 bg-white cursor-pointer"
                          />
                          <input
                            type="text"
                            maxLength={7}
                            value={bpPortalAccentColor}
                            onChange={(e) => setBpPortalAccentColor(e.target.value)}
                            placeholder="#211D70"
                            className="flex-1 px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                          />
                        </div>
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">
                        Clinic Logo URL (https://...)
                      </label>
                      <input
                        type="url"
                        maxLength={LIMITS.URL_MAX}
                        value={bpPortalLogoUrl}
                        onChange={(e) => setBpPortalLogoUrl(e.target.value)}
                        placeholder="https://example.com/clinic-logo.png"
                        className="w-full px-3 py-1.5 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                      />
                    </div>
                    <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={bpHideBranding}
                        onChange={(e) => setBpHideBranding(e.target.checked)}
                        className="accent-[#211D70]"
                      />
                      <span>Hide Sunmedx platform branding on /book and /share pages</span>
                    </label>
                  </div>
                )}
              </div>

              <div className="pt-2 border-t border-slate-200 flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={copyBookingLink}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                >
                  {copiedLink ? <Check className="w-3.5 h-3.5 text-[#211D70]" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>Copy Public URL</span>
                </button>
                <button
                  type="submit"
                  disabled={savingBp}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                >
                  <Clock className="w-4 h-4" />
                  <span>{savingBp ? 'Saving...' : 'Save Booking Page'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
