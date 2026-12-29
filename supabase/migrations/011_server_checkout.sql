-- Server-side checkout. The browser says what it wants; the database and the
-- edge functions decide the price, hold the stock and save the order.
begin;

create table public.checkouts (
  id              uuid primary key default gen_random_uuid(),
  request_id      uuid not null unique,              -- made by the browser, so a repeat finds the same checkout
  fingerprint     text not null,                     -- the same request_id must carry the same bag and details
  access_token    uuid not null default gen_random_uuid(),  -- becomes the order's private token
  user_id         uuid references auth.users(id) on delete set null,
  customer        jsonb not null,
  ip_hash         text,
  subtotal        integer not null check (subtotal > 0),    -- whole naira
  shipping        integer not null check (shipping >= 0),
  total           integer not null check (total = subtotal + shipping),
  hold_expires_at timestamptz not null,
  order_id        uuid unique references public.orders(id) on delete set null,
  created_at      timestamptz not null default now()
);
create index on public.checkouts (hold_expires_at);
create index on public.checkouts (ip_hash, created_at);
create index on public.checkouts ((customer->>'email'), created_at);
create index on public.checkouts (user_id);

create table public.checkout_items (
  id           bigint generated always as identity primary key,
  checkout_id  uuid not null references public.checkouts(id) on delete cascade,
  inventory_id uuid references public.product_inventory(id) on delete set null,
  product_id   uuid references public.products(id) on delete set null,
  name         text not null,
  image        text,
  size         text not null,
  color        text not null,
  quantity     integer not null check (quantity between 1 and 5),
  unit_price   integer not null check (unit_price > 0)
);
create index on public.checkout_items (checkout_id);
create index on public.checkout_items (inventory_id);
create index on public.checkout_items (product_id);

create table public.payment_attempts (
  reference   text primary key,
  checkout_id uuid not null references public.checkouts(id) on delete cascade,
  access_code text,
  state       text not null default 'active' check (state in ('active', 'failed')),
  created_at  timestamptz not null default now()
);
create index on public.payment_attempts (checkout_id);
create unique index one_active_attempt on public.payment_attempts (checkout_id) where state = 'active';

create table public.payments (
  id             uuid primary key default gen_random_uuid(),
  transaction_id text not null unique,               -- Paystack's own ID
  reference      text not null unique,
  checkout_id    uuid references public.checkouts(id) on delete set null,
  order_id       uuid references public.orders(id) on delete set null,
  amount_kobo    bigint not null,
  currency       text not null,
  mode           text not null,
  state          text not null check (state in ('paid', 'mismatched', 'unmatched', 'duplicate', 'refunded', 'disputed')),
  paid_at        timestamptz,
  resolved_at    timestamptz,                        -- an admin has dealt with it
  created_at     timestamptz not null default now()
);
create index on public.payments (checkout_id);
create index on public.payments (order_id);

create table public.payment_events (
  event_key      text primary key,
  type           text not null,
  reference      text,
  tries          integer not null default 1,
  outcome        text,
  received_at    timestamptz not null default now(),
  processed_at   timestamptz
);

-- Browsers and customers never touch these tables directly.
alter table public.checkouts        enable row level security;
alter table public.checkout_items   enable row level security;
alter table public.payment_attempts enable row level security;
alter table public.payments         enable row level security;
alter table public.payment_events   enable row level security;
revoke all on public.checkouts, public.checkout_items, public.payment_attempts,
              public.payments, public.payment_events from public, anon, authenticated;

alter table public.orders add column attention_reason text
  check (attention_reason in ('stock', 'refunded', 'disputed'));
create unique index orders_payment_reference_key on public.orders (payment_reference);
create unique index orders_order_number_key on public.orders (order_number);
alter table public.product_inventory add constraint stock_not_negative check (stock_quantity >= 0);

