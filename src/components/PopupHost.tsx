'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';

/**
 * Storefront pop-up host.
 *
 * The owner creates campaigns in Admin → Pop-ups. This component fetches the
 * eligible ones for the current page, shows at most one, and enforces the
 * per-visitor frequency in localStorage. It is deliberately quiet on failure:
 * a status hiccup means no pop-up, never a broken page.
 *
 * It is mounted inside the maintenance gate, so a closed storefront never
 * shows a campaign. Order, chat, login and the dashboard are excluded.
 */

const API_URL = process.env.NEXT_PUBLIC_ADMIN_API_URL || 'https://skyalxpaberin-admin.vercel.app';
const STORAGE_KEY = 'paberin_popups:v1';
const SESSION_PREFIX = 'paberin_popup_seen:';

export type PopupPlacement =
  | 'home'
  | 'calculator'
  | 'track'
  | 'faq'
  | 'contact'
  | 'policies';

type PopupFrequency =
  | 'ONCE_PER_VISITOR'
  | 'ONCE_PER_SESSION'
  | 'ONCE_PER_DAY'
  | 'EVERY_VISIT';

interface PublicPopup {
  id: string;
  title: string;
  body: string;
  imageUrl: string | null;
  imageAlt: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  delaySeconds: number;
  dismissSeconds: number | null;
  frequency: PopupFrequency;
  cooldownHours: number;
  priority: number;
  dismissible: boolean;
  widthPx: number;
  maxHeightVh: number;
  imageHeightPx: number;
  version: number;
}

interface StoredEntry {
  version: number;
  shownAt: number;
  dismissedAt?: number;
  day: string;
}

type Store = Record<string, StoredEntry>;

/** Route → pop-up placement. Everything not listed (order, chat, login,
 *  dashboard, protected pages) is deliberately ineligible. */
function placementForPath(pathname: string): PopupPlacement | null {
  if (pathname === '/') return 'home';
  if (pathname.startsWith('/calculator')) return 'calculator';
  if (pathname.startsWith('/track')) return 'track';
  if (pathname.startsWith('/faq')) return 'faq';
  if (pathname.startsWith('/contact')) return 'contact';
  if (
    ['/privacy', '/terms', '/delivery', '/refund-policy', '/cancellation-policy'].some((path) =>
      pathname.startsWith(path),
    )
  ) {
    return 'policies';
  }
  return null;
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function readStore(): Store {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? (parsed as Store) : {};
  } catch {
    return {};
  }
}

function writeStore(store: Store) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Private mode / storage disabled: the pop-up behaves as EVERY_VISIT.
  }
}

function isSuppressed(popup: PublicPopup): boolean {
  const entry = readStore()[popup.id];
  if (entry && entry.version === popup.version) {
    if (popup.frequency === 'ONCE_PER_VISITOR') return true;
    if (popup.frequency === 'ONCE_PER_DAY' && entry.day === today()) return true;
    if (
      entry.dismissedAt &&
      popup.cooldownHours > 0 &&
      Date.now() - entry.dismissedAt < popup.cooldownHours * 3_600_000
    ) {
      return true;
    }
  }

  if (popup.frequency === 'ONCE_PER_SESSION') {
    try {
      if (window.sessionStorage.getItem(`${SESSION_PREFIX}${popup.id}:v${popup.version}`)) return true;
    } catch {
      // Treat as not suppressed.
    }
  }
  return false;
}

function markShown(popup: PublicPopup) {
  const store = readStore();
  const previous = store[popup.id];
  store[popup.id] = {
    version: popup.version,
    shownAt: Date.now(),
    day: today(),
    ...(previous?.version === popup.version && previous.dismissedAt
      ? { dismissedAt: previous.dismissedAt }
      : {}),
  };
  writeStore(store);

  if (popup.frequency === 'ONCE_PER_SESSION') {
    try {
      window.sessionStorage.setItem(`${SESSION_PREFIX}${popup.id}:v${popup.version}`, '1');
    } catch {
      // Ignore.
    }
  }
}

function markDismissed(popup: PublicPopup) {
  const store = readStore();
  const previous = store[popup.id];
  store[popup.id] = {
    version: popup.version,
    shownAt: previous?.shownAt ?? Date.now(),
    day: previous?.day ?? today(),
    dismissedAt: Date.now(),
  };
  writeStore(store);
}

