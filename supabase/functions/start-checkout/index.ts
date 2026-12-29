// Checks the bag, sets the price, holds the stock and starts the payment.
// Prices from the browser are never used.
import { currentUser, db, endpoint, hash, hashIp, startPaystack } from '../_shared/checkout.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATES = ['Abia','Adamawa','Akwa Ibom','Anambra','Bauchi','Bayelsa','Benue','Borno','Cross River','Delta','Ebonyi','Edo','Ekiti','Enugu','FCT (Abuja)','Gombe','Imo','Jigawa','Kaduna','Kano','Katsina','Kebbi','Kogi','Kwara','Lagos','Nasarawa','Niger','Ogun','Ondo','Osun','Oyo','Plateau','Rivers','Sokoto','Taraba','Yobe','Zamfara'];

const text = (v: unknown, max: number) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';

function readCustomer(c: any) {
  const customer = {
    name: `${text(c?.firstName, 60)} ${text(c?.lastName, 60)}`.trim(),
    email: text(c?.email, 200).toLowerCase(), phone: text(c?.phone, 30),
    address: text(c?.address, 300), city: text(c?.city, 80), state: text(c?.state, 40), landmark: text(c?.landmark, 200),
  };
  const ok = text(c?.firstName, 60) && text(c?.lastName, 60) && customer.address && customer.city
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)
    && customer.phone.replace(/\D/g, '').length >= 7 && STATES.includes(customer.state);
  return ok ? customer : null;
}

function readItems(items: any) {
  if (!Array.isArray(items) || !items.length || items.length > 20) return null;
  const clean = items.map((i) => ({ product_id: i?.productId, size: i?.size, color: i?.color, quantity: i?.quantity }));
  const ok = clean.every((i) => UUID.test(i.product_id) && typeof i.size === 'string' && i.size.length <= 60
    && typeof i.color === 'string' && i.color.length <= 60 && Number.isInteger(i.quantity) && i.quantity >= 1 && i.quantity <= 99);
  return ok ? clean : null;
}

Deno.serve(endpoint(async (body, req) => {
  // The real on/off switch. The website's switch only hides the button.
  if (Deno.env.get('CHECKOUT_OPEN') !== 'true') return { status: 'paused' };

  const items = readItems(body.items), customer = readCustomer(body.customer);
  if (!UUID.test(body.requestId) || (body.replaces && !UUID.test(body.replaces)) || !items || !customer
      || !Number.isSafeInteger(body.expectedTotal) || Math.abs(body.expectedTotal) > 2e9) return { status: 'invalid' };

  const userId = await currentUser(req);
  const ip = req.headers.get('cf-connecting-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim();
  const checkout = await db('start_checkout', {
    p_request_id: body.requestId, p_replaces: body.replaces || null,
    p_fingerprint: await hash(JSON.stringify([items, customer, userId, body.expectedTotal])),
    p_user_id: userId, p_items: items, p_customer: customer, p_expected_total: body.expectedTotal,
    p_ip_hash: ip ? await hashIp(ip) : null,
  });
  if (checkout.status !== 'ready') return checkout;

  // The hold is already saved, so no database locks are held while Paystack is called.
  const attempt = await db('begin_attempt', { p_checkout_id: checkout.checkout_id });
  const reply = { checkoutId: checkout.checkout_id, token: checkout.token, total: checkout.total };
  if (attempt.status === 'started') return { status: 'pay', accessCode: attempt.access_code, ...reply };
  if (attempt.status !== 'new') return { status: attempt.status, ...reply };

  const paystack = await startPaystack(attempt.reference, attempt.amount_kobo, attempt.email);
  await db('finish_attempt', {
    p_reference: attempt.reference, p_access_code: paystack.result === 'started' ? paystack.accessCode : null,
    p_release: paystack.result === 'refused',
  });
  return paystack.result === 'started' ? { status: 'pay', accessCode: paystack.accessCode, ...reply } : { status: 'try_again' };
}));
