import React, { useEffect, useRef, useState } from 'react';
import {
  Bold,
  Heading2,
  Italic,
  Link2,
  List,
  Paperclip,
  PenLine,
  Save,
  Send,
  X,
} from 'lucide-react';
import { htmlToPlainText, plainTextToSafeHtml, sanitizeEmailHtml } from '../lib/htmlSanitizer';
import { clampStr, LIMITS, randomId, REGEX } from '../lib/validators';
import {
  createMailMessage,
  dispatchMailViaApi,
  recordDeliveryLog,
  updateDraftAndMaybeSend,
  updateUserWorkspacePrefs,
} from '../lib/workspaceService';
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
  initialSubject?: string;
  initialBodyText?: string;
  initialBodyHtml?: string;
  onProfileSignatureSaved?: (signatureHtml: string) => void;
  onClose: () => void;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

const CLINICAL_TEMPLATES = [
  {
    id: 'appointment',
    label: 'Appointment Confirmation',
    subject: 'Appointment Confirmation — Sunmedx Clinic',
    html: '<p>Hello,</p><p>Your consultation appointment has been confirmed. Please arrive or join <strong>5 minutes prior</strong> to your scheduled slot.</p><ul><li>Bring recent lab reports or prescriptions if applicable.</li><li>Reply to this email if you need to reschedule.</li></ul><p>Warm regards,</p>',
  },
  {
    id: 'referral',
    label: 'Specialist Referral Follow-up',
    subject: 'Specialist Referral & Intake Instructions',
    html: '<p>Dear Colleague / Patient,</p><p>Please find the referral follow-up notes below:</p><blockquote>Summary of consultation and recommended next clinical step.</blockquote><p>Kindly confirm receipt at your convenience.</p>',
  },
  {
    id: 'lab_ready',
    label: 'Lab Results Ready',
    subject: 'Diagnostic Lab Report Available for Review',
    html: '<p>Hello,</p><p>Your recent diagnostic lab panel has been reviewed by our team. Please book a quick follow-up slot via our clinic scheduling link to discuss next steps.</p>',
  },
] as const;

