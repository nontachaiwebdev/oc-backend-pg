import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import express, { Router, type Request, type RequestHandler, type Response } from "express";
import type pg from "pg";
import { z } from "zod";
import { withTransaction } from "../db/pool.js";
import { hasPermission, requirePermission } from "../http/context.js";
import { badRequest, conflict, HttpError, notFound, parse } from "../http/errors.js";
import { VISIBLE_FILES } from "../rag/retrieval.js";
import { getObjectStream, MAX_FILE_BYTES, putObject, removeObjects } from "../services/storage.js";

export const filesRouter = Router({ mergeParams: true });

const PAGE_SIZE = 1000; // Same page cap as PostgREST max_rows, which the frontend already pages against.
const MAX_BATCH_IDS = 1000;
const MAX_GRANT_IDS = 50_000;
const MAX_DIRECTORY_PATHS = 5000;
const MAX_DIRECTORY_DEPTH = 32;
const FILE_COLUMNS = `id, name, is_directory, parent_id, group_id, storage_path, mime_type,
  size_bytes, uploaded_by, created_at, updated_at`;
const QUALIFIED_FILE_COLUMNS = FILE_COLUMNS.split(",").map((c) => `f.${c.trim()}`).join(", ");

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const uuid = z.string().uuid();
const idParams = z.object({ id: uuid });

const entryName = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((n) => !/[\u0000-\u001f\u007f/\\]/.test(n) && n !== "." && n !== "..", "Invalid name");

const groupName = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((n) => !/[\u0000-\u001f\u007f]/.test(n), "Invalid name");

const paging = {
  limit: z.coerce.number().int().min(1).max(PAGE_SIZE).default(PAGE_SIZE),
  offset: z.coerce.number().int().min(0).default(0),
};

// A blank or "null" parent means the group root.
const parentQuery = z
  .union([uuid, z.literal(""), z.literal("null")])
  .optional()
  .transform((v) => (v && v !== "null" ? v : null));

const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(;\s*charset=[a-z0-9_-]+)?$/i;
const mimeType = z.string().max(255).regex(MIME, "Invalid MIME type");

const listQuery = z.object({ group_id: uuid, parent_id: parentQuery, ...paging });
const treeQuery = z.object({
  group_id: uuid,
  directories_only: z.enum(["true", "false"]).default("false"),
  ...paging,
});
const lookupQuery = z.object({
  ids: z
    .string()
    .max(MAX_BATCH_IDS * 37)
    .transform((v) => [...new Set(v.split(",").filter(Boolean))])
    .pipe(z.array(uuid).min(1).max(MAX_BATCH_IDS)),
});
const directoryBody = z
  .object({ name: entryName, group_id: uuid, parent_id: uuid.nullable().default(null) })
  .strict();
const ensureDirectoriesBody = z
  .object({
    group_id: uuid,
    parent_id: uuid.nullable().default(null),
    paths: z.array(z.string().min(1).max(4096)).min(1).max(MAX_DIRECTORY_PATHS),
  })
  .strict();
const uploadQuery = z.object({
  name: entryName,
  group_id: uuid,
  parent_id: parentQuery,
  mime_type: mimeType.optional(),
});
const replaceQuery = z.object({ mime_type: mimeType.optional() });
const updateBody = z
  .object({ name: entryName.optional(), parent_id: uuid.nullable().optional() })
  .strict()
  .refine((b) => b.name !== undefined || b.parent_id !== undefined, "Nothing to update");
const batchDeleteBody = z.object({ ids: z.array(uuid).min(1).max(MAX_BATCH_IDS) }).strict();
const sourceBody = z.object({ source: z.string().min(1).max(2048) }).strict();
const groupBody = z.object({ name: groupName }).strict();
const historyQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const relationParams = z.object({ id: uuid, relatedId: uuid });
const addRelationsBody = z
  .object({ related_file_ids: z.array(uuid).min(1).max(MAX_BATCH_IDS) })
  .strict();
const ownerParams = z.object({ id: uuid, userId: uuid });
const addOwnersBody = z.object({ user_ids: z.array(uuid).min(1).max(100) }).strict();

const grantSubject = {
  user_id: uuid.optional(),
  group_id: uuid.optional(),
};
const oneSubject = (v: { user_id?: string; group_id?: string }) => Boolean(v.user_id) !== Boolean(v.group_id);
const grantsQuery = z
  .object({ ...grantSubject, ...paging })
  .refine(oneSubject, "Exactly one of user_id or group_id is required");
const idList = z.array(uuid).max(MAX_GRANT_IDS).default([]);
const saveGrantsBody = z
  .object({
    ...grantSubject,
    view_file_ids: idList,
    manage_file_ids: idList,
    remove_file_ids: idList,
  })
  .strict()
  .refine(oneSubject, "Exactly one of user_id or group_id is required");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Queryable = pg.Pool | pg.PoolClient;

interface FileRow {
  id: string;
  name: string;
  is_directory: boolean;
  parent_id: string | null;
  group_id: string;
  storage_path: string | null;
  mime_type: string | null;
  size_bytes: number | null;
}

const canManageFiles = (req: Request) => hasPermission(req, "manage_files");
const canViewGroups = (req: Request) =>
  ["manage_files", "manage_faq", "manage_file_access", "manage_content_groups"].some((p) =>
    hasPermission(req, p)
  );

/** Same object-key rule as the frontend: ASCII only, never a path separator. */
function toStorageSafeName(name: string): string {
  const safe = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .slice(-200);
  return safe.replace(/^[._]+$/, "") || "file";
}

/** Keys are always server-generated, so a client can't traverse or hit another file's blob. */
const newStoragePath = (userId: string, name: string) => `${userId}/${randomUUID()}/${toStorageSafeName(name)}`;

function contentDisposition(name: string): string {
  const fallback =
    name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\;%]/g, "_")
      .trim() || "download";
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** Types a browser could execute are never echoed back, even as an attachment. */
function safeContentType(...candidates: (string | null | undefined)[]): string {
  const type = candidates.find((c) => c && MIME.test(c) && c !== "application/octet-stream");
  if (!type || /[/+](x?html|svg|xml)([+;\s]|$)|javascript|ecmascript/i.test(type)) return "application/octet-stream";
  return type;
}

