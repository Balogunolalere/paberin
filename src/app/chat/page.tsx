'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { ScrollReveal } from '@/components/ScrollReveal';
import { Logo } from '@/components/Logo';
import {
  api,
  apiFetch,
  formatNaira,
  type ChatMessage,
  type ChatResponse,
} from '@/lib/api';
import { CHAT_ORDER_URL, buildChatSpecsFromCustom, buildChatSpecsFromQuote, stashChatHandoff } from '@/lib/chat-order';
import type { ChatSpecs, ChatAttachment } from '@/lib/chat';
import { CHAT_IMAGE_MAX, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_TYPES } from '@/lib/chat';
import { useRouter } from 'next/navigation';

/**
 * Paberin AI Chat — wired to /api/chat with DeepSeek (deepseek-chat).
 *
 * Talk to Paberin's AI assistant about materials, lead times, quotes,
 * delivery, anything. If the assistant builds a quote during the chat,
 * we surface an "Order Now" CTA that hands off to /order.
 */

interface UIMessage extends ChatMessage {
  id: string;
  pending?: boolean;
  quote?: ChatResponse['quote'];
  custom?: ChatResponse['custom'];
  renderOrderNow?: boolean;
  /** Reference images attached to this user turn. */
  attachments?: ChatAttachment[];
  /** Message is a client-side failure notice, not an assistant reply — styled differently and never sent back as history. */
  isError?: boolean;
}

const WELCOME_MSG: UIMessage = {
  id: 'welcome',
  role: 'assistant',
  content:
    "Hello — I'm Paberin's assistant. Ask me about materials, lead times, pricing, or your existing order. I can also build a quote for you right here.",
};

const SUGGESTIONS = [
  'What materials do you cut?',
  'How much for 3 full bubas?',
  'Quote for 200 leather tags',
  'How fast is express delivery?',
  'Do you do cake toppers?',
  'I need acrylic signage, 4×4 ft',
];

function uid() {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Lightweight markdown renderer — handles **bold**, *italic*, `code`,
 * newlines → <br/>, and https:// links without external dependencies.
 */
function renderMarkdown(text: string): React.ReactNode[] {
  if (!text) return [];
  const parts: React.ReactNode[] = [];
  // Split by newlines first, then process each line
  const lines = text.split('\n');
  lines.forEach((line, li) => {
    if (li > 0) parts.push(<br key={`br-${li}`} />);
    // Process inline formatting per line
    const tokens = line.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|https?:\/\/\S+)/g);
    tokens.forEach((tok, ti) => {
      if (!tok) return;
      if (tok.startsWith('**') && tok.endsWith('**')) {
        parts.push(<strong key={`${li}-${ti}`}>{tok.slice(2, -2)}</strong>);
      } else if (tok.startsWith('*') && tok.endsWith('*') && !tok.startsWith('**')) {
        parts.push(<em key={`${li}-${ti}`}>{tok.slice(1, -1)}</em>);
      } else if (tok.startsWith('`') && tok.endsWith('`')) {
        parts.push(<code key={`${li}-${ti}`} className="font-mono text-[0.9em] bg-[#EAEAEA] px-1 rounded">{tok.slice(1, -1)}</code>);
      } else if (/^https?:\/\//.test(tok)) {
        parts.push(<a key={`${li}-${ti}`} href={tok} target="_blank" rel="noopener noreferrer" className="text-[#FF5C00] underline hover:no-underline">{tok}</a>);
      } else {
        parts.push(<span key={`${li}-${ti}`}>{tok}</span>);
      }
    });
  });
  return parts;
}

