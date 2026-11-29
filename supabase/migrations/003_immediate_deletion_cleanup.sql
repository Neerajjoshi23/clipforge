-- MANUAL FOLLOW-UP after reviewed 001 and 002, dedicated ClipForge only.
-- Quiesce all old API signers/in-flight responses and workers before applying.
-- Pending receipts are preserved and made eligible for a first pass NOW.
-- No storage objects or project metadata are removed by this migration.
begin;

do $$
begin
    if exists (select 1 from public.clipforge_deletions where status = 'running')
        or exists (select 1 from public.clipforge_jobs where status = 'running') then
        raise exception 'migration_requires_quiesced_workers';
    end if;
end $$;

alter table public.clipforge_deletions add column phase text not null default 'queued';
alter table public.clipforge_deletions add constraint clipforge_deletion_phase_check
    check (phase in ('queued','initial_cleanup','waiting_for_expiry','final_cleanup','complete'));
update public.clipforge_deletions set
    phase = case when status = 'deleted' then 'complete' else 'queued' end,
    available_at = case when status = 'pending' and error is null
        then least(available_at, clock_timestamp()) else available_at end;
alter table public.clipforge_deletions add constraint clipforge_deletion_complete_check
    check ((phase = 'complete') = (status = 'deleted'));

create function public.clipforge_deletion_v2_schema() returns boolean
language sql security definer set search_path = public, pg_temp as $$
    select public.clipforge_deletion_schema()
        and exists (select 1 from pg_attribute
            where attrelid = 'public.clipforge_deletions'::regclass
                and attname = 'phase' and not attisdropped)
        and exists (select 1 from pg_constraint
            where conrelid = 'public.clipforge_deletions'::regclass
                and conname = 'clipforge_deletion_complete_check')
$$;

-- First-pass storage authority must never authorize metadata removal.
create or replace function public._clipforge_deletion_guard(p_owner uuid, p_project uuid) returns boolean
language sql security definer set search_path = public, pg_temp as $$
    select exists (
        select 1 from public.clipforge_deletions
        where owner_id = p_owner and project_id = p_project and status = 'running'
            and phase = 'final_cleanup' and purge_after <= clock_timestamp()
            and active_token::text = current_setting('clipforge.deletion_token', true)
            and lease_until > clock_timestamp()
    )
$$;

