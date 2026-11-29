-- MANUAL FOLLOW-UP: apply once AFTER 001_clipforge.sql in dedicated ClipForge only.
-- No objects/projects are deleted by this migration. Do not rerun 001.
-- Signed upload tokens cannot be revoked: deletion defers purge for 2h + 5min,
-- checks storage twice, and retains an owner-only tombstone for reconciliation.
begin;

alter table public.clipforge_projects
    add column deletion_requested_at timestamptz,
    add column upload_access_until timestamptz;
alter table public.clipforge_projects drop constraint clipforge_projects_status_check;
alter table public.clipforge_projects add constraint clipforge_projects_status_check
    check (status in ('uploading','processing','ready','failed','deleting'));

create table public.clipforge_deletions (
    id uuid primary key default gen_random_uuid(),
    owner_id uuid not null references auth.users(id) on delete cascade,
    project_id uuid not null unique,
    status text not null default 'pending' check (status in ('pending','running','failed','deleted')),
    purge_after timestamptz not null,
    available_at timestamptz not null,
    clean_since timestamptz,
    project_removed boolean not null default false,
    error jsonb,
    attempts integer not null default 0 check (attempts between 0 and 3),
    active_token uuid,
    lease_until timestamptz,
    created_at timestamptz not null default clock_timestamp(),
    completed_at timestamptz,
    check (status <> 'deleted' or (project_removed and error is null)),
    check (status <> 'failed' or error is not null),
    check (error is null or coalesce((
        jsonb_typeof(error) = 'object' and error->>'code' = 'deletion_cleanup_failed'
        and jsonb_typeof(error->'message') = 'string' and length(error->>'message') between 1 and 500
    ), false)),
    check (
        (status = 'running' and active_token is not null and lease_until is not null)
        or (status <> 'running' and active_token is null and lease_until is null)
    )
);
create index clipforge_deletions_queue on public.clipforge_deletions(status, available_at);
create unique index clipforge_one_active_deletion on public.clipforge_deletions(status) where status = 'running';
alter table public.clipforge_deletions enable row level security;
revoke all on public.clipforge_deletions from public, anon, authenticated;
grant all on public.clipforge_deletions to service_role;

create function public.clipforge_deletion_identity() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
    if new.id is distinct from old.id or new.owner_id is distinct from old.owner_id
        or new.project_id is distinct from old.project_id then raise exception 'invalid_job';
    end if;
    return new;
end $$;
create trigger clipforge_deletion_identity before update on public.clipforge_deletions
    for each row execute function public.clipforge_deletion_identity();

create function public.clipforge_deletion_schema() returns boolean
language sql security definer set search_path = public, pg_temp as $$
    select exists (select 1 from pg_attribute
        where attrelid = 'public.clipforge_projects'::regclass
            and attname = 'deletion_requested_at' and not attisdropped)
        and to_regprocedure('public.clipforge_finalize_upload(uuid,uuid,timestamp with time zone)') is not null
        and to_regprocedure('public.clipforge_get_deletion(uuid,uuid)') is not null
$$;

create function public._clipforge_deletion_guard(p_owner uuid, p_project uuid) returns boolean
language sql security definer set search_path = public, pg_temp as $$
    select exists (
        select 1 from public.clipforge_deletions
        where owner_id = p_owner and project_id = p_project and status = 'running'
            and active_token::text = current_setting('clipforge.deletion_token', true)
            and lease_until > clock_timestamp()
    )
$$;

create or replace function public.clipforge_immutable() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
    if tg_table_name = 'clipforge_versions' then
        if tg_op = 'DELETE' and public._clipforge_deletion_guard(old.owner_id, old.project_id) then
            return old;
        end if;
        raise exception 'immutable_version';
    end if;
    if tg_op = 'DELETE' then
        if old.deletion_requested_at is not null and public._clipforge_deletion_guard(old.owner_id, old.id) then
            return old;
        end if;
        raise exception 'immutable_source';
    end if;
    if old.deletion_requested_at is not null and not public._clipforge_deletion_guard(old.owner_id, old.id) then
        raise exception 'project_deleting';
    end if;
    if new.id is distinct from old.id or new.owner_id is distinct from old.owner_id
        or new.source_key is distinct from old.source_key
        or new.source_filename is distinct from old.source_filename
        or (old.status = 'ready' and (
            new.duration_ms is distinct from old.duration_ms
            or new.transcript is distinct from old.transcript
            or (new.status is distinct from old.status and not (
                new.status = 'deleting' and old.deletion_requested_at is null
                and new.deletion_requested_at is not null and exists (
                    select 1 from public.clipforge_deletions d
                    where d.owner_id = old.owner_id and d.project_id = old.id and d.status = 'pending'
                )
            ))
        )) then raise exception 'immutable_source';
    end if;
    return new;