async function streamFile(
  res: Response,
  file: { name: string; storage_path: string; mime_type: string | null }
): Promise<void> {
  const object = await getObjectStream(file.storage_path);
  res.setHeader("Content-Type", safeContentType(object.contentType, file.mime_type));
  res.setHeader("Content-Disposition", contentDisposition(file.name));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  if (object.contentLength !== undefined) res.setHeader("Content-Length", object.contentLength);
  try {
    await pipeline(object.stream, res);
  } catch (err) {
    // The client went away, or the blob stream broke after headers were sent.
    if ((err as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") {
      console.error("File stream failed:", (err as Error).message);
    }
    res.destroy();
  }
}

/** Blob cleanup runs after commit. A failure leaves an orphan blob, never a broken row. */
async function removeBlobsAfterCommit(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  try {
    await removeObjects(paths);
  } catch (err) {
    console.error(`Blob cleanup failed for ${paths.length} object(s):`, (err as Error).message);
  }
}

/** Of the given paths, those no remaining row points at. */
async function unreferencedPaths(db: Queryable, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const { rows } = await db.query<{ path: string }>(
    `SELECT unnest($1::text[]) AS path
     EXCEPT
     SELECT storage_path FROM files WHERE storage_path IS NOT NULL`,
    [paths]
  );
  return rows.map((r) => r.path);
}

/** Confirms the group exists and that the parent, if any, is a directory inside it. */
async function assertPlacement(db: Queryable, groupId: string, parentId: string | null, lock = false) {
  const { rows } = await db.query<{ group_exists: boolean; parent_group: string | null; parent_is_dir: boolean | null }>(
    `SELECT EXISTS (SELECT 1 FROM file_groups WHERE id = $1) AS group_exists,
            p.group_id AS parent_group, p.is_directory AS parent_is_dir
     FROM (SELECT 1) AS one
     LEFT JOIN LATERAL (
       SELECT group_id, is_directory FROM files WHERE id = $2 ${lock ? "FOR KEY SHARE" : ""}
     ) p ON true`,
    [groupId, parentId]
  );
  const row = rows[0];
  if (!row?.group_exists) throw notFound("File group not found");
  if (parentId && (row.parent_group !== groupId || !row.parent_is_dir)) {
    throw badRequest("parent_id must be a directory in the same file group");
  }
}

// ---------------------------------------------------------------------------
// History (file_events). Each write route records its events in the same transaction
// as the change. Names are copied into `details`, so history reads correctly after
// later renames and deletes.
// ---------------------------------------------------------------------------

type FileEventAction = "content_updated" | "renamed" | "moved";

async function logEvent(
  db: Queryable,
  actorId: string,
  fileId: string,
  groupId: string,
  action: FileEventAction,
  details: Record<string, unknown>
): Promise<void> {
  await db.query(
    `INSERT INTO file_events (file_id, group_id, action, actor_id, details) VALUES ($1, $2, $3, $4, $5)`,
    [fileId, groupId, action, actorId, JSON.stringify(details)]
  );
}

/** One "created" event per new entry, with its name and the folder it was created in. */
async function logCreated(db: Queryable, actorId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query(
    `INSERT INTO file_events (file_id, group_id, action, actor_id, details)
     SELECT f.id, f.group_id, 'created', $2::uuid,
            jsonb_build_object('name', f.name, 'is_directory', f.is_directory, 'size_bytes', f.size_bytes,
                               'parent_id', f.parent_id, 'parent_name', p.name)
     FROM files f LEFT JOIN files p ON p.id = f.parent_id
     WHERE f.id = ANY($1::uuid[])`,
    [ids, actorId]
  );
}

/** A relation event on both of its files, each naming the other. */
async function logRelationEvents(
  db: Queryable,
  actorId: string,
  action: "relation_added" | "relation_removed",
  pairs: { file_id: string; related_file_id: string; group_id: string }[]
): Promise<void> {
  if (pairs.length === 0) return;
  await db.query(
    `INSERT INTO file_events (file_id, group_id, action, actor_id, details)
     SELECT side.file_id, t.group_id, $4, $5::uuid,
            jsonb_build_object('related_file_id', side.other_id, 'related_file_name', o.name)
     FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS t(a, b, group_id)
     CROSS JOIN LATERAL (VALUES (t.a, t.b), (t.b, t.a)) AS side(file_id, other_id)
     LEFT JOIN files o ON o.id = side.other_id`,
    [
      pairs.map((p) => p.file_id),
      pairs.map((p) => p.related_file_id),
      pairs.map((p) => p.group_id),
      action,
      actorId,
    ]
  );
}

/** Folder name for history details; null for the group root. */
async function folderName(db: Queryable, id: string | null): Promise<string | null> {
  if (!id) return null;
  const { rows } = await db.query<{ name: string }>(`SELECT name FROM files WHERE id = $1`, [id]);
  return rows[0]?.name ?? null;
}

// Deletes whole subtrees atomically. Directories are locked first, repeating until the set
// is stable, so a concurrent insert can't be cascaded away without its blob being collected.
// Records "deleted" for every removed entry, in the same transaction.
async function deleteTrees(db: pg.Pool, ids: string[], actorId: string): Promise<number> {
  const { deleted, orphaned } = await withTransaction(db, async (client) => {
    let previous = -1;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { rows } = await client.query<{ n: number }>(
        `WITH RECURSIVE tree AS (
           SELECT id FROM files WHERE id = ANY($1::uuid[])
           UNION
           SELECT c.id FROM files c JOIN tree ON c.parent_id = tree.id
         ), locked AS (
           SELECT f.id FROM files f WHERE f.id IN (SELECT id FROM tree) ORDER BY f.id FOR UPDATE OF f
         )
         SELECT count(*)::int AS n FROM locked`,
        [ids]
      );
      const count = rows[0]?.n ?? 0;
      if (count === previous) break;
      previous = count;
    }
    // A surviving file that loses a relation to a removed one records it. The removed side's
    // history ends with "deleted" instead.
    await client.query(
      `WITH RECURSIVE tree AS (
         SELECT id FROM files WHERE id = ANY($1::uuid[])
         UNION
         SELECT c.id FROM files c JOIN tree ON c.parent_id = tree.id
       )
       INSERT INTO file_events (file_id, group_id, action, actor_id, details)
       SELECT side.file_id, r.group_id, 'relation_removed', $2::uuid,
              jsonb_build_object('related_file_id', side.other_id, 'related_file_name', o.name,
                                 'reason', 'related_file_deleted')
       FROM file_relations r
       CROSS JOIN LATERAL (VALUES (r.file_id, r.related_file_id), (r.related_file_id, r.file_id))
         AS side(file_id, other_id)
       JOIN files o ON o.id = side.other_id
       WHERE side.other_id IN (SELECT id FROM tree) AND side.file_id NOT IN (SELECT id FROM tree)`,
      [ids, actorId]
    );
    // The parent join reads the snapshot from before the delete, so parent names still resolve.
    const removed = await client.query<{ storage_path: string | null }>(
      `WITH RECURSIVE tree AS (
         SELECT id FROM files WHERE id = ANY($1::uuid[])
         UNION
         SELECT c.id FROM files c JOIN tree ON c.parent_id = tree.id
       ), gone AS (
         DELETE FROM files f USING tree WHERE f.id = tree.id
         RETURNING f.id, f.name, f.is_directory, f.parent_id, f.group_id, f.size_bytes, f.storage_path
       ), logged AS (
         INSERT INTO file_events (file_id, group_id, action, actor_id, details)
         SELECT g.id, g.group_id, 'deleted', $2::uuid,
                jsonb_build_object('name', g.name, 'is_directory', g.is_directory, 'size_bytes', g.size_bytes,
                                   'parent_id', g.parent_id, 'parent_name', p.name)
         FROM gone g LEFT JOIN files p ON p.id = g.parent_id
       )
       SELECT storage_path FROM gone`,
      [ids, actorId]
    );
    const paths = removed.rows.flatMap((r) => (r.storage_path ? [r.storage_path] : []));
    return { deleted: removed.rowCount ?? 0, orphaned: await unreferencedPaths(client, paths) };
  });
  await removeBlobsAfterCommit(orphaned);
  return deleted;
}