-- Stock that other checkouts are holding right now. Expired holds simply stop
-- counting, so nothing ever has to release them.
create function public.stock_held(p_inventory_id uuid, p_except uuid)
returns integer language sql stable set search_path = pg_catalog, public, pg_temp as $$
  select coalesce(sum(i.quantity), 0)::int
  from public.checkout_items i join public.checkouts c on c.id = i.checkout_id
  where i.inventory_id = p_inventory_id and c.order_id is null
    and c.hold_expires_at > now() and c.id is distinct from p_except
$$;

-- p_items: [{product_id, size, color, quantity}]. Prices sent by the browser are
-- never read; p_expected_total is only compared with ours.
create function public.start_checkout(
  p_request_id uuid, p_replaces uuid, p_fingerprint text, p_user_id uuid,
  p_items jsonb, p_customer jsonb, p_expected_total integer, p_ip_hash text)
returns jsonb language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  c public.checkouts; discount numeric := 0; line record; lines jsonb := '[]';
  problems jsonb := '[]'; sub integer := 0; ship integer; free integer; n integer;
begin
  -- One at a time per request, connection and email, so limits can't be raced.
  perform pg_advisory_xact_lock(hashtextextended('req:' || p_request_id, 0));
  select * into c from public.checkouts where request_id = p_request_id;
  if found then
    if c.fingerprint <> p_fingerprint then return jsonb_build_object('status', 'conflict'); end if;
    return jsonb_build_object('status', case when c.order_id is not null then 'paid'
      when c.hold_expires_at <= now() then 'expired' else 'ready' end,
      'checkout_id', c.id, 'token', c.access_token, 'total', c.total);
  end if;
  perform pg_advisory_xact_lock(hashtextextended('ip:' || coalesce(p_ip_hash, ''), 0));
  perform pg_advisory_xact_lock(hashtextextended('email:' || (p_customer->>'email'), 0));

  -- The customer changed something: their previous hold is no longer needed.
  update public.checkouts set hold_expires_at = now()
  where request_id = p_replaces and order_id is null and hold_expires_at > now();

  -- Connections are shared by many people on mobile networks, so that limit is looser.
  if (select count(*) from public.checkouts where ip_hash = p_ip_hash and created_at > now() - interval '1 hour') >= 40
     or (select count(*) from public.checkouts where ip_hash = p_ip_hash and order_id is null and hold_expires_at > now()) >= 10
     or (select count(*) from public.checkouts where customer->>'email' = p_customer->>'email' and created_at > now() - interval '1 hour') >= 15
     or (select count(*) from public.checkouts where (customer->>'email' = p_customer->>'email' or customer->>'phone' = p_customer->>'phone')
           and order_id is null and hold_expires_at > now()) >= 2 then
    return jsonb_build_object('status', 'too_many');
  end if;

  select case when (value->>'active')::boolean then least(greatest((value->>'percent')::numeric, 0), 100) else 0 end
    into discount from public.settings where key = 'global_discount';
  discount := coalesce(discount, 0);

  -- Lock every stock row first, always in the same order, then look at it.
  perform 1 from public.product_inventory v
  where (v.product_id, v.size, v.color) in (
    select (x->>'product_id')::uuid, x->>'size', x->>'color' from jsonb_array_elements(p_items) x)
  order by v.id for update;

  for line in
    select w.product_id, w.size, w.color, w.quantity, p.name, p.image_1, v.id as inventory_id,
      v.stock_quantity - public.stock_held(v.id, null) as available,
      round(case when p.discount_price > 0 and p.discount_price < p.price then p.discount_price
                 else p.price * (1 - discount / 100) end)::int as unit_price
    from (select (x->>'product_id')::uuid product_id, x->>'size' size, x->>'color' color,
                 sum((x->>'quantity')::int)::int quantity
          from jsonb_array_elements(p_items) x group by 1, 2, 3) w
    left join public.products p on p.id = w.product_id
    left join public.product_inventory v on v.product_id = w.product_id and v.size = w.size and v.color = w.color
    order by p.name, w.size, w.color
  loop
    if line.inventory_id is null or line.available < line.quantity or line.quantity > 5 or line.unit_price < 1 then
      problems := problems || jsonb_build_object('product_id', line.product_id, 'name', line.name,
        'size', line.size, 'color', line.color,
        'available', least(greatest(coalesce(line.available, 0), 0), 5));
    else
      sub := sub + line.unit_price * line.quantity;
      lines := lines || jsonb_build_object('inventory_id', line.inventory_id, 'product_id', line.product_id,
        'name', line.name, 'image', line.image_1, 'size', line.size, 'color', line.color,
        'quantity', line.quantity, 'unit_price', line.unit_price);
    end if;
  end loop;
  if jsonb_array_length(problems) > 0 then
    return jsonb_build_object('status', 'unavailable', 'items', problems);
  end if;

  ship := case when sub >= 100000 then 0 else 6500 end;   -- after discounts, as the policy says
  if sub + ship is distinct from p_expected_total then
    return jsonb_build_object('status', 'total_changed', 'subtotal', sub, 'shipping', ship, 'total', sub + ship,
      'items', (select jsonb_agg(l - 'inventory_id') from jsonb_array_elements(lines) l));
  end if;

  insert into public.checkouts (request_id, fingerprint, user_id, customer, ip_hash, subtotal, shipping, total, hold_expires_at)
  values (p_request_id, p_fingerprint, p_user_id, p_customer, p_ip_hash, sub, ship, sub + ship, now() + interval '35 minutes')
  returning * into c;
  insert into public.checkout_items (checkout_id, inventory_id, product_id, name, image, size, color, quantity, unit_price)
  select c.id, l.* from jsonb_to_recordset(lines) as l(inventory_id uuid, product_id uuid, name text, image text,
    size text, color text, quantity int, unit_price int);

  -- Unfinished checkouts keep delivery details for 30 days. Paid ones are kept.
  delete from public.checkouts o where o.order_id is null and o.created_at < now() - interval '30 days'
    and not exists (select 1 from public.payments p where p.checkout_id = o.id);

  return jsonb_build_object('status', 'ready', 'checkout_id', c.id, 'token', c.access_token, 'total', c.total);