end $$;
drop trigger clipforge_immutable_source on public.clipforge_projects;
create trigger clipforge_immutable_source before update or delete on public.clipforge_projects
    for each row execute function public.clipforge_immutable();

drop policy clipforge_projects_read on public.clipforge_projects;
create policy clipforge_projects_read on public.clipforge_projects for select to authenticated
    using (owner_id = (select auth.uid()));
drop policy clipforge_versions_read on public.clipforge_versions;
create policy clipforge_versions_read on public.clipforge_versions for select to authenticated
    using (owner_id = (select auth.uid()) and exists (
        select 1 from public.clipforge_projects p where p.id = project_id
            and p.owner_id = (select auth.uid()) and p.deletion_requested_at is null
    ));
drop policy clipforge_jobs_read on public.clipforge_jobs;
create policy clipforge_jobs_read on public.clipforge_jobs for select to authenticated
    using (owner_id = (select auth.uid()) and exists (
        select 1 from public.clipforge_projects p where p.id = project_id
            and p.owner_id = (select auth.uid()) and p.deletion_requested_at is null
    ));

create function public.clipforge_reserve_upload(p_owner uuid, p_project uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_project public.clipforge_projects;
begin
    select * into v_project from public.clipforge_projects
        where id = p_project and owner_id = p_owner for update;
    if not found then raise exception 'not_found'; end if;
    if v_project.deletion_requested_at is not null then raise exception 'project_deleting'; end if;
    if v_project.status <> 'uploading' then raise exception 'not_ready'; end if;
    update public.clipforge_projects
        set upload_access_until = greatest(
            coalesce(upload_access_until, clock_timestamp()), clock_timestamp() + interval '2 hours 5 minutes'
        ) where id = p_project returning * into v_project;
    return to_jsonb(v_project);
end $$;

-- Linearization point for returning upload capability: owner/state/fence and
-- actual provider expiry are checked under the same project lock as deletion.
create function public.clipforge_finalize_upload(p_owner uuid, p_project uuid, p_expires_at timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_project public.clipforge_projects;
begin
    select * into v_project from public.clipforge_projects
        where id=p_project and owner_id=p_owner for update;
    if not found then raise exception 'not_found'; end if;
    if v_project.deletion_requested_at is not null or v_project.status='deleting' then
        raise exception 'project_deleting';
    end if;
    if v_project.status <> 'uploading' then raise exception 'not_ready'; end if;
    if p_expires_at is null or p_expires_at <= clock_timestamp()
        or p_expires_at > clock_timestamp() + interval '2 hours 5 minutes' then raise exception 'invalid_job';
    end if;
    update public.clipforge_projects set upload_access_until=greatest(
        coalesce(upload_access_until,clock_timestamp()), p_expires_at + interval '5 minutes'
    ) where id=p_project returning * into v_project;
    return to_jsonb(v_project);
end $$;

-- Wrapper names preserve all existing DTOs/RPC signatures. Private v1 bodies
-- remain immutable application logic; their direct API execution is revoked.
alter function public.clipforge_save_version(uuid,uuid,text,uuid,uuid,jsonb) rename to _clipforge_v1_save_version;
create function public.clipforge_save_version(
    p_owner uuid, p_project uuid, p_key text, p_base uuid, p_expected uuid, p_removals jsonb
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_project public.clipforge_projects;
begin
    select * into v_project from public.clipforge_projects
        where id = p_project and owner_id = p_owner for update;
    if not found then raise exception 'not_found'; end if;
    if v_project.deletion_requested_at is not null then raise exception 'project_deleting'; end if;
    return public._clipforge_v1_save_version(p_owner,p_project,p_key,p_base,p_expected,p_removals);
end $$;

alter function public.clipforge_enqueue(uuid,uuid,text,text,jsonb) rename to _clipforge_v1_enqueue;
create function public.clipforge_enqueue(
    p_owner uuid, p_project uuid, p_type text, p_key text, p_payload jsonb
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_project public.clipforge_projects;
begin
    perform pg_advisory_xact_lock(77412001);
    select * into v_project from public.clipforge_projects
        where id = p_project and owner_id = p_owner for update;
    if not found then raise exception 'not_found'; end if;
    if v_project.deletion_requested_at is not null then raise exception 'project_deleting'; end if;
    return public._clipforge_v1_enqueue(p_owner,p_project,p_type,p_key,p_payload);
end $$;

alter function public.clipforge_finish(uuid,uuid,jsonb,jsonb,boolean,text,integer,jsonb) rename to _clipforge_v1_finish;
create function public.clipforge_finish(
    p_job uuid, p_token uuid, p_result jsonb, p_error jsonb,
    p_transient boolean, p_output_key text, p_duration integer, p_transcript jsonb
) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job public.clipforge_jobs;
begin
    perform pg_advisory_xact_lock(77412001);
    select * into v_job from public.clipforge_jobs where id = p_job and active_token = p_token;
    if not found then return false; end if;
    perform 1 from public.clipforge_projects where id = v_job.project_id
        and owner_id = v_job.owner_id and deletion_requested_at is null for update;
    if not found then return false; end if;
    return public._clipforge_v1_finish(p_job,p_token,p_result,p_error,p_transient,p_output_key,p_duration,p_transcript);
end $$;

alter function public.clipforge_claim(integer) rename to _clipforge_v1_claim;
create function public.clipforge_claim(p_seconds integer) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
    perform pg_advisory_xact_lock(77412001);
    if exists (select 1 from public.clipforge_deletions where status = 'running') then return null; end if;
    return public._clipforge_v1_claim(p_seconds);
end $$;

create function public.clipforge_request_deletion(p_owner uuid, p_project uuid) returns jsonb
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
                available_at = greatest(clock_timestamp(), purge_after)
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
    -- Always quarantine from the deletion request, including grants made by v1
    -- before deployment. No assumed revocation or grant-history backfill.
    v_after := greatest(
        clock_timestamp() + interval '2 hours 5 minutes',
        coalesce(v_project.upload_access_until, clock_timestamp())
    );
    insert into public.clipforge_deletions(owner_id,project_id,purge_after,available_at)
        values(p_owner,p_project,v_after,v_after) returning * into v_deletion;
    update public.clipforge_projects set deletion_requested_at = clock_timestamp(), status = 'deleting' where id = p_project;
    return to_jsonb(v_deletion);
end $$;

create function public.clipforge_get_deletion(p_owner uuid, p_project uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_deletion public.clipforge_deletions;
begin
    select * into v_deletion from public.clipforge_deletions where owner_id=p_owner and project_id=p_project;
    if not found then raise exception 'not_found'; end if;
    return to_jsonb(v_deletion);
end $$;

create function public.clipforge_deletion_claim(p_seconds integer) returns jsonb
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
    -- Media work has priority; retained tombstone reconciliation cannot starve it.
    if exists (select 1 from public.clipforge_jobs where status = 'running'
        or (status = 'queued' and available_at <= clock_timestamp())) then return null;
    end if;
    if exists (select 1 from public.clipforge_deletions where status = 'running') then return null; end if;
    select * into v_deletion from public.clipforge_deletions
        where status in ('pending','deleted') and purge_after <= clock_timestamp()
            and available_at <= clock_timestamp() and attempts < 3
        order by available_at,id limit 1 for update skip locked;
    if not found then return null; end if;
    update public.clipforge_deletions set status = 'running', attempts = attempts + 1,
        active_token = gen_random_uuid(), lease_until = clock_timestamp() + make_interval(secs => p_seconds)
        where id = v_deletion.id returning * into v_deletion;
    return to_jsonb(v_deletion);
end $$;

create function public.clipforge_deletion_renew(p_job uuid, p_token uuid, p_seconds integer)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
begin
    if p_seconds not between 30 and 600 then raise exception 'invalid_job'; end if;
    update public.clipforge_deletions set lease_until = clock_timestamp() + make_interval(secs => p_seconds)
        where id = p_job and active_token = p_token and status = 'running' and lease_until > clock_timestamp();
    return found;
end $$;

create function public.clipforge_deletion_scope(p_job uuid, p_token uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_deletion public.clipforge_deletions;
begin
    select * into v_deletion from public.clipforge_deletions where id = p_job
        and active_token = p_token and status = 'running' and lease_until > clock_timestamp();
    if not found then return null; end if;
    if not v_deletion.project_removed and not exists (
        select 1 from public.clipforge_projects where id = v_deletion.project_id
            and owner_id = v_deletion.owner_id and deletion_requested_at is not null
    ) then raise exception 'deletion_cleanup_failed'; end if;
    return to_jsonb(v_deletion);
end $$;

create function public.clipforge_deletion_finish(
    p_job uuid, p_token uuid, p_removed integer, p_error jsonb, p_transient boolean
) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare v_deletion public.clipforge_deletions;
begin
    perform pg_advisory_xact_lock(77412001);
    select * into v_deletion from public.clipforge_deletions where id = p_job
        and active_token = p_token and status = 'running' and lease_until > clock_timestamp() for update;
    if not found then return false; end if;
    if p_error is not null then
        update public.clipforge_deletions set
            status = case when p_transient and attempts < 3 then 'pending' else 'failed' end,
            error = p_error, active_token = null, lease_until = null,
            available_at = clock_timestamp() + make_interval(secs => 5 * attempts * attempts)
            where id = p_job;
        return true;
    end if;
    if p_removed is null or p_removed < 0 then raise exception 'invalid_job'; end if;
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
    update public.clipforge_deletions set status = 'deleted', project_removed = true,
        completed_at = coalesce(completed_at, clock_timestamp()), error = null,
        attempts = 0, active_token = null, lease_until = null,
        available_at = clock_timestamp() + interval '1 hour' where id = p_job;
    return true;
end $$;

revoke all on function public._clipforge_deletion_guard(uuid,uuid) from public, anon, authenticated, service_role;
revoke all on function public.clipforge_deletion_identity() from public, anon, authenticated;
revoke all on function public._clipforge_v1_save_version(uuid,uuid,text,uuid,uuid,jsonb) from public, anon, authenticated, service_role;
revoke all on function public._clipforge_v1_enqueue(uuid,uuid,text,text,jsonb) from public, anon, authenticated, service_role;
revoke all on function public._clipforge_v1_finish(uuid,uuid,jsonb,jsonb,boolean,text,integer,jsonb) from public, anon, authenticated, service_role;
revoke all on function public._clipforge_v1_claim(integer) from public, anon, authenticated, service_role;
revoke all on function public.clipforge_deletion_schema() from public, anon, authenticated;
revoke all on function public.clipforge_reserve_upload(uuid,uuid) from public, anon, authenticated;
revoke all on function public.clipforge_finalize_upload(uuid,uuid,timestamptz) from public, anon, authenticated;
revoke all on function public.clipforge_save_version(uuid,uuid,text,uuid,uuid,jsonb) from public, anon, authenticated;
revoke all on function public.clipforge_enqueue(uuid,uuid,text,text,jsonb) from public, anon, authenticated;
revoke all on function public.clipforge_finish(uuid,uuid,jsonb,jsonb,boolean,text,integer,jsonb) from public, anon, authenticated;
revoke all on function public.clipforge_claim(integer) from public, anon, authenticated;
revoke all on function public.clipforge_request_deletion(uuid,uuid) from public, anon, authenticated;
revoke all on function public.clipforge_get_deletion(uuid,uuid) from public, anon, authenticated;
revoke all on function public.clipforge_deletion_claim(integer) from public, anon, authenticated;
revoke all on function public.clipforge_deletion_renew(uuid,uuid,integer) from public, anon, authenticated;
revoke all on function public.clipforge_deletion_scope(uuid,uuid) from public, anon, authenticated;
revoke all on function public.clipforge_deletion_finish(uuid,uuid,integer,jsonb,boolean) from public, anon, authenticated;
grant execute on function public.clipforge_deletion_schema() to service_role;
grant execute on function public.clipforge_reserve_upload(uuid,uuid) to service_role;
grant execute on function public.clipforge_finalize_upload(uuid,uuid,timestamptz) to service_role;
grant execute on function public.clipforge_save_version(uuid,uuid,text,uuid,uuid,jsonb) to service_role;
grant execute on function public.clipforge_enqueue(uuid,uuid,text,text,jsonb) to service_role;
grant execute on function public.clipforge_finish(uuid,uuid,jsonb,jsonb,boolean,text,integer,jsonb) to service_role;
grant execute on function public.clipforge_claim(integer) to service_role;
grant execute on function public.clipforge_request_deletion(uuid,uuid) to service_role;
grant execute on function public.clipforge_get_deletion(uuid,uuid) to service_role;
grant execute on function public.clipforge_deletion_claim(integer) to service_role;
grant execute on function public.clipforge_deletion_renew(uuid,uuid,integer) to service_role;
grant execute on function public.clipforge_deletion_scope(uuid,uuid) to service_role;
grant execute on function public.clipforge_deletion_finish(uuid,uuid,integer,jsonb,boolean) to service_role;
commit;