create or replace function public.clipforge_request_deletion(p_owner uuid, p_project uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
    v_project public.clipforge_projects;
    v_deletion public.clipforge_deletions;
    v_after timestamptz;
begin
    perform pg_advisory_xact_lock(77412001);
    select * into v_deletion from public.clipforge_deletions
        where owner_id = p_owner and project_id = p_project for update;
    if found then
        if v_deletion.status = 'failed' then
            update public.clipforge_deletions set status = 'pending', attempts = 0,
                available_at = case
                    when phase in ('queued','initial_cleanup') then clock_timestamp()
                    else greatest(clock_timestamp(), purge_after) end
                where id = v_deletion.id returning * into v_deletion;
        end if;
        return to_jsonb(v_deletion);
    end if;
    select * into v_project from public.clipforge_projects
        where id = p_project and owner_id = p_owner for update;
    if not found then raise exception 'not_found'; end if;
    if exists (select 1 from public.clipforge_jobs where project_id = p_project and status in ('queued','running')) then
        raise exception 'project_busy';
    end if;
    -- This is the FINAL verification deadline, not first-pass eligibility.
    -- Preserve the actual-grant deadline and legacy request-time quarantine.
    v_after := greatest(
        clock_timestamp() + interval '2 hours 5 minutes',
        coalesce(v_project.upload_access_until, clock_timestamp())
    );
    insert into public.clipforge_deletions(owner_id,project_id,purge_after,available_at)
        values(p_owner,p_project,v_after,clock_timestamp()) returning * into v_deletion;
    update public.clipforge_projects set deletion_requested_at = clock_timestamp(), status = 'deleting'
        where id = p_project;
    return to_jsonb(v_deletion);
end $$;

create or replace function public.clipforge_deletion_claim(p_seconds integer) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_deletion public.clipforge_deletions;
begin
    if p_seconds not between 30 and 600 then raise exception 'invalid_job'; end if;
    perform pg_advisory_xact_lock(77412001);
    update public.clipforge_deletions set
        status = case when attempts >= 3 then 'failed' else 'pending' end,
        error = case when attempts >= 3 then
            '{"code":"deletion_cleanup_failed","message":"Deletion worker attempts exhausted; retry deletion."}'::jsonb else error end,
        active_token = null, lease_until = null, available_at = clock_timestamp() + interval '5 seconds'
        where status = 'running' and lease_until <= clock_timestamp();
    -- Initial cleanup uses the next free slot; final/reconciliation work
    -- retains media priority. Never overlap an active media attempt.
    if exists (select 1 from public.clipforge_jobs where status = 'running') then return null;
    end if;
    if exists (select 1 from public.clipforge_deletions where status = 'running') then return null; end if;
    select * into v_deletion from public.clipforge_deletions
        where status in ('pending','deleted') and available_at <= clock_timestamp() and attempts < 3
            and ((phase in ('queued','initial_cleanup') and not project_removed) or purge_after <= clock_timestamp())
        order by case when phase in ('queued','initial_cleanup') and not project_removed
            and purge_after > clock_timestamp() then 0 else 1 end, available_at,id
        limit 1 for update skip locked;
    if not found then return null; end if;
    if not (v_deletion.phase in ('queued','initial_cleanup') and not v_deletion.project_removed
        and v_deletion.purge_after > clock_timestamp()) and exists (
            select 1 from public.clipforge_jobs where status='queued' and available_at <= clock_timestamp()
        ) then return null;
    end if;
    update public.clipforge_deletions set status = 'running', attempts = attempts + 1,
        phase = case when phase in ('queued','initial_cleanup') and purge_after > clock_timestamp()
            and not project_removed then 'initial_cleanup' else 'final_cleanup' end,
        active_token = gen_random_uuid(), lease_until = clock_timestamp() + make_interval(secs => p_seconds)
        where id = v_deletion.id returning * into v_deletion;
    return to_jsonb(v_deletion);
end $$;

create or replace function public.clipforge_deletion_finish(
    p_job uuid, p_token uuid, p_removed integer, p_error jsonb, p_transient boolean
) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare v_deletion public.clipforge_deletions;
begin
    perform pg_advisory_xact_lock(77412001);
    select * into v_deletion from public.clipforge_deletions where id = p_job
        and active_token = p_token and status = 'running' and lease_until > clock_timestamp() for update;
    if not found then return false; end if;
    if v_deletion.phase not in ('initial_cleanup','final_cleanup') then raise exception 'invalid_job'; end if;
    if p_error is not null then
        update public.clipforge_deletions set
            status = case when p_transient and attempts < 3 then 'pending' else 'failed' end,
            error = p_error, active_token = null, lease_until = null,
            available_at = clock_timestamp() + make_interval(secs => 5 * attempts * attempts)
            where id = p_job;
        return true;
    end if;
    if p_removed is null or p_removed < 0 then raise exception 'invalid_job'; end if;
    if v_deletion.phase = 'initial_cleanup' then
        -- Early emptiness is not evidence of post-expiry emptiness.
        update public.clipforge_deletions set status = 'pending', phase = 'waiting_for_expiry',
            clean_since = null, available_at = greatest(clock_timestamp(), purge_after),
            attempts = 0, error = null, active_token = null, lease_until = null where id = p_job;
        return true;
    end if;
    if v_deletion.purge_after > clock_timestamp() then raise exception 'invalid_job'; end if;
    if p_removed > 0 or v_deletion.clean_since is null then
        update public.clipforge_deletions set status = 'pending', clean_since = clock_timestamp(),
            available_at = clock_timestamp() + interval '5 minutes', attempts = 0, error = null,
            active_token = null, lease_until = null where id = p_job;
        return true;
    end if;
    if v_deletion.clean_since > clock_timestamp() - interval '5 minutes' then
        update public.clipforge_deletions set status = 'pending',
            available_at = clean_since + interval '5 minutes', attempts = 0,
            active_token = null, lease_until = null where id = p_job;
        return true;
    end if;
    if not v_deletion.project_removed then
        perform set_config('clipforge.deletion_token', p_token::text, true);
        update public.clipforge_projects set latest_version_id = null
            where id = v_deletion.project_id and owner_id = v_deletion.owner_id and deletion_requested_at is not null;
        if not found then raise exception 'deletion_cleanup_failed'; end if;
        delete from public.clipforge_jobs where project_id = v_deletion.project_id and owner_id = v_deletion.owner_id;
        delete from public.clipforge_versions where project_id = v_deletion.project_id and owner_id = v_deletion.owner_id;
        delete from public.clipforge_projects where id = v_deletion.project_id and owner_id = v_deletion.owner_id;
    end if;
    update public.clipforge_deletions set status = 'deleted', phase = 'complete', project_removed = true,
        completed_at = coalesce(completed_at, clock_timestamp()), error = null,
        attempts = 0, active_token = null, lease_until = null,
        available_at = clock_timestamp() + interval '1 hour' where id = p_job;
    return true;
end $$;

revoke all on function public.clipforge_deletion_v2_schema() from public, anon, authenticated;
grant execute on function public.clipforge_deletion_v2_schema() to service_role;
-- CREATE OR REPLACE retains the reviewed service-only grants on existing RPCs.
commit;