end $$;

-- Saves a reference BEFORE Paystack is called. Only one attempt is active at a time.
create function public.begin_attempt(p_checkout_id uuid)
returns jsonb language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare c public.checkouts; a public.payment_attempts;
begin
  select * into c from public.checkouts where id = p_checkout_id for update;
  if not found then return jsonb_build_object('status', 'expired'); end if;
  if c.order_id is not null then return jsonb_build_object('status', 'paid'); end if;
  if c.hold_expires_at <= now() then return jsonb_build_object('status', 'expired'); end if;
  select * into a from public.payment_attempts where checkout_id = c.id and state = 'active';
  if found then
    if a.access_code is not null then
      return jsonb_build_object('status', 'started', 'reference', a.reference, 'access_code', a.access_code);
    end if;
    if a.created_at > now() - interval '30 seconds' then return jsonb_build_object('status', 'busy'); end if;
    update public.payment_attempts set state = 'failed' where reference = a.reference;
  end if;
  insert into public.payment_attempts (reference, checkout_id)
  values ('SEE-' || upper(replace(gen_random_uuid()::text, '-', '')), c.id) returning * into a;
  return jsonb_build_object('status', 'new', 'reference', a.reference,
    'amount_kobo', c.total::bigint * 100, 'email', c.customer->>'email');
end $$;

-- p_access_code null means the start failed. p_release ends the hold when
-- Paystack clearly refused; after a timeout the hold stays for a retry.
create function public.finish_attempt(p_reference text, p_access_code text, p_release boolean)
returns void language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare cid uuid;
begin
  -- Checkout first, then the attempt: the same order begin_attempt uses.
  select checkout_id into cid from public.payment_attempts where reference = p_reference;
  perform 1 from public.checkouts where id = cid for update;
  update public.payment_attempts
  set access_code = p_access_code, state = case when p_access_code is null then 'failed' else state end
  where reference = p_reference and state = 'active' returning checkout_id into cid;
  if p_release and cid is not null then
    update public.checkouts set hold_expires_at = now()
    where id = cid and order_id is null and hold_expires_at > now();
  end if;
