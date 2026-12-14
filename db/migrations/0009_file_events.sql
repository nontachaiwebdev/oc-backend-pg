-- History of every change to a file or folder: created, content updated, renamed, moved,
-- relation added or removed, deleted. The API writes each event in the same transaction
-- as the change. file_id has no foreign key on purpose: a deleted file keeps its history.
-- `details` holds the values at the time of the event (names, sizes), so the history
-- still reads correctly after later renames or deletes.
CREATE TABLE public.file_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    file_id uuid NOT NULL,
    group_id uuid NOT NULL REFERENCES public.file_groups(id) ON DELETE CASCADE,
    action text NOT NULL,
    actor_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    CONSTRAINT file_events_action_check CHECK (action IN (
        'created', 'content_updated', 'renamed', 'moved', 'relation_added', 'relation_removed', 'deleted'
    ))
);

CREATE INDEX idx_file_events_file ON public.file_events (file_id, created_at DESC, id DESC);

COMMENT ON TABLE public.file_events IS 'Change history per file or folder, written by the API with each change; kept after the file is deleted';

-- Backfill: one "created" event for every existing entry, and one "relation_added" on each
-- side of every existing relation. Actors that are no longer users are left empty.
INSERT INTO public.file_events (file_id, group_id, action, actor_id, details, created_at)
SELECT f.id, f.group_id, 'created', u.id,
       jsonb_build_object('name', f.name, 'is_directory', f.is_directory, 'size_bytes', f.size_bytes,
                          'parent_id', f.parent_id, 'parent_name', p.name, 'backfilled', true),
       f.created_at
FROM public.files f
LEFT JOIN public.files p ON p.id = f.parent_id
LEFT JOIN public.users u ON u.id = f.uploaded_by;

INSERT INTO public.file_events (file_id, group_id, action, actor_id, details, created_at)
SELECT side.file_id, r.group_id, 'relation_added', u.id,
       jsonb_build_object('related_file_id', side.other_id, 'related_file_name', o.name, 'backfilled', true),
       r.created_at
FROM public.file_relations r
CROSS JOIN LATERAL (VALUES (r.file_id, r.related_file_id), (r.related_file_id, r.file_id)) AS side(file_id, other_id)
JOIN public.files o ON o.id = side.other_id
LEFT JOIN public.users u ON u.id = r.created_by;
