-- Run once after project construction, the Office configuration and Supabase Storage.
begin;
set local lock_timeout='5s';
do $$ begin
  if to_regprocedure('public.mcpa_save_project(uuid,bigint,uuid,jsonb,text)') is null or
     to_regprocedure('mcpa_auth_private.office_return_site()') is null then
    raise exception 'Install project construction and configure the Office before project photos.';
  end if;
  if not (select relrowsecurity from pg_class where oid='storage.objects'::regclass) then
    raise exception 'Storage RLS must be enabled.';
  end if;
end $$;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('project-photos','project-photos',false,5242880,array['image/jpeg','image/png','image/webp']);
alter table public.sites add column project_photo_path text;
create unique index sites_current_project_photo on public.sites(project_photo_path) where project_photo_path is not null;

-- Reserve immutable server-generated object names before a project has an ID.
-- Retain unlinked uploads privately. A retry can discover a successful upload
-- even when its HTTP response was lost.
create table mcpa_auth_private.project_photo_uploads (
  operation_id uuid primary key,
  actor_id uuid not null,
  original_id uuid,
  site_id uuid not null,
  object_path text unique not null
);
revoke all on mcpa_auth_private.project_photo_uploads from public,anon,authenticated;

create function public.mcpa_prepare_project_photo(p_id uuid,p_operation_id uuid,p_extension text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor public.profiles; target uuid:=coalesce(p_id,gen_random_uuid()); upload mcpa_auth_private.project_photo_uploads;
begin
  actor:=mcpa_auth_private.identity();
  if actor.role<>'admin' then raise exception 'Admin required.' using errcode='42501'; end if;
  if p_operation_id is null or p_extension is null or p_extension not in ('jpg','png','webp') then
    raise exception 'Choose a supported project photo.' using errcode='23514';
  end if;
  if p_id is not null and (p_id=(mcpa_auth_private.office_return_site()).id
    or not exists(select 1 from public.sites where id=p_id)) then
    raise exception 'Project unavailable.' using errcode='23514';
  end if;
  insert into mcpa_auth_private.project_photo_uploads(operation_id,actor_id,original_id,site_id,object_path)
    values(p_operation_id,actor.id,p_id,target,target::text||'/'||gen_random_uuid()::text||'.'||p_extension)
    on conflict(operation_id) do nothing;
  select * into strict upload from mcpa_auth_private.project_photo_uploads where operation_id=p_operation_id;
  if upload.actor_id<>actor.id or upload.original_id is distinct from p_id or split_part(upload.object_path,'.',2)<>p_extension then
    raise exception 'Retry key belongs to another upload.' using errcode='23514';
  end if;
  return jsonb_build_object('path',upload.object_path,'uploaded',exists(
    select 1 from storage.objects where bucket_id='project-photos' and name=upload.object_path));
end $$;

create function public.mcpa_project_photo_access(p_name text,p_upload boolean)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare actor public.profiles;
begin
  if auth.uid() is null then return false; end if;
  actor:=mcpa_auth_private.identity();
  if p_upload then
    return actor.role='admin' and exists(select 1 from mcpa_auth_private.project_photo_uploads
      where object_path=p_name and actor_id=actor.id);
  end if;
  return exists(select 1 from public.sites s where s.project_photo_path=p_name and
    (actor.role='admin' or (actor.role in ('engineer','architect') and s.assigned_engineer_id=actor.id
      and s.is_active and s.archived_at is null and s.id<>(mcpa_auth_private.office_return_site()).id)));
end $$;
revoke all on function public.mcpa_prepare_project_photo(uuid,uuid,text),public.mcpa_project_photo_access(text,boolean) from public,anon,authenticated;
grant execute on function public.mcpa_prepare_project_photo(uuid,uuid,text),public.mcpa_project_photo_access(text,boolean) to authenticated;

create policy project_photos_read on storage.objects for select to authenticated
  using(bucket_id='project-photos' and public.mcpa_project_photo_access(name,false));
create policy project_photos_upload on storage.objects for insert to authenticated
  with check(bucket_id='project-photos' and public.mcpa_project_photo_access(name,true));
-- Keep any wider policies on unrelated buckets from granting access to this one.
create policy project_photos_authenticated_guard on storage.objects as restrictive for all to authenticated
  using(bucket_id<>'project-photos' or public.mcpa_project_photo_access(name,false))
  with check(bucket_id<>'project-photos' or public.mcpa_project_photo_access(name,true));
create policy project_photos_anon_guard on storage.objects as restrictive for all to anon
  using(bucket_id<>'project-photos') with check(bucket_id<>'project-photos');
create policy project_photos_immutable on storage.objects as restrictive for update to public
  using(bucket_id<>'project-photos') with check(bucket_id<>'project-photos');
create policy project_photos_retain on storage.objects as restrictive for delete to public
  using(bucket_id<>'project-photos');

-- Protect references written by both the RPC and older direct table clients.
create function mcpa_auth_private.guard_project_photo() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.project_photo_path is null or (tg_op='UPDATE' and new.project_photo_path is not distinct from old.project_photo_path) then return new; end if;
  if not exists(select 1 from mcpa_auth_private.project_photo_uploads u join storage.objects o
      on o.name=u.object_path and o.bucket_id='project-photos'
      where u.site_id=new.id and u.object_path=new.project_photo_path and u.actor_id=(mcpa_auth_private.identity()).id)
    or new.id=(mcpa_auth_private.office_return_site()).id then
    raise exception 'Select an uploaded photo for this project.' using errcode='23514';
  end if;
  return new;
end $$;
revoke all on function mcpa_auth_private.guard_project_photo() from public,anon,authenticated;
create trigger project_photo_guard before insert or update of project_photo_path on public.sites
  for each row execute function mcpa_auth_private.guard_project_photo();

-- Preserve the metadata RPC's locking, authorization, audit and idempotency.
-- The reference participates in the same insert/update and operation fingerprint.
create or replace function public.mcpa_save_project(p_id uuid,p_version bigint,p_operation_id uuid,p_patch jsonb,p_reason text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor public.profiles; s public.sites; op mcpa_auth_private.project_operations; req jsonb; saved_result jsonb; target uuid; upload mcpa_auth_private.project_photo_uploads; key text; profile public.profiles;
begin
  actor:=mcpa_auth_private.identity();
  if actor.id is null or actor.role<>'admin' then raise exception 'Admin required.' using errcode='42501'; end if;
  if p_operation_id is null or p_patch is null or jsonb_typeof(p_patch)<>'object' or char_length(coalesce(p_reason,''))>4000 then raise exception 'Invalid project request.' using errcode='23514'; end if;
  if p_id is null and p_patch ? 'is_active' then
    raise exception 'is_active cannot be set during project creation. Use archive/restore after creation.' using errcode='23514';
  end if;
  req:=jsonb_build_object('id',p_id,'version',p_version,'patch',p_patch,'reason',p_reason);
  insert into mcpa_auth_private.project_operations(operation_id,actor_id,request) values(p_operation_id,actor.id,req) on conflict do nothing;
  select * into op from mcpa_auth_private.project_operations where operation_id=p_operation_id for update;
  if op.actor_id<>actor.id or op.request<>req then raise exception 'Retry key belongs to another request.' using errcode='23514'; end if;
  if op.result is not null then return op.result; end if;
  for key in select jsonb_object_keys(p_patch) loop
    if key<>all(array['name','location','assigned_engineer_id','project_stage','current_work_area','status','last_inventory_check','construction_work_areas','is_active','project_photo_path']) then
      raise exception 'Unsupported project field.' using errcode='23514'; end if;
  end loop;
  if p_id is not null then
    select * into s from public.sites where id=p_id for update;
    if not found then raise exception 'Project unavailable.' using errcode='40001'; end if;
    if p_version is null or s.project_version<>p_version then raise exception 'Project changed. Reload and retry.' using errcode='40001'; end if;
  elsif p_version is not null then raise exception 'Invalid create revision.' using errcode='23514'; end if;
  -- A null legacy assignment may be retained; new/reassigned projects require a
  -- real active Engineer/Architect. Display names come from company identity.
  if p_id is null or (p_patch ? 'assigned_engineer_id' and (p_patch->>'assigned_engineer_id')::uuid is distinct from s.assigned_engineer_id) then
    select * into profile from public.profiles where id=(p_patch->>'assigned_engineer_id')::uuid and role in ('engineer','architect') and account_status='active';
    if not found then raise exception 'Select an active Engineer / Architect.' using errcode='23514'; end if;
    s.assigned_engineer_id:=profile.id; s.assigned_engineer:=profile.name;
  end if;
  if p_patch ? 'project_photo_path' then
    select * into upload from mcpa_auth_private.project_photo_uploads
      where operation_id=p_operation_id and actor_id=actor.id and original_id is not distinct from p_id
        and object_path=p_patch->>'project_photo_path';
    if not found then raise exception 'Invalid project photo selection.' using errcode='23514'; end if;
    s.project_photo_path:=upload.object_path;
  end if;
  if p_patch ? 'name' then s.name:=btrim(p_patch->>'name'); end if;
  if p_patch ? 'location' then s.location:=btrim(p_patch->>'location'); end if;
  if p_patch ? 'status' then s.status:=p_patch->>'status'; end if;
  if p_patch ? 'project_stage' then s.project_stage:=p_patch->>'project_stage'; end if;
  if p_patch ? 'current_work_area' then s.current_work_area:=p_patch->>'current_work_area'; end if;
  if p_patch ? 'last_inventory_check' then s.last_inventory_check:=(p_patch->>'last_inventory_check')::date; end if;
  if p_patch ? 'construction_work_areas' then s.construction_work_areas:=p_patch->'construction_work_areas'; end if;
  if p_patch ? 'is_active' then
    if jsonb_typeof(p_patch->'is_active')<>'boolean' then raise exception 'Invalid archive state.' using errcode='23514'; end if;
    s.is_active:=(p_patch->>'is_active')::boolean;
    s.archived_at:=case when s.is_active then null else coalesce(s.archived_at,clock_timestamp()) end;
  end if;
  perform set_config('mcpa.project_reason',coalesce(p_reason,''),true);
  if p_id is null then
    insert into public.sites(id,project_photo_path,name,location,assigned_engineer,assigned_engineer_id,status,project_stage,current_work_area,last_inventory_check,construction_work_areas)
      values(coalesce(upload.site_id,gen_random_uuid()),s.project_photo_path,s.name,s.location,s.assigned_engineer,s.assigned_engineer_id,coalesce(s.status,'planning'),s.project_stage,s.current_work_area,s.last_inventory_check,s.construction_work_areas) returning id into target;
  else
    update public.sites set project_photo_path=s.project_photo_path,name=s.name,location=s.location,assigned_engineer=s.assigned_engineer,assigned_engineer_id=s.assigned_engineer_id,
      status=s.status,project_stage=s.project_stage,current_work_area=s.current_work_area,last_inventory_check=s.last_inventory_check,
      construction_work_areas=s.construction_work_areas,is_active=s.is_active,archived_at=s.archived_at where id=p_id returning id into target;
  end if;
  perform set_config('mcpa.project_reason','',true);
  select to_jsonb(t) into saved_result from public.sites t where id=target;
  update mcpa_auth_private.project_operations set result=saved_result where operation_id=p_operation_id;
  return saved_result;
end $$;
notify pgrst,'reload schema';
commit;
