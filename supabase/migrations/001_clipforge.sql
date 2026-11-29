-- MANUAL SETUP ONLY. Review and run in the dedicated ClipForge SQL dashboard.
-- No provider calls, external resources, extensions, or billing changes.
begin;

create table public.clipforge_projects (
    id uuid primary key default gen_random_uuid(),
    owner_id uuid not null references auth.users(id),
    name text not null check (length(name) between 1 and 120),
    source_filename text not null check (length(source_filename) between 1 and 200),
    source_key text not null unique,
    status text not null default 'uploading'
        check (status in ('uploading', 'processing', 'ready', 'failed')),
    duration_ms integer check (duration_ms between 1 and 300000),
    latest_version_id uuid,
    transcript jsonb,
    created_at timestamptz not null default clock_timestamp(),
    check (status <> 'ready' or (duration_ms is not null and transcript is not null))
);

create table public.clipforge_versions (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references public.clipforge_projects(id),
    owner_id uuid not null references auth.users(id),
    base_version_id uuid references public.clipforge_versions(id),
    removals jsonb not null check (jsonb_typeof(removals) = 'array'),
    idempotency_key text not null check (length(idempotency_key) between 1 and 128),
    request_payload jsonb not null,
    created_at timestamptz not null default clock_timestamp(),
    unique(project_id, idempotency_key)
);
alter table public.clipforge_projects add constraint clipforge_latest_version_fk
    foreign key (latest_version_id) references public.clipforge_versions(id);

create table public.clipforge_jobs (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references public.clipforge_projects(id),
    owner_id uuid not null references auth.users(id),
    type text not null check (type in ('transcribe', 'suggest', 'export')),
    status text not null default 'queued'
        check (status in ('queued', 'running', 'succeeded', 'failed')),
    stage text not null default 'queued',
    error jsonb,
    result jsonb,
    output_key text,
    idempotency_key text not null check (length(idempotency_key) between 1 and 128),
    request_payload jsonb not null,
    snapshot jsonb not null,
    attempts integer not null default 0 check (attempts between 0 and 3),
    active_token uuid,
    lease_until timestamptz,
    available_at timestamptz not null default clock_timestamp(),
    created_at timestamptz not null default clock_timestamp(),
    unique(project_id, type, idempotency_key),
    check (
        (status = 'running' and active_token is not null and lease_until is not null)
        or (status <> 'running' and active_token is null and lease_until is null)
    )
);

create index clipforge_projects_owner on public.clipforge_projects(owner_id, created_at desc);
create index clipforge_versions_project on public.clipforge_versions(project_id, created_at desc);
create index clipforge_jobs_queue on public.clipforge_jobs(status, available_at, created_at);
create index clipforge_jobs_owner on public.clipforge_jobs(owner_id, status);
create unique index clipforge_one_active_job on public.clipforge_jobs(status) where status = 'running';

alter table public.clipforge_projects enable row level security;
alter table public.clipforge_versions enable row level security;
alter table public.clipforge_jobs enable row level security;
create policy clipforge_projects_read on public.clipforge_projects
    for select to authenticated using (owner_id = (select auth.uid()));
create policy clipforge_versions_read on public.clipforge_versions
    for select to authenticated using (owner_id = (select auth.uid()));
create policy clipforge_jobs_read on public.clipforge_jobs
    for select to authenticated using (owner_id = (select auth.uid()));
revoke all on public.clipforge_projects, public.clipforge_versions, public.clipforge_jobs
    from anon, authenticated;
grant select on public.clipforge_projects to authenticated;
grant select (id, project_id, base_version_id, removals, created_at, owner_id)
    on public.clipforge_versions to authenticated;
grant select (id, project_id, owner_id, type, status, stage, error, result)
    on public.clipforge_jobs to authenticated;
grant all on public.clipforge_projects, public.clipforge_versions, public.clipforge_jobs
    to service_role;

create function public.clipforge_immutable() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
    if tg_table_name = 'clipforge_versions' then
        raise exception 'immutable_version';
    end if;
    if new.id is distinct from old.id or new.owner_id is distinct from old.owner_id
        or new.source_key is distinct from old.source_key
        or new.source_filename is distinct from old.source_filename
        or (old.status = 'ready' and (
            new.duration_ms is distinct from old.duration_ms
            or new.transcript is distinct from old.transcript
            or new.status is distinct from old.status
        )) then
        raise exception 'immutable_source';
    end if;
    return new;
