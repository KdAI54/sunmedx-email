import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bold,
  BookmarkPlus,
  ChevronDown,
  ChevronUp,
  FilePlus2,
  Heading2,
  Italic,
  LayoutTemplate,
  Link2,
  List,
  Maximize2,
  Minimize2,
  Paperclip,
  Save,
  Send,
  Settings2,
  X,
} from 'lucide-react';
import { htmlToPlainText, plainTextToSafeHtml, sanitizeEmailHtml } from '../lib/htmlSanitizer';
import {
  BUILTIN_EMAIL_TEMPLATES,
  getFormattedToday,
  hasMergeTags,
  interpolateTemplate,
  MERGE_TAGS,
} from '../lib/templates';
import { clampStr, formatBytes, LIMITS, randomId, REGEX } from '../lib/validators';
import {
  createDriveFile,
  createMailMessage,
  dispatchMailViaApi,
  incrementEmailTemplateUsage,
  recordDeliveryLog,
  updateDraftAndMaybeSend,
  updateUserWorkspacePrefs,
} from '../lib/workspaceService';
import type {
  Contact,
  DriveFile,
  EmailTemplate,
  MailboxRoute,
  MailMessage,
  MailServerStatus,
  OutboundProvider,
  UserProfile,
} from '../types/workspace';
import { TemplateLibraryModal, type TemplateLibraryDraft } from './TemplateLibraryModal';