function splitDirectoryPath(path: string): string[] {
  const segments = path.split("/").map((s) => parse(entryName, s));
  if (segments.length > MAX_DIRECTORY_DEPTH) throw badRequest("Folder path is too deep");
  return segments;
}

// The body must be octet-stream: the global JSON parser would otherwise consume JSON uploads.
const requireBinaryBody: RequestHandler = (req, _res, next) => {
  const hasBody = req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) > 0;
  if (hasBody && !req.is("application/octet-stream")) {
    throw new HttpError(415, "Upload must use Content-Type: application/octet-stream", "unsupported_media_type");
  }
  next();
};
const rawBody = express.raw({ type: "application/octet-stream", limit: MAX_FILE_BYTES });
const uploadedBuffer = (req: Request): Buffer => (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));

// ---------------------------------------------------------------------------
// Files: reads. manage_files sees everything. Anyone else sees the files granted
// to them (VISIBLE_FILES) plus the folders above those, so they can browse down to
// them. A folder above a grant shows its name only, not its other contents.
// ---------------------------------------------------------------------------

/**
 * Appends `browsable` to VISIBLE_FILES ($1 = user id): every visible entry and each
 * of its ancestors. UNION stops the walk if the tree ever contains a cycle.
 */
const BROWSABLE_FILES = `${VISIBLE_FILES},
  browsable AS (
    SELECT f.id, f.parent_id FROM files f WHERE f.id IN (SELECT id FROM visible)
    UNION
    SELECT p.id, p.parent_id FROM files p JOIN browsable b ON p.id = b.parent_id
  )`;

interface HistoryRow {
  id: string;
  action: string;
  details: Record<string, unknown>;
  created_at: string;
  actor: unknown;
}

/** Folder references in history details: created/deleted name a parent, moved names both ends. */
const FOLDER_KEYS = ["parent", "from_parent", "to_parent"] as const;

/**
 * For readers without manage_files: a folder they can't browse keeps its place in the entry
 * but loses its id and name, and gets `<key>_hidden: true`, so it never reads as the root.
 */
async function hideFolders(db: Queryable, userId: string, rows: HistoryRow[]): Promise<HistoryRow[]> {
  const ids = new Set<string>();
  for (const r of rows) {
    for (const k of FOLDER_KEYS) {
      const v = r.details?.[`${k}_id`];
      if (typeof v === "string") ids.add(v);
    }
  }
  if (ids.size === 0) return rows;
  const { rows: seen } = await db.query<{ id: string }>(
    `WITH RECURSIVE ${BROWSABLE_FILES} SELECT id FROM browsable WHERE id = ANY($2::uuid[])`,
    [userId, [...ids]]
  );
  const browsable = new Set(seen.map((r) => r.id));
  return rows.map((r) => {
    let details = r.details;
    for (const k of FOLDER_KEYS) {
      const v = details?.[`${k}_id`];
      if (typeof v !== "string" || browsable.has(v)) continue;
      details = { ...details, [`${k}_id`]: null, [`${k}_name`]: null, [`${k}_hidden`]: true };
    }
    return details === r.details ? r : { ...r, details };
  });
}

filesRouter.get("/files", async (req, res) => {
  const q = parse(listQuery, req.query);
  const { rows } = await req.db.query(
    `WITH RECURSIVE ${BROWSABLE_FILES}
     SELECT f.id, f.name, f.is_directory, f.parent_id, f.group_id, f.storage_path, f.mime_type,
            f.size_bytes, f.uploaded_by, f.created_at, f.updated_at,
            CASE WHEN p.id IS NULL THEN NULL
                 ELSE json_build_object('full_name', p.full_name, 'email', p.email) END AS uploader
     FROM files f
     LEFT JOIN profiles p ON p.id = f.uploaded_by
     WHERE f.group_id = $2 AND f.parent_id IS NOT DISTINCT FROM $3::uuid
       AND ($6::boolean OR f.id IN (SELECT id FROM browsable))
     ORDER BY f.is_directory DESC, f.name, f.id
     LIMIT $4 OFFSET $5`,
    [req.user.id, q.group_id, q.parent_id, q.limit, q.offset, canManageFiles(req)]
  );
  res.json(rows);
});

filesRouter.get("/files/tree", async (req, res) => {
  const q = parse(treeQuery, req.query);
  const { rows } = await req.db.query(
    `WITH RECURSIVE ${BROWSABLE_FILES}
     SELECT id, name, is_directory, parent_id
     FROM files
     WHERE group_id = $2 AND ($3::boolean = false OR is_directory)
       AND ($6::boolean OR id IN (SELECT id FROM browsable))
     ORDER BY is_directory DESC, name, id
     LIMIT $4 OFFSET $5`,
    [req.user.id, q.group_id, q.directories_only === "true", q.limit, q.offset, canManageFiles(req)]
  );
  res.json(rows);
});

