// Paystack tells us about a payment directly, even if the customer has left.
// Replies 200 only once the outcome is saved. Anything else makes Paystack send
// the message again, for up to 72 hours, so Paystack is our retry queue.
import { db, settle, signedByPaystack } from '../_shared/checkout.ts';

const REFUND = ['refund.processed'];
const DISPUTE = ['charge.dispute.create'];

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('no', { status: 405 });
  const raw = await req.text();
  if (!(await signedByPaystack(raw, req.headers))) return new Response('bad signature', { status: 401 });
  try {
    const { event, data } = JSON.parse(raw);
    const paid = event === 'charge.success';
    if (!paid && !REFUND.includes(event) && !DISPUTE.includes(event)) return new Response('ignored');

    const reference = String(paid ? data?.reference : (data?.transaction_reference ?? data?.transaction?.reference) || '');
    if (!reference) throw new Error(`${event} had no reference`);
    const key = `${event}:${data?.id ?? reference}`;
    if (await db('log_payment_event', { p_key: key, p_type: event, p_reference: reference })) return new Response('done already');

    const outcome = paid ? await settle(reference)
      : await db('mark_payment', { p_reference: reference, p_state: REFUND.includes(event) ? 'refunded' : 'disputed' });
    // Paystack says paid but its own check doesn't yet: ask to be told again.
    if (outcome === 'pending' || outcome === 'not_paid') return new Response('not settled yet', { status: 503 });
    await db('finish_payment_event', { p_key: key, p_outcome: outcome });
    return new Response('ok');
  } catch (err) {
    console.error('webhook error:', (err as Error).message);
    return new Response('try again', { status: 500 });
  }
});
