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
