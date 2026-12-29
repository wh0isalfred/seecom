// Shared by start-checkout, confirm-payment and paystack-webhook.
//
// Secrets: PAYSTACK_SECRET_KEY (required). PAYSTACK_WEBHOOK_SECRET is only needed
// for Paystack's newer signature. start-checkout stays off until CHECKOUT_OPEN is true. SUPABASE_URL and the service key are built in.

const URL_BASE    = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const PAYSTACK    = Deno.env.get('PAYSTACK_API_URL') || 'https://api.paystack.co';
export const PAYSTACK_KEY = Deno.env.get('PAYSTACK_SECRET_KEY') || '';
const MODE = PAYSTACK_KEY.startsWith('sk_live_') ? 'live' : 'test';

const ORIGINS = ['https://swagsee.com', 'https://www.swagsee.com', 'https://seecom.vercel.app',
  ...(Deno.env.get('EXTRA_ORIGINS') || '').split(',').filter(Boolean)];

const TIMEOUT = 10000;

/** A customer-facing endpoint: JSON POST in, JSON out, known sites only. */
export function endpoint(handler: (body: any, req: Request) => Promise<unknown>) {
  return async (req: Request) => {
    const origin = req.headers.get('Origin') || '';
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Vary': 'Origin' };
    if (ORIGINS.includes(origin)) {
      headers['Access-Control-Allow-Origin']  = origin;
      headers['Access-Control-Allow-Headers'] = 'authorization, x-client-info, apikey, content-type';
      headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    }
    if (req.method === 'OPTIONS') return new Response('ok', { headers });
    if (req.method !== 'POST') return new Response('{"status":"error"}', { status: 405, headers });
    try {
      const text = await req.text();
      if (text.length > 20000) return new Response('{"status":"invalid"}', { status: 413, headers });
      let body; try { body = JSON.parse(text); } catch { body = null; }
      return new Response(JSON.stringify(await handler(body ?? {}, req)), { headers });
    } catch (err) {
      // Message only: never the request, which holds personal details.
      console.error('checkout error:', (err as Error).message);
      return new Response('{"status":"error"}', { status: 500, headers });
    }
  };
}

/** Run one of the private database functions. */
export async function db(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${URL_BASE}/rest/v1/rpc/${name}`, {
    method: 'POST', signal: AbortSignal.timeout(TIMEOUT),
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  if (!res.ok) {
    let code = ''; try { code = JSON.parse(text).code; } catch { /* not JSON */ }
    throw new Error(`${name} failed (${res.status} ${code})`);
  }
  return text ? JSON.parse(text) : null;
}

/** The signed-in customer, checked with Supabase. Null for guests. */
export async function currentUser(req: Request): Promise<string | null> {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  // Guests send the site's public key here, which isn't a user.
  let sub; try { sub = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub; } catch { /* not a login */ }
  if (!sub) return null;
  const res = await fetch(`${URL_BASE}/auth/v1/user`, {
    signal: AbortSignal.timeout(TIMEOUT), headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${token}` },
  });
  if (res.status >= 500) throw new Error('login check unavailable');
  return res.ok ? (await res.json()).id : null;
}

export async function isAdmin(req: Request) {
  const id = await currentUser(req);
  if (!id) return false;
  const res = await fetch(`${URL_BASE}/rest/v1/profiles?select=role&id=eq.${id}`, {
    signal: AbortSignal.timeout(TIMEOUT), headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  });
  if (!res.ok) throw new Error('admin check unavailable');
  return (await res.json())[0]?.role === 'admin';
}

export async function hash(text: string, algorithm = 'SHA-256') {
  const bytes = new Uint8Array(await crypto.subtle.digest(algorithm, new TextEncoder().encode(text)));
  return hex(bytes);
}
export const hashIp = (ip: string) => hash(`${ip}|${SERVICE_KEY}`);
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * 'started' = we have an access code. 'refused' = Paystack clearly said no.
 * 'unknown' = timeout or outage, so it may or may not exist on their side.
 */
export async function startPaystack(reference: string, amount: number, email: string) {
  if (!PAYSTACK_KEY) return { result: 'refused' as const };
  try {
    const res = await fetch(`${PAYSTACK}/transaction/initialize`, {
      method: 'POST', signal: AbortSignal.timeout(TIMEOUT),
      headers: { Authorization: `Bearer ${PAYSTACK_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference, amount, email, currency: 'NGN', channels: ['card', 'bank_transfer'] }),
    });
    const body = await res.json();
    if (res.ok && body?.data?.access_code) return { result: 'started' as const, accessCode: body.data.access_code as string };
    // A lost reply can be resent for us, and then Paystack says the reference is used.
    const duplicate = /duplicate/i.test(`${body?.code} ${body?.message}`);
    if (res.status >= 400 && res.status < 500 && res.status !== 429 && !duplicate) {
      console.error('Paystack refused to start a payment:', res.status, body?.code || '');
      return { result: 'refused' as const };
    }
  } catch { /* timeout or network */ }
  return { result: 'unknown' as const };
}

/**
 * The one path from a payment to an order, used by the page, the webhook and
 * the admin panel. Asks Paystack, saves the payment, then saves the order.
 * Throws if anything is temporarily unavailable, so the caller can retry.
 */
export async function settle(reference: string): Promise<string> {
  const res = await fetch(`${PAYSTACK}/transaction/verify/${encodeURIComponent(reference)}`, {
    signal: AbortSignal.timeout(TIMEOUT), headers: { Authorization: `Bearer ${PAYSTACK_KEY}` },
  });
  const body = await res.json().catch(() => null);
  if (res.status === 400 || res.status === 404) return 'not_paid';   // Paystack has never seen it
  if (!res.ok || !body?.data) throw new Error(`Paystack check unavailable (${res.status})`);
  const tx = body.data;
  if (tx.status !== 'success') return ['failed', 'abandoned', 'reversed'].includes(tx.status) ? 'not_paid' : 'pending';
  if (tx.reference !== reference) throw new Error('Paystack answered for a different payment');

  const paymentId = await db('record_payment', {
    p_transaction_id: String(tx.id), p_reference: tx.reference, p_amount_kobo: tx.amount,
    p_currency: tx.currency, p_mode: tx.domain, p_expected_mode: MODE, p_paid_at: tx.paid_at ?? null,
  });
  return (await db('finalize_payment', { p_payment_id: paymentId })).state;
}

async function hmac(secret: string, message: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))));
}
function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Checks the exact bytes Paystack sent. Newer header: "t=<time>,v1=<key id>:<signature>"
 * over "<time>.<body>". Older header: signature of the body alone.
 * There's no time limit on purpose: Paystack retries for days, and a replayed
 * message can't do anything because settle() always asks Paystack.
 */
export async function signedByPaystack(raw: string, headers: Headers) {
  const secret = Deno.env.get('PAYSTACK_WEBHOOK_SECRET');
  const modern = headers.get('paystack-signature');
  if (modern && secret) {
    const parts = modern.split(',').map((p) => p.trim());
    const time = parts.find((p) => p.startsWith('t='))?.slice(2);
    if (!time) return false;
    const expected = await hmac(secret, `${time}.${raw}`);
    return parts.filter((p) => p.startsWith('v1=')).some((p) => same(p.slice(p.lastIndexOf(':') > 0 ? p.lastIndexOf(':') + 1 : 3), expected));
  }
  const legacy = headers.get('x-paystack-signature');
  return !!legacy && !!PAYSTACK_KEY && same(legacy, await hmac(PAYSTACK_KEY, raw));
}
