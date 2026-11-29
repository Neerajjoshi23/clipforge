-- READ-ONLY SQL EDITOR CHECK, NOT A NUMBERED MIGRATION.
-- Run in the dedicated ClipForge project's SQL Editor. No user rows, tokens,
-- object contents, credentials, SQL function bodies, or policy expressions read.
-- Existing policy predicates require separate human review in the dashboard:
-- ACL/RLS presence alone is not proof that a permissive policy is owner-scoped.
begin read only;
with
roles as (
    select oid, rolname, rolsuper, rolbypassrls from pg_roles
        where rolname in ('anon','authenticated','service_role')
),
tables as (
    select c.oid,n.nspname,c.relname,c.relrowsecurity,c.relforcerowsecurity
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where (n.nspname='public' and c.relname in (
        'clipforge_projects','clipforge_versions','clipforge_jobs','clipforge_deletions'
    )) or (n.nspname='storage' and c.relname='objects')
),
functions as (
    select p.oid,p.proname,p.prosecdef,p.prorettype,p.proconfig
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname ~ '^_?clipforge_'
),
policy_metadata as (
    select n.nspname,c.relname,p.polname,p.polcmd,p.polpermissive,
        array(select case when role_oid=0 then 'PUBLIC' else pg_get_userbyid(role_oid) end
            from unnest(p.polroles) role_oid) as roles,
        (p.polqual is not null or p.polwithcheck is not null) as predicate_review_required
    from pg_policy p join pg_class c on c.oid=p.polrelid
    join pg_namespace n on n.oid=c.relnamespace
    where (n.nspname='storage' and c.relname='objects')
        or (n.nspname='public' and c.relname like 'clipforge_%')
)
select jsonb_build_object(
    'bucket', (select jsonb_build_object(
        'exists',true,'private',not b.public,
        'file_size_limit',b.file_size_limit,'limit_is_40_mib',b.file_size_limit=41943040,
        'allowed_mime_types',b.allowed_mime_types,
        'mime_is_mp4_only',b.allowed_mime_types=array['video/mp4']::text[]
    ) from storage.buckets b where b.id='clipforge-media'),
    'storage_objects_catalog_present',to_regclass('storage.objects') is not null,
    'required_app_tables_present',(
        select count(*)=4 from tables where nspname='public'
    ),
    'roles', (select jsonb_agg(jsonb_build_object(
        'role',rolname,'superuser',rolsuper,'bypass_rls',rolbypassrls
    ) order by rolname) from roles),
    'effective_schema_grants', (select jsonb_agg(jsonb_build_object(
        'schema',n.nspname,'role',r.rolname,
        'usage',has_schema_privilege(r.oid,n.oid,'USAGE'),
        'create',has_schema_privilege(r.oid,n.oid,'CREATE')
    ) order by n.nspname,r.rolname) from pg_namespace n cross join roles r
        where n.nspname in ('public','storage','auth')),
    'effective_table_grants', (select jsonb_agg(jsonb_build_object(
        'schema',t.nspname,'table',t.relname,'role',r.rolname,
        'rls_enabled',t.relrowsecurity,'rls_forced',t.relforcerowsecurity,
        'select_any_column',has_any_column_privilege(r.oid,t.oid,'SELECT'),
        'insert_any_column',has_any_column_privilege(r.oid,t.oid,'INSERT'),
        'update_any_column',has_any_column_privilege(r.oid,t.oid,'UPDATE'),
        'delete',has_table_privilege(r.oid,t.oid,'DELETE')
    ) order by t.nspname,t.relname,r.rolname) from tables t cross join roles r),
    'effective_function_grants', (select jsonb_agg(jsonb_build_object(
        'signature',f.oid::regprocedure::text,'role',r.rolname,
        'execute',has_function_privilege(r.oid,f.oid,'EXECUTE'),
        'security_definer',f.prosecdef,'trigger_function',f.prorettype='trigger'::regtype,
        'search_path',(select substr(config,length('search_path=')+1)
            from unnest(f.proconfig) config where config like 'search_path=%' limit 1)
    ) order by f.proname,r.rolname) from functions f cross join roles r),
    'policies', (select coalesce(jsonb_agg(to_jsonb(p) order by p.nspname,p.relname,p.polname),'[]'::jsonb)
        from policy_metadata p),
    'predicate_semantics_verified',false,
    'review_note','Review existing USING/WITH CHECK policy predicates separately; catalog checks are metadata only.'
);
commit;
