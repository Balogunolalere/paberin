/**
 * Paberin — Customer-facing API client.
 *
 * Paberin is a SEPARATE deployment from the admin backend. All data
 * requests are proxied to the admin API at `NEXT_PUBLIC_ADMIN_API_URL`
 * (defaults to `http://localhost:3000`). Every call is tagged with
 * `brand=PABERIN` so the admin can route service catalogue, pricing,
 * orders, and chat sessions to the right tenant.
 *
 * Wraps `apiFetch` with convenience methods that match the admin's
 * REST endpoints one-to-one.
 */

const API_URL = process.env.NEXT_PUBLIC_ADMIN_API_URL || 'https://skyalxpaberin-admin.vercel.app';

/** The signed session token issued after OTP verification. */
function getSessionToken(): string | null {
  try {
    const raw = typeof window !== 'undefined' ? localStorage.getItem('paberin_customer') : null;
    if (!raw) return null;
    const token = JSON.parse(raw)?.token;
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}

/**
 * Error thrown by apiFetch, carrying the HTTP status and the backend's error
 * code. Callers must branch on these, never on the message text: deciding
 * "this phone has no orders" by searching the prose for "not found" breaks the
 * moment the wording changes — and would have classified a rate limit or a
 * server fault as a brand-new customer.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }
}

/** Low-level fetch wrapper that normalises the admin's `{ data, error }` envelope. */
/**
 * How long a request may stay unanswered before it is abandoned.
 *
 * Without this, a request that never settles leaves the caller's spinner up
 * forever — which is what a customer reported as "stuck on loading services":
 * the order form's service list had no error to show because nothing ever
 * failed, it simply never finished. A timeout turns that silence into an error
 * the form can display and offer to retry.
 */
export const REQUEST_TIMEOUT_MS = 30_000;

export async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  let res: Response;
  const token = getSessionToken();
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        // Identity comes from the verified session, never from a phone number
        // supplied in the URL or body.
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options?.headers || {}),
      },
      // Order and profile data must never be cached; the catalogue opts in
      // explicitly (getServices) because it is the same for every visitor.
      cache: options?.cache ?? 'no-store',
      // A caller may pass its own signal (a longer upload, say); ours only
      // applies when they have not.
      signal: options?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // A timeout aborts the fetch, so it lands here with an AbortError whose
    // message ("signal timed out") means nothing to a customer.
    const timedOut =
      (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
      (err instanceof Error && /timed out|abort/i.test(err.message));
    if (timedOut) {
      throw new ApiError(
        'This is taking longer than usual. Check your connection and try again.',
        0,
        'TIMEOUT',
      );
    }
    // fetch only rejects for network/CORS failures. Keep whatever the
    // transport said (it is more useful to support than a generic sentence)
    // and fall back only when there is nothing to preserve. Status 0 means
    // "never reached the server".
    const cause = err instanceof Error && err.message ? err.message : '';
    throw new ApiError(cause || 'Network error. Please check your connection and try again.', 0);
  }

  let data: any = null;
  try {
    data = await res.json();
  } catch {
    // Non-JSON response (rare) — fall through with empty body.
  }

  if (!res.ok) {
    const message =
      data?.error?.message ||
      data?.error?.code ||
      `Request failed (${res.status})`;
    throw new ApiError(message, res.status, data?.error?.code);
  }

  return (data?.data ?? data) as T;
}

/* ───────────────────────────── Types ───────────────────────────── */

/** A dropdown choice: plain string, or `{ value, image? }` where image is optional. */
export type OptionChoice = string | { value: string; image?: string };

export interface OptionField {
  key: string;
  label: string;
  type: 'dropdown' | 'font' | 'text' | 'textarea' | 'number';
  choices?: OptionChoice[];
  required?: boolean;
  min?: number;
  max?: number;
  maxLength?: number;
  /** number only — allow a decimal (layer thicknesses are 1.5in). */
  decimals?: boolean;
  /** Set when this value is DERIVED from two other number fields, not asked. */
  compute?: { multiply: [string, string] };
  /** NUMBER field only — price steps ("up to 8 → +₦0"). */
  bands?: { upTo: number; priceDelta?: number }[];
  /** "Show only when" — the sibling field this one waits on, and the answers. */
  showIf?: { key: string; in: string[] };
}