filesRouter.get("/files/lookup", async (req, res) => {
  const { ids } = parse(lookupQuery, req.query);
  const { rows } = await req.db.query(
    `WITH RECURSIVE ${BROWSABLE_FILES}
     SELECT id, name, group_id FROM files
     WHERE id = ANY($2::uuid[]) AND ($3::boolean OR id IN (SELECT id FROM browsable))`,
    [req.user.id, ids, canManageFiles(req)]
  );
  res.json(rows);
});

filesRouter.get("/files/:id/breadcrumbs", async (req, res) => {
  const { id } = parse(idParams, req.params);
  // Every ancestor of a browsable entry is browsable, so checking the start is enough.
  const { rows } = await req.db.query(
    `WITH RECURSIVE ${BROWSABLE_FILES},
     chain AS (
       SELECT id, name, parent_id, 0 AS depth, ARRAY[id] AS seen FROM files
       WHERE id = $2 AND ($3::boolean OR id IN (SELECT id FROM browsable))
       UNION ALL
       SELECT f.id, f.name, f.parent_id, c.depth + 1, c.seen || f.id
       FROM files f JOIN chain c ON f.id = c.parent_id
       WHERE NOT f.id = ANY(c.seen)
     )
     SELECT id, name FROM chain ORDER BY depth DESC`,
    [req.user.id, id, canManageFiles(req)]
  );
  res.json(rows);
});

// Relations are read from both sides. Without manage_files, both files need a real grant,
// so a relation never reveals a file the user couldn't open.
filesRouter.get("/files/:id/relations", async (req, res) => {
  const { id } = parse(idParams, req.params);
  const manage = canManageFiles(req);
  const { rows: source } = await req.db.query(
    `WITH RECURSIVE ${VISIBLE_FILES}
     SELECT 1 FROM files
     WHERE id = $2 AND NOT is_directory AND ($3::boolean OR id IN (SELECT id FROM visible))`,
    [req.user.id, id, manage]
  );
  if (!source[0]) throw notFound("File not found");

  const { rows } = await req.db.query(
    `WITH RECURSIVE ${VISIBLE_FILES}
     SELECT f.id, f.name, f.parent_id, f.group_id, f.mime_type, f.size_bytes, f.updated_at,
            r.created_at AS related_at
     FROM file_relations r
     JOIN files f ON f.id = CASE WHEN r.file_id = $2 THEN r.related_file_id ELSE r.file_id END
     WHERE (r.file_id = $2 OR r.related_file_id = $2)
       AND ($3::boolean OR f.id IN (SELECT id FROM visible))
     ORDER BY f.name, f.id`,
    [req.user.id, id, manage]
  );
  res.json(rows);
});

// Contents need a real grant: a folder above a grant does not open its other files.
filesRouter.get("/files/:id/content", async (req, res) => {
  const { id } = parse(idParams, req.params);
  const { rows } = await req.db.query<FileRow>(
    `WITH RECURSIVE ${VISIBLE_FILES}
     SELECT name, storage_path, mime_type FROM files
     WHERE id = $2 AND NOT is_directory AND storage_path IS NOT NULL
       AND ($3::boolean OR id IN (SELECT id FROM visible))`,
    [req.user.id, id, canManageFiles(req)]
  );
  const file = rows[0];
  if (!file?.storage_path) throw notFound("File not found");
  await streamFile(res, { name: file.name, storage_path: file.storage_path, mime_type: file.mime_type });
});

// A file's change history, newest first. manage_files sees all of it, and a removed file's id
// still answers. Anyone else needs a real grant on the file and sees only what that reveals:
// relation entries naming a file they can't open are left out, and folders they can't browse
// lose their names (see hideFolders).
filesRouter.get("/files/:id/history", async (req, res) => {
  const { id } = parse(idParams, req.params);
  const q = parse(historyQuery, req.query);
  const manage = canManageFiles(req);
  if (!manage) {
    const { rows } = await req.db.query(
      `WITH RECURSIVE ${VISIBLE_FILES} SELECT 1 FROM visible WHERE id = $2 AND NOT is_directory`,
      [req.user.id, id]
    );
    if (!rows[0]) throw notFound("File not found");
  }
  const { rows } = await req.db.query<HistoryRow>(
    `WITH RECURSIVE ${VISIBLE_FILES}
     SELECT e.id::text AS id, e.action, e.details, e.created_at,
            CASE WHEN e.actor_id IS NULL THEN NULL
                 ELSE json_build_object('id', e.actor_id, 'full_name', p.full_name, 'email', COALESCE(p.email, u.email))
            END AS actor
     FROM file_events e
     LEFT JOIN users u ON u.id = e.actor_id
     LEFT JOIN profiles p ON p.id = e.actor_id
     WHERE e.file_id = $2
       AND ($3::boolean OR e.action NOT IN ('relation_added', 'relation_removed')
            OR (e.details->>'related_file_id')::uuid IN (SELECT id FROM visible))
     ORDER BY e.created_at DESC, e.id DESC
     LIMIT $4 OFFSET $5`,
    [req.user.id, id, manage, q.limit, q.offset]
  );
  res.json(manage ? rows : await hideFolders(req.db, req.user.id, rows));
});

filesRouter.get("/files/:id", async (req, res) => {
  const { id } = parse(idParams, req.params);
  const { rows } = await req.db.query(
    `WITH RECURSIVE ${BROWSABLE_FILES}
     SELECT ${FILE_COLUMNS} FROM files
     WHERE id = $2 AND ($3::boolean OR id IN (SELECT id FROM browsable))`,
    [req.user.id, id, canManageFiles(req)]
  );
  if (!rows[0]) throw notFound("File not found");
  res.json(rows[0]);
});

// ---------------------------------------------------------------------------
// Files: writes (manage_files)
// ---------------------------------------------------------------------------

