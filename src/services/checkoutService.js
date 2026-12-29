import { supabase } from './supabase';

// The browser only says what the customer wants. The server sets the price,
// holds the stock, checks the payment and saves the order.

const KEY = 'openCheckout';
const read  = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } };
const write = (value) => value ? localStorage.setItem(KEY, JSON.stringify(value)) : localStorage.removeItem(KEY);
const wait  = (ms) => new Promise(r => setTimeout(r, ms));

const fingerprint = async (value) => {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
};

const call = async (name, body) => {
  const { data, error } = await supabase.functions.invoke(name, { body });
  return error || !data?.status ? { status: 'error' } : data;
};

/** Keeps a paid order on this device so the customer can track it. */
const savePaidOrder = (order) => {
  const orders = JSON.parse(localStorage.getItem('pendingOrders') || '[]').filter(o => o.id !== order.id);
  localStorage.setItem('pendingOrders', JSON.stringify([...orders, order]));
  write(null);
};

/** Asks the server about the checkout this browser started, if there is one. */
export const checkOpenCheckout = async () => {
  const open = read();
  if (!open?.checkoutId) return { status: 'none' };
  const result = await call('confirm-payment', { checkoutId: open.checkoutId, token: open.token });
  if (result.status === 'paid') savePaidOrder(result.order);
  if (result.status === 'unknown') write(null);
  return result;
};

/** After the payment window reports success: wait up to a minute for the order. */
export const waitForOrder = async () => {
  let result;
  for (let i = 0; i < 20; i++) {
    result = await checkOpenCheckout();
    if (!['pending', 'not_paid', 'error'].includes(result.status)) return result;
    await wait(3000);
  }
  return { ...result, status: 'waiting' };
};

export const startCheckout = async ({ form, cart, expectedTotal }) => {
  // They may have already paid in an earlier window. Never charge twice.
  const earlier = await checkOpenCheckout();

  const items = cart.map(i => ({ productId: i.productId, size: i.size, color: i.color, quantity: i.quantity }));
  const fp = await fingerprint([items, form, expectedTotal]);
  const open = read();
  const sameBag = open?.fp === fp;
  // Mid-payment on the same bag is fine: they get the same payment window back.
  if (!['none', 'not_paid', 'unknown'].includes(earlier.status) && !(earlier.status === 'pending' && sameBag)) return earlier;

  let requestId = sameBag ? open.requestId : crypto.randomUUID();
  let replaces  = open && open.requestId !== requestId ? open.requestId : null;

  for (let tries = 0; ; tries++) {
    // Saved before the call, so a repeat click or a lost reply finds the same checkout.
    write({ ...(sameBag && !tries ? open : {}), requestId, fp });
    const result = await call('start-checkout', { requestId, replaces, items, customer: form, expectedTotal });
    if (result.status === 'pay') write({ requestId, fp, checkoutId: result.checkoutId, token: result.token });
    if (!['expired', 'conflict'].includes(result.status) || tries) return result;
    if (earlier.status === 'pending') return earlier;
    replaces = requestId;
    requestId = crypto.randomUUID();
  }
};
