-- 0020: Support team withdrawal status (excluded from qualification while preserving
-- group match records) and expose is_withdrawn in public views.

alter table teams add column if not exists is_withdrawn boolean not null default false;

create or replace function set_team_withdrawn(p_team uuid, p_withdrawn boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  t teams;
begin
  if not is_admin() then
    raise exception 'forbidden';
  end if;

  select * into t
  from teams
  where id = p_team
  for update;

  if t.id is null then
    raise exception 'team_not_found';
  end if;

  if t.status <> 'approved' then
    raise exception 'team_not_approved';
  end if;

  update teams
  set is_withdrawn = coalesce(p_withdrawn, false)
  where id = p_team;

  insert into audit_logs (admin_user_id, action, entity_type, entity_id, old_data, new_data)
  values (
    auth.uid(),
    case when coalesce(p_withdrawn, false) then 'withdraw_team' else 'reinstate_team' end,
    'teams',
    p_team::text,
    jsonb_build_object('is_withdrawn', t.is_withdrawn),
    jsonb_build_object('is_withdrawn', coalesce(p_withdrawn, false))
  );
end;
$$;

revoke all on function set_team_withdrawn(uuid, boolean) from public, anon;
grant execute on function set_team_withdrawn(uuid, boolean) to authenticated;

-- Exclude withdrawn teams when drawing new groups.
create or replace function publish_groups(p_tournament uuid, p_seed bigint, p_groups jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  g jsonb;
  gid uuid;
  gen uuid;
  i int := 0;
  a uuid;
  b uuid;
  ids uuid[];
begin
  if not is_admin() then raise exception 'forbidden'; end if;
  if exists (select 1 from matches where tournament_id = p_tournament and stage = 'group' and status = 'completed') then
    raise exception 'groups_locked_results_exist';
  end if;
  for g in select * from jsonb_array_elements(p_groups) loop
    if jsonb_array_length(g) not in (3, 4) then raise exception 'invalid_group_size'; end if;
  end loop;

  delete from match_events where match_id in (select id from matches where tournament_id = p_tournament and stage = 'group');
  delete from matches where tournament_id = p_tournament and stage = 'group';
  delete from group_teams where tournament_id = p_tournament;
  delete from groups where tournament_id = p_tournament;

  insert into group_generations (tournament_id, seed, layout, created_by)
  values (p_tournament, p_seed, p_groups, auth.uid())
  returning id into gen;

  for g in select * from jsonb_array_elements(p_groups) loop
    i := i + 1;
    insert into groups (tournament_id, group_name, sort_order, generation_id)
    values (p_tournament, 'المجموعة ' || i, i, gen)
    returning id into gid;

    select array_agg(x::uuid) into ids from jsonb_array_elements_text(g) x;
    foreach a in array ids loop
      if not exists (
        select 1 from teams
        where id = a and tournament_id = p_tournament and status = 'approved' and not is_withdrawn
      ) then
        raise exception 'team_not_approved';
      end if;
      insert into group_teams values (gid, p_tournament, a);
    end loop;

    foreach a in array ids loop
      foreach b in array ids loop
        if a < b then
          insert into matches (tournament_id, stage, group_id, home_team_id, away_team_id)
          values (p_tournament, 'group', gid, a, b);
        end if;
      end loop;
    end loop;
  end loop;
end;
$$;

-- Append is_withdrawn at the end of public views so existing columns stay compatible.
create or replace view public_teams with (security_invoker = false) as
  select t.id, t.team_number, s.id saint_id, s.name_ar saint_name_ar, s.portrait_path,
         (select count(*) from players p where p.team_id = t.id) players_count,
         t.is_withdrawn
  from teams t join saints s on s.id = t.saint_id where t.status = 'approved';

create or replace view public_group_standings as
with res as (
  select group_id, home_team_id team_id, home_score gf, away_score ga
  from matches where stage = 'group' and status = 'completed'
  union all
  select group_id, away_team_id, away_score, home_score
  from matches where stage = 'group' and status = 'completed'
),
agg as (
  select gt.group_id, gt.team_id,
    count(r.team_id) played,
    count(*) filter (where r.gf > r.ga) won,
    count(*) filter (where r.gf = r.ga) drawn,
    count(*) filter (where r.gf < r.ga) lost,
    coalesce(sum(r.gf), 0) gf,
    coalesce(sum(r.ga), 0) ga
  from group_teams gt
  left join res r on r.group_id = gt.group_id and r.team_id = gt.team_id
  group by gt.group_id, gt.team_id
)
select g.group_name, a.group_id, a.team_id, s.name_ar saint_name_ar, s.portrait_path,
  a.played::int, a.won::int, a.drawn::int, a.lost::int, a.gf::int, a.ga::int, (a.gf - a.ga)::int gd,
  (a.won * 3 + a.drawn)::int pts,
  rank() over (partition by a.group_id order by a.won * 3 + a.drawn desc, a.gf - a.ga desc, a.gf desc)::int position,
  t.is_withdrawn
from agg a
join groups g on g.id = a.group_id
join teams t on t.id = a.team_id
join saints s on s.id = t.saint_id;

grant select on public_teams, public_group_standings to anon, authenticated;
