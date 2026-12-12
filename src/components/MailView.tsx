import React, { useMemo, useState } from 'react';
import {
  Archive,
  Download,
  Inbox,
  MailOpen,
  Paperclip,
  RefreshCw,
  Reply,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
} from 'lucide-react';
import {
  createMailMessage,
  deleteMailMessagePermanently,
  recordDeliveryLog,
  seedStarterWorkspace,
  triageMailMessage,
} from '../lib/workspaceService';
import { formatTimestamp, randomId } from '../lib/validators';
import type { DriveFile, MailFolder, MailMessage, UserProfile } from '../types/workspace';

interface MailViewProps {
  profile: UserProfile;
  messages: MailMessage[];
  driveFiles: DriveFile[];
  activeFolder: MailFolder;
  searchQuery: string;
  loading: boolean;
  onSelectFolder: (folder: MailFolder) => void;
  onCompose: (opts?: { replyTo?: MailMessage; draft?: MailMessage }) => void;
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

export const MailView: React.FC<MailViewProps> = ({
  profile,
  messages,
  driveFiles,
  activeFolder,
  searchQuery,
  loading,
  onCompose,
  onNotify,
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [syncingWebhook, setSyncingWebhook] = useState(false);
  const [seeding, setSeeding] = useState(false);

  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return messages.filter((msg) => {
      const folderMatch =
        activeFolder === 'starred'
          ? msg.isStarred && msg.folder !== 'trash' && msg.folder !== 'spam'
          : msg.folder === activeFolder;
      if (!folderMatch) return false;
      if (!q) return true;
      return (
        msg.subject.toLowerCase().includes(q) ||
        msg.fromName.toLowerCase().includes(q) ||
        msg.fromEmail.toLowerCase().includes(q) ||
        msg.toEmail.toLowerCase().includes(q) ||
        msg.snippet.toLowerCase().includes(q)
      );
    });
  }, [messages, activeFolder, searchQuery]);

  const selectedMessage = useMemo(
    () => filteredMessages.find((m) => m.id === selectedId) || filteredMessages[0] || null,
    [filteredMessages, selectedId]
  );

  const handleOpenMessage = async (msg: MailMessage) => {
    setSelectedId(msg.id);
    if (!msg.isRead) {
      await triageMailMessage(profile.uid, msg.id, { isRead: true });
    }
  };

