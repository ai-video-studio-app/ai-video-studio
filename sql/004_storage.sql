-- =====================================================================
-- Storage bucket for finished videos.
-- Private bucket: only the backend (service role) writes, and clients
-- get short-lived signed URLs from the API. No storage RLS policies are
-- added for anon/authenticated, so a leaked object path is not readable
-- without a signed URL.
-- =====================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('scene-videos', 'scene-videos', false, 104857600, array['video/mp4'])
on conflict (id) do update
  set public = false,
      file_size_limit = 104857600,
      allowed_mime_types = array['video/mp4'];

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('character-refs', 'character-refs', false, 20971520, array['image/png','image/jpeg','image/webp'])
on conflict (id) do update
  set public = false,
      file_size_limit = 20971520,
      allowed_mime_types = array['image/png','image/jpeg','image/webp'];