export const ComposeModal: React.FC<ComposeModalProps> = ({
  profile,
  mailboxRoutes = [],
  driveFiles,
  serverStatus,
  defaultProvider,
  initialDraft,
  replyTo,
  initialAttachment,
  initialSubject,
  initialBodyText,
  initialBodyHtml,
  onProfileSignatureSaved,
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
    initialSubject ||
      initialDraft?.subject ||
      (replyTo ? (replyTo.subject.startsWith('Re:') ? replyTo.subject : `Re: ${replyTo.subject}`) : '')
  );

  const computedInitialText =
    initialBodyText ??
    initialDraft?.bodyText ??
    (replyTo
      ? `\n\n--- On ${replyTo.fromName} <${replyTo.fromEmail}> wrote ---\n${replyTo.bodyText}`
      : '');

  const computedInitialHtml = sanitizeEmailHtml(
    initialBodyHtml ||
      initialDraft?.bodyHtml ||
      (computedInitialText ? plainTextToSafeHtml(computedInitialText) : '<p></p>')
  );

  const [editorMode, setEditorMode] = useState<'html' | 'text'>('html');
  const [bodyText, setBodyText] = useState(computedInitialText);
  const [bodyHtml, setBodyHtml] = useState(computedInitialHtml);
  const editorRef = useRef<HTMLDivElement | null>(null);

  const [includeSignature, setIncludeSignature] = useState(Boolean(profile.signatureHtml));
  const [signatureDraft, setSignatureDraft] = useState(profile.signatureHtml || '');
  const [showSignatureEditor, setShowSignatureEditor] = useState(false);
  const [savingSignature, setSavingSignature] = useState(false);

  const [provider, setProvider] = useState<OutboundProvider>(defaultProvider);
  const [selectedDriveIds, setSelectedDriveIds] = useState<string[]>(() => {
    if (initialDraft?.attachmentDriveIds?.length) return initialDraft.attachmentDriveIds;
    if (initialAttachment) return [initialAttachment.id];
    return [];
  });
  const [showDrivePicker, setShowDrivePicker] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (editorMode === 'html' && editorRef.current) {
      editorRef.current.innerHTML = bodyHtml || '<p></p>';
    }
    // Sync initial/switched HTML into editor without clobbering mid-keystroke
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorMode]);

  const attachedFiles = driveFiles.filter((f) => selectedDriveIds.includes(f.id)).slice(0, 5);

  const syncFromRichEditor = () => {
    if (!editorRef.current) return;
    const raw = editorRef.current.innerHTML;
    const sanitized = sanitizeEmailHtml(raw);
    setBodyHtml(sanitized);
    setBodyText(htmlToPlainText(sanitized));
  };

  const applyFormat = (cmd: 'bold' | 'italic' | 'insertUnorderedList' | 'formatBlock', val?: string) => {
    if (editorMode !== 'html') return;
    editorRef.current?.focus();
    document.execCommand(cmd, false, val);
    syncFromRichEditor();
  };

  const handleInsertLink = () => {
    if (editorMode !== 'html') return;
    const url = window.prompt('Enter HTTPS URL (e.g. https://mail.sunmedx.sbs)');
    if (!url) return;
    const cleanUrl = url.trim();
    if (!/^https?:\/\//i.test(cleanUrl)) {
      setErrorMsg('Links must begin with https:// or http://');
      return;
    }
    editorRef.current?.focus();
    document.execCommand('createLink', false, cleanUrl);
    syncFromRichEditor();
  };

  const handleApplyTemplate = (tplId: string) => {
    const tpl = CLINICAL_TEMPLATES.find((t) => t.id === tplId);
    if (!tpl) return;
    if (!subject.trim()) setSubject(tpl.subject);
    const clean = sanitizeEmailHtml(tpl.html);
    setBodyHtml(clean);
    setBodyText(htmlToPlainText(clean));
    if (editorRef.current && editorMode === 'html') {
      editorRef.current.innerHTML = clean;
    }
  };

  const handleSaveSignature = async () => {
    setSavingSignature(true);
    try {
      const sanitizedSig = signatureDraft.trim()
        ? sanitizeEmailHtml(
            signatureDraft.includes('<') ? signatureDraft : plainTextToSafeHtml(signatureDraft)
          )
        : '';
      await updateUserWorkspacePrefs(profile.uid, { signatureHtml: sanitizedSig });
      setSignatureDraft(sanitizedSig);
      setIncludeSignature(Boolean(sanitizedSig));
      onProfileSignatureSaved?.(sanitizedSig);
      setShowSignatureEditor(false);
      onNotify('success', sanitizedSig ? 'Saved HTML email signature.' : 'Cleared email signature.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save signature.');
    } finally {
      setSavingSignature(false);
    }
  };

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

  const getComposedBodies = () => {
    const baseHtml =
      editorMode === 'html'
        ? sanitizeEmailHtml(editorRef.current?.innerHTML || bodyHtml)
        : sanitizeEmailHtml(plainTextToSafeHtml(bodyText));
    const sigHtml =
      includeSignature && signatureDraft.trim()
        ? sanitizeEmailHtml(
            `<hr /><div class="sunmedx-signature">${
              signatureDraft.includes('<') ? signatureDraft : plainTextToSafeHtml(signatureDraft)
            }</div>`
          )
        : '';
    const finalHtml = clampStr(`${baseHtml}${sigHtml}`, LIMITS.BODY_HTML_MAX);
    const basePlain = editorMode === 'html' ? htmlToPlainText(baseHtml) : bodyText;
    const sigPlain = sigHtml ? `\n\n-- \n${htmlToPlainText(sigHtml)}` : '';
    const finalText = clampStr(`${basePlain}${sigPlain}`, LIMITS.BODY_MAX);
    return { finalHtml, finalText };
  };

  const handleSaveDraft = async () => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const { finalHtml, finalText } = getComposedBodies();
      const cleanTo = clampStr(toEmail || 'draft@' + profile.activeDomain, LIMITS.EMAIL_MAX);
      const cleanSubject = clampStr(subject || '(Untitled Draft)', LIMITS.SUBJECT_MAX);
      const attachmentNames = attachedFiles.map((f) => f.name);
      const attachmentDriveIds = attachedFiles.map((f) => f.id);

      if (initialDraft && initialDraft.folder === 'drafts') {
        await updateDraftAndMaybeSend(profile.uid, initialDraft.id, {
          folder: 'drafts',
          toEmail: cleanTo,
          subject: cleanSubject,
          snippet: finalText.replace(/\s+/g, ' '),
          bodyText: finalText,
          bodyHtml: finalHtml,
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
          snippet: finalText.replace(/\s+/g, ' '),
          bodyText: finalText,
          bodyHtml: finalHtml,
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

    const { finalHtml, finalText } = getComposedBodies();
    const cleanFromEmail = clampStr(fromEmail || defaultFromEmail, LIMITS.EMAIL_MAX);
    const cleanFromName = clampStr(fromName || profile.displayName || 'Sunmedx Mail', LIMITS.NAME_MAX);
    const cleanTo = clampStr(toEmail, LIMITS.EMAIL_MAX);
    const cleanSubject = clampStr(subject, LIMITS.SUBJECT_MAX);

    if (!REGEX.EMAIL.test(cleanFromEmail)) {
      setErrorMsg('Please enter a valid From email address (e.g. info@mail.sunmedx.sbs).');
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
        text: `${finalText}${driveSummary}`,
        html: finalHtml,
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
          snippet: finalText.replace(/\s+/g, ' '),
          bodyText: finalText,
          bodyHtml: finalHtml,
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
          snippet: finalText.replace(/\s+/g, ' '),
          bodyText: finalText,
          bodyHtml: finalHtml,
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
    <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-end sm:items-center justify-center p-0 sm:p-6">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 sm:rounded-xl w-full max-w-2xl flex flex-col max-h-[92vh] shadow-xl">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
              {replyTo ? 'Reply to Message' : initialDraft ? 'Edit Draft' : 'New Message'}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 font-mono">From: {fromEmail}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close composer"
            className="p-2 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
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
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">From Name</label>
              <input
                type="text"
                required
                value={fromName}
                onChange={(e) => setFromName(e.target.value)}
                placeholder="Sunmedx Mail"
                className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
              />
            </div>
            <div>
              <div className="flex items-center justify-between mb-1 gap-2">
                <label className="text-xs font-medium text-slate-600 dark:text-slate-300">From Email</label>
                <div className="flex flex-wrap items-center gap-2 text-[11px] justify-end">
                  {mailboxRoutes
                    .filter((r) => r.status === 'active')
                    .slice(0, 3)
                    .map((r) => (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => setFromEmail(r.email)}
                        className="text-[#211D70] dark:text-[#F8C72E] hover:underline cursor-pointer font-mono"
                      >
                        {r.email}
                      </button>
                    ))}
                  {mailboxRoutes.length === 0 && (
                    <button
                      type="button"
                      onClick={() => setFromEmail(`${profile.senderLocalPart}@mail.sunmedx.sbs`)}
                      className="text-[#211D70] dark:text-[#F8C72E] hover:underline cursor-pointer"
                    >
                      @mail.sunmedx.sbs
                    </button>
                  )}
                </div>
              </div>
              <input
                type="email"
                required
                value={fromEmail}
                onChange={(e) => setFromEmail(e.target.value)}
                placeholder={defaultFromEmail}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-200 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">To</label>
              <input
                type="email"
                required
                value={toEmail}
                onChange={(e) => setToEmail(e.target.value)}
                placeholder="patient@example.com"
                className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">Outbound Relay</label>
              <select
                value={provider}
                onChange={(e) => setProvider(e.target.value as OutboundProvider)}
                className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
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
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">Subject</label>
            <input
              type="text"
              required
              maxLength={LIMITS.SUBJECT_MAX}
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Appointment confirmation or update"
              className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
            />
          </div>

          {/* Rich HTML Composer Toolbar & Mode Switch */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-t-lg">
              <div className="flex flex-wrap items-center gap-1">
                {editorMode === 'html' && (
                  <>
                    <button
                      type="button"
                      onClick={() => applyFormat('bold')}
                      title="Bold"
                      className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 rounded cursor-pointer"
                    >
                      <Bold className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => applyFormat('italic')}
                      title="Italic"
                      className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 rounded cursor-pointer"
                    >
                      <Italic className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => applyFormat('formatBlock', 'h3')}
                      title="Heading"
                      className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 rounded cursor-pointer"
                    >
                      <Heading2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => applyFormat('insertUnorderedList')}
                      title="Bullet List"
                      className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 rounded cursor-pointer"
                    >
                      <List className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={handleInsertLink}
                      title="Insert Link"
                      className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 rounded cursor-pointer"
                    >
                      <Link2 className="w-3.5 h-3.5" />
                    </button>
                  </>
                )}
                <select
                  value=""
                  onChange={(e) => {
                    if (e.target.value) handleApplyTemplate(e.target.value);
                  }}
                  className="ml-1 px-2 py-1 text-[11px] border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-900 dark:text-slate-200 rounded cursor-pointer"
                >
                  <option value="">Clinical Templates...</option>
                  {CLINICAL_TEMPLATES.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => {
                    if (editorMode === 'html') {
                      syncFromRichEditor();
                      setEditorMode('text');
                    } else {
                      const nextHtml = sanitizeEmailHtml(plainTextToSafeHtml(bodyText));
                      setBodyHtml(nextHtml);
                      setEditorMode('html');
                    }
                  }}
                  className="px-2 py-1 font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 rounded cursor-pointer"
                >
                  {editorMode === 'html' ? 'Rich HTML' : 'Plain Text'}
                </button>
              </div>
            </div>

            {editorMode === 'html' ? (
              <div
                ref={editorRef}
                contentEditable
                suppressContentEditableWarning
                onInput={syncFromRichEditor}
                className="mail-html-body min-h-[180px] max-h-72 overflow-y-auto px-3.5 py-2.5 text-sm border border-t-0 border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-b-lg focus:outline-none"
              />
            ) : (
              <textarea
                rows={8}
                maxLength={LIMITS.BODY_MAX}
                value={bodyText}
                onChange={(e) => {
                  setBodyText(e.target.value);
                  setBodyHtml(sanitizeEmailHtml(plainTextToSafeHtml(e.target.value)));
                }}
                placeholder="Write your message..."
                className="w-full px-3 py-2.5 text-sm border border-t-0 border-slate-200 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 rounded-b-lg focus:outline-none leading-relaxed resize-y"
              />
            )}
          </div>

          {/* Signature Controls */}
          <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeSignature}
                  onChange={(e) => setIncludeSignature(e.target.checked)}
                  className="accent-teal-600"
                />
                <span>Include Saved Signature</span>
              </label>
              <button
                type="button"
                onClick={() => setShowSignatureEditor((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#211D70] dark:text-[#F8C72E] hover:underline cursor-pointer"
              >
                <PenLine className="w-3 h-3" />
                <span>{showSignatureEditor ? 'Hide Signature Editor' : 'Edit Signature'}</span>
              </button>
            </div>
            {showSignatureEditor && (
              <div className="space-y-2 pt-1">
                <textarea
                  rows={3}
                  maxLength={LIMITS.SIGNATURE_HTML_MAX}
                  value={signatureDraft}
                  onChange={(e) => setSignatureDraft(e.target.value)}
                  placeholder="Dr. Priya Nair, MD&#10;Sunmedx Telehealth Clinic · mail.sunmedx.sbs"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-950 dark:text-slate-100 rounded"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={savingSignature}
                    onClick={handleSaveSignature}
                    className="px-3 py-1 text-[11px] font-semibold text-white bg-[#211D70] hover:bg-[#2F3A95] rounded cursor-pointer"
                  >
                    {savingSignature ? 'Saving...' : 'Save Default Signature'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {attachedFiles.length > 0 && (
            <div className="border border-slate-200 dark:border-slate-700 rounded-lg p-3 space-y-2 bg-slate-50 dark:bg-slate-800/60">
              <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
                Attached Drive Files ({attachedFiles.length}/5)
              </div>
              <div className="divide-y divide-slate-200 dark:divide-slate-700">
                {attachedFiles.map((file) => (
                  <div key={file.id} className="py-1.5 flex items-center justify-between gap-2 text-xs">
                    <span className="text-slate-800 dark:text-slate-200 truncate">{file.name}</span>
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
            <div className="border border-slate-200 dark:border-slate-700 rounded-lg p-3 space-y-2 bg-white dark:bg-slate-950">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-200">Select from Sunmedx Drive</span>
                <button
                  type="button"
                  onClick={() => setShowDrivePicker(false)}
                  className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
                >
                  Done
                </button>
              </div>
              {driveFiles.length === 0 ? (
                <p className="text-xs text-slate-500">No files in Cloud Drive yet.</p>
              ) : (
                <div className="max-h-36 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                  {driveFiles.map((file) => {
                    const checked = selectedDriveIds.includes(file.id);
                    return (
                      <label
                        key={file.id}
                        className="py-1.5 flex items-center justify-between gap-2 text-xs cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800 px-1 rounded"
                      >
                        <span className="flex items-center gap-2 truncate">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleAttachment(file.id)}
                            className="accent-teal-600"
                          />
                          <span className="text-slate-800 dark:text-slate-200 truncate">{file.name}</span>
                        </span>
                        <span className="text-slate-400 shrink-0">{file.folder}</span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowDrivePicker((prev) => !prev)}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                <Paperclip className="w-3.5 h-3.5" />
                <span>Attach Drive File</span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={handleSaveDraft}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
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
