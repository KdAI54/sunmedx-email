import React, { useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  CheckCircle2,
  Download,
  Edit3,
  FileSpreadsheet,
  LayoutTemplate,
  Loader2,
  MailCheck,
  Plus,
  RefreshCw,
  Send,
  Tag,
  Trash2,
  Upload,
  UserCheck,
  Users,
  UserX,
  X,
} from 'lucide-react';
import { htmlToPlainText, plainTextToSafeHtml, sanitizeEmailHtml } from '../lib/htmlSanitizer';
import {
  BUILTIN_EMAIL_TEMPLATES,
  getFormattedToday,
  interpolateTemplate,
  MERGE_TAGS,
} from '../lib/templates';
import { formatTimestamp, LIMITS, randomId, REGEX } from '../lib/validators';
import {
  deleteContact,
  importContactsCsvBatch,
  incrementEmailTemplateUsage,
  markContactsLastContacted,
  recordDeliveryLog,
  saveCampaignRecord,
  saveContact,
  sendCampaignBatchViaApi,
  updateCampaignRecord,
  updateContactSubscription,
} from '../lib/workspaceService';
import type {
  Campaign,
  Contact,
  EmailTemplate,
  MailboxRoute,
  MailServerStatus,
  OutboundProvider,
  UserProfile,
} from '../types/workspace';
import { TemplateLibraryModal, type TemplateLibraryDraft } from './TemplateLibraryModal';

interface ContactsMarketingViewProps {
  profile: UserProfile;
  contacts: Contact[];
  campaigns: Campaign[];
  templates?: EmailTemplate[];
  mailboxRoutes: MailboxRoute[];
  serverStatus: MailServerStatus;
  searchQuery: string;
  loading: boolean;
  onSyncOptOuts: () => Promise<void>;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

type ContactsTab = 'audience' | 'campaign' | 'history';

interface ParsedCsvTable {
  headers: string[];
  rows: string[][];
}

function parseCsvText(raw: string): ParsedCsvTable {
  const clean = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!clean) return { headers: [], rows: [] };

  const firstLine = clean.split('\n')[0] || '';
  const commaCount = (firstLine.match(/,/g) || []).length;
  const semiCount = (firstLine.match(/;/g) || []).length;
  const tabCount = (firstLine.match(/\t/g) || []).length;
  const delimiter = tabCount > commaCount && tabCount > semiCount ? '\t' : semiCount > commaCount ? ';' : ',';

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      if (row.some((v) => v.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((v) => v.length > 0)) rows.push(row);

  if (rows.length === 0) return { headers: [], rows: [] };
  const headers = rows[0].map((h, idx) => h || `Column ${idx + 1}`);
  return { headers, rows: rows.slice(1) };
}

function autoDetectCsvColumn(headers: string[], candidates: string[]): number {
  const lowered = headers.map((h) => h.trim().toLowerCase());
  for (const cand of candidates) {
    const exact = lowered.findIndex((h) => h === cand);
    if (exact >= 0) return exact;
  }
  for (const cand of candidates) {
    const partial = lowered.findIndex((h) => h.includes(cand));
    if (partial >= 0) return partial;
  }
  return -1;
}

export const ContactsMarketingView: React.FC<ContactsMarketingViewProps> = ({
  profile,
  contacts,
  campaigns,
  templates = [],
  mailboxRoutes,
  serverStatus,
  searchQuery,
  loading,
  onSyncOptOuts,
  onNotify,
}) => {
  const [activeTab, setActiveTab] = useState<ContactsTab>('audience');
  const [selectedTag, setSelectedTag] = useState<string>('all');
  const [subFilter, setSubFilter] = useState<'all' | 'subscribed' | 'unsubscribed'>('all');
  const [localSearch, setLocalSearch] = useState('');
  const [syncingOptOuts, setSyncingOptOuts] = useState(false);

  // Add/Edit contact modal
  const [contactModalOpen, setContactModalOpen] = useState(false);
  const [editingContact, setEditingContact] = useState<Contact | null>(null);
  const [formEmail, setFormEmail] = useState('');
  const [formName, setFormName] = useState('');
  const [formCompany, setFormCompany] = useState('');
  const [formTags, setFormTags] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [formSubscribed, setFormSubscribed] = useState(true);
  const [savingContact, setSavingContact] = useState(false);

  // CSV Import modal
  const [csvModalOpen, setCsvModalOpen] = useState(false);
  const [csvRawText, setCsvRawText] = useState('');
  const [csvBatchTag, setCsvBatchTag] = useState('clinic-leads');
  const [csvEmailCol, setCsvEmailCol] = useState(0);
  const [csvNameCol, setCsvNameCol] = useState(1);
  const [csvCompanyCol, setCsvCompanyCol] = useState(2);
  const [csvTagsCol, setCsvTagsCol] = useState(-1);
  const [csvNotesCol, setCsvNotesCol] = useState(-1);
  const [importingCsv, setImportingCsv] = useState(false);

  // Broadcast Campaign Builder
  const ownedActiveSenders = useMemo(() => {
    const active = mailboxRoutes
      .filter((r) => r.ownerUid === profile.uid && r.status === 'active' && !r.email.endsWith('@sunmedx.sbs'))
      .map((r) => r.email);
    const fallback =
      profile.activeDomain && profile.activeDomain !== 'sunmedx.sbs'
        ? `${profile.senderLocalPart}@${profile.activeDomain}`
        : `${profile.senderLocalPart}@mail.sunmedx.sbs`;
    return Array.from(new Set(active.length > 0 ? active : [fallback]));
  }, [mailboxRoutes, profile.activeDomain, profile.senderLocalPart, profile.uid]);

  const [campaignName, setCampaignName] = useState('Clinic Monthly Check-in');
  const [campaignSegment, setCampaignSegment] = useState<string>('all');
  const [campaignFromEmail, setCampaignFromEmail] = useState<string>(ownedActiveSenders[0] || '');
  const [campaignProvider, setCampaignProvider] = useState<OutboundProvider>('auto');
  const [campaignSubject, setCampaignSubject] = useState('Quick update for {{name}} at {{company}}');
  const [campaignHtml, setCampaignHtml] = useState(
    '<p>Hello {{name}},</p><p>We have new consultation slots open this week at Sunmedx Clinic. Reply directly to this email if you would like us to reserve a time for {{company}}.</p><p>Warm regards,<br/>Sunmedx Care Team</p>'
  );
  const [campaignText, setCampaignText] = useState(
    'Hello {{name}},\n\nWe have new consultation slots open this week at Sunmedx Clinic. Reply directly to this email if you would like us to reserve a time for {{company}}.\n\nWarm regards,\nSunmedx Care Team'
  );
  const [editorMode, setEditorMode] = useState<'html' | 'text'>('html');
  const [includeUnsubscribe, setIncludeUnsubscribe] = useState(true);
  const [sendingCampaign, setSendingCampaign] = useState(false);
  const [showTemplateLibrary, setShowTemplateLibrary] = useState(false);
  const [templateEditorDraft, setTemplateEditorDraft] = useState<TemplateLibraryDraft | null>(null);
  const campaignSubjectInputRef = useRef<HTMLInputElement | null>(null);
  const campaignBodyAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const [batchProgress, setBatchProgress] = useState<{
    total: number;
    processed: number;
    sent: number;
    skipped: number;
    failed: number;
    lastNote: string;
  } | null>(null);

  const allCampaignTemplates = useMemo(
    () => [...templates, ...BUILTIN_EMAIL_TEMPLATES],
    [templates]
  );

  const handleApplyCampaignTemplate = (tpl: EmailTemplate) => {
    setCampaignSubject(tpl.subject);
    const cleanHtml = sanitizeEmailHtml(tpl.bodyHtml || plainTextToSafeHtml(tpl.bodyText));
    const cleanText = tpl.bodyText || htmlToPlainText(cleanHtml);
    setCampaignHtml(cleanHtml);
    setCampaignText(cleanText);
    setShowTemplateLibrary(false);
    setTemplateEditorDraft(null);
    void incrementEmailTemplateUsage(profile.uid, tpl);
    onNotify('info', `Loaded template "${tpl.name}" with dynamic merge tags.`);
  };

  const handleInsertCampaignTag = (target: 'subject' | 'body', token: string) => {
    if (target === 'subject') {
      const el = campaignSubjectInputRef.current;
      const start = el?.selectionStart ?? campaignSubject.length;
      const end = el?.selectionEnd ?? campaignSubject.length;
      const next = `${campaignSubject.slice(0, start)}${token}${campaignSubject.slice(end)}`;
      setCampaignSubject(next);
      window.requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(start + token.length, start + token.length);
      });
      return;
    }