export interface Service {
  id: string;
  type: string;
  label: string;
  description: string;
  /** Optional product photo shown on the service picker. */
  imageUrl?: string | null;
  /** Gallery photos; overrides imageUrl when present. */
  images?: string[];
  category: string;
  basePriceNaira: number;
  unit: string;
  minPriceNaira: number;
  customerSupplied: boolean;
  standardLeadTime: string;
  expressLeadTime: string | null;
  allowExpress: boolean;
  expressSurchargePct: number;
  /** Legacy flat option list (Django-style single dropdown). May be empty. */
  options: string[];
  /** Structured option fields rendered per type. Null when the service has none. */
  optionFields: OptionField[] | null;
}

export interface QuoteBreakdown {
  serviceLabel?: string;
  serviceType?: string;
  sla?: string;
  leadTime?: string;
  /**
   * The engine's own explanation of the price — why a minimum was applied, that
   * production starts at the next opening, that the customer supplies material.
   * An ARRAY (it typed as `string` before, so nothing could ever read it).
   */
  notes?: string[];
  basePrice?: number;
  expressSurcharge?: number;
  expressApplied?: boolean;
  addOnsTotal?: number;
  discount?: number;
  discountType?: 'REFERRAL' | 'FIRST_TIME' | 'NONE';
  deliveryFee?: number;
  finalPriceNaira?: number;
  quantity?: number;
  [k: string]: unknown;
}

export interface Availability {
  status: 'IN_STOCK' | 'LOW' | 'OUT_OF_STOCK';
  remaining: number;
  etaDays?: number;
}

export interface QuoteResponse {
  quoteNaira: number;
  breakdown?: QuoteBreakdown;
  availability?: Availability | null;
  quoteId?: string;
  quoteNumber?: string;
  quoteExpiresAt?: string | null;
}

export interface SavedQuote {
  id: string;
  quoteNumber: string;
  totalAmount: number;
  discount?: number;
  deliveryFee?: number;
  serviceType?: string | null;
  status: string;
  expiresAt?: string | null;
  createdAt: string;
  requestJson?: string;
}

export interface OrderTimelineEntry {
  state: string;
  timestamp: string;
  note?: string | null;
  changedBy?: string | null;
}

export interface Order {
  id: string;
  orderNumber: string;
  brand: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  serviceType: string;
  serviceLabel: string;
  quantity: number;
  sla: string;
  totalAmount: number;
  state: string;
  deliveryMethod: string | null;
  deliveryAddress: string | null;
  designFileUrl?: string | null;
  createdAt: string;
  updatedAt: string;
  needsReview?: boolean;
  availability?: Availability | null;
  // Tracking endpoint returns extras:
  gracePeriodExpires?: string | null;
  canModify?: boolean;
  canCancel?: boolean;
  trackingPin?: string | null;
  timeline?: OrderTimelineEntry[];
}

export interface PhoneOrdersResponse {
  phone: string;
  customerName?: string;
  customerEmail?: string;
  orders: Pick<
    Order,
    'orderNumber' | 'state' | 'serviceLabel' | 'serviceType' | 'quantity' | 'totalAmount' | 'sla' | 'deliveryMethod' | 'createdAt' | 'brand'
  >[];
}

export interface ReferralValidation {
  valid: boolean;
  rewardAmount?: number;
  referrerName?: string;
}

export interface PaymentInitResponse {
  authorizationUrl: string;
  accessCode: string;
  reference: string;
}

export interface PaymentVerifyResponse {
  verified: boolean;
  reference?: string;
}