interface ComposeModalProps {
  profile: UserProfile;
  mailboxRoutes?: MailboxRoute[];
  driveFiles: DriveFile[];
  templates?: EmailTemplate[];
  contacts?: Contact[];
  serverStatus: MailServerStatus;
  defaultProvider: OutboundProvider;
  initialDraft?: MailMessage | null;
  replyTo?: MailMessage | null;
  initialAttachment?: DriveFile | null;
  initialToEmail?: string;
  initialSubject?: string;
  initialBodyText?: string;
  initialBodyHtml?: string;
  onProfileSignatureSaved?: (signatureHtml: string, displayName?: string) => void;
  onClose: () => void;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

interface LocalAttachmentItem {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  contentText: string;
}

const MAX_ATTACHMENTS = 5;
const MAX_LOCAL_FILE_BYTES = 3_500_000;

export const ComposeModal: React.FC<ComposeModalProps> = ({
  profile,
  mailboxRoutes = [],
  driveFiles,
  templates = [],
  contacts = [],
  serverStatus,
  defaultProvider,
  initialDraft,
  replyTo,
  initialAttachment,
  initialToEmail,
  initialSubject,
  initialBodyText,
  initialBodyHtml,
  onProfileSignatureSaved,
  onClose,
  onNotify,
}) => {
  const defaultFromEmail = `${profile.senderLocalPart}@${profile.activeDomain}`;
  const [isFullScreen, setIsFullScreen] = useState(true);
  const [showSettings, setShowSettings] = useState(false);

  const [fromName, setFromName] = useState(profile.displayName || 'Sunmedx Mail');
  const [fromEmail, setFromEmail] = useState(initialDraft?.fromEmail || defaultFromEmail);
  const [toEmail, setToEmail] = useState(
    initialToEmail || initialDraft?.toEmail || (replyTo ? replyTo.fromEmail : '')
  );
  const [subject, setSubject] = useState(
    initialSubject ||
      initialDraft?.subject ||
      (replyTo ? (replyTo.subject.startsWith('Re:') ? replyTo.subject : `Re: ${replyTo.subject}`) : '')
  );

  // Keep user's active reply/message text clean and separate from quoted history
  const startingText = initialBodyText ?? initialDraft?.bodyText ?? '';
  const startingHtml = sanitizeEmailHtml(
    initialBodyHtml ||
      initialDraft?.bodyHtml ||
      (startingText ? plainTextToSafeHtml(startingText) : '')
  );

  const [editorMode, setEditorMode] = useState<'html' | 'text'>('html');
  const [bodyText, setBodyText] = useState(startingText);
  const [bodyHtml, setBodyHtml] = useState(startingHtml);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const toInputRef = useRef<HTMLInputElement | null>(null);
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [includeQuotedReply, setIncludeQuotedReply] = useState(Boolean(replyTo));
  const [showQuotedPreview, setShowQuotedPreview] = useState(false);

  const [includeSignature, setIncludeSignature] = useState(Boolean(profile.signatureHtml));
  const [signatureDraft, setSignatureDraft] = useState(profile.signatureHtml || '');
  const [savingPrefs, setSavingPrefs] = useState(false);

  const [provider, setProvider] = useState<OutboundProvider>(defaultProvider);
  const [selectedDriveIds, setSelectedDriveIds] = useState<string[]>(() => {
    if (initialDraft?.attachmentDriveIds?.length) return initialDraft.attachmentDriveIds;
    if (initialAttachment) return [initialAttachment.id];
    return [];
  });
  const [localAttachments, setLocalAttachments] = useState<LocalAttachmentItem[]>([]);
  const [showDrivePicker, setShowDrivePicker] = useState(false);

  const [showLinkInput, setShowLinkInput] = useState(false);
  const [linkUrlInput, setLinkUrlInput] = useState('');
  const [linkLabelInput, setLinkLabelInput] = useState('');
  const savedRangeRef = useRef<Range | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Template library & merge-tag state
  const [showTemplateLibrary, setShowTemplateLibrary] = useState(false);
  const [templateEditorDraft, setTemplateEditorDraft] = useState<TemplateLibraryDraft | null>(null);
  const [mergeNameOverride, setMergeNameOverride] = useState('');
  const [mergeCompanyOverride, setMergeCompanyOverride] = useState('');
  const [resolveTagsOnSend, setResolveTagsOnSend] = useState(true);
  const subjectInputRef = useRef<HTMLInputElement | null>(null);
  const [activeMergeTarget, setActiveMergeTarget] = useState<'subject' | 'body'>('body');

  const allTemplates = useMemo(
    () => [...templates, ...BUILTIN_EMAIL_TEMPLATES],
    [templates]
  );

  const matchedContact = useMemo(() => {
    const clean = toEmail.trim().toLowerCase();
    if (!clean) return null;
    return contacts.find((c) => c.email.trim().toLowerCase() === clean) || null;
  }, [contacts, toEmail]);

  const effectiveMergeContext = useMemo(
    () => ({
      name:
        mergeNameOverride.trim() ||
        matchedContact?.name ||
        replyTo?.fromName ||
        '',
      company: mergeCompanyOverride.trim() || matchedContact?.company || '',
      email: toEmail.trim() || matchedContact?.email || replyTo?.fromEmail || '',
      senderName: fromName.trim() || profile.displayName || 'Sunmedx Care Team',
      date: getFormattedToday(),
    }),
    [mergeNameOverride, mergeCompanyOverride, matchedContact, replyTo, toEmail, fromName, profile.displayName]
  );

  const activeDraftContainsMergeTags = useMemo(
    () => hasMergeTags(subject) || hasMergeTags(bodyHtml) || hasMergeTags(bodyText),
    [subject, bodyHtml, bodyText]
  );

  // Populate rich HTML editor on mount or mode switch without clobbering active typing
  useEffect(() => {
    if (editorMode === 'html' && editorRef.current) {
      editorRef.current.innerHTML = bodyHtml || '';
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorMode]);

  // Auto-focus typing surface immediately when Reply or New Message opens
  useEffect(() => {
    const raf = window.requestAnimationFrame(() => {
      if (replyTo || initialDraft || toEmail) {
        if (editorMode === 'html') {
          editorRef.current?.focus();
        } else {
          textAreaRef.current?.focus();
        }
      } else {
        toInputRef.current?.focus();
      }
    });
    return () => window.cancelAnimationFrame(raf);
    // Run once on initial modal mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const attachedDriveFiles = driveFiles.filter((f) => selectedDriveIds.includes(f.id));
  const totalAttachmentCount = attachedDriveFiles.length + localAttachments.length;

  const readRichEditorState = (): { html: string; text: string } => {
    if (!editorRef.current) return { html: bodyHtml, text: bodyText };
    const raw = editorRef.current.innerHTML;
    const sanitized = sanitizeEmailHtml(raw);
    const plain = htmlToPlainText(sanitized);
    return { html: sanitized, text: plain };
  };

  const handleSwitchMode = () => {
    if (editorMode === 'html') {
      const { html, text } = readRichEditorState();
      setBodyHtml(html);
      setBodyText(text);
      setEditorMode('text');
    } else {
      const nextHtml = sanitizeEmailHtml(plainTextToSafeHtml(bodyText));
      setBodyHtml(nextHtml);
      setEditorMode('html');
    }
  };

  const applyFormat = (cmd: 'bold' | 'italic' | 'insertUnorderedList' | 'formatBlock', val?: string) => {
    if (editorMode !== 'html') return;
    editorRef.current?.focus();
    document.execCommand(cmd, false, val);
    const { html, text } = readRichEditorState();
    setBodyHtml(html);
    setBodyText(text);
  };

  const openLinkPopover = () => {
    if (editorMode !== 'html') return;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && editorRef.current?.contains(sel.anchorNode)) {
      savedRangeRef.current = sel.getRangeAt(0).cloneRange();
      setLinkLabelInput(sel.toString());
    } else {
      savedRangeRef.current = null;
      setLinkLabelInput('');
    }
    setLinkUrlInput('https://');
    setShowLinkInput((prev) => !prev);
  };

  const handleConfirmInsertLink = () => {
    if (editorMode !== 'html') return;
    const cleanUrl = linkUrlInput.trim();
    if (!/^https?:\/\/\S+/i.test(cleanUrl)) {
      setErrorMsg('Links must begin with https:// or http://');
      return;
    }
    setErrorMsg(null);
    editorRef.current?.focus();
    const sel = window.getSelection();
    if (savedRangeRef.current && sel) {
      sel.removeAllRanges();
      sel.addRange(savedRangeRef.current);
    }
    const label = linkLabelInput.trim();
    if (label && (!sel || sel.isCollapsed)) {
      const safeAnchor = `<a href="${cleanUrl.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer nofollow">${label
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')}</a>`;
      document.execCommand('insertHTML', false, safeAnchor);
    } else {
      document.execCommand('createLink', false, cleanUrl);
    }
    setShowLinkInput(false);
    setLinkUrlInput('');
    setLinkLabelInput('');
    const { html, text } = readRichEditorState();
    setBodyHtml(html);
    setBodyText(text);
  };

  const handleApplyTemplateObject = (tpl: EmailTemplate) => {
    setSubject(tpl.subject);
    const cleanHtml = sanitizeEmailHtml(tpl.bodyHtml || plainTextToSafeHtml(tpl.bodyText));
    const cleanText = tpl.bodyText || htmlToPlainText(cleanHtml);
    setBodyHtml(cleanHtml);
    setBodyText(cleanText);
    if (editorRef.current && editorMode === 'html') {
      editorRef.current.innerHTML = cleanHtml;
      editorRef.current.focus();
    }
    setShowTemplateLibrary(false);
    setTemplateEditorDraft(null);
    void incrementEmailTemplateUsage(profile.uid, tpl);
    onNotify('info', `Applied template "${tpl.name}".`);
  };

  const handleApplyTemplate = (tplId: string) => {
    const tpl = allTemplates.find((t) => t.id === tplId);
    if (!tpl) return;
    handleApplyTemplateObject(tpl);
  };

  const handleInsertMergeTag = (token: string) => {
    if (activeMergeTarget === 'subject' && subjectInputRef.current) {
      const el = subjectInputRef.current;
      const start = el.selectionStart ?? subject.length;
      const end = el.selectionEnd ?? subject.length;
      const next = `${subject.slice(0, start)}${token}${subject.slice(end)}`;
      setSubject(next);
      window.requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + token.length, start + token.length);
      });
      return;
    }

    if (editorMode === 'html' && editorRef.current) {
      editorRef.current.focus();
      document.execCommand('insertText', false, token);
      const { html, text } = readRichEditorState();
      setBodyHtml(html);
      setBodyText(text);
      return;
    }

    const el = textAreaRef.current;
    const start = el?.selectionStart ?? bodyText.length;
    const end = el?.selectionEnd ?? bodyText.length;
    const next = `${bodyText.slice(0, start)}${token}${bodyText.slice(end)}`;
    setBodyText(next);
    setBodyHtml(sanitizeEmailHtml(plainTextToSafeHtml(next)));
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const handleOpenSaveAsTemplate = () => {
    const activeState =
      editorMode === 'html'
        ? readRichEditorState()
        : { html: sanitizeEmailHtml(plainTextToSafeHtml(bodyText)), text: bodyText };
    setTemplateEditorDraft({
      category: 'clinical',
      subject: subject.trim(),
      bodyHtml: activeState.html,
      bodyText: activeState.text,
    });
    setShowTemplateLibrary(true);
  };

  const handleSaveSettings = async () => {
    setSavingPrefs(true);
    setErrorMsg(null);
    try {
      const cleanName = clampStr(fromName, LIMITS.NAME_MAX) || profile.displayName || 'Sunmedx Mail';
      const sanitizedSig = signatureDraft.trim()
        ? sanitizeEmailHtml(
            signatureDraft.includes('<') ? signatureDraft : plainTextToSafeHtml(signatureDraft)
          )
        : '';
      await updateUserWorkspacePrefs(profile.uid, {
        displayName: cleanName,
        signatureHtml: sanitizedSig,
      });
      setFromName(cleanName);
      setSignatureDraft(sanitizedSig);
      setIncludeSignature(Boolean(sanitizedSig));
      onProfileSignatureSaved?.(sanitizedSig, cleanName);
      setShowSettings(false);
      onNotify('success', 'Saved sender name and default email signature.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save composer settings.');
    } finally {
      setSavingPrefs(false);
    }
  };

  const toggleDriveAttachment = (fileId: string) => {
    setSelectedDriveIds((prev) => {
      if (prev.includes(fileId)) return prev.filter((id) => id !== fileId);
      if (prev.length + localAttachments.length >= MAX_ATTACHMENTS) {
        setErrorMsg(`Up to ${MAX_ATTACHMENTS} attachments are allowed per message.`);
        return prev;
      }
      setErrorMsg(null);
      return [...prev, fileId];
    });
  };

  const handleLocalFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    const remainingSlots = MAX_ATTACHMENTS - totalAttachmentCount;
    if (remainingSlots <= 0) {
      setErrorMsg(`Up to ${MAX_ATTACHMENTS} attachments are allowed per message.`);
      return;
    }

    const picked = files.slice(0, remainingSlots);
    const added: LocalAttachmentItem[] = [];
    for (const file of picked) {
      if (file.size > MAX_LOCAL_FILE_BYTES) {
        setErrorMsg(`"${file.name}" exceeds the 3.5 MB attachment limit.`);
        continue;
      }
      const mimeType = file.type || 'application/octet-stream';
      let contentText = '';
      if (
        mimeType.startsWith('text/') ||
        /\.(txt|md|csv|json)$/i.test(file.name)
      ) {
        contentText = await file.text();
      } else {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const chunkSize = 0x8000;
        let bin = '';
        for (let i = 0; i < bytes.length; i += chunkSize) {
          bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        contentText = `data:${mimeType};base64,${btoa(bin)}`;
      }
      added.push({
        id: randomId('att'),
        filename: clampStr(file.name, LIMITS.FILE_NAME_MAX) || 'attachment',
        mimeType,
        sizeBytes: file.size,
        contentText,
      });
    }
    if (added.length > 0) {
      setErrorMsg(null);
      setLocalAttachments((prev) => [...prev, ...added].slice(0, MAX_ATTACHMENTS));
    }
  };

  const removeLocalAttachment = (id: string) => {
    setLocalAttachments((prev) => prev.filter((item) => item.id !== id));
  };

  const buildQuotedReply = () => {
    if (!replyTo || !includeQuotedReply) {
      return { quoteHtml: '', quoteText: '' };
    }
    const cleanOriginalText = (replyTo.bodyText || htmlToPlainText(replyTo.bodyHtml || ''))
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 6000);
    const headerLine = `On ${replyTo.fromName || replyTo.fromEmail} wrote:`;
    const quoteText = `\n\n--- ${headerLine} ---\n${cleanOriginalText}`;
    const quoteHtml = sanitizeEmailHtml(
      `<hr /><p><strong>${headerLine.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</strong></p><blockquote>${plainTextToSafeHtml(
        cleanOriginalText,
        { linkifyUrls: false, linkifyEmails: false }
      )}</blockquote>`
    );
    return { quoteHtml, quoteText };
  };

