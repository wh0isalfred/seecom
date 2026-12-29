// Target of the unsubscribe link in new-drop emails.
// GET  – sends the person to the confirm page on the site. Changes nothing, so
//        email scanners that open links can't unsubscribe anyone.
// POST – the "Unsubscribe" button that Gmail and others show themselves (RFC 8058).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SITE = 'https://www.swagsee.com/';

Deno.serve(async (req) => {
  const token = new URL(req.url).searchParams.get('token') ?? '';
  const valid = UUID.test(token);

  if (req.method === 'POST') {
    if (!valid) return new Response('Bad link', { status: 400 });
    const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const res = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/rpc/unsubscribe`, {
      method: 'POST',
      headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_token: token }),
    });
    if (!res.ok) console.error('unsubscribe failed', res.status);
    return new Response(res.ok ? 'Unsubscribed' : 'Try again', { status: res.ok ? 200 : 500 });
  }

  return new Response(null, {
    status: 302,
    headers: { Location: `${SITE}?unsubscribe=${valid ? token : ''}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
});