end $$;
create trigger clipforge_immutable_version before update or delete on public.clipforge_versions
    for each row execute function public.clipforge_immutable();
create trigger clipforge_immutable_source before update on public.clipforge_projects
    for each row execute function public.clipforge_immutable();

create function public.clipforge_health() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
    if not exists (
        select 1 from storage.buckets where id = 'clipforge-media' and not public
            and file_size_limit = 41943040
            and allowed_mime_types = array['video/mp4']::text[]
    ) then
        raise exception using errcode = '42P01', message = 'storage_setup_required';
    end if;
    return '{"ready":true}'::jsonb;
end $$;

create function public.clipforge_create_project(p_owner uuid, p_name text, p_filename text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    v_id uuid := gen_random_uuid();
    v_project public.clipforge_projects;
begin
    perform pg_advisory_xact_lock(77412001);
    if (select count(*) from public.clipforge_projects where owner_id = p_owner) >= 100 then
        raise exception 'project_limit';
    end if;
    if p_filename !~* '^[^/\\[:cntrl:]]+\.mp4$' then
        raise exception 'invalid_job';
    end if;
    insert into public.clipforge_projects(id, owner_id, name, source_filename, source_key)
    values (v_id, p_owner, p_name, p_filename, p_owner::text || '/' || v_id::text || '/source.mp4')
    returning * into v_project;
    return to_jsonb(v_project);
end $$;

create function public.clipforge_save_version(
    p_owner uuid, p_project uuid, p_key text, p_base uuid, p_expected uuid, p_removals jsonb
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    v_project public.clipforge_projects;
    v_version public.clipforge_versions;
    v_payload jsonb := jsonb_build_object('base', p_base, 'expected', p_expected, 'removals', p_removals);
    v_range jsonb;
    v_start bigint;
    v_end bigint;
    v_last bigint := -1;
    v_removed bigint := 0;
begin
    select * into v_project from public.clipforge_projects
        where id = p_project and owner_id = p_owner for update;
    if not found then raise exception 'not_found'; end if;
    select * into v_version from public.clipforge_versions
        where project_id = p_project and owner_id = p_owner and idempotency_key = p_key;
    if found then
        if v_version.request_payload <> v_payload then raise exception 'idempotency_conflict'; end if;
        return to_jsonb(v_version);
    end if;
    if v_project.status <> 'ready' then raise exception 'not_ready'; end if;
    if v_project.latest_version_id is distinct from p_expected then raise exception 'save_conflict'; end if;
    if p_base is not null and not exists (
        select 1 from public.clipforge_versions where id = p_base and project_id = p_project and owner_id = p_owner
    ) then raise exception 'not_found'; end if;
    if jsonb_typeof(p_removals) is distinct from 'array' or jsonb_array_length(p_removals) > 1000 then
        raise exception 'invalid_range';
    end if;
    for v_range in select value from jsonb_array_elements(p_removals) loop
        if jsonb_typeof(v_range) is distinct from 'object' or
            not (v_range ? 'start_ms' and v_range ? 'end_ms') or
            jsonb_typeof(v_range->'start_ms') is distinct from 'number' or
            jsonb_typeof(v_range->'end_ms') is distinct from 'number' or
            v_range - 'start_ms' - 'end_ms' <> '{}'::jsonb or
            (v_range->>'start_ms') !~ '^[0-9]+$' or
            (v_range->>'end_ms') !~ '^[0-9]+$' then raise exception 'invalid_range'; end if;
        v_start := (v_range->>'start_ms')::bigint;
        v_end := (v_range->>'end_ms')::bigint;
        if v_start <= v_last or v_end <= v_start or v_end > v_project.duration_ms then
            raise exception 'invalid_range';
        end if;
        v_last := v_end;
        v_removed := v_removed + v_end - v_start;
    end loop;
    if v_removed >= v_project.duration_ms then raise exception 'empty_output'; end if;
    insert into public.clipforge_versions(project_id, owner_id, base_version_id, removals, idempotency_key, request_payload)
    values(p_project, p_owner, p_base, p_removals, p_key, v_payload) returning * into v_version;
    update public.clipforge_projects set latest_version_id = v_version.id where id = p_project;
    return to_jsonb(v_version);
end $$;

create function public.clipforge_enqueue(
    p_owner uuid, p_project uuid, p_type text, p_key text, p_payload jsonb
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    v_project public.clipforge_projects;
    v_job public.clipforge_jobs;
    v_version public.clipforge_versions;
    v_snapshot jsonb;
begin
    perform pg_advisory_xact_lock(77412001);
    select * into v_project from public.clipforge_projects
        where id = p_project and owner_id = p_owner for update;
    if not found then raise exception 'not_found'; end if;
    select * into v_job from public.clipforge_jobs
        where project_id = p_project and owner_id = p_owner and type = p_type and idempotency_key = p_key;
    if found then
        if v_job.request_payload <> p_payload then raise exception 'idempotency_conflict'; end if;
        return to_jsonb(v_job);
    end if;
    if p_type not in ('transcribe', 'suggest', 'export') then raise exception 'invalid_job'; end if;
    if p_type = 'transcribe' then
        if p_payload <> '{}'::jsonb then raise exception 'invalid_job'; end if;
        if v_project.status not in ('uploading', 'failed') then raise exception 'not_ready'; end if;
    elsif v_project.status <> 'ready' then raise exception 'not_ready';
    end if;
    if (select count(*) from public.clipforge_jobs where status in ('queued', 'running')) >= 100
        or (select count(*) from public.clipforge_jobs where owner_id = p_owner and status in ('queued', 'running')) >= 4 then
        raise exception 'queue_full';
    end if;
    v_snapshot := jsonb_build_object(
        'source_key', v_project.source_key, 'duration_ms', v_project.duration_ms,
        'transcript', v_project.transcript
    );
    if p_type = 'export' then
        if jsonb_typeof(p_payload) is distinct from 'object' or p_payload - 'version_id' <> '{}'::jsonb then
            raise exception 'invalid_job';
        end if;
        select * into v_version from public.clipforge_versions
            where id::text = p_payload->>'version_id' and project_id = p_project and owner_id = p_owner;
        if not found then raise exception 'not_found'; end if;
        v_snapshot := v_snapshot || jsonb_build_object('version_id', v_version.id, 'removals', v_version.removals);
    elsif p_payload <> '{}'::jsonb then raise exception 'invalid_job';
    end if;
    insert into public.clipforge_jobs(project_id, owner_id, type, idempotency_key, request_payload, snapshot)
        values(p_project, p_owner, p_type, p_key, p_payload, v_snapshot) returning * into v_job;
    if p_type = 'transcribe' then
        update public.clipforge_projects set status = 'processing' where id = p_project;
    end if;
    return to_jsonb(v_job);
end $$;

create function public.clipforge_claim(p_seconds integer) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job public.clipforge_jobs;
begin
    if p_seconds not between 30 and 600 then raise exception 'invalid_job'; end if;
    perform pg_advisory_xact_lock(77412001);
    update public.clipforge_jobs set
        status = case when attempts >= 3 then 'failed' else 'queued' end,
        stage = case when attempts >= 3 then 'failed' else 'retrying' end,
        error = case when attempts >= 3 then
            '{"code":"attempts_exhausted","message":"The worker could not finish after three attempts."}'::jsonb else null end,
        active_token = null, lease_until = null,
        available_at = clock_timestamp() + interval '5 seconds'
        where status = 'running' and lease_until <= clock_timestamp();
    update public.clipforge_projects p set status = 'failed'
        where p.status = 'processing' and exists (
            select 1 from public.clipforge_jobs j where j.project_id = p.id
                and j.type = 'transcribe' and j.status = 'failed'
        ) and not exists (
            select 1 from public.clipforge_jobs j where j.project_id = p.id
                and j.type = 'transcribe' and j.status in ('queued','running')
        );
    if exists (select 1 from public.clipforge_jobs where status = 'running') then return null; end if;
    select * into v_job from public.clipforge_jobs
        where status = 'queued' and available_at <= clock_timestamp() and attempts < 3
        order by available_at, created_at, id limit 1 for update skip locked;
    if not found then return null; end if;
    update public.clipforge_jobs set status = 'running', stage = 'starting',
        attempts = attempts + 1, active_token = gen_random_uuid(),
        lease_until = clock_timestamp() + make_interval(secs => p_seconds)
        where id = v_job.id returning * into v_job;
    return to_jsonb(v_job);
end $$;

create function public.clipforge_renew(p_job uuid, p_token uuid, p_seconds integer)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
begin
    if p_seconds not between 30 and 600 then raise exception 'invalid_job'; end if;
    update public.clipforge_jobs set lease_until = clock_timestamp() + make_interval(secs => p_seconds)
        where id = p_job and active_token = p_token and status = 'running'
            and lease_until > clock_timestamp();
    return found;
end $$;

create function public.clipforge_stage(p_job uuid, p_token uuid, p_stage text)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
begin
    update public.clipforge_jobs set stage = left(p_stage, 80)
        where id = p_job and active_token = p_token and status = 'running'
            and lease_until > clock_timestamp();
    return found;
end $$;

create function public.clipforge_finish(
    p_job uuid, p_token uuid, p_result jsonb, p_error jsonb,
    p_transient boolean, p_output_key text, p_duration integer, p_transcript jsonb
) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare v_job public.clipforge_jobs;
begin
    perform pg_advisory_xact_lock(77412001);
    select * into v_job from public.clipforge_jobs
        where id = p_job and active_token = p_token and status = 'running'
            and lease_until > clock_timestamp() for update;
    if not found then return false; end if;
    if p_error is not null then
        update public.clipforge_jobs set
            status = case when p_transient and attempts < 3 then 'queued' else 'failed' end,
            stage = case when p_transient and attempts < 3 then 'retrying' else 'failed' end,
            error = case when p_transient and attempts < 3 then null else p_error end,
            active_token = null, lease_until = null,
            available_at = clock_timestamp() + make_interval(secs => 5 * attempts * attempts)
            where id = p_job;
        if v_job.type = 'transcribe' and not (p_transient and v_job.attempts < 3) then
            update public.clipforge_projects set status = 'failed'
                where id = v_job.project_id and owner_id = v_job.owner_id and status = 'processing';
        end if;
        return true;
    end if;
    if v_job.type = 'transcribe' then
        if p_duration is null or p_transcript is null or jsonb_typeof(p_transcript->'segments') is distinct from 'array' then
            raise exception 'invalid_job';
        end if;
        update public.clipforge_projects set status = 'ready', duration_ms = p_duration, transcript = p_transcript
            where id = v_job.project_id and owner_id = v_job.owner_id
                and source_key = v_job.snapshot->>'source_key' and status = 'processing';
        if not found then raise exception 'not_ready'; end if;
    elsif v_job.type = 'export' then
        if p_output_key is distinct from (
            v_job.owner_id::text || '/' || v_job.project_id::text || '/exports/' ||
            v_job.id::text || '/' || p_token::text || '.mp4'
        ) or p_result->>'version_id' is distinct from v_job.snapshot->>'version_id' then
            raise exception 'invalid_job';
        end if;
    elsif jsonb_typeof(p_result->'suggestions') is distinct from 'array' then
        raise exception 'invalid_job';
    end if;
    update public.clipforge_jobs set status = 'succeeded', stage = 'complete', result = p_result,
        error = null, output_key = p_output_key, active_token = null, lease_until = null
        where id = p_job;
    return true;
end $$;

-- Private storage. Browser uploads require server-created, non-upsert signed tokens.
-- No authenticated write/delete policies; never expose the service secret to a browser.
insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values('clipforge-media', 'clipforge-media', false, 41943040, array['video/mp4'])
on conflict (id) do nothing;

revoke all on function public.clipforge_immutable() from public, anon, authenticated;
revoke all on function public.clipforge_health() from public, anon, authenticated;
revoke all on function public.clipforge_create_project(uuid,text,text) from public, anon, authenticated;
revoke all on function public.clipforge_save_version(uuid,uuid,text,uuid,uuid,jsonb) from public, anon, authenticated;
revoke all on function public.clipforge_enqueue(uuid,uuid,text,text,jsonb) from public, anon, authenticated;
revoke all on function public.clipforge_claim(integer) from public, anon, authenticated;
revoke all on function public.clipforge_renew(uuid,uuid,integer) from public, anon, authenticated;
revoke all on function public.clipforge_stage(uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.clipforge_finish(uuid,uuid,jsonb,jsonb,boolean,text,integer,jsonb) from public, anon, authenticated;
grant execute on function public.clipforge_health() to service_role;
grant execute on function public.clipforge_create_project(uuid,text,text) to service_role;
grant execute on function public.clipforge_save_version(uuid,uuid,text,uuid,uuid,jsonb) to service_role;
grant execute on function public.clipforge_enqueue(uuid,uuid,text,text,jsonb) to service_role;
grant execute on function public.clipforge_claim(integer) to service_role;
grant execute on function public.clipforge_renew(uuid,uuid,integer) to service_role;
grant execute on function public.clipforge_stage(uuid,uuid,text) to service_role;
grant execute on function public.clipforge_finish(uuid,uuid,jsonb,jsonb,boolean,text,integer,jsonb) to service_role;

commit;