function ChatContent() {
  const router = useRouter();
  const [messages, setMessages] = useState<UIMessage[]>([WELCOME_MSG]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [pendingQuote, setPendingQuote] = useState<ChatResponse['quote'] | null>(null);
  const [pendingCustom, setPendingCustom] = useState<ChatResponse['custom'] | null>(null);
  const [openQuotes, setOpenQuotes] = useState<ChatResponse['openQuotes']>(undefined);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const userTurns = messages.filter((m) => m.role === 'user').length;
  useEffect(() => {
    if (userTurns > 0) setShowSuggestions(false);
  }, [userTurns]);
  const fileRef = useRef<HTMLInputElement>(null);
  const lastAttachmentsRef = useRef<ChatAttachment[]>([]);
  // Last customer query — passed to the order form so the customer's own
  // words (what they want, what they agreed to pay) reach the order notes.
  const lastUserQueryRef = useRef<string>('');

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  }, [messages]);

  // Start a brand new chat
  const newChat = useCallback(() => {
    setMessages([WELCOME_MSG]);
    setPendingQuote(null);
    setSessionId(undefined);
    setError(null);
    setInput('');
    setAttachments([]);
    setAttachmentError(null);
    lastAttachmentsRef.current = [];
    inputRef.current?.focus();
  }, []);

  const send = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      const files = attachments;
      if ((!trimmed && files.length === 0) || sending || uploading) return;
      lastUserQueryRef.current = trimmed || '(image attached)';
      if (files.length > 0) {
        lastAttachmentsRef.current = files.map(({ dataUrl: _dataUrl, ...rest }) => rest);
      }
      setError(null);
      setInput('');

      const userMsg: UIMessage = {
        id: uid(),
        role: 'user',
        content: trimmed || '(image attached)',
        attachments: files,
      };
      const pendingMsg: UIMessage = {
        id: uid(),
        role: 'assistant',
        content: '',
        pending: true,
      };
      setMessages((prev) => [...prev, userMsg, pendingMsg]);
      setAttachments([]);
      setAttachmentError(null);
      setSending(true);

      try {
        const history: ChatMessage[] = messages
          .filter((m) => !m.pending && m.content && !m.isError)
          .map((m) => ({ role: m.role, content: m.content }));

        let customerPhone: string | undefined;
        try {
          const stored = localStorage.getItem('paberin_customer');
          if (stored) {
            const parsed = JSON.parse(stored);
            if (parsed?.phone) customerPhone = parsed.phone;
          }
        } catch { /* ignore storage errors */ }

        const attachmentNote = files.length
          ? `\n\n[Customer attached ${files.length} reference image${files.length > 1 ? 's' : ''}: ${files.map((a) => a.url).join(' ')}]`
          : '';
        const res = await api.sendChat({
          message: `${trimmed || 'Please review the attached reference image(s).'}${attachmentNote}`,
          brand: 'paberin',
          mode: 'live',
          history,
          sessionId,
          customerPhone,
          ...(files.length
            ? {
                attachments: files.map(({ dataUrl: _dataUrl, ...rest }) => rest),
                ...(files[0].dataUrl ? { image_base64: files[0].dataUrl } : {}),
              }
            : {}),
        });

        if (sessionId !== res.sessionId) setSessionId(res.sessionId);

        setMessages((prev) =>
          prev.map((m) =>
            m.id === pendingMsg.id
              ? {
                  ...m,
                  content: res.assistant_text || '(no reply)',
                  pending: false,
                  quote: res.quote,
                  custom: res.custom,
                  renderOrderNow: res.render_order_now,
                }
              : m
          )
        );

        if (res.quote) setPendingQuote(res.quote);
        if (res.custom) setPendingCustom(res.custom);
        if (res.openQuotes?.length) setOpenQuotes(res.openQuotes);
      } catch (err: any) {
        const timedOut =
          err?.name === 'TimeoutError' ||
          err?.name === 'AbortError' ||
          /timed out|aborted|taking too long/i.test(err?.message || '');
        const serverBusy = err?.status === 504 || err?.status === 503 || err?.status === 429;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === pendingMsg.id
              ? {
                  ...m,
                  content: serverBusy
                    ? 'The assistant is taking a bit longer than usual right now. Please try again in a moment.'
                    : timedOut
                      ? 'The assistant is taking too long to respond. Please try again.'
                      : "I couldn't reach the assistant just now. Please try again, or call 0806 058 0419.",
                  pending: false,
                  isError: true,
                }
              : m
          )
        );
        setError(
          serverBusy
            ? 'The assistant is busy right now. Please try again shortly.'
            : timedOut
              ? 'Request timed out. Please try again.'
              : err?.message || 'Chat failed.'
        );
      } finally {
        setSending(false);
        inputRef.current?.focus();
      }
    },
    [messages, sending, sessionId, attachments, uploading]
  );

  /**
   * Hand the order off to the form: the details go to sessionStorage, the URL
   * keeps only `?from=chat` — see @/lib/chat-order for why they are not in it.
   */
  const handOffToOrder = useCallback((specs: ChatSpecs) => {
    stashChatHandoff(specs, lastUserQueryRef.current, lastAttachmentsRef.current);
    router.push(CHAT_ORDER_URL);
  }, [router]);

  const readDataUrl = (file: File) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setAttachmentError(null);
    if (attachments.length + files.length > CHAT_IMAGE_MAX) {
      setAttachmentError(`You can attach up to ${CHAT_IMAGE_MAX} images.`);
      return;
    }
    setUploading(true);
    const next = [...attachments];
    try {
      for (const file of files) {
        if (!(CHAT_IMAGE_TYPES as readonly string[]).includes(file.type)) {
          setAttachmentError(`${file.name}: only PNG, JPEG or WebP images are allowed.`);
          continue;
        }
        if (file.size > CHAT_IMAGE_MAX_BYTES) {
          setAttachmentError(`${file.name}: exceeds the ${CHAT_IMAGE_MAX_BYTES / 1024 / 1024}MB limit.`);
          continue;
        }
        try {
          const dataUrl = await readDataUrl(file);
          const uploaded = await apiFetch<{ url?: string; publicId?: string }>('/api/upload', {
            method: 'POST',
            body: JSON.stringify({ file: dataUrl, folder: 'paberin-designs' }),
          });
          if (!uploaded?.url) throw new Error('no URL returned');
          next.push({ url: uploaded.url, publicId: uploaded.publicId, name: file.name, dataUrl });
        } catch {
          setAttachmentError(`${file.name}: upload failed. Please try again.`);
        }
      }
      setAttachments(next);
    } finally {
      setUploading(false);
    }
  };

  const onFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await uploadFiles(files);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send(input);
    }
  };

  return (
    <div className="max-w-[90rem] mx-auto px-4 sm:px-6 md:px-10 py-8 sm:py-12 md:py-16">
      <ScrollReveal>
        <div className="mb-8 flex items-center gap-3">
          <Logo className="text-3xl sm:text-4xl" />
          <span className="font-mono text-[11px] uppercase tracking-[0.15em] text-[#999] hidden sm:inline">
            / Assistant
          </span>
          <div className="ml-auto">
            <button
              onClick={newChat}
              className="text-xs font-mono uppercase tracking-[0.1em] text-[#888888] hover:text-[#FF5C00] transition-colors flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-[#EAEAEA] hover:border-[#FF5C00]"
              aria-label="Start new chat"
              title="Start a fresh conversation"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M2 2h10v10H2zM7 5v4M5 7h4" />
              </svg>
              <span className="hidden sm:inline">New Chat</span>
            </button>
          </div>
        </div>
      </ScrollReveal>

      <ScrollReveal delay={0.05}>
        <div className="mb-8">
          <h1 className="text-2xl sm:text-3xl md:text-5xl font-bold text-black leading-[1.1]">
            Ask anything<span className="text-[#FF5C00]">.</span>
          </h1>
          <p className="text-base text-[#666666] max-w-[40rem] mt-4 leading-relaxed">
            Materials, pricing, lead times, delivery — get instant answers. If
            you describe your project, I&apos;ll build a quote on the spot.
          </p>
        </div>
      </ScrollReveal>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 lg:gap-8">
        {/* Chat panel */}
        <div className="lg:col-span-2">
          <div className="card flex flex-col h-[70vh] min-h-[500px] p-0 overflow-hidden">
            {/* Messages */}
            <div
              ref={scrollRef}
              className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5"
            >
              {messages.map((m) => (
                <div
                  key={m.id}
                  className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}
                >
                  <div
                    className={`max-w-[85%] sm:max-w-[75%] ${
                      m.role === 'user'
                        ? 'bg-[#FF5C00] text-white rounded-2xl rounded-br-sm'
                        : m.isError
                          ? 'bg-[#FFF7F0] text-[#8A2B00] rounded-2xl rounded-bl-sm border border-[#E05200]/40'
                          : 'bg-[#F7F7F7] text-black rounded-2xl rounded-bl-sm border border-[#EAEAEA]'
                    } px-4 py-3`}
                  >
                    {m.pending ? (
                      <div className="flex items-center gap-2">
                        <span className="w-2 h-2 rounded-full bg-[#888888] animate-bounce" />
                        <span className="w-2 h-2 rounded-full bg-[#888888] animate-bounce" style={{ animationDelay: '0.15s' }} />
                        <span className="w-2 h-2 rounded-full bg-[#888888] animate-bounce" style={{ animationDelay: '0.3s' }} />
                      </div>
                    ) : (
                      <>
                        <div className="text-sm leading-relaxed whitespace-pre-wrap">
                          {renderMarkdown(m.content)}
                        </div>
                        {m.attachments && m.attachments.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-2">
                            {m.attachments.map((a, i) => (
                              <img
                                key={`${a.url}-${i}`}
                                src={a.dataUrl || a.url}
                                alt={a.name}
                                className="max-h-40 max-w-[160px] rounded border border-current/20 object-cover"
                              />
                            ))}
                          </div>
                        )}
                        {m.isError && (
                          <p className="text-[10px] font-mono uppercase tracking-[0.12em] text-[#E05200] mt-1.5">
                            Connection issue — your message was not sent
                          </p>
                        )}
                        {m.quote && (
                          <div className="mt-3 pt-3 border-t border-current/20">
                            <p className="font-mono text-[10px] uppercase tracking-[0.12em] opacity-70 mb-1">
                              Confirmed Price
                            </p>
                            <p className="text-lg font-bold">
                              {formatNaira(m.quote.price)}
                              {m.quote.original_price &&
                                m.quote.original_price > m.quote.price && (
                                  <span className="text-xs line-through opacity-60 ml-2">
                                    {formatNaira(m.quote.original_price)}
                                  </span>
                                )}
                            </p>
                            {m.quote.summary && (
                              <p className="text-xs opacity-80 mt-1">
                                {m.quote.summary}
                              </p>
                            )}
                          </div>
                        )}
                        {m.custom && !m.renderOrderNow && (
                          <div className="mt-3 pt-3 border-t border-current/20">
                            <p className="font-mono text-[10px] uppercase tracking-[0.12em] opacity-70 mb-1">
                              Custom job — pricing confirmed shortly
                            </p>
                          </div>
                        )}
                        {m.renderOrderNow && (
                          <Link
                            href={CHAT_ORDER_URL}
                            onClick={(e) => { e.preventDefault(); handOffToOrder(buildChatSpecsFromQuote(m.quote!)); }}
                            className="mt-3 inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide bg-white text-[#FF5C00] hover:bg-[#FF5C00] hover:text-white border border-[#FF5C00] px-3 py-1.5 rounded-full transition-colors"
                          >
                            Order Now
                            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
                              <path d="M2 6h8M6 2l4 4-4 4" />
                            </svg>
                          </Link>
                        )}
                        {m.custom && !m.renderOrderNow && (
                          <Link
                            href={CHAT_ORDER_URL}
                            onClick={(e) => { e.preventDefault(); handOffToOrder(buildChatSpecsFromCustom(m.custom)); }}
                            className="mt-3 inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide bg-white text-[#FF5C00] hover:bg-[#FF5C00] hover:text-white border border-[#FF5C00] px-3 py-1.5 rounded-full transition-colors"
                          >
                            Place Custom Order
                            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
                              <path d="M2 6h8M6 2l4 4-4 4" />
                            </svg>
                          </Link>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Starter questions — shown on an empty thread, then hidden;
                a small toggle brings them back if the customer wants them. */}
            {(messages.length <= 1 || showSuggestions) && (
              <div className="px-4 sm:px-6 pb-3 flex flex-wrap gap-2">
                {SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    onClick={() => send(s)}
                    className="text-xs px-3 py-1.5 rounded-full border border-[#EAEAEA] text-[#666666] hover:border-[#FF5C00] hover:text-[#FF5C00] transition-colors"
                  >
                    {s}
                  </button>
                ))}
                {userTurns > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowSuggestions(false)}
                    className="text-xs px-3 py-1.5 rounded-full text-[#888888] hover:text-black transition-colors"
                  >
                    Hide
                  </button>
                )}
              </div>
            )}
            {userTurns > 0 && !showSuggestions && (
              <div className="px-4 sm:px-6 pb-3">
                <button
                  type="button"
                  onClick={() => setShowSuggestions(true)}
                  data-testid="chat-suggestions-toggle"
                  className="text-[11px] px-3 py-1.5 rounded-full border border-[#EAEAEA] text-[#666666] hover:border-[#FF5C00] hover:text-[#FF5C00] transition-colors"
                >
                  Starter questions
                </button>
              </div>
            )}

            {/* Input */}
            <div
              className={`border-t p-3 sm:p-4 transition-colors ${
                dragActive ? 'border-[#FF5C00] bg-[#FFF1E8]' : 'border-[#EAEAEA] bg-white'
              }`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                void uploadFiles(Array.from(e.dataTransfer.files));
              }}
            >
              {attachments.length > 0 && (
                <div className="mb-2 flex flex-wrap gap-2">
                  {attachments.map((a, i) => (
                    <div key={`${a.url}-${i}`} className="relative inline-flex items-center gap-2 rounded border border-[#EAEAEA] p-1 pr-2">
                      <img src={a.dataUrl || a.url} alt={a.name} className="h-9 w-9 object-cover" />
                      <span className="max-w-[110px] truncate text-[11px] text-[#666666]">{a.name}</span>
                      <button
                        type="button"
                        onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== i))}
                        className="text-[#999999] hover:text-black"
                        aria-label={`Remove ${a.name}`}
                      >
                        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
                          <path d="M2 2l8 8M10 2l-8 8" />
                        </svg>
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {attachmentError && <p className="mb-2 text-xs text-[#E05200]">{attachmentError}</p>}
              <div className="flex items-end gap-2">
                <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={onFiles} className="hidden" />
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  disabled={sending || uploading}
                  className="mb-0.5 flex h-10 w-10 items-center justify-center rounded-full border border-[#EAEAEA] text-[#666666] hover:border-[#FF5C00] hover:text-[#FF5C00] disabled:opacity-40"
                  aria-label="Attach reference images"
                  title={`Attach up to ${CHAT_IMAGE_MAX} images (5MB each)`}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                  </svg>
                </button>
                <textarea
                  ref={inputRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={onKeyDown}
                  placeholder="Type your message… (or drop images)"
                  rows={1}
                  className="flex-1 resize-none form-input border-0 focus:shadow-none min-h-[44px] max-h-32 py-3"
                  disabled={sending}
                />
                <button
                  onClick={() => send(input)}
                  disabled={sending || uploading || (!input.trim() && attachments.length === 0)}
                  className="btn-primary h-11 w-11 !px-0 flex-shrink-0 disabled:opacity-50"
                  aria-label="Send message"
                >
                  <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M2 9h14M9 2l7 7-7 7" />
                  </svg>
                </button>
              </div>
            </div>
          </div>

          {error && (
            <p className="text-xs text-[#E05200] mt-3 px-1">{error}</p>
          )}
        </div>

        {/* Side panel */}
        <div className="space-y-4">
          {pendingQuote && (
            <ScrollReveal>
              <div className="card border-[#FF5C00]/30 bg-[#FFF7F0]">
                <p className="font-mono text-[10px] uppercase tracking-[0.15em] text-[#E05200] mb-3">
                  Latest Quote
                </p>
                <p className="text-3xl font-bold text-black mb-2">
                  {formatNaira(pendingQuote.price)}
                </p>
                {pendingQuote.original_price &&
                  pendingQuote.original_price > pendingQuote.price && (
                    <p className="text-xs text-[#888888] line-through">
                      {formatNaira(pendingQuote.original_price)}
                    </p>
                  )}
                {pendingQuote.summary && (
                  <p className="text-sm text-[#666666] mt-3 leading-relaxed">
                    {pendingQuote.summary}
                  </p>
                )}
                <Link
                  href={CHAT_ORDER_URL}
                  onClick={(e) => { e.preventDefault(); handOffToOrder(buildChatSpecsFromQuote(pendingQuote)); }}
                  className="btn-primary mt-4 w-full"
                >
                  Place This Order
                </Link>
              </div>
            </ScrollReveal>
          )}

          {pendingCustom && (
            <ScrollReveal>
              <div className="card border-[#FF5C00]/30 bg-[#FFF7F0]">
                <p className="font-mono text-[10px] uppercase tracking-[0.15em] text-[#E05200] mb-3">
                  Custom Job
                </p>
                <p className="text-sm font-bold text-black mb-1">{pendingCustom.description}</p>
                {pendingCustom.material && (
                  <p className="text-xs text-[#666666]">Material: {pendingCustom.material}</p>
                )}
                <Link
                  href={CHAT_ORDER_URL}
                  onClick={(e) => { e.preventDefault(); handOffToOrder(buildChatSpecsFromCustom(pendingCustom)); }}
                  className="btn-primary mt-4 w-full"
                >
                  Place Custom Order
                </Link>
              </div>
            </ScrollReveal>
          )}

          {openQuotes && openQuotes.length > 0 && (
            <ScrollReveal>
              <div className="card">
                <p className="font-mono text-[10px] uppercase tracking-[0.15em] text-[#888888] mb-3">
                  Your saved quote{openQuotes.length > 1 ? 's' : ''}
                </p>
                {openQuotes.slice(0, 3).map((q) => (
                  <div key={q.id} className="flex items-center justify-between py-2 border-b border-[#EAEAEA] last:border-0">
                    <div>
                      <p className="text-sm font-bold text-black">{formatNaira(q.totalAmount)}</p>
                      <p className="text-[10px] font-mono text-[#888888]">{q.quoteNumber}</p>
                    </div>
                    <Link
                      href="/dashboard"
                      className="text-xs text-[#FF5C00] hover:underline font-medium"
                    >
                      Review &amp; pay
                    </Link>
                  </div>
                ))}
              </div>
            </ScrollReveal>
          )}

          <ScrollReveal delay={0.1}>
            <div className="card">
              <p className="font-mono text-[10px] uppercase tracking-[0.15em] text-[#888888] mb-3">
                Need a human?
              </p>
              <p className="text-sm text-[#666666] mb-4 leading-relaxed">
                Our team is on standby 08:00–18:00 weekdays.
              </p>
              <div className="space-y-2 text-sm">
                <a
                  href="tel:+2348060580419"
                  className="block text-[#FF5C00] hover:underline font-medium"
                >
                  0806 058 0419
                </a>
                <a
                  href="mailto:sales@paberincreations.com"
                  className="block text-[#FF5C00] hover:underline font-medium"
                >
                  sales@paberincreations.com
                </a>
                <Link
                  href="/contact"
                  className="block text-[#666666] hover:text-black transition-colors"
                >
                  Contact page →
                </Link>
              </div>
            </div>
          </ScrollReveal>

          <ScrollReveal delay={0.2}>
            <div className="card bg-[#0D0D0D] text-white">
              <p className="font-mono text-[10px] uppercase tracking-[0.15em] text-[#888888] mb-2">
                Pro Tip
              </p>
              <p className="text-sm text-[#CCCCCC] leading-relaxed">
                Share an image of your design (SVG, PNG, or photo) and I&apos;ll
                estimate complexity and quote in seconds.
              </p>
            </div>
          </ScrollReveal>
        </div>
      </div>
    </div>
  );
}

export default function ChatPage() {
  return <ChatContent />;
}