export interface Escalation {
  id: string;
  ticketId?: string;
  orderNumber?: string;
  customerPhone?: string;
  customerName?: string;
  reason: string;
  message?: string;
  status: string;
  response?: string | null;
  createdAt: string;
  updatedAt?: string;
  messageCount?: number;
  lastAdminMessageAt?: string | null;
  messages?: EscalationMessage[];
}

export interface EscalationMessage {
  id: string;
  role: 'CUSTOMER' | 'ADMIN' | 'SYSTEM';
  body: string;
  authorName?: string | null;
  createdAt: string;
}

export interface CreateEscalationBody {
  orderNumber: string;
  customerPhone: string;
  customerName?: string;
  reason: string;
  message: string;
}

export interface CreateEscalationResponse {
  id: string;
  ticketId: string;
  status: string;
  createdAt: string;
}

export interface EscalationThread {
  ticketId: string;
  orderNumber: string | null;
  status: string;
  messages: EscalationMessage[];
}

export interface SavedAddress {
  id: string;
  customerPhone: string;
  label: string;
  recipientName?: string | null;
  phone?: string | null;
  address: string;
  city?: string | null;
  state?: string | null;
  landmark?: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface SavedDesign {
  id: string;
  customerPhone: string;
  name: string;
  fileUrl: string;
  filePublicId?: string | null;
  serviceType?: string | null;
  notes?: string | null;
  createdAt: string;
}

export interface CustomerNotification {
  id: string;
  customerPhone: string;
  type: string;
  title: string;
  body: string;
  orderNumber?: string | null;
  isRead: boolean;
  createdAt: string;
}

export interface CustomerNotificationsResponse {
  notifications: CustomerNotification[];
  unreadCount: number;
}

export interface CustomerPreference {
  id: string;
  customerPhone: string;
  customerName?: string | null;
  customerEmail?: string | null;
  emailNotifications: boolean;
}

export interface FAQItem {
  id: string;
  category: string;
  question: string;
  answer: string;
  brand?: string | null;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequestBody {
  message?: string;
  image_base64?: string;
  attachments?: { url: string; publicId?: string; name: string }[];
  audio_base64?: string;
  audio_mime_type?: string;
  brand?: 'skyal' | 'paberin';
  mode?: 'live' | 'mock';
  history?: ChatMessage[];
  sessionId?: string;
  customerPhone?: string;
}

export interface ChatResponse {
  assistant_text: string;
  latency_ms?: number;
  quote?: {
    price: number;
    original_price?: number;
    bulk_discount?: number;
    breakdown?: QuoteBreakdown;
    summary?: string;
    /** Chat choices carried into /order so the customer does not re-enter them. */
    selected_options?: Record<string, string>;
    requested_pickup_time?: string;
    delivery?: 'PICKUP' | 'LOCAL_DELIVERY';
    delivery_address?: string;
    service_type?: string | null;
    quantity?: number;
    sla?: 'Standard' | 'Express';
  };
  render_order_now?: boolean;
  /** Engine-extracted specs when no catalog match — UI offers a custom order. */
  custom?: {
    description: string;
    material?: string;
    quantity: number;
    sla?: string;
  };
  /** Saved quote snapshots for this phone (shown as a banner). */
  openQuotes?: SavedQuote[];
  sessionId?: string;
  error?: string;
}

/* ───────────────────────────── API surface ───────────────────────────── */

export const api = {
  /** List active PABERIN services. */
  getServices: () => apiFetch<Service[]>(`/api/services?brand=PABERIN`, { cache: 'default' }),

  /** The category names the owner set in the admin (Settings → Service categories). */
  getCategoryLabels: () =>
    apiFetch<{ labels: Record<string, string> }>('/api/service-categories', { cache: 'default' }),

  /** Calculate a price quote. `body.brand` is forced to PABERIN. */
  /**
   * Live price. `signal` lets the caller CANCEL a superseded request: the
   * customer changes the quantity, the old request is still in flight, and
   * without this a slow earlier answer can land AFTER a newer one and show the
   * wrong price — as well as leaving several requests racing at once.
   */
  getQuote: (body: Record<string, unknown>, signal?: AbortSignal) =>
    apiFetch<QuoteResponse>('/api/services/quote', {
      method: 'POST',
      body: JSON.stringify({ ...body, brand: 'PABERIN' }),
      ...(signal ? { signal } : {}),
    }),

  /** Create a new order. `body.brand` is forced to PABERIN. */
  createOrder: (body: Record<string, unknown>) =>
    apiFetch<Order>('/api/orders', {
      method: 'POST',
      body: JSON.stringify({ ...body, brand: 'PABERIN' }),
    }),

  /** Track a single order by order number. */
  trackOrder: (orderNumber: string) =>
    apiFetch<Order>(`/api/orders?id=${encodeURIComponent(orderNumber)}&brand=PABERIN`),

  /** Fetch all orders for a phone number (used by login + dashboard). */
  getOrdersByPhone: (phone: string) =>
    apiFetch<PhoneOrdersResponse>('/api/magic-link', {
      method: 'POST',
      body: JSON.stringify({ phone, brand: 'PABERIN' }),
    }),

  /** Open saved quote snapshots for a phone (same price when they come back). */
  getOpenQuotes: (phone: string) =>
    apiFetch<SavedQuote[]>(`/api/quotes?phone=${encodeURIComponent(phone)}`),

  /** Accept a saved quote → creates the order from the price snapshot. */
  acceptQuote: (quoteId: string, customerPhone: string) =>
    apiFetch<Order>(`/api/quotes/${encodeURIComponent(quoteId)}/accept`, {
      method: 'POST',
      body: JSON.stringify({ customerPhone }),
    }),

  /** Send a chat message to the Paberin AI assistant (DeepSeek (deepseek-chat) via local route).
   *  Uses the local /api/chat endpoint which extracts structured [SPECS] and
   *  prices them with the admin pricing engine. The client-side timeout is a
   *  safety net so the UI can never hang if the server stalls. */
  sendChat: async (body: ChatRequestBody): Promise<ChatResponse> => {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(90_000),
    });

