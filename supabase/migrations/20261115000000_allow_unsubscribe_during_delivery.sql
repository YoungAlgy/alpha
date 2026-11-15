begin;
set local lock_timeout = '2s';
set local statement_timeout = '30s';
lock table public.users in access exclusive mode;

-- Refuse to replace a different delivery guard or an unexpected trigger.
do $preflight$
declare
  installed pg_proc%rowtype;
begin
  select * into installed from pg_proc
   where oid = to_regprocedure('public.block_user_delivery_change_with_active_attempt()');
  if not found
    or md5(installed.prosrc) not in ('f930250e36e1ec9d5351996068b2fb42','d76363d3a1f472ff5600f8aa3084933c')
    or installed.proowner is distinct from 'postgres'::regrole
    or installed.prosecdef is distinct from true
    or coalesce(array_to_string(installed.proconfig, ','), '') <> 'search_path=public'
    or not exists (select 1 from pg_language where oid = installed.prolang and lanname = 'plpgsql')
    or has_function_privilege('anon', installed.oid, 'EXECUTE')
    or has_function_privilege('authenticated', installed.oid, 'EXECUTE')
    or has_function_privilege('service_role', installed.oid, 'EXECUTE')
    or exists (select 1 from aclexplode(coalesce(installed.proacl, acldefault('f', installed.proowner))) acl
       where acl.privilege_type = 'EXECUTE' and acl.grantee <> installed.proowner)
  then raise exception 'Unsubscribe prerequisite delivery guard changed'; end if;
  if not exists (select 1 from pg_trigger t
    where t.tgrelid = 'public.users'::regclass and t.tgname = 'users_active_delivery_state_guard'
      and not t.tgisinternal and t.tgenabled = 'O' and t.tgtype = 19
      and t.tgfoid = installed.oid and t.tgqual is null and t.tgnargs = 0 and t.tgconstraint = 0
      and t.tgnewtable is null and t.tgoldtable is null
      and array(select a.attname::text from pg_attribute a
        where a.attrelid = t.tgrelid and a.attnum = any(t.tgattr::smallint[]) order by a.attname)
        = array(select c from unnest(array['email','subscribed_at','cancelled_at','unsubscribed_at',
          'access_granted_at','delivery_enrolled','bounced_at','complained_at',
          'suppression_cleanup_pending_at','delivery_suppression_cleared_at']) c order by c)
  ) then raise exception 'Unsubscribe prerequisite delivery trigger changed'; end if;
  if to_regprocedure('public.request_alpha_unsubscribe(uuid)') is not null
  then raise exception 'Unsubscribe RPC already exists'; end if;
end;
$preflight$;

-- An unsubscribe must be recorded even while a provider request is in flight.
-- The user-row lock serializes this update with delivery claims. A claim that
-- already committed may still reach the provider, and its existing attempt and
-- lease remain intact for finalization or reconciliation.
create or replace function public.block_user_delivery_change_with_active_attempt()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if (
    new.email is distinct from old.email
    or new.subscribed_at is distinct from old.subscribed_at
    or new.cancelled_at is distinct from old.cancelled_at
    -- Setting or refreshing an opt-out is safe. Clearing it still requires the
    -- lease to settle, as do all other guarded changes in the same update.
    or (new.unsubscribed_at is distinct from old.unsubscribed_at
        and new.unsubscribed_at is null)
    or new.access_granted_at is distinct from old.access_granted_at
    or new.delivery_enrolled is distinct from old.delivery_enrolled
    or new.bounced_at is distinct from old.bounced_at
    or new.complained_at is distinct from old.complained_at
    or new.suppression_cleanup_pending_at is distinct from old.suppression_cleanup_pending_at
    or new.delivery_suppression_cleared_at is distinct from old.delivery_suppression_cleared_at
  ) and exists (
    select 1
      from public.resend_delivery_attempts a
     where a.user_id = old.id
       and a.resend_message_id is null
       and a.lease_expires_at > clock_timestamp()
  ) then
    raise exception 'delivery state change blocked by active provider lease';
  end if;
  return new;
end;
$$;

revoke all on function public.block_user_delivery_change_with_active_attempt()
  from public, anon, authenticated, service_role;

-- Timestamp only after taking the user row lock, so the recorded action time
-- cannot precede a consent change that completed while this request waited.
create function public.request_alpha_unsubscribe(p_user_id uuid)
returns table(email text)
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Match delivery and deletion operations before taking the user row lock.
  -- The existing deletion guard still rejects mutations for a deletion saga.
  if p_user_id is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 80425080));
  perform 1 from public.users u where u.id = p_user_id for update;
  if not found then return; end if;
  return query update public.users u
     set unsubscribed_at = clock_timestamp()
   where u.id = p_user_id
   returning u.email;
end;
$$;

revoke all on function public.request_alpha_unsubscribe(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.request_alpha_unsubscribe(uuid) to service_role;
commit;
