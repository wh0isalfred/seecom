// supabase/functions/notify-new-arrival/index.ts
//
// Triggered from the client (see src/services/adminService.js -> notifyNewArrival)
// whenever a product is flagged as a new arrival — either via the "New Arrival"
// toggle in the admin panel, or on initial product creation.
//
// Fetches the product + the active subscriber list, then sends a branded
// "new drop" email to every subscriber via Resend.
//
// ── Required secrets (set with `supabase secrets set KEY=value`) ───────────
//   RESEND_API_KEY   — API key from https://resend.com
//   RESEND_FROM       — verified sender, e.g. "SEE.COM <drops@yourdomain.com>"
//   SITE_URL          — e.g. https://seecom.vercel.app (defaults to that if unset)
//
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are auto-injected by Supabase —
// no need to set those yourself. The service role key is required here
// specifically so this function can read the subscribers table, which is
// locked down from the client (INSERT-only) by RLS.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY');
const RESEND_FROM    = Deno.env.get('RESEND_FROM') || 'SEE.COM <drops@see.com>';
const SITE_URL       = Deno.env.get('SITE_URL') || 'https://seecom.vercel.app';

const supabaseAdmin = createClient(
  Deno.env.get('SUPABASE_URL'),
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
);

// Edge Functions live on the same project host, under /functions/v1/<name>
const FUNCTIONS_BASE = `${Deno.env.get('SUPABASE_URL')}/functions/v1`;

// Which sites a browser may call this from. The admin check below is the real
// protection; this only stops other websites using a visitor's browser.
const ALLOWED_ORIGINS = ['https://swagsee.com', 'https://www.swagsee.com', 'https://seecom.vercel.app'];
const corsHeaders = {
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
};

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...corsHeaders, 'Content-Type': 'application/json' },
});

// Product text goes into HTML, so neutralise anything that could be markup.
const escapeHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Only images from our own product bucket may appear in an email.
const IMAGE_PREFIX = `${Deno.env.get('SUPABASE_URL')}/storage/v1/object/public/product-images/`;

// The site's public key passes verify_jwt, so that check alone lets anyone in.
// Require a real signed-in user whose profile role is admin.
async function isAdmin(req) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return false;
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data?.user) return false;
  const { data: profile } = await supabaseAdmin
    .from('profiles').select('role').eq('id', data.user.id).maybeSingle();
  return profile?.role === 'admin';
}

const fmtNaira = (n) => `₦${Number(n).toLocaleString('en-NG')}`;

function buildEmailHtml(product, unsubscribeUrl) {
  const name  = escapeHtml(product.name);
  const image = String(product.image_1 || '').startsWith(IMAGE_PREFIX) ? escapeHtml(product.image_1) : '';
  const price = product.discount_price
    ? `<span style="text-decoration:line-through;color:#999;margin-right:8px;">${fmtNaira(product.price)}</span><span style="color:#be1826;font-weight:700;">${fmtNaira(product.discount_price)}</span>`
    : `<span style="font-weight:700;">${fmtNaira(product.price)}</span>`;

  return `
  <html>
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
                  <a href="${SITE_URL}" style="display:inline-block;background-color:#000000;color:#ffffff;text-decoration:none;font-size:11px;font-weight:700;letter-spacing:2px;padding:14px 32px;">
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
                    © 2026 SEE.COM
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

async function sendEmail(to, html, subject) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: RESEND_FROM, to, subject, html }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend error (${res.status}): ${body}`);
  }
}

async function handle(req) {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!(await isAdmin(req))) return json({ error: 'Admins only' }, 403);

  if (!RESEND_API_KEY) {
    return new Response(JSON.stringify({ error: 'RESEND_API_KEY is not configured' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const { productId } = await req.json();
    if (!productId) throw new Error('productId is required');

    const { data: product, error: productErr } = await supabaseAdmin
      .from('products')
      .select('id, name, price, discount_price, image_1, is_new_arrival')
      .eq('id', productId)
      .single();
    if (productErr) throw productErr;
    if (!product.is_new_arrival) return json({ error: 'Product is not marked as a new arrival' }, 409);

    const { data: subscribers, error: subErr } = await supabaseAdmin
      .from('subscribers')
      .select('email, unsubscribe_token')
      .eq('is_active', true);
    if (subErr) throw subErr;

    if (!subscribers?.length) {
      return new Response(JSON.stringify({ sent: 0, message: 'No active subscribers' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const subject = `New drop: ${String(product.name).replace(/[\r\n]+/g, ' ').slice(0, 120)}`;

    // Send in small batches so one bad address doesn't block the rest
    const BATCH_SIZE = 40;
    let sent = 0;
    let failed = 0;

    for (let i = 0; i < subscribers.length; i += BATCH_SIZE) {
      const batch = subscribers.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((s) => {
          const unsubscribeUrl = `${FUNCTIONS_BASE}/unsubscribe?token=${encodeURIComponent(s.unsubscribe_token)}`;
          return sendEmail(s.email, buildEmailHtml(product, unsubscribeUrl), subject);
        })
      );
      results.forEach((r) => (r.status === 'fulfilled' ? sent++ : failed++));
    }

    return new Response(JSON.stringify({ sent, failed, total: subscribers.length }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('notify-new-arrival error:', err);
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}

Deno.serve(async (req) => {
  const res = await handle(req);
  const origin = req.headers.get('Origin');
  if (ALLOWED_ORIGINS.includes(origin)) res.headers.set('Access-Control-Allow-Origin', origin);
  return res;
});
