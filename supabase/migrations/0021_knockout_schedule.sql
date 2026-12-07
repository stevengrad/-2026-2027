-- 0021: Atomic knockout match scheduling RPC (mirrors apply_group_schedule from 0016).
-- Only non-BYE knockout matches in scheduled/postponed status can be scheduled.

create or replace function apply_knockout_schedule(p_items jsonb)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  n int;
begin
  if not is_admin() then
    raise exception 'forbidden';
  end if;

  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'invalid_schedule';
  end if;

  update matches m
  set scheduled_at = (x->>'at')::timestamptz
  from jsonb_array_elements(p_items) x
  where m.id = (x->>'id')::uuid
    and m.stage <> 'group'
    and m.status in ('scheduled', 'postponed')
    and not (
      m.winner_team_id is not null
      and (m.home_team_id is null or m.away_team_id is null)
    );

  get diagnostics n = row_count;

  insert into audit_logs (admin_user_id, action, entity_type, entity_id, new_data)
  values (
    auth.uid(),
    'apply_knockout_schedule',
    'matches',
    'knockout',
    jsonb_build_object('matches_scheduled', n)
  );

  return n;
end;
$$;

revoke all on function apply_knockout_schedule(jsonb) from public, anon;
grant execute on function apply_knockout_schedule(jsonb) to authenticated;