filesRouter.post("/files/directories", requirePermission("manage_files"), async (req, res) => {
  const body = parse(directoryBody, req.body);
  await assertPlacement(req.db, body.group_id, body.parent_id);
  const row = await withTransaction(req.db, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO files (name, is_directory, parent_id, group_id, uploaded_by)
       VALUES ($1, true, $2, $3, $4) RETURNING ${FILE_COLUMNS}`,
      [body.name, body.parent_id, body.group_id, req.user.id]
    );
    await logCreated(client, req.user.id, [rows[0]!.id]);
    return rows[0];
  });
  res.status(201).json(row);
});

// Folder upload: resolves or creates every folder level in one transaction, one statement pair per depth.
filesRouter.post("/files/directories/ensure", requirePermission("manage_files"), async (req, res) => {
  const body = parse(ensureDirectoriesBody, req.body);

  const levels: Map<string, { name: string; parentPath: string }>[] = [];
  for (const raw of new Set(body.paths)) {
    const segments = splitDirectoryPath(raw);
    segments.forEach((name, depth) => {
      const path = segments.slice(0, depth + 1).join("/");
      const level = (levels[depth] ??= new Map());
      level.set(path, { name, parentPath: segments.slice(0, depth).join("/") });
    });
  }

  const resolved = await withTransaction(req.db, async (client) => {
    await assertPlacement(client, body.group_id, body.parent_id, true);
    const ids = new Map<string, string | null>([["", body.parent_id]]);
    const created: string[] = [];
    for (const level of levels) {
      const paths = [...level.keys()];
      const names = paths.map((p) => level.get(p)!.name);
      const parents = paths.map((p) => ids.get(level.get(p)!.parentPath) ?? null);
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO files (name, is_directory, parent_id, group_id, uploaded_by)
         SELECT t.name, true, t.parent_id, $3::uuid, $4::uuid
         FROM unnest($1::text[], $2::uuid[]) AS t(name, parent_id)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [names, parents, body.group_id, req.user.id]
      );
      created.push(...inserted.rows.map((r) => r.id));
      const { rows } = await client.query<{ path: string; id: string | null; is_directory: boolean | null }>(
        `SELECT t.path, f.id, f.is_directory
         FROM unnest($1::text[], $2::text[], $3::uuid[]) AS t(path, name, parent_id)
         LEFT JOIN files f ON f.group_id = $4 AND f.name = t.name
           AND f.parent_id IS NOT DISTINCT FROM t.parent_id`,
        [paths, names, parents, body.group_id]
      );
      for (const row of rows) {
        if (!row.id || !row.is_directory) throw conflict(`A file already exists at "${row.path}"`);
        ids.set(row.path, row.id);
      }
    }
    ids.delete("");
    await logCreated(client, req.user.id, created);
    return ids;
  });
  res.json({ directories: Object.fromEntries(resolved) });
});

filesRouter.post("/files/batch-delete", requirePermission("manage_files"), async (req, res) => {
  const { ids } = parse(batchDeleteBody, req.body);
  const deleted = await deleteTrees(req.db, [...new Set(ids)], req.user.id);
  res.json({ message: "Deleted successfully", deleted });
});

// Metadata travels in the query so the body can stay raw. Checks run before the body is buffered.
filesRouter.post(
  "/files/upload",
  requirePermission("manage_files"),
  requireBinaryBody,
  async (req, res, next) => {
    const q = parse(uploadQuery, req.query);
    await assertPlacement(req.db, q.group_id, q.parent_id);
    res.locals.upload = q;
    next();
  },
  rawBody,
  async (req, res) => {
    const q = res.locals.upload as z.output<typeof uploadQuery>;
    const data = uploadedBuffer(req);
    const mime = q.mime_type ?? "application/octet-stream";
    const storagePath = newStoragePath(req.user.id, q.name);

    await putObject(storagePath, data, mime);
    try {
      const row = await withTransaction(req.db, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO files (name, is_directory, parent_id, group_id, storage_path, mime_type, size_bytes, uploaded_by)
           VALUES ($1, false, $2, $3, $4, $5, $6, $7) RETURNING ${FILE_COLUMNS}`,
          [q.name, q.parent_id, q.group_id, storagePath, mime, data.length, req.user.id]
        );
        await logCreated(client, req.user.id, [rows[0]!.id]);
        return rows[0];
      });
      res.status(201).json(row);
    } catch (err) {
      await removeBlobsAfterCommit([storagePath]);
      throw err;
    }
  }
);

// Writes a new blob and swaps the row to it, so a failed upload never damages the current content.
filesRouter.put(
  "/files/:id/content",
  requirePermission("manage_files"),
  requireBinaryBody,
  async (req, res, next) => {
    const { id } = parse(idParams, req.params);
    const q = parse(replaceQuery, req.query);
    const { rows } = await req.db.query<FileRow>(
      `SELECT id, name, mime_type FROM files WHERE id = $1 AND NOT is_directory AND storage_path IS NOT NULL`,
      [id]
    );
    if (!rows[0]) throw notFound("File not found");
    res.locals.target = { ...rows[0], contentType: q.mime_type ?? rows[0].mime_type ?? "application/octet-stream" };
    next();
  },
  rawBody,
  async (req, res) => {
    const target = res.locals.target as { id: string; name: string; contentType: string };
    const data = uploadedBuffer(req);
    const storagePath = newStoragePath(req.user.id, target.name);
    await putObject(storagePath, data, target.contentType);

    let swapped: { row: Record<string, unknown>; orphaned: string[] } | null;
    try {
      swapped = await withTransaction(req.db, async (client) => {
        const { rows } = await client.query<Record<string, unknown> & { previous_path: string; previous_size: number | null }>(
          `WITH old AS (
             SELECT id, storage_path, size_bytes FROM files
             WHERE id = $1 AND NOT is_directory AND storage_path IS NOT NULL
             FOR UPDATE
           ), updated AS (
             UPDATE files f SET storage_path = $2, size_bytes = $3
             FROM old WHERE f.id = old.id
             RETURNING f.id, f.name, f.is_directory, f.parent_id, f.group_id, f.storage_path,
                       f.mime_type, f.size_bytes, f.uploaded_by, f.created_at, f.updated_at
           )
           SELECT updated.*, old.storage_path AS previous_path, old.size_bytes AS previous_size
           FROM updated JOIN old USING (id)`,
          [target.id, storagePath, data.length]
        );
        if (!rows[0]) return null;
        const { previous_path: previous, previous_size: previousSize, ...row } = rows[0];
        await logEvent(client, req.user.id, target.id, row.group_id as string, "content_updated", {
          name: row.name,
          size_before: previousSize,
          size_after: data.length,
        });
        return { row, orphaned: await unreferencedPaths(client, [previous]) };
      });
    } catch (err) {
      await removeBlobsAfterCommit([storagePath]);
      throw err;
    }
    if (!swapped) {
      await removeBlobsAfterCommit([storagePath]);
      throw notFound("File not found");
    }
    await removeBlobsAfterCommit(swapped.orphaned);
    res.json(swapped.row);
  }
);

