import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  CheckCircle2,
  Clock,
  Download,
  Inbox,
  MailOpen,
  Paperclip,
  Plus,
  RefreshCw,
  Reply,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Star,
  Tag,
  Trash2,
} from 'lucide-react';
import { parseTextWithLinks, sanitizeEmailHtml } from '../lib/htmlSanitizer';
import { formatTimestamp } from '../lib/validators';
import {
  callAiMailAssist,
  deleteMailMessagePermanently,
  fetchBrevoEventsForRecipient,
  runDeliverabilityCheck,
  saveMessageAiResult,
  seedStarterWorkspace,
  snoozeMailMessage,
  triageMailMessage,
  updateMessageLabels,
  updateUserWorkspacePrefs,
  type BrevoEventItem,
  type DeliverabilityCheckResult,
} from '../lib/workspaceService';
import type {
  DriveFile,
  InboxDensity,
  InboxThemeMode,
  MailFolder,
  MailMessage,
  PlanTier,
  UserProfile,
} from '../types/workspace';

interface MailViewProps {
  profile: UserProfile;
  messages: MailMessage[];
  driveFiles: DriveFile[];
  activeFolder: MailFolder;
  searchQuery: string;
  loading: boolean;
  isAdmin?: boolean;
  planTier?: PlanTier;
  onSelectFolder: (folder: MailFolder) => void;
  onOpenBilling?: () => void;
  onProfilePrefsUpdated?: (prefs: Partial<UserProfile>) => void;
  onCompose: (opts?: {
    replyTo?: MailMessage;
    draft?: MailMessage;
    initialSubject?: string;
    initialBodyText?: string;
    initialBodyHtml?: string;
  }) => void;
  onSyncInbound: () => Promise<void>;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

const DELIVERY_LABELS: Record<MailMessage['deliveryStatus'], string> = {
  received: 'Inbound',
  sent_resend: 'Sent via Resend',
  sent_brevo: 'Sent via Brevo',
  sent_cloudflare: 'Sent via Cloudflare',
  sent_local: 'Sent (Sandbox)',
  draft: 'Draft',
  failed: 'Delivery Failed',
};

const LABEL_SWATCHES = ['#0f766e', '#211d70', '#b45309', '#be123c', '#0369a1'] as const;

function parseLabelEntry(entry: string): { name: string; color: string } {
  const [name, color] = entry.split('|');
  return {
    name: (name || entry).trim(),
    color: color && /^#[0-9a-fA-F]{6}$/.test(color.trim()) ? color.trim() : '#0f766e',
  };
}

export const MailView: React.FC<MailViewProps> = ({
  profile,
  messages,
  driveFiles,
  activeFolder,
  searchQuery,
  loading,
  isAdmin = false,
  planTier = 'starter',
  onOpenBilling,
  onProfilePrefsUpdated,
  onCompose,
  onSyncInbound,
  onNotify,
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [syncingWebhook, setSyncingWebhook] = useState(false);
  const [seeding, setSeeding] = useState(false);

  const [labelFilter, setLabelFilter] = useState<string>('all');
  const [showNewLabelBox, setShowNewLabelBox] = useState(false);
  const [newLabelName, setNewLabelName] = useState('');
  const [newLabelColor, setNewLabelColor] = useState<string>(LABEL_SWATCHES[0]);
  const [showLabelAssigner, setShowLabelAssigner] = useState(false);
  const [showSnoozeMenu, setShowSnoozeMenu] = useState(false);
  const [renderHtmlMode, setRenderHtmlMode] = useState<'html' | 'text'>('html');

  const [aiTone, setAiTone] = useState<'concise' | 'clinical' | 'warm'>('concise');
  const [aiBusyTask, setAiBusyTask] = useState<'summarize' | 'draft_reply' | 'triage' | null>(null);
  const [checkingDeliveryId, setCheckingDeliveryId] = useState<string | null>(null);
  const [deliveryReport, setDeliveryReport] = useState<{
    messageId: string;
    events: BrevoEventItem[];
    diag: DeliverabilityCheckResult | null;
    error?: string;
  } | null>(null);

  const themeMode: InboxThemeMode = profile.themeMode || 'light';
  const density: InboxDensity = profile.density || 'comfortable';
  const userLabels = profile.customLabels || [];
  const hasAiAccess = isAdmin || planTier === 'pro' || planTier === 'team';

  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return messages.filter((msg) => {
      const isSnoozed = Boolean(msg.snoozedUntil && Date.parse(msg.snoozedUntil) > Date.now());
      const folderMatch =
        activeFolder === 'snoozed'
          ? isSnoozed && msg.folder !== 'trash' && msg.folder !== 'spam'
          : activeFolder === 'starred'
          ? msg.isStarred && !isSnoozed && msg.folder !== 'trash' && msg.folder !== 'spam'
          : activeFolder === 'inbox'
          ? msg.folder === 'inbox' && !isSnoozed
          : msg.folder === activeFolder;
      if (!folderMatch) return false;
      if (labelFilter !== 'all') {
        const msgLabels = (msg.labels || []).map((l) => parseLabelEntry(l).name.toLowerCase());
        if (!msgLabels.includes(parseLabelEntry(labelFilter).name.toLowerCase())) return false;
      }
      if (!q) return true;
      return (
        msg.subject.toLowerCase().includes(q) ||
        msg.fromName.toLowerCase().includes(q) ||
        msg.fromEmail.toLowerCase().includes(q) ||
        msg.toEmail.toLowerCase().includes(q) ||
        msg.snippet.toLowerCase().includes(q)
      );
    });
  }, [messages, activeFolder, searchQuery, labelFilter]);