    let data: any = null;
    try { data = await res.json(); } catch { /* non-JSON fallthrough */ }

    if (!res.ok) {
      const message = data?.message || data?.error || `Chat request failed (${res.status})`;
      const err = new Error(message) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }

    return data as ChatResponse;
  },

  /** Create an escalation ticket for an order. */
  createEscalation: (body: CreateEscalationBody) =>
    apiFetch<CreateEscalationResponse>('/api/escalations', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** List a customer's escalations by phone. */
  getEscalations: (phone: string) =>
    apiFetch<{ escalations: Escalation[] }>(`/api/escalations?phone=${encodeURIComponent(phone)}`),

  /** Fetch the full message thread for a single escalation. */
  getEscalationThread: (ticketId: string, phone: string) =>
    apiFetch<EscalationThread>(
      `/api/escalations/${encodeURIComponent(ticketId)}/messages?phone=${encodeURIComponent(phone)}`
    ),

  /** Customer appends a message to an escalation thread. */
  replyEscalation: (ticketId: string, body: { phone: string; message: string; customerName?: string }) =>
    apiFetch<{ message: EscalationMessage }>(
      `/api/escalations/${encodeURIComponent(ticketId)}/messages`,
      { method: 'POST', body: JSON.stringify(body) }
    ),

  /** Cancel an order within the 24h grace period. */
  cancelOrder: (orderNumber: string, customerPhone: string, reason?: string) =>
    apiFetch<{ orderNumber: string; state: string; message: string }>(
      `/api/orders/${encodeURIComponent(orderNumber)}`,
      { method: 'PATCH', body: JSON.stringify({ action: 'cancel', customerPhone, reason }) }
    ),

  /** Modify an order (quantity and/or delivery address) within the 24h grace period. */
  modifyOrder: (
    orderNumber: string,
    customerPhone: string,
    changes: { quantity?: number; deliveryAddress?: string }
  ) =>
    apiFetch<{ orderNumber: string; quantity: number; totalAmount: number; deliveryAddress: string | null; message: string }>(
      `/api/orders/${encodeURIComponent(orderNumber)}`,
      { method: 'PATCH', body: JSON.stringify({ action: 'modify', customerPhone, ...changes }) }
    ),

  /** List saved delivery addresses. */
  getSavedAddresses: (phone: string) =>
    apiFetch<{ addresses: SavedAddress[] }>(`/api/saved-addresses?phone=${encodeURIComponent(phone)}`),

  /** Save a new delivery address. */
  createSavedAddress: (body: Omit<SavedAddress, 'id' | 'createdAt' | 'updatedAt'>) =>
    apiFetch<SavedAddress>('/api/saved-addresses', { method: 'POST', body: JSON.stringify(body) }),

  /** Update a saved address. */
  updateSavedAddress: (id: string, phone: string, patch: Partial<SavedAddress>) =>
    apiFetch<SavedAddress>(`/api/saved-addresses/${encodeURIComponent(id)}?phone=${encodeURIComponent(phone)}`, {
      method: 'PATCH',
      body: JSON.stringify({ ...patch, customerPhone: phone }),
    }),

  /** Delete a saved address. */
  deleteSavedAddress: (id: string, phone: string) =>
    apiFetch<{ message: string }>(`/api/saved-addresses/${encodeURIComponent(id)}?phone=${encodeURIComponent(phone)}`, {
      method: 'DELETE',
      body: JSON.stringify({ customerPhone: phone }),
    }),

  /** List saved designs. */
  getSavedDesigns: (phone: string) =>
    apiFetch<{ designs: SavedDesign[] }>(`/api/saved-designs?phone=${encodeURIComponent(phone)}`),

  /** Save a design (by URL or copied from an order's design file). */
  createSavedDesign: (body: {
    customerPhone: string;
    name: string;
    fileUrl?: string;
    fromOrderNumber?: string;
    serviceType?: string;
    notes?: string;
  }) => apiFetch<SavedDesign>('/api/saved-designs', { method: 'POST', body: JSON.stringify(body) }),

  /** Delete a saved design. */
  deleteSavedDesign: (id: string, phone: string) =>
    apiFetch<{ message: string }>(`/api/saved-designs/${encodeURIComponent(id)}?phone=${encodeURIComponent(phone)}`, {
      method: 'DELETE',
      body: JSON.stringify({ customerPhone: phone }),
    }),

  /** List in-app notifications + unread count. */
  getNotifications: (phone: string) =>
    apiFetch<CustomerNotificationsResponse>(`/api/customer/notifications?phone=${encodeURIComponent(phone)}`),

  /** Mark all notifications as read. */
  markAllNotificationsRead: (phone: string) =>
    apiFetch<{ message: string }>(`/api/customer/notifications?phone=${encodeURIComponent(phone)}`, { method: 'POST', body: JSON.stringify({ markAllRead: true }) }),

  /** Mark a single notification as read. */
  markNotificationRead: (id: string, phone: string) =>
    apiFetch<{ message: string }>(
      `/api/customer/notifications/${encodeURIComponent(id)}/read?phone=${encodeURIComponent(phone)}`,
      { method: 'POST' }
    ),

  /** Get customer preferences (creates defaults if absent). */
  getPreferences: (phone: string) =>
    apiFetch<CustomerPreference>(`/api/customer/preferences?phone=${encodeURIComponent(phone)}`),

  /** Update customer preferences. */
  updatePreferences: (body: {
    customerPhone: string;
    customerName?: string;
    customerEmail?: string;
    emailNotifications?: boolean;
  }) => apiFetch<CustomerPreference>('/api/customer/preferences', { method: 'PUT', body: JSON.stringify(body) }),

  /** Public FAQ list (active only). */
  getFAQ: (brand?: 'skyal' | 'paberin') =>
    apiFetch<{ faqs: FAQItem[] }>(`/api/faq${brand ? `?brand=${brand.toUpperCase()}` : ''}`),

  /** Submit the contact form. */
  submitContact: (body: {
    name: string;
    email: string;
    phone?: string;
    message: string;
  }) =>
    apiFetch<{ message: string }>('/api/contact', {
      method: 'POST',
      // Without this the backend delivered Paberin enquiries to Skyal's inbox.
      body: JSON.stringify({ ...body, brand: 'PABERIN' }),
    }),

  /** Validate a referral code (PABERIN brand). */
  validateReferral: (code: string) =>
    apiFetch<ReferralValidation>('/api/referrals/validate', {
      method: 'POST',
      body: JSON.stringify({ code, brand: 'PABERIN' }),
    }),

  /** Initialize a Paystack transaction. */
  initializePayment: (body: {
    amount: number;
    email: string;
    orderNumber: string;
    brand?: 'SKYAL' | 'PABERIN';
    metadata?: Record<string, unknown>;
    callbackUrl?: string // Optional override for callback URL
  }) => {
    // Default callback must land on THIS frontend, not the admin backend
    const callbackUrl = body.callbackUrl || `${process.env.NEXT_PUBLIC_APP_URL || 'https://paberin.vercel.app'}/order/complete`;
    return apiFetch<PaymentInitResponse>('/api/payment/initialize', {
      method: 'POST',
      body: JSON.stringify({ ...body, callbackUrl }),
    });
  },

  /** Verify a Paystack transaction by reference. */
  verifyPayment: (reference: string) =>
    apiFetch<PaymentVerifyResponse>(
      `/api/payment/verify?reference=${encodeURIComponent(reference)}`,
      { method: 'POST', body: JSON.stringify({ reference }) }
    ),
};

/* ───────────────────────────── Helpers ───────────────────────────── */

/** Format a naira amount with the ₦ symbol and en-NG grouping. */
export function formatNaira(n: number): string {
  if (!Number.isFinite(n)) return '₦0';
  return '₦' + Math.round(n).toLocaleString('en-NG');
}

/** Format an ISO date string as e.g. "Jan 5, 2025". */
export function formatDate(d: string | Date): string {
  try {
    return new Date(d).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  } catch {
    return '';
  }
}

/** Human-readable order state — aligned to the admin's OrderState enum. */
export function formatOrderState(state: string): string {
  const map: Record<string, string> = {
    QUOTING: 'Awaiting Pricing',
    PAYMENT_PENDING: 'Awaiting Payment',
    PAYMENT_SUCCESS: 'Payment Confirmed',
    ON_HOLD: 'On Hold',
    IN_QUEUE: 'In Production Queue',
    IN_PRODUCTION: 'In Production',
    READY: 'Ready for Pickup/Delivery',
    DISPATCHED: 'Dispatched',
    DELIVERED: 'Delivered',
    CANCELLED: 'Cancelled',
    REFUNDED: 'Refunded',
  };
  return map[state] || state.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Tailwind class for an order state badge — accent for active, muted for terminal. */
export function orderStateClass(state: string): string {
  const terminal = ['DELIVERED', 'COMPLETED', 'CANCELLED', 'REFUNDED'];
  const active = ['IN_QUEUE', 'IN_PRODUCTION', 'READY', 'DISPATCHED', 'OUT_FOR_DELIVERY'];
  if (terminal.includes(state)) return 'bg-[#F7F7F7] text-[#666666] border-[#EAEAEA]';
  if (active.includes(state)) return 'bg-[#FF5C00]/10 text-[#FF5C00] border-[#FF5C00]/30';
  if (state === 'PAYMENT_PENDING') return 'bg-[#FFF7F0] text-[#E05200] border-[#FFD9BF]';
  if (state === 'QUOTING') return 'bg-[#FFF7F0] text-[#E05200] border-[#FFD9BF]';
  return 'bg-[#F7F7F7] text-[#666666] border-[#EAEAEA]';
}
