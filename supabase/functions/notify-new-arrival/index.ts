// Sends the "new drop" email. Only runs when an admin presses the button in the
// admin panel (src/pages/AdminPage.jsx, Products tab).
//
// Body: { productId, test: true }            – sends one copy to the admin asking
//       { productId, sendId, again?: true }  – sends to every active subscriber
//
// Secrets: RESEND_API_KEY, and RESEND_FROM if the sender should be something
// other than drops@swagsee.com.

const URL_ = Deno.env.get('SUPABASE_URL');
const KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY');
const RESEND_URL = Deno.env.get('RESEND_API_URL') || 'https://api.resend.com'; // only tests change this
const FROM = Deno.env.get('RESEND_FROM') || 'SEE.COM <drops@swagsee.com>';
const SITE = 'https://www.swagsee.com';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The admin check is the real protection; this only stops other websites using
// a visitor's browser.
const ORIGINS = ['https://swagsee.com', 'https://www.swagsee.com', 'https://seecom.vercel.app',
  ...(Deno.env.get('EXTRA_ORIGINS') || '').split(',').filter(Boolean)];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Product text goes into HTML, so neutralise anything that could be markup.
const escapeHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Only images from our own product bucket may appear in an email.
const IMAGE_PREFIX = `${URL_}/storage/v1/object/public/product-images/`;

const db = (path, init = {}) => fetch(`${URL_}/rest/v1/${path}`, {
  ...init,
  headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', ...init.headers },
});
async function rows(path) {
  const res = await db(path);
  if (!res.ok) throw new Error(`Database said ${res.status}`);
  return res.json();
}

// The site's public key gets past the gateway, so check for a real admin here.
async function getAdmin(req) {
  const auth = req.headers.get('Authorization') || '';
  const res = await fetch(`${URL_}/auth/v1/user`, { headers: { apikey: KEY, Authorization: auth } });
  if (!res.ok) return null;
  const user = await res.json();
  if (!UUID.test(user?.id ?? '')) return null;
  const [profile] = await rows(`profiles?id=eq.${user.id}&select=role`);
  return profile?.role === 'admin' ? user : null;
}

const fmtNaira = (n) => `₦${Math.round(Number(n)).toLocaleString('en-NG')}`;

function buildEmailHtml(product, unsubscribeUrl) {
  const name  = escapeHtml(product.name);
  const image = String(product.image_1 || '').startsWith(IMAGE_PREFIX) ? escapeHtml(product.image_1) : '';
  const price = product.discount_price
    ? `<span style="text-decoration:line-through;color:#999;margin-right:8px;">${fmtNaira(product.price)}</span><span style="color:#be1826;font-weight:700;">${fmtNaira(product.discount_price)}</span>`
    : `<span style="font-weight:700;">${fmtNaira(product.price)}</span>`;

  return `
  <html>
    <head><meta charset="utf-8" /></head>
    <body style="margin:0;padding:0;background-color:#f5f5f5;font-family:Helvetica,Arial,sans-serif;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f5f5f5;padding:32px 0;">
        <tr>
          <td align="center">
            <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="background-color:#ffffff;max-width:480px;width:100%;">

              <!-- Header -->
              <tr>
                <td style="background-color:#000000;padding:20px 0;text-align:center;">
                  <span style="color:#ffffff;font-size:16px;font-weight:700;letter-spacing:4px;">SEE.COM</span>
                </td>
              </tr>

              <!-- Badge -->
              <tr>
                <td style="padding:24px 24px 0;text-align:center;">
                  <span style="background-color:#be1826;color:#ffffff;font-size:10px;font-weight:700;letter-spacing:2px;padding:6px 12px;display:inline-block;">NEW DROP</span>
                </td>
              </tr>

              <!-- Product image -->
              ${image ? `
              <tr>
                <td style="padding:20px 24px 0;">
                  <img src="${image}" alt="${name}" width="432" style="width:100%;height:auto;display:block;border:1px solid #f0f0f0;" />
                </td>
              </tr>` : ''}

              <!-- Product info -->
              <tr>
                <td style="padding:20px 24px 8px;text-align:center;">
                  <div style="font-size:20px;font-weight:600;color:#000000;letter-spacing:0.5px;margin-bottom:8px;">
                    ${name}
                  </div>
                  <div style="font-size:14px;">${price}</div>
                </td>
              </tr>

              <!-- CTA -->
              <tr>
                <td style="padding:16px 24px 32px;text-align:center;">
                  <a href="${SITE}" style="display:inline-block;background-color:#000000;color:#ffffff;text-decoration:none;font-size:11px;font-weight:700;letter-spacing:2px;padding:14px 32px;">
                    SHOP NOW
                  </a>
                </td>
              </tr>

              <!-- Footer -->
              <tr>
                <td style="border-top:1px solid #f0f0f0;padding:24px 24px;text-align:center;">
                  <div style="margin-bottom:14px;">
                    <a href="https://www.instagram.com/jeh._see/" style="color:#666666;text-decoration:none;font-size:11px;letter-spacing:1px;text-transform:uppercase;margin:0 8px;">Instagram</a>
                    <span style="color:#cccccc;">·</span>
                    <a href="https://www.tiktok.com/@jehsee.com" style="color:#666666;text-decoration:none;font-size:11px;letter-spacing:1px;text-transform:uppercase;margin:0 8px;">TikTok</a>
                  </div>
                  <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#000000;text-transform:uppercase;margin-bottom:14px;">
                    SEE.COM · Global
                  </div>
                  <div style="font-size:10px;color:#999999;letter-spacing:0.3px;margin-bottom:10px;">
                    No longer want to receive these emails? <a href="${unsubscribeUrl}" style="color:#666666;text-decoration:underline;">Unsubscribe</a>
                  </div>
                  <div style="font-size:10px;color:#bbbbbb;letter-spacing:0.3px;">
                    © ${new Date().getFullYear()} SEE.COM
                  </div>
                </td>
              </tr>

            </table>
          </td>
        </tr>
      </table>
    </body>
  </html>`;
}