filesRouter.patch("/files/:id", requirePermission("manage_files"), async (req, res) => {
  const { id } = parse(idParams, req.params);
  const body = parse(updateBody, req.body);

  const row = await withTransaction(req.db, async (client) => {
    const current = await client.query<{ group_id: string }>(`SELECT group_id FROM files WHERE id = $1`, [id]);
    const groupId = current.rows[0]?.group_id;
    if (!groupId) throw notFound("File not found");

    if (body.parent_id !== undefined) {
      // Serializes moves per group, so two concurrent moves can't combine into a cycle.
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [`files-tree:${groupId}`]);
      if (body.parent_id) {
        await assertPlacement(client, groupId, body.parent_id, true);
        const cycle = await client.query(
          `WITH RECURSIVE ancestors AS (
             SELECT id, parent_id FROM files WHERE id = $1
             UNION
             SELECT f.id, f.parent_id FROM files f JOIN ancestors a ON f.id = a.parent_id
           )
           SELECT 1 FROM ancestors WHERE id = $2 LIMIT 1`,
          [body.parent_id, id]
        );
        if (cycle.rowCount) throw badRequest("A folder cannot be moved into itself");
      }
    }

    // The previous name and folder are read in the same statement that locks the row,
    // after the move lock above, so the lock order is unchanged.
    const { rows } = await client.query<
      Record<string, unknown> & { name: string; parent_id: string | null; previous_name: string; previous_parent_id: string | null }
    >(
      `WITH old AS (SELECT id, name, parent_id FROM files WHERE id = $1 FOR UPDATE)
       UPDATE files f
       SET name = COALESCE($2, f.name),
           parent_id = CASE WHEN $3::boolean THEN $4::uuid ELSE f.parent_id END
       FROM old WHERE f.id = old.id
       RETURNING ${QUALIFIED_FILE_COLUMNS}, old.name AS previous_name, old.parent_id AS previous_parent_id`,
      [id, body.name ?? null, body.parent_id !== undefined, body.parent_id ?? null]
    );
    if (!rows[0]) return undefined;
    const { previous_name, previous_parent_id, ...after } = rows[0];
    const before = { name: previous_name, parent_id: previous_parent_id };
    if (after.name !== before.name) {
      await logEvent(client, req.user.id, id, groupId, "renamed", { from: before.name, to: after.name });
    }
    if (after.parent_id !== before.parent_id) {
      await logEvent(client, req.user.id, id, groupId, "moved", {
        name: after.name,
        from_parent_id: before.parent_id,
        from_parent_name: await folderName(client, before.parent_id),
        to_parent_id: after.parent_id,
        to_parent_name: await folderName(client, after.parent_id),
      });
    }
    return after;
  });
  if (!row) throw notFound("File not found");
  res.json(row);
});

// Like the edge function, deleting an id that is already gone succeeds.
filesRouter.delete("/files/:id", requirePermission("manage_files"), async (req, res) => {
  const { id } = parse(idParams, req.params);
  const deleted = await deleteTrees(req.db, [id], req.user.id);
  res.json({ message: "Deleted successfully", deleted });
});

// Adds relations; ones that already exist are kept. Every target must be a file (not a
// folder) in the same file group as the source, and not the source itself.
filesRouter.post("/files/:id/relations", requirePermission("manage_files"), async (req, res) => {
  const { id } = parse(idParams, req.params);
  const targets = [...new Set(parse(addRelationsBody, req.body).related_file_ids)];
  if (targets.includes(id)) throw badRequest("A file cannot be related to itself");

  const added = await withTransaction(req.db, async (client) => {
    // FOR KEY SHARE keeps the files from being deleted until the insert commits.
    const { rows: source } = await client.query<{ group_id: string }>(
      `SELECT group_id FROM files WHERE id = $1 AND NOT is_directory FOR KEY SHARE`,
      [id]
    );
    const groupId = source[0]?.group_id;
    if (!groupId) throw notFound("File not found");

    const { rows: valid } = await client.query<{ id: string }>(
      `SELECT id FROM files
       WHERE id = ANY($1::uuid[]) AND group_id = $2 AND NOT is_directory
       FOR KEY SHARE`,
      [targets, groupId]
    );
    if (valid.length !== targets.length) {
      throw badRequest("Related files must be files in the same file group");
    }

    const inserted = await client.query<{ file_id: string; related_file_id: string; group_id: string }>(
      `INSERT INTO file_relations (file_id, related_file_id, group_id, created_by)
       SELECT LEAST($1::uuid, t), GREATEST($1::uuid, t), $2::uuid, $3::uuid
       FROM unnest($4::uuid[]) AS t
       ON CONFLICT DO NOTHING
       RETURNING file_id, related_file_id, group_id`,
      [id, groupId, req.user.id, targets]
    );
    // Only relations that are new get history; re-adding an existing one is a no-op.
    await logRelationEvents(client, req.user.id, "relation_added", inserted.rows);
    return inserted.rowCount ?? 0;
  });
  res.status(201).json({ added });
});

// Removing a relation that doesn't exist succeeds, like file deletes.
filesRouter.delete("/files/:id/relations/:relatedId", requirePermission("manage_files"), async (req, res) => {
  const { id, relatedId } = parse(relationParams, req.params);
  const removed = await withTransaction(req.db, async (client) => {
    const { rows } = await client.query<{ file_id: string; related_file_id: string; group_id: string }>(
      `DELETE FROM file_relations
       WHERE file_id = LEAST($1::uuid, $2::uuid) AND related_file_id = GREATEST($1::uuid, $2::uuid)
       RETURNING file_id, related_file_id, group_id`,
      [id, relatedId]
    );
    await logRelationEvents(client, req.user.id, "relation_removed", rows);
    return rows.length;
  });
  res.json({ removed });
});

// ---------------------------------------------------------------------------
// Owners: the people responsible for keeping a file up to date. A label only, it grants
// no access. Only users who can already reach the file can become owners.
// ---------------------------------------------------------------------------

/**
 * Active users who can reach file $1: super_admin, manage_files, or a grant (direct or
 * through a user group) on the file or any folder above it. Exposes `eligible(id, full_name, email)`.
 */
