-- Owners of a file: the people responsible for keeping it up to date. A file can have
-- several. Ownership is a label only and grants no access. The API only accepts owners
-- who can already reach the file (manage_files, a grant on it or a folder above it, or
-- super_admin). Deleting the file or the user removes the row.
CREATE TABLE public.file_owners (
    file_id uuid NOT NULL REFERENCES public.files(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    assigned_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (file_id, user_id)
);

CREATE INDEX idx_file_owners_user ON public.file_owners (user_id);

COMMENT ON TABLE public.file_owners IS 'Users responsible for maintaining a file; a label only, grants no access';

-- Owner changes appear in the file history.
ALTER TABLE public.file_events DROP CONSTRAINT file_events_action_check;
ALTER TABLE public.file_events ADD CONSTRAINT file_events_action_check CHECK (action IN (
    'created', 'content_updated', 'renamed', 'moved', 'relation_added', 'relation_removed', 'deleted',
    'owner_added', 'owner_removed'
));
