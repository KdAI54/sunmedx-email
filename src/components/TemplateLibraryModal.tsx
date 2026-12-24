import React, { useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Edit3,
  Eye,
  LayoutTemplate,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { htmlToPlainText, plainTextToSafeHtml, sanitizeEmailHtml } from '../lib/htmlSanitizer';
import {
  BUILTIN_EMAIL_TEMPLATES,
  extractMergeTags,
  getFormattedToday,
  getTemplateCategoryLabel,
  interpolateTemplate,
  MERGE_TAGS,
  TEMPLATE_CATEGORIES,
} from '../lib/templates';
import { LIMITS } from '../lib/validators';
import {
  deleteEmailTemplate,
  saveEmailTemplate,
  updateEmailTemplate,
} from '../lib/workspaceService';
import type { EmailTemplate, TemplateCategory } from '../types/workspace';

export interface TemplateLibraryDraft {
  name?: string;
  category?: TemplateCategory;
  subject?: string;
  bodyHtml?: string;
  bodyText?: string;
}

interface TemplateLibraryModalProps {
  uid: string;
  senderName: string;
  mode: 'compose' | 'campaign';
  customTemplates: EmailTemplate[];
  sampleRecipient?: {
    name?: string;
    company?: string;
    email?: string;
  };
  startInEditor?: boolean;
  initialDraft?: TemplateLibraryDraft | null;
  onApplyTemplate: (template: EmailTemplate) => void;
  onClose: () => void;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

export const TemplateLibraryModal: React.FC<TemplateLibraryModalProps> = ({
  uid,
  senderName,
  mode,
  customTemplates,
  sampleRecipient,
  startInEditor = false,
  initialDraft = null,
  onApplyTemplate,
  onClose,
  onNotify,
}) => {
  const [search, setSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'all' | 'custom' | 'builtin'>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | TemplateCategory>('all');

  const allTemplates = useMemo(
    () => [...customTemplates, ...BUILTIN_EMAIL_TEMPLATES],
    [customTemplates]
  );

  const [selectedId, setSelectedId] = useState<string>(
    () => allTemplates[0]?.id || BUILTIN_EMAIL_TEMPLATES[0].id
  );

  const [viewMode, setViewMode] = useState<'preview' | 'edit'>(
    startInEditor || initialDraft ? 'edit' : 'preview'
  );
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null);

  // Sample merge-tag values for live preview
  const [sampleName, setSampleName] = useState(sampleRecipient?.name || 'Dr. Ananya Rao');
  const [sampleCompany, setSampleCompany] = useState(sampleRecipient?.company || 'RMG Hospital');
  const [sampleEmail, setSampleEmail] = useState(sampleRecipient?.email || 'ananya@rmghospital.org');

  // Create/Edit form state
  const [formName, setFormName] = useState(initialDraft?.name || '');
  const [formCategory, setFormCategory] = useState<TemplateCategory>(
    initialDraft?.category || (mode === 'campaign' ? 'marketing' : 'clinical')
  );
  const [formSubject, setFormSubject] = useState(initialDraft?.subject || '');
  const [formBodyMode, setFormBodyMode] = useState<'html' | 'text'>('html');
  const [formBodyHtml, setFormBodyHtml] = useState(
    initialDraft?.bodyHtml || (initialDraft?.bodyText ? plainTextToSafeHtml(initialDraft.bodyText) : '')
  );
  const [formBodyText, setFormBodyText] = useState(
    initialDraft?.bodyText || (initialDraft?.bodyHtml ? htmlToPlainText(initialDraft.bodyHtml) : '')
  );
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const subjectInputRef = useRef<HTMLInputElement | null>(null);
  const bodyAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const [activeField, setActiveField] = useState<'subject' | 'body'>('body');

  const filteredTemplates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allTemplates.filter((tpl) => {
      if (scopeFilter === 'custom' && tpl.isBuiltIn) return false;
      if (scopeFilter === 'builtin' && !tpl.isBuiltIn) return false;
      if (categoryFilter !== 'all' && tpl.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        tpl.name.toLowerCase().includes(q) ||
        tpl.subject.toLowerCase().includes(q) ||
        tpl.category.toLowerCase().includes(q) ||
        tpl.mergeTags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [allTemplates, scopeFilter, categoryFilter, search]);

  const selectedTemplate = useMemo(
    () =>
      filteredTemplates.find((t) => t.id === selectedId) ||
      allTemplates.find((t) => t.id === selectedId) ||
      filteredTemplates[0] ||
      allTemplates[0] ||
      null,
    [filteredTemplates, allTemplates, selectedId]
  );

  const openCreateForm = (seed?: TemplateLibraryDraft) => {
    setEditingTemplateId(null);
    setFormError(null);
    setFormName(seed?.name || '');
    setFormCategory(seed?.category || (mode === 'campaign' ? 'marketing' : 'clinical'));
    setFormSubject(seed?.subject || '');
    const seededHtml = seed?.bodyHtml || (seed?.bodyText ? plainTextToSafeHtml(seed.bodyText) : '<p>Hello {{name}},</p><p></p><p>Warm regards,<br/>{{sender_name}}</p>');
    const seededText = seed?.bodyText || htmlToPlainText(seededHtml);
    setFormBodyHtml(seededHtml);
    setFormBodyText(seededText);
    setFormBodyMode('html');
    setViewMode('edit');
  };

  const openEditForm = (tpl: EmailTemplate) => {
    setEditingTemplateId(tpl.isBuiltIn ? null : tpl.id);
    setFormError(null);
    setFormName(tpl.isBuiltIn ? `${tpl.name} (Custom)` : tpl.name);
    setFormCategory(tpl.category);
    setFormSubject(tpl.subject);
    setFormBodyHtml(tpl.bodyHtml || plainTextToSafeHtml(tpl.bodyText));
    setFormBodyText(tpl.bodyText || htmlToPlainText(tpl.bodyHtml));
    setFormBodyMode('html');
    setViewMode('edit');
  };

  const insertMergeTag = (token: string) => {
    if (activeField === 'subject' && subjectInputRef.current) {
      const el = subjectInputRef.current;
      const start = el.selectionStart ?? formSubject.length;
      const end = el.selectionEnd ?? formSubject.length;
      const next = `${formSubject.slice(0, start)}${token}${formSubject.slice(end)}`;
      setFormSubject(next);
      window.requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + token.length, start + token.length);
      });
      return;
    }

    const currentVal = formBodyMode === 'html' ? formBodyHtml : formBodyText;
    const el = bodyAreaRef.current;
    const start = el?.selectionStart ?? currentVal.length;
    const end = el?.selectionEnd ?? currentVal.length;
    const next = `${currentVal.slice(0, start)}${token}${currentVal.slice(end)}`;
    if (formBodyMode === 'html') {
      setFormBodyHtml(next);
      setFormBodyText(htmlToPlainText(next));
    } else {
      setFormBodyText(next);
      setFormBodyHtml(plainTextToSafeHtml(next));
    }
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const detectedFormTags = useMemo(
    () => extractMergeTags(formSubject, formBodyHtml, formBodyText),
    [formSubject, formBodyHtml, formBodyText]
  );

  const handleSaveTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const cleanName = formName.trim();
    const cleanSubject = formSubject.trim();
    if (!cleanName) {
      setFormError('Enter a name for this template.');
      return;
    }
    if (!cleanSubject) {
      setFormError('Enter a subject line for this template.');
      return;
    }
    const finalHtml =
      formBodyMode === 'html'
        ? sanitizeEmailHtml(formBodyHtml)
        : sanitizeEmailHtml(plainTextToSafeHtml(formBodyText));
    const finalText =
      formBodyMode === 'text' ? formBodyText.trim() : htmlToPlainText(finalHtml).trim();
    if (!finalText) {
      setFormError('Add body content before saving the template.');
      return;
    }
    if (!editingTemplateId && customTemplates.length >= LIMITS.MAX_TEMPLATES_CAP) {
      setFormError(`Template library limit reached (${LIMITS.MAX_TEMPLATES_CAP} custom templates).`);
      return;
    }

    setSaving(true);
    try {
      if (editingTemplateId) {
        await updateEmailTemplate(uid, editingTemplateId, {
          name: cleanName,
          category: formCategory,
          subject: cleanSubject,
          bodyHtml: finalHtml,
          bodyText: finalText,
        });
        setSelectedId(editingTemplateId);
        onNotify('success', `Updated template "${cleanName}".`);
      } else {
        const newId = await saveEmailTemplate(uid, {
          name: cleanName,
          category: formCategory,
          subject: cleanSubject,
          bodyHtml: finalHtml,
          bodyText: finalText,
        });
        setSelectedId(newId);
        onNotify('success', `Saved "${cleanName}" to your template library.`);
      }
      setViewMode('preview');
      setEditingTemplateId(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save template.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteTemplate = async (tpl: EmailTemplate) => {
    if (tpl.isBuiltIn) return;
    setDeletingId(tpl.id);
    try {
      await deleteEmailTemplate(uid, tpl.id);
      onNotify('info', `Deleted template "${tpl.name}".`);
      if (selectedId === tpl.id) {
        const fallback = allTemplates.find((t) => t.id !== tpl.id);
        setSelectedId(fallback?.id || BUILTIN_EMAIL_TEMPLATES[0].id);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to delete template.');
    } finally {
      setDeletingId(null);
    }
  };

  const mergeContext = useMemo(
    () => ({
      name: sampleName,
      company: sampleCompany,
      email: sampleEmail,
      senderName: senderName || 'Sunmedx Care Team',
      date: getFormattedToday(),
    }),
    [sampleName, sampleCompany, sampleEmail, senderName]
  );

  const previewSubject = selectedTemplate
    ? interpolateTemplate(selectedTemplate.subject, mergeContext, false)
    : '';
  const previewHtml = selectedTemplate
    ? sanitizeEmailHtml(
        interpolateTemplate(
          selectedTemplate.bodyHtml || plainTextToSafeHtml(selectedTemplate.bodyText),
          mergeContext,
          true
        )
      )
    : '';

  return (
    <div className="fixed inset-0 z-[60] bg-slate-900/60 flex items-center justify-center p-2 sm:p-6">
      <div className="w-full max-w-5xl max-h-[90vh] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="shrink-0 px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-50/80 dark:bg-slate-950/60">
          <div className="flex items-center gap-2.5 min-w-0">
            <LayoutTemplate className="w-4 h-4 text-[#211D70] dark:text-[#F8C72E] shrink-0" />
            <div className="min-w-0">
              <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white truncate">
                Email Templates Library
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {customTemplates.length} saved · {BUILTIN_EMAIL_TEMPLATES.length} built-in ·{' '}
                {mode === 'campaign'
                  ? 'Merge tags stay dynamic per recipient'
                  : 'Merge tags auto-fill from recipient before sending'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => openCreateForm()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 rounded-lg cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              New Template
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close templates library"
              className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body Split */}
        <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-12 overflow-hidden">
          {/* Left Rail: Filters & List */}
          <div className="md:col-span-5 border-b md:border-b-0 md:border-r border-slate-200 dark:border-slate-800 flex flex-col min-h-[220px] max-h-[38vh] md:max-h-none overflow-hidden">
            <div className="shrink-0 p-3 space-y-2 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search templates or tags..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
                />
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={scopeFilter}
                  onChange={(e) => setScopeFilter(e.target.value as 'all' | 'custom' | 'builtin')}
                  aria-label="Filter template source"
                  className="flex-1 px-2 py-1 text-[11px] border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-200 rounded-md"
                >
                  <option value="all">All Sources ({allTemplates.length})</option>
                  <option value="custom">My Library ({customTemplates.length})</option>
                  <option value="builtin">Built-in ({BUILTIN_EMAIL_TEMPLATES.length})</option>
                </select>
                <select
                  value={categoryFilter}
                  onChange={(e) => setCategoryFilter(e.target.value as 'all' | TemplateCategory)}
                  aria-label="Filter template category"
                  className="flex-1 px-2 py-1 text-[11px] border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-200 rounded-md"
                >
                  <option value="all">All Categories</option>
                  {TEMPLATE_CATEGORIES.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {filteredTemplates.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">
                  No templates match your current filter.
                </div>
              ) : (
                filteredTemplates.map((tpl) => {
                  const isSelected = viewMode === 'preview' && selectedTemplate?.id === tpl.id;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => {
                        setSelectedId(tpl.id);
                        setViewMode('preview');
                      }}
                      className={`w-full text-left px-4 py-3 transition-colors cursor-pointer ${
                        isSelected
                          ? 'bg-[#211D70]/5 dark:bg-slate-800/80 border-l-2 border-l-[#211D70] dark:border-l-[#F8C72E]'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                          {tpl.name}
                        </span>
                        <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-slate-400">
                          {tpl.isBuiltIn ? 'Built-in' : 'Saved'}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {tpl.subject}
                      </div>
                      <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-slate-400">
                        <span className="font-medium text-slate-500 dark:text-slate-300">
                          {getTemplateCategoryLabel(tpl.category)}
                          {tpl.mergeTags.length > 0 && (
                            <>
                              {' '}· <span className="font-mono">{tpl.mergeTags.slice(0, 3).map((t) => `{{${t}}}`).join(' ')}</span>
                            </>
                          )}
                        </span>
                        {!tpl.isBuiltIn && (
                          <span className="font-mono tabular-nums">
                            {tpl.usageCount} use{tpl.usageCount === 1 ? '' : 's'}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Right Pane: Preview or Editor */}
          <div className="md:col-span-7 flex flex-col min-h-0 overflow-hidden bg-white dark:bg-slate-900">
            {viewMode === 'edit' ? (
              <form onSubmit={handleSaveTemplate} className="flex-1 min-h-0 flex flex-col overflow-hidden">
                <div className="shrink-0 px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-slate-900 dark:text-white">
                    {editingTemplateId ? 'Edit Saved Template' : 'Create Reusable Template'}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setViewMode('preview');
                      setEditingTemplateId(null);
                      setFormError(null);
                    }}
                    className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    Back to Preview
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto p-5 space-y-3.5">
                  {formError && (
                    <div className="p-2.5 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg">
                      {formError}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-2">
                      <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                        Template Name
                      </label>
                      <input
                        type="text"
                        required
                        maxLength={LIMITS.TEMPLATE_NAME_MAX}
                        value={formName}
                        onChange={(e) => setFormName(e.target.value)}
                        placeholder="e.g. Clinic Follow-up Reminder"
                        className="w-full px-3 py-1.5 text-xs border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                        Category
                      </label>
                      <select
                        value={formCategory}
                        onChange={(e) => setFormCategory(e.target.value as TemplateCategory)}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg"
                      >
                        {TEMPLATE_CATEGORIES.map((cat) => (
                          <option key={cat.id} value={cat.id}>
                            {cat.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                      Subject Line
                    </label>
                    <input
                      ref={subjectInputRef}
                      type="text"
                      required
                      maxLength={LIMITS.SUBJECT_MAX}
                      value={formSubject}
                      onFocus={() => setActiveField('subject')}
                      onChange={(e) => setFormSubject(e.target.value)}
                      placeholder="Follow-up for {{name}} — {{date}}"
                      className="w-full px-3 py-1.5 text-xs border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70]"
                    />
                  </div>

                  {/* Merge Tag Quick-Insert Bar */}
                  <div className="p-2.5 border border-slate-200 dark:border-slate-700 rounded-lg bg-slate-50 dark:bg-slate-800/60 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-medium text-slate-700 dark:text-slate-200">
                        Insert Merge Tag into {activeField === 'subject' ? 'Subject' : 'Body'}
                      </span>
                      {detectedFormTags.length > 0 && (
                        <span className="font-mono text-[10px] text-slate-500">
                          {detectedFormTags.length}/{LIMITS.MAX_TEMPLATE_TAGS} detected
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {MERGE_TAGS.map((tag) => (
                        <button
                          key={tag.key}
                          type="button"
                          onClick={() => insertMergeTag(tag.token)}
                          title={tag.description}
                          className="px-2 py-1 text-[11px] font-mono text-[#211D70] dark:text-[#F8C72E] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800 rounded cursor-pointer"
                        >
                          +{tag.token}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                        Message Body
                      </label>
                      <div className="inline-flex border border-slate-200 dark:border-slate-700 rounded-md overflow-hidden text-[11px]">
                        <button
                          type="button"
                          onClick={() => {
                            if (formBodyMode !== 'html') {
                              setFormBodyHtml(plainTextToSafeHtml(formBodyText));
                              setFormBodyMode('html');
                            }
                          }}
                          className={`px-2 py-0.5 cursor-pointer ${
                            formBodyMode === 'html'
                              ? 'bg-[#211D70] text-white'
                              : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          HTML
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (formBodyMode !== 'text') {
                              setFormBodyText(htmlToPlainText(formBodyHtml));
                              setFormBodyMode('text');
                            }
                          }}
                          className={`px-2 py-0.5 cursor-pointer ${
                            formBodyMode === 'text'
                              ? 'bg-[#211D70] text-white'
                              : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          Plain Text
                        </button>
                      </div>
                    </div>
                    <textarea
                      ref={bodyAreaRef}
                      rows={9}
                      onFocus={() => setActiveField('body')}
                      value={formBodyMode === 'html' ? formBodyHtml : formBodyText}
                      onChange={(e) => {
                        if (formBodyMode === 'html') {
                          setFormBodyHtml(e.target.value);
                          setFormBodyText(htmlToPlainText(e.target.value));
                        } else {
                          setFormBodyText(e.target.value);
                          setFormBodyHtml(plainTextToSafeHtml(e.target.value));
                        }
                      }}
                      placeholder="<p>Hello {{name}},</p><p>...</p>"
                      className={`w-full px-3 py-2 text-xs border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded-lg focus:outline-none focus:border-[#211D70] leading-relaxed ${
                        formBodyMode === 'html' ? 'font-mono' : ''
                      }`}
                    />
                  </div>
                </div>

                <div className="shrink-0 px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setViewMode('preview');
                      setEditingTemplateId(null);
                    }}
                    className="px-3.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="px-4 py-1.5 text-xs font-bold text-[#1E1B4B] bg-[#F8C72E] hover:bg-amber-300 disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    {saving ? 'Saving...' : editingTemplateId ? 'Update Template' : 'Save Template'}
                  </button>
                </div>
              </form>
            ) : selectedTemplate ? (
              <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                <div className="shrink-0 px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                      {selectedTemplate.name}
                    </h3>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {getTemplateCategoryLabel(selectedTemplate.category)} ·{' '}
                      {selectedTemplate.isBuiltIn ? 'Built-in Starter' : 'Saved in Your Library'}
                      {selectedTemplate.mergeTags.length > 0 && (
                        <>
                          {' '}· Tags:{' '}
                          <span className="font-mono text-slate-700 dark:text-slate-200">
                            {selectedTemplate.mergeTags.map((t) => `{{${t}}}`).join(', ')}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => openEditForm(selectedTemplate)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-md hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      {selectedTemplate.isBuiltIn ? (
                        <>
                          <Copy className="w-3 h-3" />
                          Customize Copy
                        </>
                      ) : (
                        <>
                          <Edit3 className="w-3 h-3" />
                          Edit
                        </>
                      )}
                    </button>
                    {!selectedTemplate.isBuiltIn && (
                      <button
                        type="button"
                        disabled={deletingId === selectedTemplate.id}
                        onClick={() => void handleDeleteTemplate(selectedTemplate)}
                        title="Delete template"
                        className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-md cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto p-5 space-y-4">
                  {/* Live Sample Inputs */}
                  <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
                    <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                      Live Merge-Tag Preview Values
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input
                        type="text"
                        value={sampleName}
                        onChange={(e) => setSampleName(e.target.value)}
                        placeholder="Recipient name"
                        className="px-2.5 py-1 text-xs border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded"
                      />
                      <input
                        type="text"
                        value={sampleCompany}
                        onChange={(e) => setSampleCompany(e.target.value)}
                        placeholder="Company / clinic"
                        className="px-2.5 py-1 text-xs border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded"
                      />
                      <input
                        type="text"
                        value={sampleEmail}
                        onChange={(e) => setSampleEmail(e.target.value)}
                        placeholder="Recipient email"
                        className="px-2.5 py-1 text-xs font-mono border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 dark:text-slate-100 rounded"
                      />
                    </div>
                  </div>

                  {/* Rendered Preview Card */}
                  <div className="border border-slate-200 dark:border-slate-700 rounded-lg overflow-hidden">
                    <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-950/60 space-y-0.5 text-xs">
                      <div className="text-slate-500 dark:text-slate-400">
                        Subject:{' '}
                        <span className="font-semibold text-slate-900 dark:text-white">
                          {previewSubject}
                        </span>
                      </div>
                    </div>
                    <div
                      className="p-4 text-xs text-slate-800 dark:text-slate-200 leading-relaxed mail-html-body"
                      dangerouslySetInnerHTML={{ __html: previewHtml }}
                    />
                  </div>
                </div>

                <div className="shrink-0 px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {mode === 'campaign'
                      ? 'Applies raw {{merge_tags}} for batch personalization.'
                      : 'Loads into composer with automatic contact merge-tag fill.'}
                  </span>
                  <button
                    type="button"
                    onClick={() => onApplyTemplate(selectedTemplate)}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5" />
                    Use Template
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex-1 flex items-center justify-center p-8 text-xs text-slate-500">
                Select a template on the left or create a new one.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
