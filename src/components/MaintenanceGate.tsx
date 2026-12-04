'use client';

import { useEffect, useState, type ReactNode } from 'react';

/**
 * Storefront maintenance gate.
 *
 * The owner flips the switch in Admin → Settings; this reads the public status
 * (`/api/maintenance`) before rendering the site and shows a branded page while
 * the switch is on. It polls once a minute so a site can be opened again without
 * the customer reloading.
 *
 * FAIL OPEN on purpose: if the status endpoint is slow or down, the storefront
 * renders normally. A monitoring hiccup must never take the shop offline.
 */

const API_URL = process.env.NEXT_PUBLIC_ADMIN_API_URL || 'https://skyalxpaberin-admin.vercel.app';
const POLL_MS = 60_000;

interface MaintenanceState {
  active: boolean;
  message: string;
}

export function MaintenanceGate({
  brand,
  children,
}: {
  brand: 'SKYAL' | 'PABERIN';
  children: ReactNode;
}) {
  const [status, setStatus] = useState<MaintenanceState | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function check() {
      try {
        const res = await fetch(`${API_URL}/api/maintenance?brand=${brand}`, { cache: 'no-store' });
        if (!res.ok) return;
        const body = await res.json().catch(() => null);
        const data = body?.data;
        if (!cancelled && data && typeof data.active === 'boolean') {
          setStatus({ active: data.active, message: String(data.message ?? '') });
        }
      } catch {
        // Fail open — see the header.
      }
    }

    void check();
    const timer = window.setInterval(check, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [brand]);

  if (!status?.active) return <>{children}</>;

  return (
    <main
      id="main"
      className="flex min-h-screen items-center justify-center bg-white px-6 text-black"
      data-testid="maintenance-page"
    >
      <div className="w-full max-w-lg border border-[#EAEAEA] p-8 text-center sm:p-10">
        <p className="font-mono text-[10px] uppercase tracking-[0.2em] text-[#888888]">
          Paberin Creations
        </p>
        <h1 className="mt-4 text-3xl leading-tight font-semibold sm:text-4xl">
          Site under maintenance
        </h1>
        <p className="mt-4 text-sm leading-relaxed text-[#666666]">{status.message}</p>
        <div className="mt-8 space-y-1 text-sm">
          <p>
            <a className="underline underline-offset-4" href="mailto:sales@paberincreations.com">
              sales@paberincreations.com
            </a>
          </p>
          <p>
            <a className="underline underline-offset-4" href="tel:+2348060580419">
              0806 058 0419
            </a>
          </p>
        </div>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-8 bg-[#FF5C00] px-5 py-2.5 text-sm font-semibold text-white"
        >
          Try again
        </button>
      </div>
    </main>
  );
}