    const current = editorMode === 'html' ? campaignHtml : campaignText;
    const el = campaignBodyAreaRef.current;
    const start = el?.selectionStart ?? current.length;
    const end = el?.selectionEnd ?? current.length;
    const next = `${current.slice(0, start)}${token}${current.slice(end)}`;
    if (editorMode === 'html') {
      setCampaignHtml(next);
    } else {
      setCampaignText(next);
    }
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const handleOpenSaveCampaignTemplate = () => {
    const cleanHtml =
      editorMode === 'html'
        ? sanitizeEmailHtml(campaignHtml)
        : sanitizeEmailHtml(plainTextToSafeHtml(campaignText));
    const cleanText = editorMode === 'text' ? campaignText : htmlToPlainText(cleanHtml);
    setTemplateEditorDraft({
      name: campaignName.trim(),
      category: 'marketing',
      subject: campaignSubject.trim(),
      bodyHtml: cleanHtml,
      bodyText: cleanText,
    });
    setShowTemplateLibrary(true);
  };

  const effectiveFromEmail = ownedActiveSenders.includes(campaignFromEmail)
    ? campaignFromEmail
    : ownedActiveSenders[0] || '';

  const uniqueTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of contacts) {
      for (const t of c.tags || []) {
        const clean = t.trim().toLowerCase();
        if (!clean) continue;
        counts.set(clean, (counts.get(clean) || 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }, [contacts]);

  const subscribedCount = useMemo(() => contacts.filter((c) => c.subscribed).length, [contacts]);
  const combinedSearch = (localSearch || searchQuery).trim().toLowerCase();

  const filteredContacts = useMemo(() => {
    return contacts.filter((c) => {
      if (subFilter === 'subscribed' && !c.subscribed) return false;
      if (subFilter === 'unsubscribed' && c.subscribed) return false;
      if (selectedTag !== 'all' && !(c.tags || []).includes(selectedTag)) return false;
      if (combinedSearch) {
        const hay = `${c.name} ${c.email} ${c.company} ${(c.tags || []).join(' ')} ${c.notes}`.toLowerCase();
        if (!hay.includes(combinedSearch)) return false;
      }
      return true;
    });
  }, [contacts, subFilter, selectedTag, combinedSearch]);

  const campaignRecipients = useMemo(() => {
    return contacts.filter((c) => {
      if (!c.subscribed) return false;
      if (campaignSegment !== 'all' && !(c.tags || []).includes(campaignSegment)) return false;
      return true;
    });
  }, [contacts, campaignSegment]);

  const parsedCsv = useMemo(() => parseCsvText(csvRawText), [csvRawText]);

  const csvMappedPreview = useMemo(() => {
    if (parsedCsv.headers.length === 0) {
      return {
        mappedRows: [] as Array<{ email: string; name: string; company: string; tags: string[]; notes: string }>,
        validCount: 0,
        duplicateCount: 0,
        invalidCount: 0,
      };
    }
    const existingEmails = new Set(contacts.map((c) => c.email.trim().toLowerCase()));
    const batchSeen = new Set<string>();
    const extraTag = csvBatchTag.trim().toLowerCase().slice(0, LIMITS.TAG_MAX);
    const mappedRows: Array<{ email: string; name: string; company: string; tags: string[]; notes: string }> = [];
    let validCount = 0;
    let duplicateCount = 0;
    let invalidCount = 0;

    for (const r of parsedCsv.rows) {
      const emailRaw = csvEmailCol >= 0 ? (r[csvEmailCol] || '').trim().toLowerCase() : '';
      const nameRaw = csvNameCol >= 0 ? (r[csvNameCol] || '').trim() : '';
      const companyRaw = csvCompanyCol >= 0 ? (r[csvCompanyCol] || '').trim() : '';
      const tagsRaw = csvTagsCol >= 0 ? (r[csvTagsCol] || '') : '';
      const notesRaw = csvNotesCol >= 0 ? (r[csvNotesCol] || '').trim() : '';
      const parsedRowTags = tagsRaw
        .split(/[,;|]/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
      if (extraTag) parsedRowTags.push(extraTag);

      mappedRows.push({
        email: emailRaw,
        name: nameRaw,
        company: companyRaw,
        tags: parsedRowTags,
        notes: notesRaw,
      });

      if (!REGEX.EMAIL.test(emailRaw)) {
        invalidCount += 1;
      } else if (existingEmails.has(emailRaw) || batchSeen.has(emailRaw)) {
        duplicateCount += 1;
      } else {
        batchSeen.add(emailRaw);
        validCount += 1;
      }
    }
    return { mappedRows, validCount, duplicateCount, invalidCount };
  }, [parsedCsv, csvEmailCol, csvNameCol, csvCompanyCol, csvTagsCol, csvNotesCol, csvBatchTag, contacts]);

  const remainingCapacity = Math.max(0, LIMITS.MAX_CONTACTS_CAP - contacts.length);
  const capacityPct = Math.min(100, Math.round((contacts.length / LIMITS.MAX_CONTACTS_CAP) * 100));

  const openAddContactModal = () => {
    if (contacts.length >= LIMITS.MAX_CONTACTS_CAP) {
      onNotify('error', `Audience limit of ${LIMITS.MAX_CONTACTS_CAP} contacts reached.`);
      return;
    }
    setEditingContact(null);
    setFormEmail('');
    setFormName('');
    setFormCompany('');
    setFormTags(selectedTag !== 'all' ? selectedTag : 'clinic-lead');
    setFormNotes('');
    setFormSubscribed(true);
    setContactModalOpen(true);
  };

  const openEditContactModal = (contact: Contact) => {
    setEditingContact(contact);
    setFormEmail(contact.email);
    setFormName(contact.name);
    setFormCompany(contact.company);
    setFormTags((contact.tags || []).join(', '));
    setFormNotes(contact.notes);
    setFormSubscribed(contact.subscribed);
    setContactModalOpen(true);
  };

  const handleSaveContact = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = formEmail.trim().toLowerCase();
    if (!REGEX.EMAIL.test(cleanEmail)) {
      onNotify('error', 'Enter a valid email address.');
      return;
    }
    if (!editingContact && contacts.some((c) => c.email.trim().toLowerCase() === cleanEmail)) {
      onNotify('error', `${cleanEmail} already exists in your contacts.`);
      return;
    }
    setSavingContact(true);
    try {
      const tags = formTags
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
      await saveContact(
        profile.uid,
        {
          email: cleanEmail,
          name: formName.trim() || cleanEmail.split('@')[0],
          company: formCompany.trim(),
          tags,
          subscribed: formSubscribed,
          source: editingContact?.source || 'manual',
          notes: formNotes.trim(),
        },
        editingContact?.id
      );
      onNotify('success', editingContact ? `Updated ${cleanEmail}.` : `Added ${cleanEmail} to contacts.`);
      setContactModalOpen(false);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to save contact.');
    } finally {
      setSavingContact(false);
    }
  };

  const handleDeleteContact = async (contact: Contact) => {
    try {
      await deleteContact(profile.uid, contact.id);
      onNotify('info', `Removed ${contact.email}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to delete contact.');
    }
  };

  const handleToggleSubscribed = async (contact: Contact) => {
    try {
      await updateContactSubscription(profile.uid, contact.id, !contact.subscribed);
      onNotify('info', `${contact.email} marked ${!contact.subscribed ? 'subscribed' : 'unsubscribed'}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update subscription status.');
    }
  };

  const applyCsvTextAndDetect = (raw: string) => {
    setCsvRawText(raw);
    const parsed = parseCsvText(raw);
    if (parsed.headers.length > 0) {
      const eCol = autoDetectCsvColumn(parsed.headers, ['email', 'e-mail', 'mail']);
      const nCol = autoDetectCsvColumn(parsed.headers, ['name', 'full name', 'patient', 'contact']);
      const cCol = autoDetectCsvColumn(parsed.headers, ['company', 'clinic', 'hospital', 'organization']);
      const tCol = autoDetectCsvColumn(parsed.headers, ['tags', 'tag', 'segment', 'group']);
      const noCol = autoDetectCsvColumn(parsed.headers, ['notes', 'note', 'remarks']);
      setCsvEmailCol(eCol >= 0 ? eCol : 0);
      setCsvNameCol(nCol >= 0 ? nCol : parsed.headers.length > 1 ? 1 : -1);
      setCsvCompanyCol(cCol);
      setCsvTagsCol(tCol);
      setCsvNotesCol(noCol);
    }
  };

  const handleCsvFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 1_000_000) {
      onNotify('error', 'Please upload a CSV file smaller than 1 MB (<= 500 contacts).');
      return;
    }
    const text = await file.text();
    applyCsvTextAndDetect(text);
    e.target.value = '';
  };

  const handleImportCsv = async () => {
    if (csvMappedPreview.validCount === 0) {
      onNotify('error', 'No new valid contact rows found to import.');
      return;
    }
    setImportingCsv(true);
    try {
      const res = await importContactsCsvBatch(profile.uid, csvMappedPreview.mappedRows, contacts);
      const summaryParts = [`Imported ${res.imported} contacts`];
      if (res.skippedDuplicates > 0) summaryParts.push(`${res.skippedDuplicates} duplicates skipped`);
      if (res.skippedInvalid > 0) summaryParts.push(`${res.skippedInvalid} invalid skipped`);
      if (res.truncatedByCap > 0) summaryParts.push(`${res.truncatedByCap} omitted by 500-contact cap`);
      onNotify('success', `${summaryParts.join(' · ')}.`);
      setCsvModalOpen(false);
      setCsvRawText('');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'CSV import failed.');
    } finally {
      setImportingCsv(false);
    }
  };

  const handleExportCsv = () => {
    const header = 'email,name,company,tags,subscribed,source,notes\n';
    const escapeCell = (val: string) => `"${(val || '').replace(/"/g, '""')}"`;
    const body = filteredContacts
      .map((c) =>
        [
          escapeCell(c.email),
          escapeCell(c.name),
          escapeCell(c.company),
          escapeCell((c.tags || []).join(';')),
          c.subscribed ? 'true' : 'false',
          escapeCell(c.source),
          escapeCell(c.notes),
        ].join(',')
      )
      .join('\n');
    const blob = new Blob([header + body], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `sunmedx-contacts-${selectedTag}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    onNotify('info', `Exported ${filteredContacts.length} contacts.`);
  };

  const handleSendCampaign = async () => {
    if (!campaignName.trim() || !campaignSubject.trim()) {
      onNotify('error', 'Campaign name and subject are required.');
      return;
    }
    if (!effectiveFromEmail || effectiveFromEmail.endsWith('@sunmedx.sbs')) {
      onNotify('error', 'Select an active sender address on mail.sunmedx.sbs or a verified custom domain.');
      return;
    }
    if (campaignRecipients.length === 0) {
      onNotify('error', 'No subscribed contacts match the selected tag segment.');
      return;
    }

    const cleanHtml = editorMode === 'html' ? sanitizeEmailHtml(campaignHtml) : '';
    const derivedText =
      editorMode === 'html' ? htmlToPlainText(cleanHtml) || campaignText : campaignText;
    if (!derivedText.trim() && !cleanHtml.trim()) {
      onNotify('error', 'Enter a message body before sending.');
      return;
    }

    setSendingCampaign(true);
    const campaignId = randomId('cmp');
    const totalTarget = campaignRecipients.length;
    setBatchProgress({
      total: totalTarget,
      processed: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      lastNote: 'Initializing campaign audit record...',
    });

    try {
      await saveCampaignRecord(
        profile.uid,
        {
          name: campaignName.trim(),
          subject: campaignSubject.trim(),
          bodyHtml: cleanHtml,
          bodyText: derivedText,
          segmentTag: campaignSegment === 'all' ? '' : campaignSegment,
          provider: campaignProvider,
          fromEmail: effectiveFromEmail,
          totalTarget,
          sentCount: 0,
          skippedCount: 0,
          failedCount: 0,
          status: 'sending',
        },
        campaignId
      );

      let sentCount = 0;
      let skippedCount = 0;
      let failedCount = 0;
      let processed = 0;
      let planRestrictedError = '';
      const sentContactIds: string[] = [];
      let lastProviderUsed: 'resend' | 'brevo' | 'cloudflare' | 'local_sandbox' = 'local_sandbox';

      for (let i = 0; i < campaignRecipients.length; i += LIMITS.MAX_CAMPAIGN_BATCH) {
        const chunk = campaignRecipients.slice(i, i + LIMITS.MAX_CAMPAIGN_BATCH);
        const res = await sendCampaignBatchViaApi({
          campaignId,
          provider: campaignProvider,
          fromName: profile.displayName || 'Sunmedx Clinic',
          fromEmail: effectiveFromEmail,
          subject: campaignSubject.trim(),
          text: derivedText,
          html: cleanHtml,
          includeUnsubscribe,
          recipients: chunk.map((c) => ({
            email: c.email,
            name: c.name,
            company: c.company,
          })),
        });

        if (!res.ok || !Array.isArray(res.results)) {
          failedCount += chunk.length;
          processed += chunk.length;
          setBatchProgress({
            total: totalTarget,
            processed,
            sent: sentCount,
            skipped: skippedCount,
            failed: failedCount,
            lastNote: res.error || 'Batch API request failed.',
          });
          continue;
        }

        const chunkByEmail = new Map(chunk.map((c) => [c.email.trim().toLowerCase(), c]));
        for (const r of res.results) {
          processed += 1;
          lastProviderUsed = r.providerUsed || lastProviderUsed;
          if (r.status === 'sent') {
            sentCount += 1;
            const matched = chunkByEmail.get(r.email.trim().toLowerCase());
            if (matched) sentContactIds.push(matched.id);
          } else if (r.status === 'skipped_unsubscribed') {
            skippedCount += 1;
          } else {
            failedCount += 1;
            if (r.planRestricted && r.error) {
              planRestrictedError = r.error;
            }
          }
        }

        setBatchProgress({
          total: totalTarget,
          processed,
          sent: sentCount,
          skipped: skippedCount,
          failed: failedCount,
          lastNote: `Processed ${processed}/${totalTarget} via ${lastProviderUsed.toUpperCase()}...`,
        });

        if (i + LIMITS.MAX_CAMPAIGN_BATCH < campaignRecipients.length) {
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
      }

      const finalStatus = failedCount === 0 ? 'completed' : 'partial';
      await updateCampaignRecord(profile.uid, campaignId, {
        sentCount,
        skippedCount,
        failedCount,
        status: finalStatus,
      });

      if (sentContactIds.length > 0) {
        await markContactsLastContacted(profile.uid, sentContactIds, new Date().toISOString());
      }

      await recordDeliveryLog(profile.uid, {
        provider: lastProviderUsed,
        direction: 'outbound',
        recipient: `${campaignSegment === 'all' ? 'all-subscribed' : campaignSegment} (${totalTarget})`,
        subject: `[Campaign] ${campaignSubject.trim()}`,
        status: sentCount > 0 ? (lastProviderUsed === 'local_sandbox' ? 'sandbox' : 'delivered') : 'failed',
        detail: `Delivered ${sentCount}, skipped unsubscribed ${skippedCount}, failed ${failedCount} via ${lastProviderUsed}.`,
      });

      await onSyncOptOuts();

      if (planRestrictedError) {
        onNotify('error', planRestrictedError);
      } else if (failedCount > 0) {
        onNotify('info', `Campaign finished (${sentCount} sent, ${skippedCount} skipped, ${failedCount} failed).`);
      } else {
        onNotify('success', `Campaign delivered to ${sentCount} recipient${sentCount === 1 ? '' : 's'}${skippedCount > 0 ? ` (${skippedCount} unsubscribed skipped)` : ''}.`);
      }
      setActiveTab('history');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Campaign send failed.');
    } finally {
      setSendingCampaign(false);
    }
  };

  const previewSample = campaignRecipients[0] || {
    name: 'Dr. Ananya Rao',
    company: 'RMG Hospital',
    email: 'ananya@rmghospital.org',
  };
  const previewMergeCtx = useMemo(
    () => ({
      name: previewSample.name,
      company: previewSample.company,
      email: previewSample.email,
      senderName: profile.displayName || 'Sunmedx Care Team',
      date: getFormattedToday(),
    }),
    [previewSample.name, previewSample.company, previewSample.email, profile.displayName]
  );
  const previewSubject = interpolateTemplate(campaignSubject, previewMergeCtx, false);
  const previewHtmlClean = useMemo(
    () =>
      sanitizeEmailHtml(
        interpolateTemplate(
          editorMode === 'html'
            ? campaignHtml
            : campaignText
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/\n/g, '<br/>'),
          previewMergeCtx,
          true
        )
      ),
    [campaignHtml, campaignText, editorMode, previewMergeCtx]
  );

  const activeRelaySummary = serverStatus.brevoConfigured
    ? 'Brevo API Active'
    : serverStatus.resendConfigured
    ? 'Resend API Active'
    : serverStatus.cloudflareEmailConfigured
    ? 'Cloudflare Email Binding'
    : 'Local Sandbox';

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-4 overflow-y-auto pr-1 pb-6">
      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 shrink-0">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Contacts Capacity</span>
            <Users className="w-4 h-4 text-[#211D70]" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-xl font-bold font-mono tabular-nums text-slate-900">
              {contacts.length}
            </span>
            <span className="text-xs font-mono tabular-nums text-slate-400">
              / {LIMITS.MAX_CONTACTS_CAP}
            </span>
          </div>
          <div className="mt-2 h-1.5 bg-slate-100 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all ${capacityPct >= 90 ? 'bg-amber-500' : 'bg-[#211D70]'}`}
              style={{ width: `${capacityPct}%` }}
            />
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Subscribed</span>
            <UserCheck className="w-4 h-4 text-teal-600" />
          </div>
          <div className="mt-1.5 text-xl font-bold font-mono tabular-nums text-slate-900">
            {subscribedCount}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 font-mono tabular-nums">
            {contacts.length - subscribedCount} unsubscribed
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Segment Tags</span>
            <Tag className="w-4 h-4 text-amber-600" />
          </div>
          <div className="mt-1.5 text-xl font-bold font-mono tabular-nums text-slate-900">
            {uniqueTags.length}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 truncate">
            {uniqueTags.slice(0, 2).map((t) => t.tag).join(' · ') || 'No tags yet'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Campaigns Sent</span>
            <MailCheck className="w-4 h-4 text-[#211D70]" />
          </div>
          <div className="mt-1.5 text-xl font-bold font-mono tabular-nums text-slate-900">
            {campaigns.length}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 truncate">
            Engine: {activeRelaySummary}
          </div>
        </div>
      </div>

      {/* Header Tab Navigation */}
      <div className="bg-white border border-slate-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-1 border border-slate-200 rounded-lg p-0.5 bg-slate-50">
          {(
            [
              { id: 'audience', label: `Contacts (${contacts.length})` },
              { id: 'campaign', label: 'Broadcast Campaign' },
              { id: 'history', label: `History (${campaigns.length})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === tab.id
                  ? 'bg-[#211D70] text-white'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={syncingOptOuts}
            onClick={async () => {
              setSyncingOptOuts(true);
              try {
                await onSyncOptOuts();
              } finally {
                setSyncingOptOuts(false);
              }
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncingOptOuts ? 'animate-spin' : ''}`} />
            <span>Sync Opt-Outs</span>
          </button>

          {activeTab === 'audience' && (
            <>
              <button
                type="button"
                onClick={handleExportCsv}
                disabled={filteredContacts.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export CSV</span>
              </button>
              <button
                type="button"
                onClick={() => setCsvModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Import CSV</span>
              </button>
              <button
                type="button"
                onClick={openAddContactModal}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 rounded-lg cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Contact</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* TAB 1: AUDIENCE & CSV */}
      {activeTab === 'audience' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col">
          <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedTag('all')}
                className={`px-2.5 py-1 text-xs font-medium rounded border cursor-pointer ${
                  selectedTag === 'all'
                    ? 'bg-[#211D70] text-white border-[#211D70]'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                }`}
              >
                All Tags
              </button>
              {uniqueTags.map((t) => (
                <button
                  key={t.tag}
                  type="button"
                  onClick={() => setSelectedTag(t.tag)}
                  className={`px-2.5 py-1 text-xs font-medium rounded border cursor-pointer font-mono ${
                    selectedTag === t.tag
                      ? 'bg-[#211D70] text-white border-[#211D70]'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {t.tag} · {t.count}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <select
                value={subFilter}
                onChange={(e) => setSubFilter(e.target.value as 'all' | 'subscribed' | 'unsubscribed')}
                className="px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg text-slate-700"
              >
                <option value="all">All Statuses</option>
                <option value="subscribed">Subscribed Only</option>
                <option value="unsubscribed">Unsubscribed</option>
              </select>
              <input
                type="search"
                value={localSearch}
                onChange={(e) => setLocalSearch(e.target.value)}
                placeholder="Filter name, email, hospital..."
                className="px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg w-52 focus:outline-none focus:border-[#211D70]"
              />
            </div>
          </div>

          {loading ? (
            <div className="p-10 text-center text-xs text-slate-500">Loading contacts...</div>
          ) : filteredContacts.length === 0 ? (
            <div className="p-10 text-center space-y-3">
              <FileSpreadsheet className="w-8 h-8 text-slate-300 mx-auto" />
              <div className="text-sm font-semibold text-slate-800">
                {contacts.length === 0 ? 'Your clinic contact list is empty' : 'No contacts match the current filter'}
              </div>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Add leads manually or import a CSV spreadsheet with tags (capacity {LIMITS.MAX_CONTACTS_CAP} contacts for your clinic outreach).
              </p>
              <div className="flex items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setCsvModalOpen(true)}
                  className="px-3.5 py-1.5 text-xs font-semibold border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Import CSV
                </button>
                <button
                  type="button"
                  onClick={openAddContactModal}
                  className="px-3.5 py-1.5 text-xs font-bold bg-[#F8C72E] text-[#1E1B4B] rounded-lg hover:bg-amber-300 cursor-pointer"
                >
                  Add Contact
                </button>
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] font-semibold uppercase tracking-wide text-slate-500 bg-slate-50">
                    <th className="py-2.5 px-4">Contact</th>
                    <th className="py-2.5 px-4">Hospital / Company</th>
                    <th className="py-2.5 px-4">Tags</th>
                    <th className="py-2.5 px-4">Subscription</th>
                    <th className="py-2.5 px-4">Last Contacted</th>
                    <th className="py-2.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {filteredContacts.map((c) => (
                    <tr key={c.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900">{c.name}</div>
                        <div className="font-mono text-[11px] text-slate-500">{c.email}</div>
                        {c.notes && <div className="text-[11px] text-slate-400 mt-0.5 truncate max-w-xs">{c.notes}</div>}
                      </td>
                      <td className="py-3 px-4 text-slate-700">{c.company || '—'}</td>
                      <td className="py-3 px-4">
                        <div className="flex flex-wrap gap-1">
                          {(c.tags || []).length > 0 ? (
                            c.tags.map((tag) => (
                              <span
                                key={tag}
                                className="px-1.5 py-0.5 text-[11px] font-mono bg-slate-100 text-slate-700 border border-slate-200 rounded"
                              >
                                {tag}
                              </span>
                            ))
                          ) : (
                            <span className="text-slate-400">untagged</span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <button
                          type="button"
                          onClick={() => void handleToggleSubscribed(c)}
                          className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border cursor-pointer ${
                            c.subscribed
                              ? 'bg-teal-50 text-teal-800 border-teal-200 hover:bg-teal-100'
                              : 'bg-slate-100 text-slate-600 border-slate-200 hover:bg-slate-200'
                          }`}
                        >
                          {c.subscribed ? <UserCheck className="w-3 h-3" /> : <UserX className="w-3 h-3" />}
                          <span>{c.subscribed ? 'Subscribed' : 'Unsubscribed'}</span>
                        </button>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-[11px] text-slate-500">
                        {c.lastContactedAt ? formatTimestamp(c.lastContactedAt) : 'Never'}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => openEditContactModal(c)}
                          title="Edit contact"
                          className="p-1.5 text-slate-500 hover:text-[#211D70] hover:bg-slate-100 rounded cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteContact(c)}
                          title="Delete contact"
                          className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: BROADCAST CAMPAIGN BUILDER */}
      {activeTab === 'campaign' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-slate-900">
                Upgradeable Campaign Delivery Engine · Phase 1 Active ({activeRelaySummary})
              </div>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Dispatches paced batches of 25 via your active relay with one-click unsubscribe links. Ready to plug in Amazon SES or Cloudflare Workers Paid Email Service later without changing contacts or tags.
              </p>
            </div>
            <div className="text-right font-mono tabular-nums text-xs">
              <div className="font-semibold text-[#211D70]">
                {campaignRecipients.length} subscribed recipient{campaignRecipients.length === 1 ? '' : 's'}
              </div>
              <div className="text-[11px] text-slate-400">
                {campaignSegment === 'all' ? 'Segment: All Subscribed' : `Segment: #${campaignSegment}`}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Campaign Name</label>
                  <input
                    type="text"
                    value={campaignName}
                    onChange={(e) => setCampaignName(e.target.value)}
                    maxLength={LIMITS.CAMPAIGN_NAME_MAX}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Tag Segment</label>
                  <select
                    value={campaignSegment}
                    onChange={(e) => setCampaignSegment(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-[#211D70]"
                  >
                    <option value="all">All Subscribed Contacts ({subscribedCount})</option>
                    {uniqueTags.map((t) => {
                      const subInTag = contacts.filter((c) => c.subscribed && c.tags.includes(t.tag)).length;
                      return (
                        <option key={t.tag} value={t.tag}>
                          #{t.tag} ({subInTag} subscribed)
                        </option>
                      );
                    })}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Sender Address</label>
                  <select
                    value={effectiveFromEmail}
                    onChange={(e) => setCampaignFromEmail(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-[#211D70]"
                  >
                    {ownedActiveSenders.map((addr) => (
                      <option key={addr} value={addr}>
                        {addr}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Relay Driver</label>
                  <select
                    value={campaignProvider}
                    onChange={(e) => setCampaignProvider(e.target.value as OutboundProvider)}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-[#211D70]"
                  >
                    <option value="auto">Auto (Brevo -&gt; Resend -&gt; Cloudflare)</option>
                    <option value="brevo">Brevo API Relay</option>
                    <option value="resend">Resend API Relay</option>
                    <option value="cloudflare">Cloudflare Email (Paid / Verified)</option>
                  </select>
                </div>
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value=""
                    onChange={(e) => {
                      const picked = allCampaignTemplates.find((t) => t.id === e.target.value);
                      if (picked) handleApplyCampaignTemplate(picked);
                    }}
                    aria-label="Load campaign template"
                    className="px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg text-slate-700 max-w-[200px]"
                  >
                    <option value="">Load Template...</option>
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
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-[#211D70] bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer"
                  >
                    <LayoutTemplate className="w-3.5 h-3.5" />
                    <span>Template Library{templates.length > 0 ? ` (${templates.length})` : ''}</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={handleOpenSaveCampaignTemplate}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  <BookmarkPlus className="w-3.5 h-3.5" />
                  <span>Save as Template</span>
                </button>
              </div>

              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                  <label className="text-xs font-semibold text-slate-700">Subject Line</label>
                  <div className="flex flex-wrap items-center gap-1 text-[11px]">
                    {MERGE_TAGS.map((tag) => (
                      <button
                        key={tag.key}
                        type="button"
                        onClick={() => handleInsertCampaignTag('subject', tag.token)}
                        title={tag.description}
                        className="px-1.5 py-0.5 border border-slate-200 rounded text-slate-600 hover:bg-slate-50 cursor-pointer font-mono text-[10px]"
                      >
                        +{tag.token}
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  ref={campaignSubjectInputRef}
                  type="text"
                  value={campaignSubject}
                  onChange={(e) => setCampaignSubject(e.target.value)}
                  maxLength={LIMITS.SUBJECT_MAX}
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>

              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                  <div className="flex items-center gap-1 border border-slate-200 rounded-lg p-0.5 bg-slate-50">
                    <button
                      type="button"
                      onClick={() => setEditorMode('html')}
                      className={`px-2.5 py-1 text-[11px] font-semibold rounded cursor-pointer ${
                        editorMode === 'html' ? 'bg-white text-[#211D70] border border-slate-200' : 'text-slate-600'
                      }`}
                    >
                      HTML Email
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditorMode('text')}
                      className={`px-2.5 py-1 text-[11px] font-semibold rounded cursor-pointer ${
                        editorMode === 'text' ? 'bg-white text-[#211D70] border border-slate-200' : 'text-slate-600'
                      }`}
                    >
                      Plain Text
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1 text-[11px]">
                    {MERGE_TAGS.map((tag) => (
                      <button
                        key={tag.key}
                        type="button"
                        onClick={() => handleInsertCampaignTag('body', tag.token)}
                        title={tag.description}
                        className="px-1.5 py-0.5 border border-slate-200 rounded text-slate-600 hover:bg-slate-50 cursor-pointer font-mono text-[10px]"
                      >
                        {tag.token}
                      </button>
                    ))}
                  </div>
                </div>

                {editorMode === 'html' ? (
                  <textarea
                    ref={campaignBodyAreaRef}
                    rows={8}
                    value={campaignHtml}
                    onChange={(e) => setCampaignHtml(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                ) : (
                  <textarea
                    ref={campaignBodyAreaRef}
                    rows={8}
                    value={campaignText}
                    onChange={(e) => setCampaignText(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-100">
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeUnsubscribe}
                    onChange={(e) => setIncludeUnsubscribe(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>Include one-click Unsubscribe footer &amp; List-Unsubscribe header</span>
                </label>

                <button
                  type="button"
                  disabled={sendingCampaign || campaignRecipients.length === 0}
                  onClick={() => void handleSendCampaign()}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 rounded-lg cursor-pointer disabled:opacity-50"
                >
                  {sendingCampaign ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                  <span>
                    {sendingCampaign
                      ? 'Sending Batches...'
                      : `Send to ${campaignRecipients.length} Contact${campaignRecipients.length === 1 ? '' : 's'}`}
                  </span>
                </button>
              </div>

              {batchProgress && (
                <div className="border border-slate-200 rounded-lg p-3 bg-slate-50 space-y-1.5 text-xs">
                  <div className="flex items-center justify-between font-mono tabular-nums">
                    <span>{batchProgress.lastNote}</span>
                    <span>
                      {batchProgress.processed} / {batchProgress.total}
                    </span>
                  </div>
                  <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-[#211D70] transition-all"
                      style={{
                        width: `${batchProgress.total > 0 ? Math.round((batchProgress.processed / batchProgress.total) * 100) : 0}%`,
                      }}
                    />
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                    Sent: {batchProgress.sent} · Skipped: {batchProgress.skipped} · Failed: {batchProgress.failed}
                  </div>
                </div>
              )}
            </div>

            {/* Right Column: Live Personalized Preview */}
            <div className="lg:col-span-5 space-y-4">
              <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
                  <div className="text-xs font-semibold text-slate-900">Personalized Preview</div>
                  <div className="text-[11px] font-mono text-slate-500 truncate max-w-[200px]">
                    {previewSample.email}
                  </div>
                </div>

                <div className="space-y-1 text-xs border-b border-slate-100 pb-3">
                  <div className="text-slate-500">
                    From: <span className="font-mono text-slate-800">{effectiveFromEmail}</span>
                  </div>
                  <div className="text-slate-500">
                    Subject: <span className="font-semibold text-slate-900">{previewSubject}</span>
                  </div>
                </div>

                <div
                  className="text-xs text-slate-800 leading-relaxed prose prose-sm max-w-none"
                  dangerouslySetInnerHTML={{ __html: previewHtmlClean }}
                />

                {includeUnsubscribe && (
                  <div className="pt-3 border-t border-slate-200 text-[11px] text-slate-500">
                    Sent by {profile.displayName || 'Sunmedx Clinic'} ·{' '}
                    <span className="underline text-[#211D70]">Unsubscribe from future emails</span>
                  </div>
                )}
              </div>

              <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
                <div className="text-xs font-semibold text-slate-900">
                  Target Segment Recipients ({campaignRecipients.length})
                </div>
                {campaignRecipients.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    No subscribed contacts match this segment yet. Import a CSV or add a contact first.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100 text-xs max-h-52 overflow-y-auto">
                    {campaignRecipients.slice(0, 8).map((r) => (
                      <div key={r.id} className="py-1.5 flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-800 truncate">{r.name}</span>
                        <span className="font-mono text-[11px] text-slate-500 truncate">{r.email}</span>
                      </div>
                    ))}
                    {campaignRecipients.length > 8 && (
                      <div className="pt-2 text-[11px] font-mono text-slate-400">
                        + {campaignRecipients.length - 8} more contacts in batch queue
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: CAMPAIGN HISTORY */}
      {activeTab === 'history' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          {campaigns.length === 0 ? (
            <div className="p-10 text-center space-y-2">
              <CheckCircle2 className="w-8 h-8 text-slate-300 mx-auto" />
              <div className="text-sm font-semibold text-slate-800">No broadcast campaigns sent yet</div>
              <p className="text-xs text-slate-500">
                Create a campaign in the Broadcast Campaign tab to reach a tagged segment of your clinic contacts.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] font-semibold uppercase tracking-wide text-slate-500 bg-slate-50">
                    <th className="py-2.5 px-4">Campaign</th>
                    <th className="py-2.5 px-4">Segment</th>
                    <th className="py-2.5 px-4">Sender / Relay</th>
                    <th className="py-2.5 px-4">Results (Sent / Skip / Fail)</th>
                    <th className="py-2.5 px-4">Status</th>
                    <th className="py-2.5 px-4">Created</th>
                    <th className="py-2.5 px-4 text-right">Reuse</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {campaigns.map((cmp) => (
                    <tr key={cmp.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900">{cmp.name}</div>
                        <div className="text-[11px] text-slate-500 truncate max-w-xs">{cmp.subject}</div>
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-700">
                        {cmp.segmentTag ? `#${cmp.segmentTag}` : 'all-subscribed'}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-mono text-[11px] text-slate-800">{cmp.fromEmail}</div>
                        <div className="text-[11px] text-slate-400 uppercase">{cmp.provider}</div>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-[11px] text-slate-700">
                        {cmp.sentCount} / {cmp.skippedCount} / {cmp.failedCount} (of {cmp.totalTarget})
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`inline-block px-2 py-0.5 text-[11px] font-medium rounded border uppercase ${
                            cmp.status === 'completed'
                              ? 'bg-teal-50 text-teal-800 border-teal-200'
                              : cmp.status === 'partial'
                              ? 'bg-amber-50 text-amber-800 border-amber-200'
                              : 'bg-slate-100 text-slate-700 border-slate-200'
                          }`}
                        >
                          {cmp.status}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-[11px] text-slate-500">
                        {formatTimestamp(cmp.createdAt)}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setCampaignName(`${cmp.name} (Copy)`);
                            setCampaignSubject(cmp.subject);
                            setCampaignHtml(cmp.bodyHtml || cmp.bodyText);
                            setCampaignText(cmp.bodyText || '');
                            setCampaignSegment(cmp.segmentTag || 'all');
                            setCampaignProvider(cmp.provider || 'auto');
                            setActiveTab('campaign');
                          }}
                          className="px-2.5 py-1 text-[11px] font-medium border border-slate-200 rounded hover:bg-slate-100 cursor-pointer"
                        >
                          Reuse Draft
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ADD / EDIT CONTACT MODAL */}
      {contactModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveContact}
            className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-5 space-y-4 shadow-lg"
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-sm font-bold text-slate-900">
                {editingContact ? 'Edit Contact' : 'Add Contact'}
              </h3>
              <button
                type="button"
                onClick={() => setContactModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Email Address *</label>
                <input
                  type="email"
                  required
                  value={formEmail}
                  onChange={(e) => setFormEmail(e.target.value)}
                  placeholder="director@rmghospital.org"
                  className="w-full px-3 py-2 border border-slate-200 rounded-lg font-mono focus:outline-none focus:border-[#211D70]"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Full Name *</label>
                  <input
                    type="text"
                    required
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    placeholder="Dr. Rajesh Mehta"
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Hospital / Clinic</label>
                  <input
                    type="text"
                    value={formCompany}
                    onChange={(e) => setFormCompany(e.target.value)}
                    placeholder="RMG Hospital"
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                  />
                </div>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Tags (comma-separated, max {LIMITS.MAX_CONTACT_TAGS})
                </label>
                <input
                  type="text"
                  value={formTags}
                  onChange={(e) => setFormTags(e.target.value)}
                  placeholder="clinic-lead, opd, referral"
                  className="w-full px-3 py-2 border border-slate-200 rounded-lg font-mono focus:outline-none focus:border-[#211D70]"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Notes</label>
                <input
                  type="text"
                  value={formNotes}
                  onChange={(e) => setFormNotes(e.target.value)}
                  maxLength={LIMITS.CONTACT_NOTES_MAX}
                  placeholder="Requested demo in April"
                  className="w-full px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>
              <label className="inline-flex items-center gap-2 text-slate-700 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={formSubscribed}
                  onChange={(e) => setFormSubscribed(e.target.checked)}
                />
                <span>Subscribed to broadcast campaigns</span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setContactModalOpen(false)}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingContact}
                className="px-4 py-1.5 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 rounded-lg cursor-pointer disabled:opacity-50"
              >
                {savingContact ? 'Saving...' : editingContact ? 'Save Changes' : 'Save Contact'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* CSV IMPORT MODAL */}
      {csvModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-2xl p-5 space-y-4 shadow-lg max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Import Contacts from CSV</h3>
                <p className="text-[11px] text-slate-500">
                  Remaining capacity: {remainingCapacity} of {LIMITS.MAX_CONTACTS_CAP} contacts
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCsvModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <label className="inline-flex items-center gap-2 px-3 py-1.5 border border-slate-200 rounded-lg font-medium text-slate-700 hover:bg-slate-50 cursor-pointer">
                <Upload className="w-3.5 h-3.5" />
                <span>Choose .csv file</span>
                <input type="file" accept=".csv,text/csv" onChange={handleCsvFileUpload} className="hidden" />
              </label>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    applyCsvTextAndDetect(
                      'email,name,company,tags,notes\nrmg.director@example.org,Dr. Mehta,RMG Hospital,clinic-lead;demo,Interested in Sunmedx\nopd.coord@example.org,Priya Nair,City Diagnostics,opd;referral,Monthly follow-up'
                    )
                  }
                  className="px-2.5 py-1 text-[11px] font-medium border border-slate-200 rounded text-slate-600 hover:bg-slate-50 cursor-pointer"
                >
                  Load Sample CSV
                </button>
              </div>
            </div>

            <textarea
              rows={5}
              value={csvRawText}
              onChange={(e) => applyCsvTextAndDetect(e.target.value)}
              placeholder={'email,name,company,tags,notes\nlead@hospital.org,Dr. Rao,Apollo Clinic,clinic-lead,Follow up next week'}
              className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-[#211D70]"
            />

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Apply Tag to All Rows</label>
                <input
                  type="text"
                  value={csvBatchTag}
                  onChange={(e) => setCsvBatchTag(e.target.value)}
                  maxLength={LIMITS.TAG_MAX}
                  placeholder="clinic-leads"
                  className="w-full px-2.5 py-1.5 font-mono border border-slate-200 rounded-lg"
                />
              </div>
              {parsedCsv.headers.length > 0 && (
                <>
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Email Column</label>
                    <select
                      value={csvEmailCol}
                      onChange={(e) => setCsvEmailCol(Number(e.target.value))}
                      className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg bg-white"
                    >
                      {parsedCsv.headers.map((h, idx) => (
                        <option key={`${h}-${idx}`} value={idx}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Name Column</label>
                    <select
                      value={csvNameCol}
                      onChange={(e) => setCsvNameCol(Number(e.target.value))}
                      className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg bg-white"
                    >
                      <option value={-1}>(Auto from email)</option>
                      {parsedCsv.headers.map((h, idx) => (
                        <option key={`${h}-${idx}`} value={idx}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </div>
                </>
              )}
            </div>

            {parsedCsv.headers.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Company Column</label>
                  <select
                    value={csvCompanyCol}
                    onChange={(e) => setCsvCompanyCol(Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg bg-white"
                  >
                    <option value={-1}>(None)</option>
                    {parsedCsv.headers.map((h, idx) => (
                      <option key={`${h}-${idx}`} value={idx}>
                        {h}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Tags Column</label>
                  <select
                    value={csvTagsCol}
                    onChange={(e) => setCsvTagsCol(Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg bg-white"
                  >
                    <option value={-1}>(None)</option>
                    {parsedCsv.headers.map((h, idx) => (
                      <option key={`${h}-${idx}`} value={idx}>
                        {h}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Notes Column</label>
                  <select
                    value={csvNotesCol}
                    onChange={(e) => setCsvNotesCol(Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg bg-white"
                  >
                    <option value={-1}>(None)</option>
                    {parsedCsv.headers.map((h, idx) => (
                      <option key={`${h}-${idx}`} value={idx}>
                        {h}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {parsedCsv.rows.length > 0 && (
              <div className="border border-slate-200 rounded-lg p-3 bg-slate-50 text-xs font-mono tabular-nums flex flex-wrap items-center gap-4">
                <span className="text-teal-700 font-semibold">New valid: {csvMappedPreview.validCount}</span>
                <span className="text-slate-600">Duplicates skipped: {csvMappedPreview.duplicateCount}</span>
                <span className="text-red-600">Invalid emails: {csvMappedPreview.invalidCount}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setCsvModalOpen(false)}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={importingCsv || csvMappedPreview.validCount === 0}
                onClick={() => void handleImportCsv()}
                className="px-4 py-1.5 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 rounded-lg cursor-pointer disabled:opacity-50"
              >
                {importingCsv
                  ? 'Importing...'
                  : `Import ${Math.min(csvMappedPreview.validCount, remainingCapacity)} Contacts`}
              </button>
            </div>
          </div>
        </div>
      )}

      {showTemplateLibrary && (
        <TemplateLibraryModal
          uid={profile.uid}
          senderName={profile.displayName || 'Sunmedx Care Team'}
          mode="campaign"
          customTemplates={templates}
          sampleRecipient={{
            name: previewSample.name,
            company: previewSample.company,
            email: previewSample.email,
          }}
          startInEditor={Boolean(templateEditorDraft)}
          initialDraft={templateEditorDraft}
          onApplyTemplate={handleApplyCampaignTemplate}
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
