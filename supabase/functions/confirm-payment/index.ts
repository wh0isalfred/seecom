// The page asks "has my payment arrived?". The page is never believed: this
// asks Paystack, then answers only the browser that holds the private token.
import { db, endpoint, isAdmin, settle } from '../_shared/checkout.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(endpoint(async (body, req) => {
  // The admin panel's "Check with Paystack" button.
  if (typeof body.reference === 'string') {
    if (!(await isAdmin(req))) return { status: 'refused' };
    return { status: await settle(body.reference.trim().slice(0, 100)) };
  }
  if (!UUID.test(body.checkoutId) || !UUID.test(body.token)) return { status: 'invalid' };
  const args = { p_checkout_id: body.checkoutId, p_token: body.token };
  let result = await db('checkout_result', args);
  if (!result) return { status: 'unknown' };

  // The shop has dealt with this one, so the customer can start afresh.
  if (!result.order && result.closed) return { status: 'unknown' };

  let status = 'not_paid';
  if (!result.order) {
    for (const reference of result.references.slice(0, 3)) {
      const state = await settle(reference);
      if (state === 'pending' && status === 'not_paid') status = 'pending';
      if (!['not_paid', 'pending'].includes(state)) { status = state; break; }
    }
    result = await db('checkout_result', args);
  }
  if (result.order) return { status: 'paid', order: result.order };
  return { status: result.recorded ? 'problem' : status, reference: result.references[0] };
}));