end $$;

-- Called only after Paystack itself says the payment succeeded. Runs and commits
-- on its own, so the payment can't be lost if saving the order fails.
create function public.record_payment(p_transaction_id text, p_reference text, p_amount_kobo bigint,
  p_currency text, p_mode text, p_expected_mode text, p_paid_at timestamptz)
returns uuid language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare c public.checkouts; pid uuid;
begin
  select o.* into c from public.payment_attempts a join public.checkouts o on o.id = a.checkout_id
  where a.reference = p_reference;
  insert into public.payments (transaction_id, reference, checkout_id, amount_kobo, currency, mode, paid_at, state)
  values (p_transaction_id, p_reference, c.id, p_amount_kobo, p_currency, p_mode, p_paid_at,
    case when c.id is null then 'unmatched'
         when p_amount_kobo = c.total::bigint * 100 and p_currency = 'NGN' and p_mode = p_expected_mode then 'paid'
         else 'mismatched' end)
  on conflict do nothing;
  select id into pid from public.payments where transaction_id = p_transaction_id and reference = p_reference;
  if pid is null then raise exception 'payment conflicts with one already recorded'; end if;
  return pid;
end $$;

-- Payment -> order, all or nothing, and only once.
create function public.finalize_payment(p_payment_id uuid)
returns jsonb language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare pay public.payments; c public.checkouts; ref text; cid uuid; ok boolean; oid uuid;
begin
  -- Lock the checkout before the payment so every caller waits in the same order.
  select checkout_id into cid from public.payments where id = p_payment_id;
  select * into c from public.checkouts where id = cid for update;
  select * into pay from public.payments where id = p_payment_id for update;
  if pay.order_id is not null or pay.state <> 'paid' then
    return jsonb_build_object('state', pay.state, 'order_id', pay.order_id);
  end if;
  if c.id is null then return jsonb_build_object('state', 'unmatched'); end if;
  if c.order_id is not null then
    update public.payments set state = 'duplicate' where id = pay.id;
    return jsonb_build_object('state', 'duplicate');
  end if;

  perform 1 from public.product_inventory v
  where v.id in (select inventory_id from public.checkout_items where checkout_id = c.id) order by v.id for update;
  -- Never take a piece that another customer is holding.
  select bool_and(v.id is not null and v.stock_quantity - public.stock_held(v.id, c.id) >= i.quantity) into ok
  from public.checkout_items i left join public.product_inventory v on v.id = i.inventory_id
  where i.checkout_id = c.id;

  insert into public.orders (order_number, user_id, is_guest_order, confirm_token,
    customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_state,
    subtotal, shipping_cost, total, order_status, payment_status, currency, exchange_rate,
    payment_provider, payment_reference, paystack_reference, attention_reason)
  values ('SEE-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)), c.user_id, c.user_id is null, c.access_token,
    c.customer->>'name', c.customer->>'email', c.customer->>'phone',
    (c.customer->>'address') || coalesce(' (Landmark: ' || nullif(c.customer->>'landmark', '') || ')', ''),
    c.customer->>'city', c.customer->>'state', c.subtotal, c.shipping, c.total,
    case when ok then 'confirmed' else 'pending' end, 'paid', 'NGN', 1,
    'paystack', pay.reference, pay.reference, case when ok then null else 'stock' end)
  returning id into oid;
  insert into public.order_items (order_id, product_id, product_name, product_image_url, size, color, quantity, price_per_item, total_price)
  select oid, product_id, name, image, size, color, quantity, unit_price, unit_price * quantity
  from public.checkout_items where checkout_id = c.id;
  if ok then
    update public.product_inventory v set stock_quantity = v.stock_quantity - i.quantity, updated_at = now()
    from public.checkout_items i where i.checkout_id = c.id and i.inventory_id = v.id;
  end if;
  update public.payments set order_id = oid where id = pay.id;
  update public.checkouts set order_id = oid where id = c.id;
  return jsonb_build_object('state', 'paid', 'order_id', oid);