  const getComposedBodies = () => {
    const activeState = editorMode === 'html' ? readRichEditorState() : { html: plainTextToSafeHtml(bodyText), text: bodyText };
    const baseHtml = sanitizeEmailHtml(activeState.html) || '<p></p>';
    const basePlain = activeState.text || '';

    const sigHtml =
      includeSignature && signatureDraft.trim()
        ? sanitizeEmailHtml(
            `<hr /><div class="sunmedx-signature">${
              signatureDraft.includes('<') ? signatureDraft : plainTextToSafeHtml(signatureDraft)
            }</div>`
          )
        : '';
    const sigPlain = sigHtml ? `\n\n-- \n${htmlToPlainText(sigHtml)}` : '';

    const { quoteHtml, quoteText } = buildQuotedReply();

    const finalHtml = clampStr(`${baseHtml}${sigHtml}${quoteHtml}`, LIMITS.BODY_HTML_MAX);
    const finalText = clampStr(`${basePlain}${sigPlain}${quoteText}`, LIMITS.BODY_MAX);
    return { finalHtml, finalText };
  };

  const persistLocalAttachmentsToDrive = async (): Promise<{
    attachmentNames: string[];
    attachmentDriveIds: string[];
  }> => {
    const names: string[] = attachedDriveFiles.map((f) => f.name);
    const driveIds: string[] = attachedDriveFiles.map((f) => f.id);

    for (const local of localAttachments) {
      names.push(local.filename);
      if (local.contentText.length <= LIMITS.FILE_CONTENT_MAX && local.sizeBytes <= LIMITS.FILE_BYTES_MAX) {
        try {
          const savedId = await createDriveFile(profile.uid, {
            name: local.filename,
            folder: 'Mail Attachments',
            mimeType: local.mimeType,
            sizeBytes: local.sizeBytes,
            contentText: local.contentText,
            isPublic: false,
          });
          driveIds.push(savedId);
        } catch {
          // Keep attachment filename even if Drive mirror skips
        }
      }
    }

    return {
      attachmentNames: names.slice(0, MAX_ATTACHMENTS),
      attachmentDriveIds: driveIds.slice(0, MAX_ATTACHMENTS),
    };
  };