  const handleSyncInbound = async () => {
    setSyncingWebhook(true);
    try {
      const res = await fetch('/api/webhooks/inbound-events');
      const data = (await res.json()) as {
        events?: Array<{
          id: string;
          fromEmail: string;
          fromName: string;
          toEmail: string;
          subject: string;
          bodyText: string;
        }>;
      };
      const events = data.events || [];
      if (events.length === 0) {
        onNotify('info', 'No pending inbound Cloudflare emails in queue.');
        setSyncingWebhook(false);
        return;
      }

      const ackIds: string[] = [];
      for (const evt of events) {
        const isMarkedSpam = /^\s*(\[spam\]|\*\*\*spam\*\*\*)/i.test(evt.subject || '');
        await createMailMessage(profile.uid, {
          folder: isMarkedSpam ? 'spam' : 'inbox',
          threadId: randomId('thr'),
          fromEmail: evt.fromEmail,
          fromName: evt.fromName,
          toEmail: evt.toEmail,
          subject: evt.subject,
          snippet: evt.bodyText.replace(/\s+/g, ' '),
          bodyText: evt.bodyText,
          isRead: false,
          isStarred: false,
          deliveryStatus: 'received',
          attachmentNames: [],
          attachmentDriveIds: [],
        });
        await recordDeliveryLog(profile.uid, {
          provider: 'cloudflare_inbound',
          direction: 'inbound',
          recipient: evt.toEmail,
          subject: evt.subject,
          status: 'delivered',
          detail: `Received from ${evt.fromEmail} via Cloudflare Email Routing webhook.`,
        });
        ackIds.push(evt.id);
      }

      await fetch('/api/webhooks/inbound-events/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ackIds }),
      });

      onNotify('success', `Synced ${events.length} inbound email${events.length > 1 ? 's' : ''} into Inbox.`);
    } catch {
      onNotify('error', 'Failed to sync inbound webhook queue.');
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
      onNotify('info', `Attachment ${fallbackName} is stored in Drive.`);
      return;
    }
    const blob = new Blob([file.contentText], { type: file.mimeType || 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (loading) {
    return (
      <div className="flex-1 bg-white border border-slate-200 rounded-xl p-6 space-y-3">
        {[1, 2, 3, 4].map((n) => (
          <div key={n} className="h-12 bg-slate-100 rounded-lg animate-pulse" />
        ))}
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 bg-white border border-slate-200 rounded-xl flex flex-col overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between gap-4 bg-slate-50/70">
        <div className="flex items-center gap-3 text-xs text-slate-600">
          <span className="font-semibold text-slate-900 capitalize">{activeFolder}</span>
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">{filteredMessages.length} messages</span>
        </div>
        <div className="flex items-center gap-2">
          {activeFolder === 'spam' && filteredMessages.length > 0 && (
            <button
              type="button"
              onClick={async () => {
                for (const m of filteredMessages) {
                  await deleteMailMessagePermanently(profile.uid, m.id);
                }
                onNotify('info', `Deleted ${filteredMessages.length} spam message(s) permanently.`);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-600 bg-white border border-red-200 hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Empty Spam</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleSyncInbound}
            disabled={syncingWebhook}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncingWebhook ? 'animate-spin' : ''}`} />
            <span>Sync Inbound</span>
          </button>
        </div>
      </div>

      {filteredMessages.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center p-10 text-center space-y-3">
          {activeFolder === 'spam' ? (
            <ShieldAlert className="w-8 h-8 text-slate-300" />
          ) : (
            <Inbox className="w-8 h-8 text-slate-300" />
          )}
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-slate-900">
              No messages in {activeFolder}
            </h3>
            <p className="text-xs text-slate-500 max-w-sm">
              {activeFolder === 'spam'
                ? 'Messages marked as spam appear here. You can restore safe messages to Inbox or delete them permanently.'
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
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                {seeding ? 'Loading...' : 'Load Starter Messages'}
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12">
          <div className="lg:col-span-5 border-b lg:border-b-0 lg:border-r border-slate-200 overflow-y-auto divide-y divide-slate-100">
            {filteredMessages.map((msg) => {
              const isSelected = selectedMessage?.id === msg.id;
              return (
                <div
                  key={msg.id}
                  onClick={() => handleOpenMessage(msg)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') handleOpenMessage(msg);
                  }}
                  className={`px-4 py-3 cursor-pointer transition-colors ${
                    isSelected ? 'bg-[#211D70]/5 border-r-2 border-[#211D70]' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`text-sm truncate ${
                        msg.isRead ? 'font-normal text-slate-700' : 'font-semibold text-slate-900'
                      }`}
                    >
                      {activeFolder === 'sent' || activeFolder === 'drafts' ? `To: ${msg.toEmail}` : msg.fromName}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-slate-400 font-mono tabular-nums">
                        {formatTimestamp(msg.createdAt)}
                      </span>
                      <button
                        type="button"
                        aria-label={msg.isStarred ? 'Unstar message' : 'Star message'}
                        onClick={(e) => {
                          e.stopPropagation();
                          triageMailMessage(profile.uid, msg.id, { isStarred: !msg.isStarred });
                        }}
                        className="p-0.5 text-slate-400 hover:text-amber-500 cursor-pointer"
                      >
                        <Star
                          className={`w-3.5 h-3.5 ${
                            msg.isStarred ? 'fill-amber-400 text-amber-500' : ''
                          }`}
                        />
                      </button>
                    </div>
                  </div>
                  <div
                    className={`text-xs mt-0.5 truncate ${
                      msg.isRead ? 'text-slate-600' : 'font-medium text-slate-900'
                    }`}
                  >
                    {msg.subject}
                  </div>
                  <div className="text-xs text-slate-400 mt-0.5 truncate">{msg.snippet}</div>
                </div>
              );
            })}
          </div>

          <div className="lg:col-span-7 overflow-y-auto p-6 flex flex-col">
            {selectedMessage && (
              <>
                <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-slate-200">
                  <div className="space-y-1.5 min-w-0">
                    <h2 className="font-display text-lg font-semibold text-slate-900 [text-wrap:balance]">
                      {selectedMessage.subject}
                    </h2>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      <span className="font-medium text-slate-800">{selectedMessage.fromName}</span>
                      <span className="font-mono">&lt;{selectedMessage.fromEmail}&gt;</span>
                      <span aria-hidden="true">·</span>
                      <span>To: {selectedMessage.toEmail}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{formatTimestamp(selectedMessage.createdAt)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#211D70] font-medium">
                        {DELIVERY_LABELS[selectedMessage.deliveryStatus]}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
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
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                      >
                        <Reply className="w-3.5 h-3.5" />
                        <span>Reply</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        triageMailMessage(profile.uid, selectedMessage.id, {
                          isRead: !selectedMessage.isRead,
                        })
                      }
                      title={selectedMessage.isRead ? 'Mark unread' : 'Mark read'}
                      className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg cursor-pointer"
                    >
                      <MailOpen className="w-4 h-4" />
                    </button>

                    {selectedMessage.folder !== 'spam' && selectedMessage.folder !== 'drafts' && (
                      <button
                        type="button"
                        onClick={() => {
                          triageMailMessage(profile.uid, selectedMessage.id, { folder: 'spam' });
                          onNotify('info', 'Moved message to Spam.');
                        }}
                        title="Report Spam"
                        className="p-1.5 text-slate-500 hover:text-amber-600 hover:bg-amber-50 rounded-lg cursor-pointer"
                      >
                        <ShieldAlert className="w-4 h-4" />
                      </button>
                    )}

                    {selectedMessage.folder !== 'archive' && selectedMessage.folder !== 'spam' && (
                      <button
                        type="button"
                        onClick={() => {
                          triageMailMessage(profile.uid, selectedMessage.id, { folder: 'archive' });
                          onNotify('info', 'Moved message to Archive.');
                        }}
                        title="Archive"
                        className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg cursor-pointer"
                      >
                        <Archive className="w-4 h-4" />
                      </button>
                    )}

                    {selectedMessage.folder === 'spam' ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            triageMailMessage(profile.uid, selectedMessage.id, { folder: 'inbox' });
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
                            deleteMailMessagePermanently(profile.uid, selectedMessage.id);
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
                          triageMailMessage(profile.uid, selectedMessage.id, { folder: 'trash' });
                          onNotify('info', 'Moved message to Trash.');
                        }}
                        title="Move to Trash"
                        className="p-1.5 text-slate-500 hover:text-red-600 hover:bg-red-50 rounded-lg cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          deleteMailMessagePermanently(profile.uid, selectedMessage.id);
                          onNotify('info', 'Permanently deleted message.');
                        }}
                        className="px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 rounded-lg cursor-pointer whitespace-nowrap"
                      >
                        Delete Forever
                      </button>
                    )}
                  </div>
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
                        triageMailMessage(profile.uid, selectedMessage.id, { folder: 'inbox' });
                        onNotify('success', 'Moved message back to Inbox.');
                      }}
                      className="px-3 py-1 bg-white border border-amber-300 text-amber-950 font-medium rounded hover:bg-amber-100 cursor-pointer whitespace-nowrap"
                    >
                      Report Not Spam
                    </button>
                  </div>
                )}

                {selectedMessage.attachmentNames.length > 0 && (
                  <div className="mt-4 p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
                      <Paperclip className="w-3.5 h-3.5" />
                      <span>Drive Attachments</span>
                    </div>
                    <div className="flex flex-wrap gap-3">
                      {selectedMessage.attachmentNames.map((name, idx) => {
                        const driveId = selectedMessage.attachmentDriveIds[idx] || '';
                        return (
                          <button
                            key={`${name}-${idx}`}
                            type="button"
                            onClick={() => handleDownloadDriveAttachment(driveId, name)}
                            className="inline-flex items-center gap-1.5 text-xs text-[#211D70] hover:underline cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>{name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="mt-5 text-sm text-slate-700 leading-relaxed whitespace-pre-wrap">
                  {selectedMessage.bodyText}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