function sendEvent(popup: PublicPopup, type: 'IMPRESSION' | 'CLICK' | 'DISMISS') {
  try {
    void fetch(`${API_URL}/api/popups/${popup.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type }),
      keepalive: true,
    });
  } catch {
    // Analytics is best-effort.
  }
}

export function PopupHost({ brand }: { brand: 'PABERIN' }) {
  const pathname = usePathname();
  const placement = placementForPath(pathname);

  const [popup, setPopup] = useState<PublicPopup | null>(null);
  const [visible, setVisible] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const delayTimer = useRef<number | null>(null);
  const autoTimer = useRef<number | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  const clearTimers = useCallback(() => {
    if (delayTimer.current) {
      window.clearTimeout(delayTimer.current);
      delayTimer.current = null;
    }
    if (autoTimer.current) {
      window.clearTimeout(autoTimer.current);
      autoTimer.current = null;
    }
  }, []);

  const close = useCallback(
    (dismissed: boolean) => {
      if (dismissed && popup) {
        markDismissed(popup);
        sendEvent(popup, 'DISMISS');
      }
      setVisible(false);
      setPopup(null);
      clearTimers();
    },
    [clearTimers, popup],
  );

  // One fetch per placement; the server has already filtered by brand, window
  // and page, sorted by priority. Show the first campaign this visitor may see.
  useEffect(() => {
    setVisible(false);
    setPopup(null);
    clearTimers();
    if (!placement) return;

    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_URL}/api/popups?brand=${brand}&placement=${placement}`, {
          cache: 'no-store',
        });
        if (!res.ok) return;
        const body = await res.json().catch(() => null);
        const list: PublicPopup[] = Array.isArray(body?.data) ? body.data : [];
        const candidate = list.find((item) => !isSuppressed(item));
        if (!candidate || cancelled) return;

        delayTimer.current = window.setTimeout(() => {
          if (cancelled) return;
          markShown(candidate);
          setPopup(candidate);
          setVisible(true);
          sendEvent(candidate, 'IMPRESSION');
        }, Math.max(0, candidate.delaySeconds) * 1000);
      } catch {
        // Fail quiet: no pop-up is better than a broken page.
      }
    })();

    return () => {
      cancelled = true;
      clearTimers();
    };
  }, [brand, placement, clearTimers]);

  const startAutoDismiss = useCallback(() => {
    if (!popup?.dismissSeconds) return;
    if (autoTimer.current) window.clearTimeout(autoTimer.current);
    autoTimer.current = window.setTimeout(() => {
      if (popup) {
        markDismissed(popup);
        sendEvent(popup, 'DISMISS');
      }
      setVisible(false);
      setPopup(null);
    }, popup.dismissSeconds * 1000);
  }, [popup]);

  // Dialog behaviour while visible: focus, Escape, a focus trap, scroll lock.
  useEffect(() => {
    if (!visible || !popup) return;
    previousFocus.current = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
        return;
      }
      if (event.key !== 'Tab' || !cardRef.current) return;
      const focusables = cardRef.current.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKey);
    startAutoDismiss();

    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      previousFocus.current?.focus?.();
      if (autoTimer.current) window.clearTimeout(autoTimer.current);
    };
  }, [visible, popup, close, startAutoDismiss]);

  function pauseAutoDismiss() {
    if (autoTimer.current) {
      window.clearTimeout(autoTimer.current);
      autoTimer.current = null;
    }
  }

  function resumeAutoDismiss() {
    if (visible && popup?.dismissSeconds) startAutoDismiss();
  }

  if (!visible || !popup) return null;

  const external = !!popup.ctaUrl && /^https?:\/\//i.test(popup.ctaUrl);

  return (
    <div
      className="fixed inset-0 z-[90] flex items-end justify-center bg-black/50 p-4 sm:items-center"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && popup.dismissible) close(true);
      }}
    >
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`popup-title-${popup.id}`}
        aria-describedby={`popup-body-${popup.id}`}
        onMouseEnter={pauseAutoDismiss}
        onMouseLeave={resumeAutoDismiss}
        onFocusCapture={pauseAutoDismiss}
        onBlurCapture={(event) => {
          if (!cardRef.current?.contains(event.relatedTarget as Node)) resumeAutoDismiss();
        }}
        className="relative w-full overflow-y-auto border border-[#EAEAEA] bg-white p-6 text-black shadow-[0_12px_30px_rgba(0,0,0,0.18)]"
        style={{ maxWidth: `${popup.widthPx}px`, maxHeight: `${popup.maxHeightVh}vh` }}
      >
        <button
          ref={closeRef}
          type="button"
          onClick={() => close(true)}
          aria-label="Close pop-up"
          className="absolute right-2 top-2 flex h-11 w-11 items-center justify-center text-xl text-[#888888] hover:text-black"
        >
          ×
        </button>

        {popup.imageUrl && (
          // eslint-disable-next-line @next/next/no-img-element -- owner-uploaded Cloudinary URL; next/image cannot enumerate the host
          <img
            src={popup.imageUrl}
            alt={popup.imageAlt ?? ''}
            loading="lazy"
            decoding="async"
            className="mb-4 w-full border border-[#EAEAEA] object-cover"
            style={{ maxHeight: `${popup.imageHeightPx}px` }}
          />
        )}

        <p className="font-mono text-[10px] uppercase tracking-[0.2em] text-[#888888]">
          Paberin Creations
        </p>
        <h2 id={`popup-title-${popup.id}`} className="mt-3 pr-8 text-2xl font-semibold leading-tight">
          {popup.title}
        </h2>
        <p
          id={`popup-body-${popup.id}`}
          className="mt-2 whitespace-pre-line text-sm leading-relaxed text-[#666666]"
        >
          {popup.body}
        </p>

        {popup.ctaLabel && popup.ctaUrl && (
          <a
            href={popup.ctaUrl}
            target={external ? '_blank' : undefined}
            rel={external ? 'noopener noreferrer' : undefined}
            onClick={() => {
              sendEvent(popup, 'CLICK');
              close(false);
            }}
            className="mt-5 inline-block bg-[#FF5C00] px-4 py-2.5 text-sm font-semibold text-white"
          >
            {popup.ctaLabel}
          </a>
        )}
      </div>
    </div>
  );
}
