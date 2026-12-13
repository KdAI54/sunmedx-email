import React, { useMemo, useState } from 'react';
import {
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  Globe,
  Lock,
  Mail,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  createDriveFile,
  deleteDriveFile,
  toggleDriveFileShare,
} from '../lib/workspaceService';
import { formatBytes, formatTimestamp, LIMITS } from '../lib/validators';
import type { BookingProfile, DriveFile, UserProfile } from '../types/workspace';

interface DriveViewProps {
  profile: UserProfile;
  files: DriveFile[];
  bookingProfile?: BookingProfile | null;
  searchQuery: string;
  loading: boolean;
  onSendViaMail: (file: DriveFile) => void;
  onOpenPublicShare: (shareSlug: string) => void;
  onNotify: (tone: 'success' | 'info' | 'error', message: string) => void;
}

const FOLDERS = ['All', 'Clinical', 'Templates', 'Billing', 'General'];

export const DriveView: React.FC<DriveViewProps> = ({
  profile,
  files,
  bookingProfile,
  searchQuery,
  loading,
  onSendViaMail,
  onOpenPublicShare,
  onNotify,
}) => {
  const portalBranding = useMemo(
    () =>
      bookingProfile
        ? {
            portalBrandName: bookingProfile.portalBrandName || '',
            portalLogoUrl: bookingProfile.portalLogoUrl || '',
            portalAccentColor: bookingProfile.portalAccentColor || '',
            hidePlatformBranding: Boolean(bookingProfile.hidePlatformBranding),
          }
        : undefined,
    [bookingProfile]
  );
  const [activeFolder, setActiveFolder] = useState('All');
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [showUploadModal, setShowUploadModal] = useState(false);

  const [newName, setNewName] = useState('');
  const [newFolder, setNewFolder] = useState('Clinical');
  const [newMime, setNewMime] = useState('text/markdown');
  const [newContent, setNewContent] = useState('');
  const [newPublic, setNewPublic] = useState(false);
  const [saving, setSaving] = useState(false);

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return files.filter((file) => {
      if (activeFolder !== 'All' && file.folder !== activeFolder) return false;
      if (!q) return true;
      return (
        file.name.toLowerCase().includes(q) ||
        file.folder.toLowerCase().includes(q) ||
        file.mimeType.toLowerCase().includes(q)
      );
    });
  }, [files, activeFolder, searchQuery]);

  const selectedFile = useMemo(
    () => filteredFiles.find((f) => f.id === selectedFileId) || filteredFiles[0] || null,
    [filteredFiles, selectedFileId]
  );

  const totalBytes = useMemo(() => files.reduce((sum, f) => sum + (f.sizeBytes || 0), 0), [files]);

  const handleFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 180_000) {
      onNotify('error', 'For lightweight Cloud Drive preview, files must be 180 KB or smaller.');
      return;
    }
    setNewName(file.name.slice(0, LIMITS.FILE_NAME_MAX));
    setNewMime(file.type || 'text/plain');
    if (file.type.startsWith('text/') || file.name.endsWith('.md') || file.name.endsWith('.json') || file.name.endsWith('.csv')) {
      const txt = await file.text();
      setNewContent(txt.slice(0, LIMITS.FILE_CONTENT_MAX));
    } else {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
      }
      setNewContent(`data:${file.type || 'application/octet-stream'};base64,${btoa(bin)}`.slice(0, LIMITS.FILE_CONTENT_MAX));
    }
  };

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setSaving(true);
    try {
      const id = await createDriveFile(profile.uid, {
        name: newName.trim(),
        folder: newFolder,
        mimeType: newMime,
        sizeBytes: new TextEncoder().encode(newContent).length,
        contentText: newContent,
        isPublic: newPublic,
        portalBranding,
      });
      setSelectedFileId(id);
      setShowUploadModal(false);
      setNewName('');
      setNewContent('');
      setNewPublic(false);
      onNotify('success', `Saved "${newName.trim()}" to Cloud Drive.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unable to save Drive file.');
    } finally {
      setSaving(false);
    }
  };

  const handleDownload = (file: DriveFile) => {
    let blob: Blob;
    const dataMatch = file.contentText.match(/^data:([^;,]+)?;base64,([A-Za-z0-9+/=]+)$/);
    if (dataMatch) {
      const bin = atob(dataMatch[2]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      blob = new Blob([bytes], { type: dataMatch[1] || 'application/octet-stream' });
    } else {
      blob = new Blob([file.contentText], { type: 'text/plain;charset=utf-8' });
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyShareLink = async (file: DriveFile) => {
    const shareUrl = `${window.location.origin}/share/${file.shareSlug}`;
    await navigator.clipboard.writeText(shareUrl);
    onNotify('info', 'Copied public Drive share URL.');
  };

  if (loading) {
    return (
      <div className="flex-1 bg-white border border-slate-200 rounded-xl p-6 space-y-3">
        {[1, 2, 3, 4].map((n) => (
          <div key={n} className="h-11 bg-slate-100 rounded-lg animate-pulse" />
        ))}
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
          {FOLDERS.map((folder) => (
            <button
              key={folder}
              type="button"
              onClick={() => setActiveFolder(folder)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                activeFolder === folder
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {folder}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-4">
          <span className="text-xs text-slate-500 font-mono tabular-nums">
            {files.length} files · {formatBytes(totalBytes)}
          </span>
          <button
            type="button"
            onClick={() => setShowUploadModal(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg transition-colors whitespace-nowrap cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Upload / New File</span>
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 bg-white border border-slate-200 rounded-xl grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
        <div className="lg:col-span-7 border-b lg:border-b-0 lg:border-r border-slate-200 overflow-y-auto">
          {filteredFiles.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center p-10 text-center space-y-3">
              <FolderOpen className="w-8 h-8 text-slate-300" />
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-slate-900">No files in {activeFolder}</h3>
                <p className="text-xs text-slate-500">
                  Upload clinical handouts, PDFs, or text notes to share via link or attach in Mail.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowUploadModal(true)}
                className="px-4 py-2 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg cursor-pointer"
              >
                Upload First File
              </button>
            </div>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold text-slate-500">
                  <th className="py-2.5 px-4">File</th>
                  <th className="py-2.5 px-3">Folder</th>
                  <th className="py-2.5 px-3 text-right">Size</th>
                  <th className="py-2.5 px-3">Sharing</th>
                  <th className="py-2.5 px-4 text-right">Modified</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filteredFiles.map((file) => {
                  const selected = selectedFile?.id === file.id;
                  return (
                    <tr
                      key={file.id}
                      onClick={() => setSelectedFileId(file.id)}
                      className={`cursor-pointer transition-colors ${
                        selected ? 'bg-teal-50/70' : 'hover:bg-slate-50'
                      }`}
                    >
                      <td className="py-2.5 px-4 font-medium text-slate-900 max-w-[200px] truncate">
                        {file.name}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">{file.folder}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500">
                        {formatBytes(file.sizeBytes)}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">
                        {file.isPublic ? (
                          <span className="inline-flex items-center gap-1 text-[#211D70] font-medium">
                            <Globe className="w-3 h-3" />
                            <span>Public Link</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-slate-500">
                            <Lock className="w-3 h-3" />
                            <span>Private</span>
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-400">
                        {formatTimestamp(file.updatedAt)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        <div className="lg:col-span-5 p-5 overflow-y-auto flex flex-col">
          {!selectedFile ? (
            <div className="flex-1 flex items-center justify-center text-xs text-slate-400">
              Select a file to preview or manage sharing
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-3 pb-3 border-b border-slate-200">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <FileText className="w-4 h-4 text-teal-600 shrink-0" />
                    <h3 className="text-sm font-semibold text-slate-900 truncate">
                      {selectedFile.name}
                    </h3>
                  </div>
                  <p className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
                    {selectedFile.folder} · {selectedFile.mimeType} · {formatBytes(selectedFile.sizeBytes)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    await deleteDriveFile(profile.uid, selectedFile);
                    onNotify('info', `Deleted ${selectedFile.name}.`);
                  }}
                  title="Delete file"
                  className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleDownload(selectedFile)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download</span>
                </button>
                <button
                  type="button"
                  onClick={() => onSendViaMail(selectedFile)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] rounded-lg cursor-pointer"
                >
                  <Mail className="w-3.5 h-3.5" />
                  <span>Send via Mail</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await toggleDriveFileShare(
                      profile.uid,
                      selectedFile,
                      !selectedFile.isPublic,
                      portalBranding
                    );
                    onNotify(
                      'success',
                      !selectedFile.isPublic ? 'Enabled public share link.' : 'Revoked public share link.'
                    );
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  {selectedFile.isPublic ? <Lock className="w-3.5 h-3.5" /> : <Globe className="w-3.5 h-3.5" />}
                  <span>{selectedFile.isPublic ? 'Make Private' : 'Enable Share Link'}</span>
                </button>
              </div>

              {selectedFile.isPublic && (
                <div className="p-3 bg-teal-50/70 border border-teal-200 rounded-lg flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono text-teal-900 truncate">
                    /share/{selectedFile.shareSlug}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleCopyShareLink(selectedFile)}
                      className="inline-flex items-center gap-1 text-teal-800 font-medium cursor-pointer"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenPublicShare(selectedFile.shareSlug)}
                      className="text-teal-800 hover:text-teal-950 cursor-pointer"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}

              <div className="border border-slate-200 rounded-lg p-3.5 bg-slate-50">
                <div className="text-[11px] font-semibold text-slate-500 mb-2">Content Preview</div>
                {/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(selectedFile.contentText) ? (
                  <img
                    src={selectedFile.contentText}
                    alt={selectedFile.name}
                    className="max-h-56 rounded border border-slate-200 object-contain"
                  />
                ) : selectedFile.contentText.startsWith('data:') ? (
                  <p className="text-xs text-slate-500">
                    Binary file stored safely. Click Download to save locally.
                  </p>
                ) : (
                  <pre className="text-xs font-mono text-slate-700 whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
                    {selectedFile.contentText || '(Empty document)'}
                  </pre>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {showUploadModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/25 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-lg shadow-xl">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-slate-900">
                Upload or Create Drive File
              </h3>
              <button
                type="button"
                onClick={() => setShowUploadModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleCreateFile} className="p-5 space-y-4">
              <label className="block border border-dashed border-slate-300 rounded-lg p-4 text-center cursor-pointer hover:bg-slate-50 transition-colors">
                <Upload className="w-5 h-5 text-teal-600 mx-auto mb-1.5" />
                <span className="text-xs font-medium text-slate-700 block">
                  Choose local file (up to 180 KB) or type a note below
                </span>
                <input type="file" onChange={handleFileInput} className="hidden" />
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">File Name</label>
                  <input
                    type="text"
                    required
                    maxLength={LIMITS.FILE_NAME_MAX}
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="Clinic_Policy.md"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-teal-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Folder</label>
                  <select
                    value={newFolder}
                    onChange={(e) => setNewFolder(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-teal-600"
                  >
                    {FOLDERS.filter((f) => f !== 'All').map((f) => (
                      <option key={f} value={f}>
                        {f}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Content</label>
                <textarea
                  rows={5}
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                  placeholder="Write Markdown, CSV, or plain text content..."
                  className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-teal-600"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newPublic}
                  onChange={(e) => setNewPublic(e.target.checked)}
                  className="accent-teal-600"
                />
                <span>Generate active public share link immediately</span>
              </label>

              <div className="pt-2 border-t border-slate-200 flex justify-end">
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-medium text-white bg-[#211D70] hover:bg-[#2F3A95] disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                >
                  {saving ? 'Saving...' : 'Save to Drive'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
