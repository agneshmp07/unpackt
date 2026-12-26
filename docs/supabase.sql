-- Run once in the Supabase SQL editor. Holds packs read from shoppers' photos (with their consent), one row per barcode.
create table if not exists public.shopper_reads (
  code text primary key check (code ~ '^([0-9]{8}|[0-9]{12}|[0-9]{13})$'),
  pack jsonb not null,
  updated_at timestamptz not null default now()
);
-- Row-level security on and no policies: only the server's secret key can read or write; the public anon key gets nothing.
alter table public.shopper_reads enable row level security;
-- Newer Supabase projects do not open tables to the API by themselves. Only the server's secret key gets access.
grant select, insert, update, delete on public.shopper_reads to service_role;
revoke all on public.shopper_reads from anon, authenticated;

-- Who stands behind a public read: 'run' (the photo run), 'agreed' (two shoppers' scans match, no flag), 'approved' (a person).
alter table public.shopper_reads add column if not exists source text not null default 'run';

-- Shoppers' scans that nobody else sees yet. To publish one: open this table in the Table Editor, compare the row with
-- the real pack (its flags column says what would be shown), and tick "approved". To refuse one, delete the row.
create table if not exists public.pending_reads (
  code text not null check (code ~ '^([0-9]{8}|[0-9]{12}|[0-9]{13})$'),
  shopper text not null,
  product text,
  flags text not null default '',
  approved boolean not null default false,
  pack jsonb not null,
  created_at timestamptz not null default now(),
  primary key (code, shopper)
);
alter table public.pending_reads enable row level security;
revoke all on public.pending_reads from anon, authenticated;
grant select, insert, update, delete on public.pending_reads to service_role;

create or replace function public.publish_approved_read() returns trigger language plpgsql set search_path = '' as $$
begin
  insert into public.shopper_reads (code, pack, updated_at, source) values (new.code, new.pack, new.created_at, 'approved')
    on conflict (code) do update set pack = excluded.pack, updated_at = excluded.updated_at, source = excluded.source;
  delete from public.pending_reads where code = new.code;
  return null;
end $$;
drop trigger if exists publish_approved_read on public.pending_reads;
create trigger publish_approved_read after update of approved on public.pending_reads
  for each row when (new.approved and not old.approved) execute function public.publish_approved_read();