  const handleSaveDraft = async () => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const { finalHtml, finalText } = getComposedBodies();
      const cleanTo = clampStr(toEmail || 'draft@' + profile.activeDomain, LIMITS.EMAIL_MAX);
      const cleanSubject = clampStr(subject || '(Untitled Draft)', LIMITS.SUBJECT_MAX);
      const { attachmentNames, attachmentDriveIds } = await persistLocalAttachmentsToDrive();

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
          fromName: clampStr(fromName, LIMITS.NAME_MAX) || profile.displayName,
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

    const rawComposed = getComposedBodies();
    const shouldResolve = resolveTagsOnSend && (hasMergeTags(subject) || hasMergeTags(rawComposed.finalHtml) || hasMergeTags(rawComposed.finalText));
    const finalHtml = shouldResolve
      ? clampStr(sanitizeEmailHtml(interpolateTemplate(rawComposed.finalHtml, effectiveMergeContext, true)), LIMITS.BODY_HTML_MAX)
      : rawComposed.finalHtml;
    const finalText = shouldResolve
      ? clampStr(interpolateTemplate(rawComposed.finalText, effectiveMergeContext, false), LIMITS.BODY_MAX)
      : rawComposed.finalText;
    const cleanFromEmail = clampStr(fromEmail || defaultFromEmail, LIMITS.EMAIL_MAX);
    const cleanFromName = clampStr(fromName || profile.displayName || 'Sunmedx Mail', LIMITS.NAME_MAX);
    const cleanTo = clampStr(toEmail, LIMITS.EMAIL_MAX);
    const cleanSubject = clampStr(
      shouldResolve ? interpolateTemplate(subject, effectiveMergeContext, false) : subject,
      LIMITS.SUBJECT_MAX
    );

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
    if (!finalText.trim()) {
      setErrorMsg('Please write a message before sending.');
      return;
    }

