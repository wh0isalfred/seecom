-- New-drop emails: leave and rejoin the list properly, and keep a record of what was sent.
begin;

-- Join, or rejoin after unsubscribing. Says 'joined' or 'already'.
create function public.subscribe(p_email text)
returns text language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare e text := lower(trim(p_email)); changed integer;
begin
  if e is null or length(e) > 254 or e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Invalid email' using errcode = '22023';
  end if;
  insert into public.subscribers as s (email) values (e)
  on conflict (email) do update set is_active = true where s.is_active is distinct from true;
  get diagnostics changed = row_count;
  return case when changed = 1 then 'joined' else 'already' end;
end $$;

-- The token comes from the person's own email. Says nothing about whether it matched.
create function public.unsubscribe(p_token uuid)
returns void language sql security definer set search_path = pg_catalog, public, pg_temp as $$
  update public.subscribers set is_active = false where unsubscribe_token = p_token
$$;

revoke all on function public.subscribe(text), public.unsubscribe(uuid) from public;
grant execute on function public.subscribe(text), public.unsubscribe(uuid) to anon, authenticated, service_role;

create table public.drop_emails (
  id           uuid primary key,          -- made by the admin page, so a double click can't send twice
  product_id   uuid references public.products(id) on delete set null,
  product_name text not null,
  total        integer not null default 0,
  sent         integer not null default 0,
  failed       integer not null default 0,
  reason       text,                      -- why the first failure happened
  created_at   timestamptz not null default now(),
  finished_at  timestamptz
);
create index on public.drop_emails (product_id);
alter table public.drop_emails enable row level security;
revoke all on public.drop_emails from public, anon, authenticated;
grant select on public.drop_emails to authenticated;
create policy "Admins read drop emails" on public.drop_emails for select to authenticated
  using (exists (select 1 from public.profiles where id = (select auth.uid()) and role = 'admin'));

commit;