const ELIGIBLE_OWNERS = `
  chain AS (
    SELECT id, parent_id, ARRAY[id] AS seen FROM files WHERE id = $1
    UNION ALL
    SELECT p.id, p.parent_id, c.seen || p.id FROM files p JOIN chain c ON p.id = c.parent_id
    WHERE NOT p.id = ANY(c.seen)
  ),
  eligible AS (
    SELECT u.id, pr.full_name, COALESCE(pr.email, u.email) AS email
    FROM users u
    LEFT JOIN profiles pr ON pr.id = u.id
    WHERE (u.banned_until IS NULL OR u.banned_until <= now())
      AND (pr.id IS NULL OR pr.status = 'active')
      AND (
        EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                WHERE ur.user_id = u.id AND r.name = 'super_admin')
        OR EXISTS (SELECT 1 FROM user_roles ur
                   JOIN role_permissions rp ON rp.role_id = ur.role_id
                   JOIN permissions pm ON pm.id = rp.permission_id
                   WHERE ur.user_id = u.id AND pm.name = 'manage_files')
        OR EXISTS (SELECT 1 FROM file_permissions fp
                   WHERE fp.file_id IN (SELECT id FROM chain)
                     AND (fp.user_id = u.id
                          OR fp.group_id IN (SELECT gm.group_id FROM group_members gm WHERE gm.user_id = u.id)))
      )
  )`;

/** Owner events on one file, one per user, naming the user as they were at the time. */
async function logOwnerEvents(
  db: Queryable,
  actorId: string,
  fileId: string,
  action: "owner_added" | "owner_removed",
  userIds: string[]
): Promise<void> {
  if (userIds.length === 0) return;
  await db.query(
    `INSERT INTO file_events (file_id, group_id, action, actor_id, details)
     SELECT f.id, f.group_id, $3, $4::uuid,
            jsonb_build_object('user_id', u.id, 'user_name', COALESCE(NULLIF(pr.full_name, ''), pr.email, u.email))
     FROM files f
     CROSS JOIN unnest($2::uuid[]) AS t(user_id)
     LEFT JOIN users u ON u.id = t.user_id
     LEFT JOIN profiles pr ON pr.id = t.user_id
     WHERE f.id = $1`,
    [fileId, userIds, action, actorId]
  );
}

// Anyone who can open the file sees its owners. `has_access` is false for an owner who
// has since lost access to the file; they stay listed until removed.
filesRouter.get("/files/:id/owners", async (req, res) => {
  const { id } = parse(idParams, req.params);
  const { rows: source } = await req.db.query(
    `WITH RECURSIVE ${BROWSABLE_FILES}
     SELECT 1 FROM files WHERE id = $2 AND ($3::boolean OR id IN (SELECT id FROM browsable))`,
    [req.user.id, id, canManageFiles(req)]
  );
  if (!source[0]) throw notFound("File not found");

  const { rows } = await req.db.query(
    `WITH RECURSIVE ${ELIGIBLE_OWNERS}
     SELECT o.user_id AS id, pr.full_name, COALESCE(pr.email, u.email) AS email,
            o.created_at AS assigned_at,
            EXISTS (SELECT 1 FROM eligible e WHERE e.id = o.user_id) AS has_access
     FROM file_owners o
     JOIN users u ON u.id = o.user_id
     LEFT JOIN profiles pr ON pr.id = o.user_id
     WHERE o.file_id = $1
     ORDER BY COALESCE(NULLIF(pr.full_name, ''), pr.email, u.email), o.user_id`,
    [id]
  );
  res.json(rows);
});

// Users who could be made owner of the file, for the picker. Includes current owners.
filesRouter.get("/files/:id/owner-candidates", requirePermission("manage_files"), async (req, res) => {
  const { id } = parse(idParams, req.params);
  const { rows: source } = await req.db.query(`SELECT 1 FROM files WHERE id = $1`, [id]);
  if (!source[0]) throw notFound("File not found");
  const { rows } = await req.db.query(
    `WITH RECURSIVE ${ELIGIBLE_OWNERS}
     SELECT id, full_name, email FROM eligible
     ORDER BY COALESCE(NULLIF(full_name, ''), email), id
     LIMIT 2000`,
    [id]
  );
  res.json(rows);
});

// Adds owners; ones already set are kept. Every user must be able to reach the file.
filesRouter.post("/files/:id/owners", requirePermission("manage_files"), async (req, res) => {
  const { id } = parse(idParams, req.params);
  const userIds = [...new Set(parse(addOwnersBody, req.body).user_ids)];

  const added = await withTransaction(req.db, async (client) => {
    const { rows: source } = await client.query(`SELECT 1 FROM files WHERE id = $1 FOR KEY SHARE`, [id]);
    if (!source[0]) throw notFound("File not found");

    const { rows: valid } = await client.query<{ id: string }>(
      `WITH RECURSIVE ${ELIGIBLE_OWNERS}
       SELECT id FROM eligible WHERE id = ANY($2::uuid[])`,
      [id, userIds]
    );
    if (valid.length !== userIds.length) {
      throw badRequest("Owners must be active users with access to the file");
    }

    const inserted = await client.query<{ user_id: string }>(
      `INSERT INTO file_owners (file_id, user_id, assigned_by)
       SELECT $1::uuid, t, $2::uuid FROM unnest($3::uuid[]) AS t
       ON CONFLICT DO NOTHING
       RETURNING user_id`,
      [id, req.user.id, userIds]
    );
    const newIds = inserted.rows.map((r) => r.user_id);
    await logOwnerEvents(client, req.user.id, id, "owner_added", newIds);
    return newIds.length;
  });
  res.status(201).json({ added });
});

// Removing an owner who isn't one succeeds, like relation removal.
filesRouter.delete("/files/:id/owners/:userId", requirePermission("manage_files"), async (req, res) => {
  const { id, userId } = parse(ownerParams, req.params);
  const removed = await withTransaction(req.db, async (client) => {
    const { rows } = await client.query<{ user_id: string }>(
      `DELETE FROM file_owners WHERE file_id = $1 AND user_id = $2 RETURNING user_id`,
      [id, userId]
    );
    await logOwnerEvents(client, req.user.id, id, "owner_removed", rows.map((r) => r.user_id));
    return rows.length;
  });
  res.json({ removed });
});

// ---------------------------------------------------------------------------
// Source downloads and templates: files granted to the user. manage_files sees all.
// ---------------------------------------------------------------------------

type SourceFile = { id: string; name: string; mime_type: string | null; storage_path: string };

/**
 * The granted file a chat source names. Sources may be a bare name or carry a path prefix,
 * so match on the basename; the oldest wins when several share it. Newer chat answers carry
 * the file id instead, and only older ones need this.
 */