    setSubmitting(true);
    try {
      const dispatchAttachments = [
        ...attachedDriveFiles.map((f) => ({
          filename: f.name,
          contentText: f.contentText,
          mimeType: f.mimeType,
        })),
        ...localAttachments.map((f) => ({
          filename: f.filename,
          contentText: f.contentText,
          mimeType: f.mimeType,
        })),
      ].slice(0, MAX_ATTACHMENTS);

      const dispatchResult = await dispatchMailViaApi({
        provider,
        fromName: cleanFromName,
        fromEmail: cleanFromEmail,
        to: cleanTo,
        subject: cleanSubject,
        text: finalText,
        html: finalHtml,
        attachments: dispatchAttachments,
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

      const { attachmentNames, attachmentDriveIds } = await persistLocalAttachmentsToDrive();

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
        detail: dispatchResult.detail || 'Message queued with relay.',
      });

      onNotify(
        'success',
        dispatchResult.mode === 'live'
          ? `Queued via ${
              dispatchResult.providerUsed === 'brevo'
                ? 'Brevo'
                : dispatchResult.providerUsed === 'cloudflare'
                ? 'Cloudflare Email'
                : 'Resend'
            } for ${cleanTo} — use Check Delivery in Sent to verify final SMTP delivery.`
          : `Saved to Sent (${dispatchResult.detail || 'sandbox mode'})`
      );
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to send email.');
    } finally {
      setSubmitting(false);
    }
  };

  const activeProviderLabel =
    provider === 'auto'
      ? `Auto (${
          serverStatus.resendConfigured
            ? 'Resend'
            : serverStatus.brevoConfigured
            ? 'Brevo'
            : serverStatus.cloudflareEmailConfigured
            ? 'Cloudflare'
            : 'Sandbox'
        })`
      : provider === 'brevo'
      ? 'Brevo'
      : provider === 'cloudflare'
      ? 'Cloudflare Email'
      : 'Resend';

  return (
    <div
      className={`fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center ${
        isFullScreen ? 'p-0 sm:p-3' : 'p-0 sm:p-6'
      }`}
    >
      <div
        className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col shadow-xl overflow-hidden ${
          isFullScreen
            ? 'w-full h-full sm:rounded-xl'
            : 'w-full max-w-3xl h-full sm:h-[88vh] sm:rounded-xl'
        }`}
      >
        {/* Pinned Header */}
        <div className="shrink-0 px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 bg-slate-50/70 dark:bg-slate-950/60">
          <div className="min-w-0">
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white truncate">
              {replyTo ? 'Reply to Message' : initialDraft ? 'Edit Draft' : 'New Message'}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">
              <span>{fromName}</span>{' '}
              <span className="font-mono">&lt;{fromEmail}&gt;</span>
              <span aria-hidden="true"> · </span>
              <span>Relay: {activeProviderLabel}</span>
            </p>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setShowSettings((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer whitespace-nowrap ${
                showSettings
                  ? 'bg-[#211D70] text-white border-[#211D70]'
                  : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Settings2 className="w-3.5 h-3.5" />
              <span>Settings</span>
            </button>
            <button
              type="button"
              onClick={() => setIsFullScreen((v) => !v)}
              title={isFullScreen ? 'Compact Window' : 'Full Screen'}
              aria-label={isFullScreen ? 'Compact Window' : 'Full Screen'}
              className="p-2 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
            >
              {isFullScreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close composer"
              className="p-2 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <form onSubmit={handleSend} className="flex-1 min-h-0 flex flex-col overflow-hidden">
          {errorMsg && (
            <div className="shrink-0 mx-5 mt-3 p-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300">
              {errorMsg}
            </div>
          )}

          {/* Collapsible Sender, Relay & Signature Settings Panel */}
          {showSettings && (
            <div className="shrink-0 mx-5 mt-3 p-4 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-lg space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                  Sender, Relay & Signature Settings
                </h3>
                <button
                  type="button"
                  onClick={() => setShowSettings(false)}
                  className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
                >
                  Close Settings
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    From Name
                  </label>
                  <input
                    type="text"
                    required
                    value={fromName}
                    onChange={(e) => setFromName(e.target.value)}
                    placeholder="Sunmedx Mail"
                    className="w-full px-3 py-1.5 text-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1 gap-2">
                    <label className="text-xs font-medium text-slate-600 dark:text-slate-300">
                      From Email
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      {mailboxRoutes
                        .filter((r) => r.status === 'active')
                        .slice(0, 2)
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
                    </div>
                  </div>
                  <input
                    type="email"
                    required
                    value={fromEmail}
                    onChange={(e) => setFromEmail(e.target.value)}
                    placeholder={defaultFromEmail}
                    className="w-full px-3 py-1.5 text-sm font-mono border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    Outbound Relay
                  </label>
                  <select
                    value={provider}
                    onChange={(e) => setProvider(e.target.value as OutboundProvider)}
                    className="w-full px-3 py-1.5 text-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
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

              <div className="space-y-2 pt-1 border-t border-slate-200 dark:border-slate-700">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeSignature}
                      onChange={(e) => setIncludeSignature(e.target.checked)}
                      className="accent-teal-600"
                    />
                    <span>Include Signature on Outgoing Mail</span>
                  </label>
                  <button
                    type="button"
                    disabled={savingPrefs}
                    onClick={handleSaveSettings}
                    className="px-3 py-1.5 text-xs font-semibold text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg cursor-pointer"
                  >
                    {savingPrefs ? 'Saving...' : 'Save Sender & Signature Defaults'}
                  </button>
                </div>
                <textarea
                  rows={2}
                  maxLength={LIMITS.SIGNATURE_HTML_MAX}
                  value={signatureDraft}
                  onChange={(e) => setSignatureDraft(e.target.value)}
                  placeholder="Dr. Priya Nair, MD&#10;Sunmedx Telehealth Clinic"
                  className="w-full px-3 py-1.5 text-xs font-mono border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>
            </div>
          )}

          {/* Compact To & Subject Header */}
          <div className="shrink-0 px-5 pt-3 pb-2 space-y-2 border-b border-slate-200/80 dark:border-slate-800">
            <div className="flex items-center gap-3">
              <label className="w-16 text-xs font-medium text-slate-500 dark:text-slate-400 shrink-0">
                To
              </label>
              <input
                ref={toInputRef}
                type="email"
                required
                value={toEmail}
                onChange={(e) => setToEmail(e.target.value)}
                placeholder="patient@example.com"
                className="flex-1 px-2.5 py-1.5 text-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
              />
            </div>

            <div className="flex items-center gap-3">
              <label className="w-16 text-xs font-medium text-slate-500 dark:text-slate-400 shrink-0">
                Subject
              </label>
              <input
                ref={subjectInputRef}
                type="text"
                required
                maxLength={LIMITS.SUBJECT_MAX}
                value={subject}
                onFocus={() => setActiveMergeTarget('subject')}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="Appointment confirmation or update"
                className="flex-1 px-2.5 py-1.5 text-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
              />
            </div>
          </div>

          {/* Main Flexible Writing Area */}
          <div className="flex-1 min-h-0 flex flex-col px-5 py-3 overflow-hidden">
            {/* Formatting Toolbar */}
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-t-lg">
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
                      onClick={openLinkPopover}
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
                  className="ml-1 px-2 py-1 text-[11px] border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-900 dark:text-slate-200 rounded cursor-pointer max-w-[165px]"
                >
                  <option value="">Quick Template...</option>
                  {templates.length > 0 && (
                    <optgroup label="My Saved Templates">
                      {templates.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="Built-in Starters">
                    {BUILTIN_EMAIL_TEMPLATES.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </optgroup>
                </select>

                <button
                  type="button"
                  onClick={() => {
                    setTemplateEditorDraft(null);
                    setShowTemplateLibrary(true);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-[#211D70] dark:text-[#F8C72E] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded cursor-pointer"
                >
                  <LayoutTemplate className="w-3 h-3" />
                  <span>Library{templates.length > 0 ? ` (${templates.length})` : ''}</span>
                </button>

                <button
                  type="button"
                  onClick={handleOpenSaveAsTemplate}
                  title="Save current subject and body as a reusable template"
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded cursor-pointer"
                >
                  <BookmarkPlus className="w-3 h-3" />
                  <span className="hidden sm:inline">Save Template</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="hidden lg:inline text-[10px] text-slate-400">Merge:</span>
                {MERGE_TAGS.map((tag) => (
                  <button
                    key={tag.key}
                    type="button"
                    onClick={() => handleInsertMergeTag(tag.token)}
                    title={`Insert ${tag.token} (${tag.description}) into ${activeMergeTarget}`}
                    className="px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 hover:border-[#211D70] hover:text-[#211D70] dark:hover:text-[#F8C72E] rounded cursor-pointer"
                  >
                    {tag.token}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={handleSwitchMode}
                  className="ml-1 px-2.5 py-1 font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 rounded cursor-pointer"
                >
                  {editorMode === 'html' ? 'Rich HTML' : 'Plain Text'}
                </button>
              </div>
            </div>

            {activeDraftContainsMergeTags && (
              <div className="shrink-0 px-3 py-2 bg-amber-50/70 dark:bg-amber-950/30 border-x border-b border-amber-200/80 dark:border-amber-900/60 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex items-center gap-1.5 font-medium text-amber-900 dark:text-amber-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={resolveTagsOnSend}
                      onChange={(e) => setResolveTagsOnSend(e.target.checked)}
                      className="accent-[#211D70]"
                    />
                    <span>
                      Auto-fill merge tags on send
                      {matchedContact ? ` (matched ${matchedContact.name})` : ''}
                    </span>
                  </label>
                  <input
                    type="text"
                    value={mergeNameOverride}
                    onChange={(e) => setMergeNameOverride(e.target.value)}
                    placeholder={matchedContact?.name || replyTo?.fromName || 'Recipient name'}
                    className="w-36 px-2 py-0.5 text-[11px] bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800 rounded"
                  />
                  <input
                    type="text"
                    value={mergeCompanyOverride}
                    onChange={(e) => setMergeCompanyOverride(e.target.value)}
                    placeholder={matchedContact?.company || 'Company / clinic'}
                    className="w-36 px-2 py-0.5 text-[11px] bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800 rounded"
                  />
                </div>
                <span className="text-[10px] text-amber-800/80 dark:text-amber-300/80 truncate max-w-[260px]">
                  Subject: {interpolateTemplate(subject || '(empty)', effectiveMergeContext, false)}
                </span>
              </div>
            )}

            {showLinkInput && editorMode === 'html' && (
              <div className="shrink-0 px-3 py-2 bg-slate-50 dark:bg-slate-900 border-x border-b border-slate-200 dark:border-slate-700 flex flex-wrap items-center gap-2 text-xs">
                <input
                  type="url"
                  value={linkUrlInput}
                  onChange={(e) => setLinkUrlInput(e.target.value)}
                  placeholder="https://mail.sunmedx.sbs"
                  className="flex-1 min-w-[180px] px-2.5 py-1 border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 rounded"
                />
                <input
                  type="text"
                  value={linkLabelInput}
                  onChange={(e) => setLinkLabelInput(e.target.value)}
                  placeholder="Link text (optional)"
                  className="w-44 px-2.5 py-1 border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 rounded"
                />
                <button
                  type="button"
                  onClick={handleConfirmInsertLink}
                  className="px-3 py-1 font-semibold text-white bg-[#211D70] hover:bg-[#2F3A95] rounded cursor-pointer"
                >
                  Insert
                </button>
                <button
                  type="button"
                  onClick={() => setShowLinkInput(false)}
                  className="px-2 py-1 text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}

            {/* Editor Surface */}
            {editorMode === 'html' ? (
              <div
                ref={editorRef}
                contentEditable
                suppressContentEditableWarning
                data-placeholder={replyTo ? 'Write your reply here...' : 'Write your message...'}
                onFocus={() => setActiveMergeTarget('body')}
                onInput={() => {
                  const { html, text } = readRichEditorState();
                  setBodyHtml(html);
                  setBodyText(text);
                }}
                onClick={() => editorRef.current?.focus()}
                className="compose-rich-editor mail-html-body flex-1 min-h-[180px] overflow-y-auto px-4 py-3 text-sm border border-t-0 border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-b-lg focus:outline-none"
              />
            ) : (
              <textarea
                ref={textAreaRef}
                maxLength={LIMITS.BODY_MAX}
                value={bodyText}
                onFocus={() => setActiveMergeTarget('body')}
                onChange={(e) => setBodyText(e.target.value)}
                placeholder={replyTo ? 'Write your reply here...' : 'Write your message...'}
                className="flex-1 min-h-[180px] w-full px-4 py-3 text-sm border border-t-0 border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-b-lg focus:outline-none leading-relaxed resize-none"
              />
            )}

            {/* Clean Collapsible Quoted Reply Option */}
            {replyTo && (
              <div className="shrink-0 mt-2.5 border border-slate-200 dark:border-slate-800 rounded-lg bg-slate-50/70 dark:bg-slate-900/60 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeQuotedReply}
                      onChange={(e) => setIncludeQuotedReply(e.target.checked)}
                      className="accent-teal-600"
                    />
                    <span>Include original message from {replyTo.fromName || replyTo.fromEmail}</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowQuotedPreview((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[#211D70] dark:text-[#F8C72E] hover:underline cursor-pointer"
                  >
                    <span>{showQuotedPreview ? 'Hide Original' : 'Preview Original'}</span>
                    {showQuotedPreview ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                  </button>
                </div>
                {showQuotedPreview && (
                  <div className="mt-2 pt-2 border-t border-slate-200 dark:border-slate-800 max-h-28 overflow-y-auto text-[11px] text-slate-600 dark:text-slate-400 whitespace-pre-wrap">
                    {replyTo.bodyText}
                  </div>
                )}
              </div>
            )}

            {/* Attached Files Strip */}
            {(attachedDriveFiles.length > 0 || localAttachments.length > 0) && (
              <div className="shrink-0 mt-2.5 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 bg-slate-50 dark:bg-slate-800/60 flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-200 mr-1">
                  Attachments ({totalAttachmentCount}/{MAX_ATTACHMENTS}):
                </span>
                {attachedDriveFiles.map((file) => (
                  <span
                    key={file.id}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                  >
                    <span className="truncate max-w-[180px] text-slate-800 dark:text-slate-200">{file.name}</span>
                    <button
                      type="button"
                      onClick={() => toggleDriveAttachment(file.id)}
                      className="text-slate-400 hover:text-red-600 cursor-pointer"
                      aria-label={`Remove ${file.name}`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
                {localAttachments.map((file) => (
                  <span
                    key={file.id}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                  >
                    <span className="truncate max-w-[180px] text-slate-800 dark:text-slate-200">{file.filename}</span>
                    <span className="text-[10px] text-slate-400 font-mono tabular-nums">
                      ({formatBytes(file.sizeBytes)})
                    </span>
                    <button
                      type="button"
                      onClick={() => removeLocalAttachment(file.id)}
                      className="text-slate-400 hover:text-red-600 cursor-pointer"
                      aria-label={`Remove ${file.filename}`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* Drive Picker Popover */}
            {showDrivePicker && (
              <div className="shrink-0 mt-2.5 border border-slate-200 dark:border-slate-700 rounded-lg p-3 space-y-2 bg-white dark:bg-slate-950">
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
                  <div className="max-h-32 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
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
                              onChange={() => toggleDriveAttachment(file.id)}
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
          </div>

          {/* Pinned Footer Actions */}
          <div className="shrink-0 px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                onChange={handleLocalFilesSelected}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                <FilePlus2 className="w-3.5 h-3.5" />
                <span>Attach File</span>
              </button>
              <button
                type="button"
                onClick={() => setShowDrivePicker((prev) => !prev)}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                <Paperclip className="w-3.5 h-3.5" />
                <span>Attach Drive</span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={handleSaveDraft}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>Save Draft</span>
              </button>
              <label className="hidden md:inline-flex items-center gap-1.5 ml-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeSignature}
                  onChange={(e) => setIncludeSignature(e.target.checked)}
                  className="accent-teal-600"
                />
                <span>Signature</span>
              </label>
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-2 px-5 py-2 text-sm font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-60 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Send className="w-4 h-4" />
              <span>{submitting ? 'Sending...' : 'Send Message'}</span>
            </button>
          </div>
        </form>
      </div>

      {showTemplateLibrary && (
        <TemplateLibraryModal
          uid={profile.uid}
          senderName={fromName || profile.displayName}
          mode="compose"
          customTemplates={templates}
          sampleRecipient={{
            name: effectiveMergeContext.name || undefined,
            company: effectiveMergeContext.company || undefined,
            email: effectiveMergeContext.email || undefined,
          }}
          startInEditor={Boolean(templateEditorDraft)}
          initialDraft={templateEditorDraft}
          onApplyTemplate={handleApplyTemplateObject}
          onClose={() => {
            setShowTemplateLibrary(false);
            setTemplateEditorDraft(null);
          }}
          onNotify={onNotify}
        />
      )}
    </div>
  );
};