end $$;

-- Refunds and disputes: record them and flag the order so it isn't shipped.
create function public.mark_payment(p_reference text, p_state text)
returns text language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare oid uuid;
begin
  if p_state not in ('refunded', 'disputed') then raise exception 'bad state'; end if;
  update public.payments set state = p_state, resolved_at = null where reference = p_reference returning order_id into oid;
  if not found then return 'unmatched'; end if;
  update public.orders set attention_reason = p_state, updated_at = now() where id = oid;
  return p_state;
end $$;

-- What the page may see about its own checkout. Needs the private token.
create function public.checkout_result(p_checkout_id uuid, p_token uuid)
returns jsonb language sql stable set search_path = pg_catalog, public, pg_temp as $$
  select jsonb_build_object(
    'references', (select coalesce(jsonb_agg(reference order by created_at desc), '[]') from public.payment_attempts where checkout_id = c.id),
    'recorded', (select state from public.payments where checkout_id = c.id and resolved_at is null
      and state in ('mismatched', 'refunded', 'disputed') limit 1),
    'closed', exists (select 1 from public.payments where checkout_id = c.id and resolved_at is not null),
    'order', (select jsonb_build_object('id', o.id, 'confirm_token', o.confirm_token, 'order_number', o.order_number,
        'total', o.total, 'created_at', o.created_at, 'order_status', o.order_status,
        'needs_attention', o.attention_reason is not null,
        'items', (select jsonb_agg(jsonb_build_object('name', product_name, 'size', size, 'color', color,
          'quantity', quantity, 'price', price_per_item, 'image', product_image_url)) from public.order_items where order_id = o.id))
      from public.orders o where o.id = c.order_id))
  from public.checkouts c where c.id = p_checkout_id and c.access_token = p_token
$$;

create function public.log_payment_event(p_key text, p_type text, p_reference text)
returns boolean language sql set search_path = pg_catalog, public, pg_temp as $$
  insert into public.payment_events as e (event_key, type, reference) values (p_key, p_type, p_reference)
  on conflict (event_key) do update set tries = e.tries + 1
  returning processed_at is not null
$$;
create function public.finish_payment_event(p_key text, p_outcome text)
returns void language sql set search_path = pg_catalog, public, pg_temp as $$
  update public.payment_events set outcome = p_outcome, processed_at = coalesce(processed_at, now()) where event_key = p_key
$$;

-- ── Admin ────────────────────────────────────────────────────────────────────
create function public.require_admin() returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and role = 'admin') then
    raise exception 'Admins only' using errcode = '42501';
  end if;
end $$;

create function public.admin_payments() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  perform public.require_admin();
  return jsonb_build_object(
    'problems', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'reference', p.reference, 'amount', p.amount_kobo / 100.0,
        'currency', p.currency, 'mode', p.mode, 'state', case when p.state = 'paid' then 'not finished' else p.state end,
        'date', coalesce(p.paid_at, p.created_at), 'expected', c.total, 'order_number', o.order_number,
        'name', c.customer->>'name', 'phone', c.customer->>'phone', 'email', c.customer->>'email') order by p.created_at desc), '[]')
      from public.payments p left join public.checkouts c on c.id = p.checkout_id left join public.orders o on o.id = p.order_id
      where p.resolved_at is null and (p.state <> 'paid' or p.order_id is null)),
    'unfinished', (select coalesce(jsonb_agg(x order by x->>'date' desc), '[]') from (
      select jsonb_build_object('reference', a.reference, 'date', a.created_at, 'total', c.total,
        'holding', c.hold_expires_at > now(), 'name', c.customer->>'name', 'phone', c.customer->>'phone', 'email', c.customer->>'email') x
      from public.payment_attempts a join public.checkouts c on c.id = a.checkout_id
      where c.order_id is null and not exists (select 1 from public.payments p where p.reference = a.reference)
      order by a.created_at desc limit 50) s),
    'stuck_messages', (select count(*) from public.payment_events where processed_at is null));
