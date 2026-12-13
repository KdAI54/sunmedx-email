import React, { useState } from 'react';
import { Paperclip, Send, Save, X } from 'lucide-react';
import {
  createMailMessage,
  dispatchMailViaApi,
  recordDeliveryLog,
  updateDraftAndMaybeSend,
} from '../lib/workspaceService';
import { clampStr, LIMITS, randomId, REGEX } from '../lib/validators';
import type {
  DriveFile,
  MailboxRoute,
  MailMessage,
  MailServerStatus,
  OutboundProvider,
  UserProfile,
} from '../types/workspace';

interface ComposeModalProps {
  profile: UserProfile;
  mailboxRoutes?: MailboxRoute[];
  driveFiles: DriveFile[];
  serverStatus: MailServerStatus;
  defaultProvider: OutboundProvider;
  initialDraft?: MailMessage | null;
  replyTo?: MailMessage | null;
  initialAttachment?: DriveFile | null;
  onClose: () => void;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

export const ComposeModal: React.FC<ComposeModalProps> = ({
  profile,
  mailboxRoutes = [],
  driveFiles,
  serverStatus,
  defaultProvider,
  initialDraft,
  replyTo,
  initialAttachment,
  onClose,
  onNotify,
}) => {
  const defaultFromEmail = `${profile.senderLocalPart}@${profile.activeDomain}`;
  const [fromName, setFromName] = useState(profile.displayName || 'Sunmedx Mail');
  const [fromEmail, setFromEmail] = useState(initialDraft?.fromEmail || defaultFromEmail);
  const [toEmail, setToEmail] = useState(
    initialDraft?.toEmail || (replyTo ? replyTo.fromEmail : '')
  );
  const [subject, setSubject] = useState(
    initialDraft?.subject ||
      (replyTo ? (replyTo.subject.startsWith('Re:') ? replyTo.subject : `Re: ${replyTo.subject}`) : '')
  );
  const [bodyText, setBodyText] = useState(
    initialDraft?.bodyText ||
      (replyTo
        ? `\n\n--- On ${replyTo.fromName} <${replyTo.fromEmail}> wrote ---\n${replyTo.bodyText}`
        : '')
  );
  const [provider, setProvider] = useState<OutboundProvider>(defaultProvider);
  const [selectedDriveIds, setSelectedDriveIds] = useState<string[]>(() => {
    if (initialDraft?.attachmentDriveIds?.length) return initialDraft.attachmentDriveIds;
    if (initialAttachment) return [initialAttachment.id];
    return [];
  });
  const [showDrivePicker, setShowDrivePicker] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const attachedFiles = driveFiles.filter((f) => selectedDriveIds.includes(f.id)).slice(0, 5);

  const toggleAttachment = (fileId: string) => {
    setSelectedDriveIds((prev) => {
      if (prev.includes(fileId)) return prev.filter((id) => id !== fileId);
      if (prev.length >= 5) {
        setErrorMsg('Up to 5 Drive attachments are allowed per message.');
        return prev;
      }
      return [...prev, fileId];
    });
  };

  const handleSaveDraft = async () => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const cleanTo = clampStr(toEmail || 'draft@' + profile.activeDomain, LIMITS.EMAIL_MAX);
      const cleanSubject = clampStr(subject || '(Untitled Draft)', LIMITS.SUBJECT_MAX);
      const cleanBody = clampStr(bodyText, LIMITS.BODY_MAX);
      const attachmentNames = attachedFiles.map((f) => f.name);
      const attachmentDriveIds = attachedFiles.map((f) => f.id);

      if (initialDraft && initialDraft.folder === 'drafts') {
        await updateDraftAndMaybeSend(profile.uid, initialDraft.id, {
          folder: 'drafts',
          toEmail: cleanTo,
          subject: cleanSubject,
          snippet: cleanBody.replace(/\s+/g, ' '),
          bodyText: cleanBody,
          deliveryStatus: 'draft',
          attachmentNames,
          attachmentDriveIds,
          isRead: true,
        });
      } else {
        await createMailMessage(profile.uid, {
          folder: 'drafts',
          threadId: replyTo?.threadId || randomId('thr'),
          fromEmail,
          fromName: profile.displayName,
          toEmail: cleanTo,
          subject: cleanSubject,
          snippet: cleanBody.replace(/\s+/g, ' '),
          bodyText: cleanBody,
          isRead: true,
          isStarred: false,
          deliveryStatus: 'draft',
          attachmentNames,
          attachmentDriveIds,
        });
      }
      onNotify('info', 'Saved draft to Drafts folder.');
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save draft.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const cleanFromEmail = clampStr(fromEmail || defaultFromEmail, LIMITS.EMAIL_MAX);
    const cleanFromName = clampStr(fromName || profile.displayName || 'Sunmedx Mail', LIMITS.NAME_MAX);
    const cleanTo = clampStr(toEmail, LIMITS.EMAIL_MAX);
    const cleanSubject = clampStr(subject, LIMITS.SUBJECT_MAX);
    const cleanBody = clampStr(bodyText, LIMITS.BODY_MAX);

    if (!REGEX.EMAIL.test(cleanFromEmail)) {
      setErrorMsg('Please enter a valid From email address (e.g. info@sunmedx.sbs).');
      return;
    }
    if (!REGEX.EMAIL.test(cleanTo)) {
      setErrorMsg('Please enter a valid recipient email address.');
      return;
    }
    if (!cleanSubject) {
      setErrorMsg('Please enter an email subject.');
      return;
    }

    setSubmitting(true);
    try {
      const driveSummary =
        attachedFiles.length > 0
          ? `\n\nAttachments from Sunmedx Drive:\n${attachedFiles
              .map((f) => `- ${f.name}${f.isPublic ? ` (${window.location.origin}/share/${f.shareSlug})` : ''}`)
              .join('\n')}`
          : '';

      const dispatchResult = await dispatchMailViaApi({
        provider,
        fromName: cleanFromName,
        fromEmail: cleanFromEmail,
        to: cleanTo,
        subject: cleanSubject,
        text: `${cleanBody}${driveSummary}`,
        attachments: attachedFiles.map((f) => ({
          filename: f.name,
          contentText: f.contentText,
        })),
      });

      if (!dispatchResult.ok) {
        await recordDeliveryLog(profile.uid, {
          provider:
            provider === 'brevo'
              ? 'brevo'
              : provider === 'cloudflare'
              ? 'cloudflare'
              : 'resend',
          direction: 'outbound',
          recipient: cleanTo,
          subject: cleanSubject,
          status: 'failed',
          detail: dispatchResult.error || 'Provider rejected request.',
        });
        setErrorMsg(dispatchResult.error || 'Failed to send email.');
        setSubmitting(false);
        return;
      }

      const deliveryStatus =
        dispatchResult.providerUsed === 'resend'
          ? 'sent_resend'
          : dispatchResult.providerUsed === 'brevo'
          ? 'sent_brevo'
          : dispatchResult.providerUsed === 'cloudflare'
          ? 'sent_cloudflare'
          : 'sent_local';

      const attachmentNames = attachedFiles.map((f) => f.name);
      const attachmentDriveIds = attachedFiles.map((f) => f.id);

      if (initialDraft && initialDraft.folder === 'drafts') {
        await updateDraftAndMaybeSend(profile.uid, initialDraft.id, {
          folder: 'sent',
          toEmail: cleanTo,
          subject: cleanSubject,
          snippet: cleanBody.replace(/\s+/g, ' '),
          bodyText: cleanBody,
          deliveryStatus,
          attachmentNames,
          attachmentDriveIds,
          isRead: true,
        });
      } else {
        await createMailMessage(profile.uid, {
          folder: 'sent',
          threadId: replyTo?.threadId || randomId('thr'),
          fromEmail: cleanFromEmail,
          fromName: cleanFromName,
          toEmail: cleanTo,
          subject: cleanSubject,
          snippet: cleanBody.replace(/\s+/g, ' '),
          bodyText: cleanBody,
          isRead: true,
          isStarred: false,
          deliveryStatus,
          attachmentNames,
          attachmentDriveIds,
        });
      }

      await recordDeliveryLog(profile.uid, {
        provider: dispatchResult.providerUsed || 'local_sandbox',
        direction: 'outbound',
        recipient: cleanTo,
        subject: cleanSubject,
        status: dispatchResult.mode === 'live' ? 'delivered' : 'sandbox',
        detail: dispatchResult.detail || 'Message stored in Sent.',
      });

      onNotify(
        'success',
        dispatchResult.mode === 'live'
          ? `Sent via ${
              dispatchResult.providerUsed === 'brevo'
                ? 'Brevo'
                : dispatchResult.providerUsed === 'cloudflare'
                ? 'Cloudflare Email'
                : 'Resend'
            } to ${cleanTo}`
          : `Saved to Sent (${dispatchResult.detail || 'sandbox mode'})`
      );
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to send email.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/25 flex items-end sm:items-center justify-center p-0 sm:p-6">
      <div className="bg-white border border-slate-200 sm:rounded-xl w-full max-w-2xl flex flex-col max-h-[90vh] shadow-xl">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900">
              {replyTo ? 'Reply to Message' : initialDraft ? 'Edit Draft' : 'New Message'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 font-mono">From: {fromEmail}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close composer"
            className="p-2 text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSend} className="flex-1 overflow-y-auto p-5 space-y-4">
          {errorMsg && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
              {errorMsg}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">From Name</label>
              <input
                type="text"
                required
                value={fromName}
                onChange={(e) => setFromName(e.target.value)}
                placeholder="Sunmedx Mail"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
              />
            </div>
            <div>
              <div className="flex items-center justify-between mb-1 gap-2">
                <label className="text-xs font-medium text-slate-600">From Email</label>
                <div className="flex flex-wrap items-center gap-2 text-[11px] justify-end">
                  {mailboxRoutes
                    .filter((r) => r.status === 'active')
                    .slice(0, 3)
                    .map((r) => (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => setFromEmail(r.email)}
                        className="text-[#211D70] hover:underline cursor-pointer font-mono"
                      >
                        {r.email}
                      </button>
                    ))}
                  {mailboxRoutes.length === 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() => setFromEmail(`${profile.senderLocalPart}@sunmedx.sbs`)}
                        className="text-[#211D70] hover:underline cursor-pointer"
                      >
                        @sunmedx.sbs
                      </button>
                      <button
                        type="button"
                        onClick={() => setFromEmail(`${profile.senderLocalPart}@mail.sunmedx.sbs`)}
                        className="text-[#211D70] hover:underline cursor-pointer"
                      >
                        @mail.sunmedx.sbs
                      </button>
                    </>
                  )}
                </div>
              </div>
              <input
                type="email"
                required
                value={fromEmail}
                onChange={(e) => setFromEmail(e.target.value)}
                placeholder={defaultFromEmail}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-600 mb-1">To</label>
              <input
                type="email"
                required
                value={toEmail}
                onChange={(e) => setToEmail(e.target.value)}
                placeholder="patient@example.com"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Outbound Relay</label>
              <select
                value={provider}
                onChange={(e) => setProvider(e.target.value as OutboundProvider)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-[#211D70]"
              >
                <option value="auto">
                  Auto (
                  {serverStatus.resendConfigured
                    ? 'Resend'
                    : serverStatus.brevoConfigured
                    ? 'Brevo'
                    : serverStatus.cloudflareEmailConfigured
                    ? 'Cloudflare'
                    : 'Sandbox'}
                  )
                </option>
                <option value="brevo">
                  Brevo {serverStatus.brevoConfigured ? '(Key Ready)' : '(Sandbox)'}
                </option>
                <option value="cloudflare">
                  Cloudflare Email {serverStatus.cloudflareEmailConfigured ? '(Binding Ready)' : '(Workers Only)'}
                </option>
                <option value="resend">
                  Resend {serverStatus.resendConfigured ? '(Key Ready)' : '(Sandbox)'}
                </option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Subject</label>
            <input
              type="text"
              required
              maxLength={LIMITS.SUBJECT_MAX}
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Appointment confirmation or update"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Message</label>
            <textarea
              rows={8}
              maxLength={LIMITS.BODY_MAX}
              value={bodyText}
              onChange={(e) => setBodyText(e.target.value)}
              placeholder="Write your message..."
              className="w-full px-3 py-2.5 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70] leading-relaxed resize-y"
            />
          </div>

          {attachedFiles.length > 0 && (
            <div className="border border-slate-200 rounded-lg p-3 space-y-2 bg-slate-50">
              <div className="text-xs font-medium text-slate-700">Attached Drive Files ({attachedFiles.length}/5)</div>
              <div className="divide-y divide-slate-200">
                {attachedFiles.map((file) => (
                  <div key={file.id} className="py-1.5 flex items-center justify-between gap-2 text-xs">
                    <span className="text-slate-800 truncate">{file.name}</span>
                    <button
                      type="button"
                      onClick={() => toggleAttachment(file.id)}
                      className="text-slate-500 hover:text-red-600 whitespace-nowrap cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {showDrivePicker && (
            <div className="border border-slate-200 rounded-lg p-3 space-y-2 bg-white">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-700">Select from Sunmedx Drive</span>
                <button
                  type="button"
                  onClick={() => setShowDrivePicker(false)}
                  className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
                >
                  Done
                </button>
              </div>
              {driveFiles.length === 0 ? (
                <p className="text-xs text-slate-500">No files in Cloud Drive yet.</p>
              ) : (
                <div className="max-h-36 overflow-y-auto divide-y divide-slate-100">
                  {driveFiles.map((file) => {
                    const checked = selectedDriveIds.includes(file.id);
                    return (
                      <label
                        key={file.id}
                        className="py-1.5 flex items-center justify-between gap-2 text-xs cursor-pointer hover:bg-slate-50 px-1 rounded"
                      >
                        <span className="flex items-center gap-2 truncate">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleAttachment(file.id)}
                            className="accent-teal-600"
                          />
                          <span className="text-slate-800 truncate">{file.name}</span>
                        </span>
                        <span className="text-slate-400 shrink-0">{file.folder}</span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="pt-2 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowDrivePicker((prev) => !prev)}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                <Paperclip className="w-3.5 h-3.5" />
                <span>Attach Drive File</span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={handleSaveDraft}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>Save Draft</span>
              </button>
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-60 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Send className="w-4 h-4" />
              <span>{submitting ? 'Sending...' : 'Send Message'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
