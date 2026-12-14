-- Links between related documents. A relation has no direction: each pair is stored once,
-- smaller id first, and is read from both sides. Both files must be in the same file group,
-- which the composite keys enforce. Deleting either file removes the relation.
CREATE TABLE public.file_relations (
    file_id uuid NOT NULL,
    related_file_id uuid NOT NULL,
    group_id uuid NOT NULL,
    created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    PRIMARY KEY (file_id, related_file_id),
    CONSTRAINT file_relations_ordered CHECK (file_id < related_file_id),
    CONSTRAINT file_relations_file_fkey FOREIGN KEY (file_id, group_id)
        REFERENCES public.files(id, group_id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT file_relations_related_fkey FOREIGN KEY (related_file_id, group_id)
        REFERENCES public.files(id, group_id) ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX idx_file_relations_related ON public.file_relations (related_file_id);

COMMENT ON TABLE public.file_relations IS 'Undirected links between related files in the same file group; each pair stored once with file_id < related_file_id';