end $$;

create function public.admin_resolve_payment(p_id uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  perform public.require_admin();
  update public.payments set resolved_at = now() where id = p_id and state <> 'paid';
end $$;

-- p_take_stock: the piece turned up, so take it and confirm the order.
-- Otherwise the flag is just cleared (refunded, cancelled or sorted out).
create function public.admin_resolve_order(p_order_id uuid, p_take_stock boolean) returns text
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare o public.orders;
begin
  perform public.require_admin();
  select * into o from public.orders where id = p_order_id for update;
  if o.attention_reason is null then return 'nothing to do'; end if;
  if p_take_stock then
    if o.attention_reason <> 'stock' then return 'not a stock problem'; end if;
    perform 1 from public.product_inventory v join public.order_items i
      on i.product_id = v.product_id and i.size = v.size and i.color = v.color
    where i.order_id = o.id order by v.id for update of v;
    if exists (select 1 from public.order_items i left join public.product_inventory v
        on i.product_id = v.product_id and i.size = v.size and i.color = v.color
        where i.order_id = o.id and (v.id is null or v.stock_quantity - public.stock_held(v.id, null) < i.quantity)) then
      return 'not enough stock';
    end if;
    update public.product_inventory v set stock_quantity = v.stock_quantity - i.quantity, updated_at = now()
    from public.order_items i where i.order_id = o.id and i.product_id = v.product_id and i.size = v.size and i.color = v.color;
    update public.orders set order_status = 'confirmed' where id = o.id;
  end if;
  update public.orders set attention_reason = null, updated_at = now() where id = o.id;
  return 'done';
end $$;

-- Saves stock only if nothing sold since the page was opened.
-- p_changes: [{id, from, to}]
create function public.admin_set_stock(p_changes jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare changed jsonb;
begin
  perform public.require_admin();
  perform 1 from public.product_inventory v
  where v.id in (select (x->>'id')::uuid from jsonb_array_elements(p_changes) x) order by v.id for update;
  select jsonb_agg(jsonb_build_object('id', v.id, 'stock_quantity', v.stock_quantity)) into changed
  from jsonb_array_elements(p_changes) x join public.product_inventory v on v.id = (x->>'id')::uuid
  where v.stock_quantity <> (x->>'from')::int;
  if changed is not null then return jsonb_build_object('saved', false, 'current', changed); end if;
  update public.product_inventory v set stock_quantity = (x->>'to')::int, updated_at = now()
  from jsonb_array_elements(p_changes) x where v.id = (x->>'id')::uuid;
  return jsonb_build_object('saved', true);
end $$;

-- New functions are open to everyone by default here, so close them all and
-- open only what each role needs.
do $$ declare f regprocedure; begin
  foreach f in array array['stock_held(uuid,uuid)', 'start_checkout(uuid,uuid,text,uuid,jsonb,jsonb,integer,text)',
    'begin_attempt(uuid)', 'finish_attempt(text,text,boolean)',
    'record_payment(text,text,bigint,text,text,text,timestamptz)', 'finalize_payment(uuid)', 'mark_payment(text,text)',
    'checkout_result(uuid,uuid)', 'log_payment_event(text,text,text)', 'finish_payment_event(text,text)',
    'require_admin()', 'admin_payments()', 'admin_resolve_payment(uuid)', 'admin_resolve_order(uuid,boolean)',
    'admin_set_stock(jsonb)']::regprocedure[] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to %s', f,
      case when f::text like 'admin\_%' then 'authenticated' else 'service_role' end);
  end loop;
end $$;

commit;
