import React, { useEffect, useState } from 'react';
import { ArrowLeft, Download, FileText } from 'lucide-react';
import { fetchPublicShare } from '../lib/workspaceService';
import { formatBytes, isValidOptionalHexColor, isValidOptionalHttpsUrl } from '../lib/validators';
import { SunmedxLogo } from './SunmedxLogo';
import type { PublicShare } from '../types/workspace';

interface PublicShareViewProps {
  shareSlug: string;
  onBackToWorkspace?: () => void;
}

export const PublicShareView: React.FC<PublicShareViewProps> = ({
  shareSlug,
  onBackToWorkspace,
}) => {
  const [share, setShare] = useState<PublicShare | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchPublicShare(shareSlug)
      .then((res) => {
        if (active) setShare(res);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [shareSlug]);

  const isSafeRasterImage = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(
    share?.contentText || ''
  );

  const accentColor =
    share?.portalAccentColor && isValidOptionalHexColor(share.portalAccentColor)
      ? share.portalAccentColor
      : '#211D70';
  const hasCustomLogo = Boolean(share?.portalLogoUrl && isValidOptionalHttpsUrl(share.portalLogoUrl));
  const portalName = share?.portalBrandName?.trim() || '';

  const handleDownload = () => {
    if (!share) return;
    let blob: Blob;
    const dataMatch = share.contentText.match(/^data:([^;,]+)?;base64,([A-Za-z0-9+/=]+)$/);
    if (dataMatch) {
      const bin = atob(dataMatch[2]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      blob = new Blob([bytes], { type: dataMatch[1] || 'application/octet-stream' });
    } else {
      blob = new Blob([share.contentText], { type: 'text/plain;charset=utf-8' });
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = share.name;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      <header className="bg-white border-b border-slate-200 px-6 h-14 flex items-center justify-between">
        <div className="flex items-center gap-3 min-w-0">
          {hasCustomLogo && (
            <img
              src={share?.portalLogoUrl}
              alt={portalName || 'Clinic Portal Logo'}
              className="h-7 w-auto object-contain rounded"
            />
          )}
          {portalName ? (
            <span className="font-display text-sm font-bold text-slate-900 truncate">
              {portalName}
            </span>
          ) : (
            !share?.hidePlatformBranding && <SunmedxLogo variant="light" size="sm" />
          )}
          {portalName && !share?.hidePlatformBranding && (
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
        {loading ? (
          <div className="max-w-2xl w-full bg-white border border-slate-200 rounded-xl p-8 h-64 animate-pulse" />
        ) : !share ? (
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 text-center space-y-2">
            <h1 className="font-display text-lg font-semibold text-slate-900">Share Link Unavailable</h1>
            <p className="text-sm text-slate-500">
              This file link has been revoked or does not exist.
            </p>
          </div>
        ) : (
          <div className="max-w-2xl w-full bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200">
              <div className="flex items-center gap-3 min-w-0">
                <FileText className="w-5 h-5 shrink-0" style={{ color: accentColor }} />
                <div className="min-w-0">
                  <h1 className="font-display text-base font-semibold text-slate-900 truncate">
                    {share.name}
                  </h1>
                  <p className="text-xs text-slate-500 font-mono tabular-nums">
                    {share.mimeType} · {formatBytes(share.sizeBytes)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleDownload}
                style={{ backgroundColor: accentColor }}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white hover:opacity-90 rounded-lg cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download File</span>
              </button>
            </div>

            <div className="border border-slate-200 rounded-lg p-4 bg-slate-50">
              {isSafeRasterImage ? (
                <img
                  src={share.contentText}
                  alt={share.name}
                  className="max-h-96 mx-auto rounded object-contain"
                />
              ) : share.contentText.startsWith('data:') ? (
                <p className="text-xs text-slate-600 text-center py-8">
                  Use the Download File button above to save this attachment.
                </p>
              ) : (
                <pre className="text-xs font-mono text-slate-700 whitespace-pre-wrap break-words max-h-96 overflow-y-auto">
                  {share.contentText}
                </pre>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
};