function makeEmail(product, to, token) {
  const link = `${URL_}/functions/v1/unsubscribe?token=${token}`;
  return {
    from: FROM,
    to: [to],
    subject: `New drop: ${String(product.name).replace(/[\r\n]+/g, ' ').slice(0, 120)}`,
    html: buildEmailHtml(product, `${SITE}/?unsubscribe=${token}`),
    // Gives Gmail and others their own unsubscribe button.
    ...(token && { headers: { 'List-Unsubscribe': `<${link}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }),
  };
}

// One request carries up to 100 emails. The key makes a retry safe: Resend won't
// send the same batch twice.
async function sendBatch(emails, key) {
  let reason = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(1000 * attempt);
    let res, body;
    try {
      res = await fetch(`${RESEND_URL}/emails/batch`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json',
          'Idempotency-Key': key, 'x-batch-validation': 'permissive',
        },
        body: JSON.stringify(emails),
      });
      body = await res.json().catch(() => ({}));
    } catch {
      reason = 'Could not reach Resend';
      continue;
    }
    if (res.ok) {
      const errors = body.errors ?? [];
      return { sent: emails.length - errors.length, reason: errors[0]?.message ?? '' };
    }
    reason = String(body.message || `Resend said ${res.status}`).slice(0, 300);
    if (res.status !== 429 && res.status < 500) break; // trying again won't help
    if (/quota/i.test(`${body.name} ${body.message}`)) break;
  }
  return { sent: 0, reason };
}

async function handle(req) {
  if (req.method !== 'POST') return [405, { error: 'Method not allowed' }];
  const admin = await getAdmin(req);
  if (!admin) return [403, { error: 'Admins only' }];
  if (!RESEND_API_KEY) return [200, { status: 'error', reason: 'No Resend key is saved in Supabase' }];

  const { productId, sendId, test, again } = await req.json().catch(() => ({}));
  if (!UUID.test(productId ?? '') || (!test && !UUID.test(sendId ?? ''))) return [400, { error: 'Bad request' }];

  const [product] = await rows(`products?id=eq.${productId}&select=id,name,price,discount_price,image_1`);
  if (!product) return [404, { error: 'Product not found' }];

  if (test) {
    const r = await sendBatch([makeEmail(product, admin.email, '')], crypto.randomUUID());
    return [200, { status: 'done', test: true, sent: r.sent, failed: 1 - r.sent, total: 1, reason: r.reason, from: FROM }];
  }

  if (!again) {
    const before = await rows(`drop_emails?product_id=eq.${productId}&or=(sent.gt.0,finished_at.is.null)&select=id&limit=1`);
    if (before.length) return [200, { status: 'already' }];
  }

  const people = [];
  for (let from = 0; ; from += 1000) {
    const page = await rows(`subscribers?is_active=eq.true&select=email,unsubscribe_token&order=id&limit=1000&offset=${from}`);
    people.push(...page);
    if (page.length < 1000) break;
  }
  if (!people.length) return [200, { status: 'done', sent: 0, failed: 0, total: 0, reason: '' }];

  // Saving the record first is what stops a double click from sending twice.
  const saved = await db('drop_emails', {
    method: 'POST',
    body: JSON.stringify({ id: sendId, product_id: productId, product_name: product.name, total: people.length }),
  });
  if (saved.status === 409) return [200, { status: 'already' }];
  if (!saved.ok) throw new Error(`Could not save the record: ${saved.status}`);

  let sent = 0;
  let reason = '';
  for (let i = 0; i < people.length; i += 100) {
    if (i) await sleep(300); // well under Resend's limit
    const chunk = people.slice(i, i + 100).map((p) => makeEmail(product, p.email, p.unsubscribe_token));
    const r = await sendBatch(chunk, `${sendId}-${i}`);
    sent += r.sent;
    reason ||= r.reason;
  }

  const result = { sent, failed: people.length - sent, reason: reason || null };
  const updated = await db(`drop_emails?id=eq.${sendId}`, {
    method: 'PATCH',
    body: JSON.stringify({ ...result, finished_at: new Date().toISOString() }),
  });
  if (!updated.ok) console.error('drop email record not updated', updated.status);
  if (result.failed) console.error('drop emails failed', result.failed, reason);
  return [200, { status: 'done', total: people.length, ...result }];
}

Deno.serve(async (req) => {
  const origin = req.headers.get('Origin') ?? '';
  const headers = {
    'Content-Type': 'application/json', Vary: 'Origin',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    ...(ORIGINS.includes(origin) && { 'Access-Control-Allow-Origin': origin }),
  };
  if (req.method === 'OPTIONS') return new Response('ok', { headers });
  try {
    const [status, body] = await handle(req);
    return new Response(JSON.stringify(body), { status, headers });
  } catch (err) {
    console.error('notify-new-arrival', err?.message);
    return new Response(JSON.stringify({ error: 'Something went wrong' }), { status: 500, headers });
  }
});