  const selectedMessage = useMemo(
    () => filteredMessages.find((m) => m.id === selectedId) || filteredMessages[0] || null,
    [filteredMessages, selectedId]
  );

  const handleOpenMessage = async (msg: MailMessage) => {
    setSelectedId(msg.id);
    setShowSnoozeMenu(false);
    setShowLabelAssigner(false);
    if (!msg.isRead) {
      await triageMailMessage(profile.uid, msg.id, { isRead: true });
    }
  };

  const handleChangeTheme = async (nextTheme: InboxThemeMode) => {
    onProfilePrefsUpdated?.({ themeMode: nextTheme });
    await updateUserWorkspacePrefs(profile.uid, { themeMode: nextTheme });
  };

  const handleChangeDensity = async (nextDensity: InboxDensity) => {
    onProfilePrefsUpdated?.({ density: nextDensity });
    await updateUserWorkspacePrefs(profile.uid, { density: nextDensity });
  };

  const handleAddCustomLabel = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newLabelName.trim().replace(/\|/g, '');
    if (!clean) return;
    const entry = `${clean.slice(0, 48)}|${newLabelColor}`;
    if (userLabels.some((l) => parseLabelEntry(l).name.toLowerCase() === clean.toLowerCase())) {
      onNotify('info', `Label "${clean}" already exists.`);
      return;
    }
    const next = [...userLabels, entry].slice(0, 12);
    onProfilePrefsUpdated?.({ customLabels: next });
    await updateUserWorkspacePrefs(profile.uid, { customLabels: next });
    setNewLabelName('');
    setShowNewLabelBox(false);
    onNotify('success', `Added label "${clean}".`);
  };

  const handleToggleMessageLabel = async (msg: MailMessage, labelEntry: string) => {
    const existing = msg.labels || [];
    const targetName = parseLabelEntry(labelEntry).name.toLowerCase();
    const has = existing.some((l) => parseLabelEntry(l).name.toLowerCase() === targetName);
    const next = has
      ? existing.filter((l) => parseLabelEntry(l).name.toLowerCase() !== targetName)
      : [...existing, labelEntry].slice(0, 8);
    await updateMessageLabels(profile.uid, msg.id, next);
  };

  const handleSnoozeOption = async (msg: MailMessage, preset: 'later_today' | 'tomorrow' | 'next_week' | 'unsnooze') => {
    setShowSnoozeMenu(false);
    if (preset === 'unsnooze') {
      await snoozeMailMessage(profile.uid, msg.id, '');
      onNotify('success', 'Returned message to Inbox.');
      return;
    }
    const d = new Date();
    if (preset === 'later_today') {
      d.setHours(d.getHours() + 3);
    } else if (preset === 'tomorrow') {
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
    } else {
      d.setDate(d.getDate() + 7);
      d.setHours(9, 0, 0, 0);
    }
    await snoozeMailMessage(profile.uid, msg.id, d.toISOString());
    onNotify('info', `Snoozed until ${d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}.`);
  };

  const handleAiAssist = async (task: 'summarize' | 'draft_reply' | 'triage') => {
    if (!selectedMessage) return;
    if (!hasAiAccess) {
      onNotify('info', 'Upgrade to Pro or Team to unlock Gemini AI Mail Copilot.');
      onOpenBilling?.();
      return;
    }
    setAiBusyTask(task);
    try {
      const res = await callAiMailAssist({
        task,
        subject: selectedMessage.subject,
        bodyText: selectedMessage.bodyText,
        fromName: selectedMessage.fromName,
        fromEmail: selectedMessage.fromEmail,
        tone: aiTone,
      });
      if (!res.ok) {
        onNotify('error', res.error || 'Gemini AI Copilot request failed.');
        return;
      }
      if (task === 'summarize' && res.summary) {
        await saveMessageAiResult(profile.uid, selectedMessage.id, { aiSummary: res.summary });
        onNotify('success', 'Generated AI summary.');
      } else if (task === 'triage') {
        await saveMessageAiResult(profile.uid, selectedMessage.id, {
          aiPriority: res.priority || 'normal',
          aiCategory: res.category || 'general',
        });
        onNotify('success', `Triaged as ${(res.priority || 'normal').toUpperCase()} · ${res.category || 'general'}.`);
      } else if (task === 'draft_reply') {
        onCompose({
          replyTo: selectedMessage,
          initialSubject: res.replySubject || `Re: ${selectedMessage.subject}`,
          initialBodyText: res.replyText || '',
          initialBodyHtml: res.replyHtml || '',
        });
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to run Gemini AI Copilot.');
    } finally {
      setAiBusyTask(null);
    }
  };

  const handleCheckMessageDelivery = async (msg: MailMessage) => {
    setCheckingDeliveryId(msg.id);
    try {
      const senderDomain = msg.fromEmail.split('@')[1] || profile.activeDomain || 'mail.sunmedx.sbs';
      const [evRes, diagRes] = await Promise.all([
        fetchBrevoEventsForRecipient(msg.toEmail),
        runDeliverabilityCheck(senderDomain).catch(() => null),
      ]);
      const targetSubject = msg.subject.trim().toLowerCase();
      const matchingEvents = evRes.events.filter((ev) => {
        const sameRecipient = ev.email.trim().toLowerCase() === msg.toEmail.trim().toLowerCase();
        if (!sameRecipient) return false;
        if (!targetSubject) return true;
        const evSubj = ev.subject.trim().toLowerCase();
        return evSubj === targetSubject || evSubj.includes(targetSubject) || targetSubject.includes(evSubj);
      });
      setDeliveryReport({
        messageId: msg.id,
        events: matchingEvents.length > 0 ? matchingEvents : evRes.events,
        diag: diagRes,
        error: evRes.ok ? undefined : evRes.error || 'Could not query Brevo events.',
      });
    } catch (err) {
      setDeliveryReport({
        messageId: msg.id,
        events: [],
        diag: null,
        error: err instanceof Error ? err.message : 'Unable to check delivery status.',
      });
    } finally {
      setCheckingDeliveryId(null);
    }
  };

  const handleSyncInbound = async () => {
    setSyncingWebhook(true);
    try {
      await onSyncInbound();
    } catch {
      onNotify('error', 'Failed to sync inbound Cloudflare queue.');
    } finally {
      setSyncingWebhook(false);
    }
  };

  const handleSeedStarter = async () => {
    setSeeding(true);
    try {
      await seedStarterWorkspace(profile);
      onNotify('success', 'Loaded starter workspace messages, event, and intake checklist.');
    } finally {
      setSeeding(false);
    }
  };

  const handleDownloadDriveAttachment = (driveId: string, fallbackName: string) => {
    const file = driveFiles.find((f) => f.id === driveId);
    if (!file) {
      onNotify('info', `Attachment "${fallbackName}" was delivered without an inline Drive copy.`);
      return;
    }
    let blob: Blob;
    const dataMatch = file.contentText.match(/^data:([^;,]+)?;base64,([A-Za-z0-9+/=\s]+)$/);
    if (dataMatch) {
      const cleanB64 = dataMatch[2].replace(/\s+/g, '');
      const bin = atob(cleanB64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      blob = new Blob([bytes], { type: dataMatch[1] || file.mimeType || 'application/octet-stream' });
    } else {
      blob = new Blob([file.contentText], { type: file.mimeType || 'text/plain;charset=utf-8' });
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name || fallbackName;
    a.click();
    URL.revokeObjectURL(url);
  };

  const surfaceShellClass =
    themeMode === 'midnight'
      ? 'bg-slate-900 border-slate-800 text-slate-100'
      : themeMode === 'paper'
      ? 'bg-[#FCFBF7] border-stone-200 text-stone-900'
      : 'bg-white border-slate-200 text-slate-900';

  const subBarClass =
    themeMode === 'midnight'
      ? 'bg-slate-950/60 border-slate-800'
      : themeMode === 'paper'
      ? 'bg-[#F6F2E9] border-stone-200'
      : 'bg-slate-50/70 border-slate-200';

  if (loading) {
    return (
      <div className={`flex-1 border rounded-xl p-6 space-y-3 ${surfaceShellClass}`}>
        {[1, 2, 3, 4].map((n) => (
          <div key={n} className="h-12 bg-slate-100 dark:bg-slate-800 rounded-lg animate-pulse" />
        ))}
      </div>
    );
  }

  return (
    <div className={`flex-1 min-h-0 border rounded-xl flex flex-col overflow-hidden ${surfaceShellClass}`}>
      {/* Mail Header Toolbar: Folder Count + Theme/Density + Sync */}
      <div className={`px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-3 ${subBarClass}`}>
        <div className="flex items-center gap-3 text-xs">
          <span className="font-semibold capitalize">{activeFolder}</span>
          <span aria-hidden="true" className="opacity-40">·</span>
          <span className="tabular-nums opacity-75">{filteredMessages.length} messages</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Inbox Theme Switcher */}
          <div className="inline-flex items-center border border-slate-200 dark:border-slate-700 rounded-lg overflow-hidden text-[11px] bg-white dark:bg-slate-900">
            {(
              [
                ['light', 'Crisp'],
                ['paper', 'Paper'],
                ['midnight', 'Midnight'],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => void handleChangeTheme(mode)}
                className={`px-2 py-1 font-medium cursor-pointer transition-colors ${
                  themeMode === mode
                    ? 'bg-[#211D70] text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Density Toggle */}
          <div className="inline-flex items-center border border-slate-200 dark:border-slate-700 rounded-lg overflow-hidden text-[11px] bg-white dark:bg-slate-900">
            {(
              [
                ['comfortable', 'Comfy'],
                ['compact', 'Compact'],
              ] as const
            ).map(([d, label]) => (
              <button
                key={d}
                type="button"
                onClick={() => void handleChangeDensity(d)}
                className={`px-2 py-1 font-medium cursor-pointer transition-colors ${
                  density === d
                    ? 'bg-teal-700 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {activeFolder === 'spam' && filteredMessages.length > 0 && (
            <button
              type="button"
              onClick={async () => {
                for (const m of filteredMessages) {
                  await deleteMailMessagePermanently(profile.uid, m.id);
                }
                onNotify('info', `Deleted ${filteredMessages.length} spam message(s) permanently.`);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-600 bg-white dark:bg-slate-900 border border-red-200 hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Empty Spam</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleSyncInbound}
            disabled={syncingWebhook}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncingWebhook ? 'animate-spin' : ''}`} />
            <span>Sync Inbound</span>
          </button>
        </div>
      </div>

      {/* Labels Filter Bar */}
      <div className="px-4 py-1.5 border-b border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center gap-3 text-[11px]">
        <button
          type="button"
          onClick={() => setLabelFilter('all')}
          className={`font-medium cursor-pointer ${
            labelFilter === 'all' ? 'text-[#211D70] dark:text-[#F8C72E] underline underline-offset-4' : 'opacity-65 hover:opacity-100'
          }`}
        >
          All Messages
        </button>
        {userLabels.map((entry) => {
          const parsed = parseLabelEntry(entry);
          const active = labelFilter === entry;
          return (
            <button
              key={entry}
              type="button"
              onClick={() => setLabelFilter(active ? 'all' : entry)}
              className={`inline-flex items-center gap-1.5 cursor-pointer ${
                active ? 'font-semibold underline underline-offset-4' : 'opacity-75 hover:opacity-100'
              }`}
            >
              <span
                className="w-2 h-2 rounded-xs inline-block shrink-0"
                style={{ backgroundColor: parsed.color }}
              />
              <span>{parsed.name}</span>
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => setShowNewLabelBox((v) => !v)}
          className="inline-flex items-center gap-1 text-teal-700 dark:text-teal-400 hover:underline cursor-pointer"
        >
          <Plus className="w-3 h-3" />
          <span>New Label</span>
        </button>

        {showNewLabelBox && (
          <form onSubmit={handleAddCustomLabel} className="inline-flex items-center gap-1.5 ml-1">
            <input
              type="text"
              value={newLabelName}
              onChange={(e) => setNewLabelName(e.target.value)}
              placeholder="e.g. Lab Reports"
              maxLength={40}
              className="px-2 py-0.5 text-[11px] border border-slate-300 dark:border-slate-600 rounded bg-white dark:bg-slate-950"
            />
            <div className="flex items-center gap-1">
              {LABEL_SWATCHES.map((sw) => (
                <button
                  key={sw}
                  type="button"
                  onClick={() => setNewLabelColor(sw)}
                  className={`w-3.5 h-3.5 rounded-xs cursor-pointer ${
                    newLabelColor === sw ? 'ring-2 ring-offset-1 ring-slate-900 dark:ring-white' : ''
                  }`}
                  style={{ backgroundColor: sw }}
                />
              ))}
            </div>
            <button
              type="submit"
              className="px-2 py-0.5 text-[11px] font-semibold bg-[#211D70] text-white rounded cursor-pointer"
            >
              Add
            </button>
          </form>
        )}
      </div>

      {filteredMessages.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center p-10 text-center space-y-3">
          {activeFolder === 'spam' ? (
            <ShieldAlert className="w-8 h-8 opacity-30" />
          ) : activeFolder === 'snoozed' ? (
            <Clock className="w-8 h-8 opacity-30" />
          ) : (
            <Inbox className="w-8 h-8 opacity-30" />
          )}
          <div className="space-y-1">
            <h3 className="text-sm font-semibold">
              No messages in {activeFolder}
            </h3>
            <p className="text-xs opacity-70 max-w-sm">
              {activeFolder === 'spam'
                ? 'Messages marked as spam appear here. You can restore safe messages to Inbox or delete them permanently.'
                : activeFolder === 'snoozed'
                ? 'Snoozed emails rest here and automatically resurface to your Inbox when scheduled.'
                : 'Compose a new message with Resend or Brevo, sync inbound Cloudflare mail, or load starter workspace messages.'}
            </p>
          </div>
          <div className="flex items-center gap-3 pt-2">
            <button
              type="button"
              onClick={() => onCompose()}
              className="px-4 py-2 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              Compose Email
            </button>
            {messages.length === 0 && (
              <button
                type="button"
                disabled={seeding}
                onClick={handleSeedStarter}
                className="px-4 py-2 text-xs font-medium border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                {seeding ? 'Loading...' : 'Load Starter Messages'}
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12">
          {/* Thread List */}
          <div className="lg:col-span-5 border-b lg:border-b-0 lg:border-r border-slate-200 dark:border-slate-800 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
            {filteredMessages.map((msg) => {
              const isSelected = selectedMessage?.id === msg.id;
              return (
                <div
                  key={msg.id}
                  onClick={() => void handleOpenMessage(msg)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') void handleOpenMessage(msg);
                  }}
                  className={`px-4 cursor-pointer transition-colors ${
                    density === 'compact' ? 'py-2' : 'py-3'
                  } ${
                    isSelected
                      ? 'bg-[#211D70]/5 dark:bg-slate-800/80 border-r-2 border-[#211D70] dark:border-[#F8C72E]'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className={`text-sm truncate ${msg.isRead ? 'font-normal opacity-80' : 'font-semibold'}`}>
                      {activeFolder === 'sent' || activeFolder === 'drafts' ? `To: ${msg.toEmail}` : msg.fromName}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs opacity-50 font-mono tabular-nums">
                        {formatTimestamp(msg.createdAt)}
                      </span>
                      <button
                        type="button"
                        aria-label={msg.isStarred ? 'Unstar message' : 'Star message'}
                        onClick={(e) => {
                          e.stopPropagation();
                          void triageMailMessage(profile.uid, msg.id, { isStarred: !msg.isStarred });
                        }}
                        className="p-0.5 opacity-60 hover:text-amber-500 cursor-pointer"
                      >
                        <Star
                          className={`w-3.5 h-3.5 ${
                            msg.isStarred ? 'fill-amber-400 text-amber-500' : ''
                          }`}
                        />
                      </button>
                    </div>
                  </div>
                  <div className={`text-xs mt-0.5 truncate ${msg.isRead ? 'opacity-75' : 'font-medium'}`}>
                    {msg.subject}
                  </div>
                  {density === 'comfortable' && (
                    <div className="text-xs opacity-55 mt-0.5 truncate">{msg.snippet}</div>
                  )}
                  {(msg.labels?.length || msg.aiPriority || msg.snoozedUntil) && (
                    <div className="flex flex-wrap items-center gap-2 mt-1 text-[10px]">
                      {msg.aiPriority === 'high' && (
                        <span className="font-semibold text-red-600 dark:text-red-400">High Priority</span>
                      )}
                      {msg.aiCategory && msg.aiCategory !== 'general' && (
                        <span className="font-medium opacity-70 capitalize">{msg.aiCategory}</span>
                      )}
                      {msg.snoozedUntil && Date.parse(msg.snoozedUntil) > Date.now() && (
                        <span className="font-mono text-teal-700 dark:text-teal-400">
                          Snoozed until {new Date(msg.snoozedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      )}
                      {(msg.labels || []).map((lbl) => {
                        const parsed = parseLabelEntry(lbl);
                        return (
                          <span key={lbl} className="inline-flex items-center gap-1 opacity-80">
                            <span
                              className="w-1.5 h-1.5 rounded-xs inline-block"
                              style={{ backgroundColor: parsed.color }}
                            />
                            <span>{parsed.name}</span>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Reading Pane */}
          <div className="lg:col-span-7 overflow-y-auto p-6 flex flex-col">
            {selectedMessage && (
              <>
                <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
                  <div className="space-y-1.5 min-w-0">
                    <h2 className="font-display text-lg font-semibold [text-wrap:balance]">
                      {selectedMessage.subject}
                    </h2>
                    <div className="flex flex-wrap items-center gap-2 text-xs opacity-75">
                      <span className="font-medium opacity-100">{selectedMessage.fromName}</span>
                      <span className="font-mono">&lt;{selectedMessage.fromEmail}&gt;</span>
                      <span aria-hidden="true">·</span>
                      <span>To: {selectedMessage.toEmail}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{formatTimestamp(selectedMessage.createdAt)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#211D70] dark:text-[#F8C72E] font-medium">
                        {DELIVERY_LABELS[selectedMessage.deliveryStatus]}
                      </span>
                      {selectedMessage.folder === 'sent' && selectedMessage.deliveryStatus === 'sent_brevo' && (
                        <button
                          type="button"
                          disabled={checkingDeliveryId === selectedMessage.id}
                          onClick={() => void handleCheckMessageDelivery(selectedMessage)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-[#211D70] dark:text-[#F8C72E] bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded cursor-pointer"
                        >
                          <Activity className={`w-3 h-3 ${checkingDeliveryId === selectedMessage.id ? 'animate-pulse' : ''}`} />
                          <span>{checkingDeliveryId === selectedMessage.id ? 'Checking Brevo...' : 'Check Delivery'}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0 relative">
                    {selectedMessage.folder === 'drafts' ? (
                      <button
                        type="button"
                        onClick={() => onCompose({ draft: selectedMessage })}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                      >
                        <span>Resume Draft</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onCompose({ replyTo: selectedMessage })}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                      >
                        <Reply className="w-3.5 h-3.5" />
                        <span>Reply</span>
                      </button>
                    )}

                    {/* Labels Menu */}
                    <button
                      type="button"
                      onClick={() => {
                        setShowLabelAssigner((v) => !v);
                        setShowSnoozeMenu(false);
                      }}
                      title="Manage Labels"
                      className="p-1.5 opacity-75 hover:opacity-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                    >
                      <Tag className="w-4 h-4" />
                    </button>

                    {/* Snooze Menu */}
                    <button
                      type="button"
                      onClick={() => {
                        setShowSnoozeMenu((v) => !v);
                        setShowLabelAssigner(false);
                      }}
                      title="Snooze Message"
                      className="p-1.5 opacity-75 hover:opacity-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                    >
                      <Clock className="w-4 h-4" />
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        void triageMailMessage(profile.uid, selectedMessage.id, {
                          isRead: !selectedMessage.isRead,
                        })
                      }
                      title={selectedMessage.isRead ? 'Mark unread' : 'Mark read'}
                      className="p-1.5 opacity-75 hover:opacity-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                    >
                      <MailOpen className="w-4 h-4" />
                    </button>

                    {selectedMessage.folder !== 'spam' && selectedMessage.folder !== 'drafts' && (
                      <button
                        type="button"
                        onClick={() => {
                          void triageMailMessage(profile.uid, selectedMessage.id, { folder: 'spam' });
                          onNotify('info', 'Moved message to Spam.');
                        }}
                        title="Report Spam"
                        className="p-1.5 opacity-75 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                      >
                        <ShieldAlert className="w-4 h-4" />
                      </button>
                    )}

                    {selectedMessage.folder !== 'archive' && selectedMessage.folder !== 'spam' && (
                      <button
                        type="button"
                        onClick={() => {
                          void triageMailMessage(profile.uid, selectedMessage.id, { folder: 'archive' });
                          onNotify('info', 'Moved message to Archive.');
                        }}
                        title="Archive"
                        className="p-1.5 opacity-75 hover:opacity-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                      >
                        <Archive className="w-4 h-4" />
                      </button>
                    )}

                    {selectedMessage.folder === 'spam' ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            void triageMailMessage(profile.uid, selectedMessage.id, { folder: 'inbox' });
                            onNotify('success', 'Moved message back to Inbox.');
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#211D70] bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer whitespace-nowrap"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          <span>Not Spam</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void deleteMailMessagePermanently(profile.uid, selectedMessage.id);
                            onNotify('info', 'Permanently deleted spam message.');
                          }}
                          className="px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 rounded-lg cursor-pointer whitespace-nowrap"
                        >
                          Delete Forever
                        </button>
                      </>
                    ) : selectedMessage.folder !== 'trash' ? (
                      <button
                        type="button"
                        onClick={() => {
                          void triageMailMessage(profile.uid, selectedMessage.id, { folder: 'trash' });
                          onNotify('info', 'Moved message to Trash.');
                        }}
                        title="Move to Trash"
                        className="p-1.5 opacity-75 hover:text-red-600 hover:bg-red-50 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          void deleteMailMessagePermanently(profile.uid, selectedMessage.id);
                          onNotify('info', 'Permanently deleted message.');
                        }}
                        className="px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 rounded-lg cursor-pointer whitespace-nowrap"
                      >
                        Delete Forever
                      </button>
                    )}

                    {/* Label Assignment Popover */}
                    {showLabelAssigner && (
                      <div className="absolute right-0 top-10 z-20 w-56 p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg shadow-lg space-y-2 text-xs">
                        <div className="font-semibold">Assign Labels</div>
                        {userLabels.length === 0 ? (
                          <div className="opacity-70 text-[11px]">
                            Use &ldquo;+ New Label&rdquo; above to create your first label.
                          </div>
                        ) : (
                          <div className="space-y-1">
                            {userLabels.map((lbl) => {
                              const parsed = parseLabelEntry(lbl);
                              const active = (selectedMessage.labels || []).some(
                                (m) => parseLabelEntry(m).name.toLowerCase() === parsed.name.toLowerCase()
                              );
                              return (
                                <label key={lbl} className="flex items-center gap-2 cursor-pointer py-0.5">
                                  <input
                                    type="checkbox"
                                    checked={active}
                                    onChange={() => void handleToggleMessageLabel(selectedMessage, lbl)}
                                    className="accent-teal-600"
                                  />
                                  <span
                                    className="w-2 h-2 rounded-xs"
                                    style={{ backgroundColor: parsed.color }}
                                  />
                                  <span className="truncate">{parsed.name}</span>
                                </label>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Snooze Popover */}
                    {showSnoozeMenu && (
                      <div className="absolute right-0 top-10 z-20 w-52 p-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg shadow-lg space-y-1 text-xs">
                        <div className="px-2 py-1 font-semibold opacity-75">Snooze Until</div>
                        <button
                          type="button"
                          onClick={() => void handleSnoozeOption(selectedMessage, 'later_today')}
                          className="w-full text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          Later Today (+3 hours)
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSnoozeOption(selectedMessage, 'tomorrow')}
                          className="w-full text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          Tomorrow 9:00 AM
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSnoozeOption(selectedMessage, 'next_week')}
                          className="w-full text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          Next Week (7 days)
                        </button>
                        {selectedMessage.snoozedUntil && (
                          <button
                            type="button"
                            onClick={() => void handleSnoozeOption(selectedMessage, 'unsnooze')}
                            className="w-full text-left px-2 py-1.5 rounded text-teal-700 dark:text-teal-400 font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            Unsnooze to Inbox
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Live Brevo Delivery & DNS Diagnostic Card */}
                {deliveryReport && deliveryReport.messageId === selectedMessage.id && (
                  <div className="mt-4 p-3.5 border border-slate-200 dark:border-slate-700 rounded-lg bg-slate-50/90 dark:bg-slate-900/80 space-y-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                        <Activity className="w-3.5 h-3.5 text-[#211D70] dark:text-[#F8C72E]" />
                        <span>Live Brevo SMTP Status for {selectedMessage.toEmail}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setDeliveryReport(null)}
                        className="text-[11px] text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
                      >
                        Dismiss
                      </button>
                    </div>

                    {deliveryReport.error && (
                      <div className="text-red-600 dark:text-red-400">{deliveryReport.error}</div>
                    )}

                    {deliveryReport.events.length === 0 ? (
                      <div className="text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded p-2.5">
                        No Brevo SMTP delivery events found yet for <span className="font-mono">{selectedMessage.toEmail}</span>. If Brevo accepted the request, it may be blocked/held by Brevo account verification or dropped due to DNS DMARC/SPF mismatch below.
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {deliveryReport.events.slice(0, 5).map((ev, idx) => {
                          const evLower = ev.event.toLowerCase();
                          const isFailure =
                            evLower.includes('bounce') ||
                            evLower.includes('block') ||
                            evLower.includes('error') ||
                            evLower.includes('spam') ||
                            evLower.includes('invalid');
                          const isDelivered = evLower === 'delivered' || evLower === 'opened' || evLower === 'clicks';
                          return (
                            <div
                              key={`${ev.messageId}-${ev.event}-${idx}`}
                              className={`p-2 rounded border flex flex-col gap-0.5 ${
                                isFailure
                                  ? 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
                                  : isDelivered
                                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                                  : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
                              }`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 font-medium">
                                <span className="inline-flex items-center gap-1.5 uppercase font-mono text-[11px]">
                                  {isDelivered ? (
                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                  ) : (
                                    <AlertTriangle className="w-3.5 h-3.5" />
                                  )}
                                  {ev.event}
                                </span>
                                <span className="text-[11px] font-mono opacity-75">{ev.date}</span>
                              </div>
                              <div className="text-[11px] opacity-85 truncate">
                                From {ev.from || selectedMessage.fromEmail} · {ev.subject}
                              </div>
                              {ev.reason && (
                                <div className="text-[11px] font-medium pt-0.5">
                                  Reason: {ev.reason}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {deliveryReport.diag?.issues && deliveryReport.diag.issues.length > 0 && (
                      <div className="p-2.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded space-y-1 text-amber-950 dark:text-amber-200">
                        <div className="font-semibold flex items-center gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                          <span>Domain Deliverability Warnings ({deliveryReport.diag.domain})</span>
                        </div>
                        <ul className="list-disc pl-4 space-y-1 text-[11px]">
                          {deliveryReport.diag.issues.map((issue, idx) => (
                            <li key={idx}>{issue}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}

                {/* Gemini AI Mail Copilot Bar */}
                <div className={`mt-4 p-3 border rounded-lg space-y-2.5 ${subBarClass}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-1.5 font-semibold text-[#211D70] dark:text-[#F8C72E]">
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>AI Mail Copilot</span>
                      {selectedMessage.aiPriority && (
                        <span className="ml-2 text-[11px] font-mono opacity-85">
                          · {selectedMessage.aiPriority.toUpperCase()} · {selectedMessage.aiCategory || 'general'}
                        </span>
                      )}
                    </div>

                    {hasAiAccess ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={aiBusyTask !== null}
                          onClick={() => void handleAiAssist('summarize')}
                          className="px-2.5 py-1 text-[11px] font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded cursor-pointer"
                        >
                          {aiBusyTask === 'summarize' ? 'Summarizing...' : 'Summarize'}
                        </button>
                        <button
                          type="button"
                          disabled={aiBusyTask !== null}
                          onClick={() => void handleAiAssist('triage')}
                          className="px-2.5 py-1 text-[11px] font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded cursor-pointer"
                        >
                          {aiBusyTask === 'triage' ? 'Triaging...' : 'Smart Triage'}
                        </button>
                        <select
                          value={aiTone}
                          onChange={(e) => setAiTone(e.target.value as 'concise' | 'clinical' | 'warm')}
                          className="px-2 py-1 text-[11px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded cursor-pointer"
                        >
                          <option value="concise">Concise</option>
                          <option value="clinical">Clinical</option>
                          <option value="warm">Warm</option>
                        </select>
                        <button
                          type="button"
                          disabled={aiBusyTask !== null}
                          onClick={() => void handleAiAssist('draft_reply')}
                          className="px-2.5 py-1 text-[11px] font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 rounded cursor-pointer"
                        >
                          {aiBusyTask === 'draft_reply' ? 'Drafting...' : 'Draft Reply'}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onOpenBilling?.()}
                        className="text-[11px] font-semibold text-[#211D70] dark:text-[#F8C72E] hover:underline cursor-pointer"
                      >
                        Pro / Team Feature — Upgrade to Unlock
                      </button>
                    )}
                  </div>

                  {selectedMessage.aiSummary && (
                    <div className="text-xs leading-relaxed pt-2 border-t border-slate-200/80 dark:border-slate-700/80">
                      <span className="font-semibold">AI Summary: </span>
                      {selectedMessage.aiSummary}
                    </div>
                  )}
                </div>

                {selectedMessage.folder === 'spam' && (
                  <div className="mt-4 p-3 bg-amber-50 border border-amber-200 rounded-lg flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900">
                    <div className="flex items-center gap-2">
                      <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0" />
                      <span>This message is in Spam. Be cautious with links or attachments from unverified senders.</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void triageMailMessage(profile.uid, selectedMessage.id, { folder: 'inbox' });
                        onNotify('success', 'Moved message back to Inbox.');
                      }}
                      className="px-3 py-1 bg-white border border-amber-300 text-amber-950 font-medium rounded hover:bg-amber-100 cursor-pointer whitespace-nowrap"
                    >
                      Report Not Spam
                    </button>
                  </div>
                )}

                {selectedMessage.attachmentNames.length > 0 && (
                  <div className={`mt-4 p-3 border rounded-lg space-y-2 ${subBarClass}`}>
                    <div className="flex items-center gap-1.5 text-xs font-medium">
                      <Paperclip className="w-3.5 h-3.5" />
                      <span>Attachments ({selectedMessage.attachmentNames.length})</span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {selectedMessage.attachmentNames.map((name, idx) => {
                        const driveId = selectedMessage.attachmentDriveIds[idx] || '';
                        const matchedDrive = driveFiles.find((f) => f.id === driveId);
                        return (
                          <button
                            key={`${name}-${idx}`}
                            type="button"
                            onClick={() => handleDownloadDriveAttachment(driveId, name)}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[#211D70] dark:text-[#F8C72E] hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5 shrink-0" />
                            <span className="truncate max-w-[220px]">{name}</span>
                            {matchedDrive && (
                              <span className="text-[10px] opacity-60 font-mono tabular-nums">
                                ({Math.max(1, Math.round((matchedDrive.sizeBytes || 0) / 1024))} KB)
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {selectedMessage.bodyHtml && (
                  <div className="mt-4 flex items-center justify-end text-[11px]">
                    <div className="inline-flex items-center border border-slate-200 dark:border-slate-700 rounded overflow-hidden">
                      <button
                        type="button"
                        onClick={() => setRenderHtmlMode('html')}
                        className={`px-2 py-0.5 cursor-pointer ${
                          renderHtmlMode === 'html' ? 'bg-[#211D70] text-white' : 'opacity-70'
                        }`}
                      >
                        Safe HTML
                      </button>
                      <button
                        type="button"
                        onClick={() => setRenderHtmlMode('text')}
                        className={`px-2 py-0.5 cursor-pointer ${
                          renderHtmlMode === 'text' ? 'bg-[#211D70] text-white' : 'opacity-70'
                        }`}
                      >
                        Plain Text
                      </button>
                    </div>
                  </div>
                )}

                {selectedMessage.bodyHtml && renderHtmlMode === 'html' ? (
                  <div
                    className="mail-html-body mt-4"
                    dangerouslySetInnerHTML={{
                      __html: sanitizeEmailHtml(selectedMessage.bodyHtml),
                    }}
                  />
                ) : (
                  <div className="mt-4 text-sm leading-relaxed whitespace-pre-wrap break-words">
                    {parseTextWithLinks(selectedMessage.bodyText).map((seg, idx) =>
                      seg.type === 'url' && seg.href ? (
                        <a
                          key={idx}
                          href={seg.href}
                          target="_blank"
                          rel="noopener noreferrer nofollow"
                          className="text-teal-700 dark:text-teal-300 underline underline-offset-2 break-all hover:opacity-80"
                        >
                          {seg.value}
                        </a>
                      ) : seg.type === 'email' && seg.href ? (
                        <a
                          key={idx}
                          href={seg.href}
                          className="text-[#211D70] dark:text-[#F8C72E] underline underline-offset-2 hover:opacity-80"
                        >
                          {seg.value}
                        </a>
                      ) : (
                        <React.Fragment key={idx}>{seg.value}</React.Fragment>
                      )
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