async function findSourceFile(req: Request, source: string): Promise<{ file: SourceFile; ambiguous: boolean }> {
  const basename = source.split("/").pop()!.trim();
  if (!basename || basename.includes("\u0000")) throw notFound("Source file not found");
  const { rows } = await req.db.query<SourceFile>(
    `WITH RECURSIVE ${VISIBLE_FILES}
     SELECT id, name, mime_type, storage_path FROM files
     WHERE NOT is_directory AND name = $2 AND storage_path IS NOT NULL
       AND ($3::boolean OR id IN (SELECT id FROM visible))
     ORDER BY created_at, id
     LIMIT 2`,
    [req.user.id, basename, canManageFiles(req)]
  );
  if (!rows[0]) throw notFound("Source file not found");
  return { file: rows[0], ambiguous: rows.length > 1 };
}

filesRouter.post("/source-files/download", async (req, res) => {
  const { source } = parse(sourceBody, req.body);
  const { file, ambiguous } = await findSourceFile(req, source);
  res.setHeader("X-Source-Ambiguous", ambiguous ? "true" : "false");
  await streamFile(res, file);
});

filesRouter.post("/source-files/resolve", async (req, res) => {
  const { source } = parse(sourceBody, req.body);
  const { file, ambiguous } = await findSourceFile(req, source);
  res.json({ id: file.id, name: file.name, mime_type: file.mime_type, ambiguous });
});

filesRouter.get("/templates", async (req, res) => {
  const q = parse(z.object(paging), req.query);
  const { rows } = await req.db.query<{ total: number }>(
    `WITH RECURSIVE ${VISIBLE_FILES}
     SELECT id, name, mime_type, size_bytes, updated_at, count(*) OVER()::int AS total
     FROM files
     WHERE NOT is_directory AND storage_path IS NOT NULL
       AND ($2::boolean OR id IN (SELECT id FROM visible))
     ORDER BY name, id
     LIMIT $3 OFFSET $4`,
    [req.user.id, canManageFiles(req), q.limit, q.offset]
  );
  const total = rows[0]?.total ?? 0;
  res.json({ files: rows.map(({ total: _total, ...file }) => file), total });
});

// ---------------------------------------------------------------------------
// File groups
// ---------------------------------------------------------------------------

// Content admins see every group; anyone else only the groups holding a file granted to them.
filesRouter.get("/file-groups", async (req, res) => {
  const { rows } = await req.db.query(
    `WITH RECURSIVE ${VISIBLE_FILES}
     SELECT id, name, is_default, created_by, created_at, updated_at
     FROM file_groups
     WHERE $2::boolean
        OR id IN (SELECT f.group_id FROM files f WHERE f.id IN (SELECT id FROM visible))
     ORDER BY is_default DESC, name`,
    [req.user.id, canViewGroups(req)]
  );
  res.json(rows);
});

filesRouter.post("/file-groups", requirePermission("manage_content_groups"), async (req, res) => {
  const { name } = parse(groupBody, req.body);
  const { rows } = await req.db.query(
    `INSERT INTO file_groups (name, created_by) VALUES ($1, $2)
     RETURNING id, name, is_default, created_by, created_at, updated_at`,
    [name, req.user.id]
  );
  res.status(201).json(rows[0]);
});

filesRouter.patch("/file-groups/:id", requirePermission("manage_content_groups"), async (req, res) => {
  const { id } = parse(idParams, req.params);
  const { name } = parse(groupBody, req.body);
  const { rows } = await req.db.query(
    `UPDATE file_groups SET name = $2 WHERE id = $1
     RETURNING id, name, is_default, created_by, created_at, updated_at`,
    [id, name]
  );
  if (!rows[0]) throw notFound("File group not found");
  res.json(rows[0]);
});

// ---------------------------------------------------------------------------
// File permissions
// ---------------------------------------------------------------------------

filesRouter.get("/file-permissions", async (req, res) => {
  const q = parse(grantsQuery, req.query);
  // RLS: access managers see all grants; anyone else only rows granted directly to them.
  if (!hasPermission(req, "manage_file_access") && q.user_id !== req.user.id) {
    throw new HttpError(403, "Missing permission: manage_file_access", "forbidden");
  }
  // The embedded file is subject to the files policy, so it is null without manage_files.
  const { rows } = await req.db.query(
    `SELECT fp.file_id, fp.access_level,
            CASE WHEN $4::boolean
                 THEN json_build_object('group_id', f.group_id, 'is_directory', f.is_directory)
                 ELSE NULL END AS files
     FROM file_permissions fp
     JOIN files f ON f.id = fp.file_id
     WHERE fp.${q.user_id ? "user_id" : "group_id"} = $1
     ORDER BY fp.id
     LIMIT $2 OFFSET $3`,
    [q.user_id ?? q.group_id, q.limit, q.offset, canManageFiles(req)]
  );
  res.json(rows);
});

// Applies a whole grant diff atomically, replacing the frontend's sequential batches.
filesRouter.put("/file-permissions", requirePermission("manage_file_access"), async (req, res) => {
  const body = parse(saveGrantsBody, req.body);
  const seen = new Set<string>();
  for (const id of [...body.view_file_ids, ...body.manage_file_ids, ...body.remove_file_ids]) {
    if (seen.has(id)) throw badRequest("A file id may appear only once");
    seen.add(id);
  }
  const userId = body.user_id ?? null;
  const groupId = body.group_id ?? null;
  const fileIds = [...body.view_file_ids, ...body.manage_file_ids];
  const levels = [
    ...body.view_file_ids.map(() => "view"),
    ...body.manage_file_ids.map(() => "manage"),
  ];

  const result = await withTransaction(req.db, async (client) => {
    let removed = 0;
    if (body.remove_file_ids.length > 0) {
      const del = await client.query(
        `DELETE FROM file_permissions
         WHERE file_id = ANY($1::uuid[])
           AND user_id IS NOT DISTINCT FROM $2::uuid
           AND group_id IS NOT DISTINCT FROM $3::uuid`,
        [body.remove_file_ids, userId, groupId]
      );
      removed = del.rowCount ?? 0;
    }
    let saved = 0;
    if (fileIds.length > 0) {
      const upsert = await client.query(
        `INSERT INTO file_permissions (file_id, user_id, group_id, access_level, granted_by)
         SELECT t.file_id, $3::uuid, $4::uuid, t.level::file_access_level, $5::uuid
         FROM unnest($1::uuid[], $2::text[]) AS t(file_id, level)
         ON CONFLICT ON CONSTRAINT uq_file_permissions_subject
         DO UPDATE SET access_level = EXCLUDED.access_level, granted_by = EXCLUDED.granted_by`,
        [fileIds, levels, userId, groupId, req.user.id]
      );
      saved = upsert.rowCount ?? 0;
    }
    return { saved, removed };
  });
  res.json(result);
});
