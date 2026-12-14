import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BlobServiceClient, type ContainerClient } from "@azure/storage-blob";
import dotenv from "dotenv";
import pg from "pg";

// Wipes a deployment down to a few accounts: every other user, all content, all file blobs.
// Kept: the listed accounts (user, profile, roles), roles/permissions, activity types and the
// default file group. Without --apply it runs the deletes inside a transaction, reports the
// counts and rolls back, so nothing is written and no blob is touched.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_KEEP = ["sutininter@gmail.com", "arthit@typit.se"];
const BLOB_CONCURRENCY = 8;

// Tables that must be empty afterwards. Everything not listed here or in KEPT is unexpected.
const EMPTIED = [
  "activities",
  "activity_instances",
  "activity_visibility_grants",
  "auth_tokens",
  "chat_message_feedback",
  "chat_messages",
  "chat_sessions",
  "document_chunks",
  "draft_documents",
  "draft_edits",
  "draft_messages",
  "draft_sessions",
  "faq_items",
  "faq_permissions",
  "faq_sections",
  "file_permissions",
  "files",
  "group_members",
  "groups",
  "rag_file_index_state",
  "sync_logs",
];
const KEPT = ["activity_types", "permissions", "role_permissions", "roles", "schema_migrations"];

const { values: args } = parseArgs({
  options: {
    env: { type: "string" },
    keep: { type: "string", multiple: true },
    "rename-default-group": { type: "string" },
    apply: { type: "boolean", default: false },
    confirm: { type: "string" },
  },
});

if (!args.env) {
  throw new Error(
    "Usage: npm run wipe:production -- --env <file> [--keep <email>]... [--rename-default-group <name>] [--apply --confirm <database>]"
  );
}

const env = dotenv.parse(await readFile(resolve(ROOT, args.env), "utf8"));
if (!env.DATABASE_URL) throw new Error(`${args.env}: DATABASE_URL is required`);
if (!env.AZURE_STORAGE_CONNECTION_STRING) throw new Error(`${args.env}: AZURE_STORAGE_CONNECTION_STRING is required`);
const url = new URL(env.DATABASE_URL);
const database = decodeURIComponent(url.pathname.slice(1));
const containerName = env.AZURE_STORAGE_CONTAINER || "knowledge-base";
const keep = (args.keep ?? DEFAULT_KEEP).map((e) => e.trim().toLowerCase());
const renameTo = args["rename-default-group"]?.trim();
if (renameTo === "") throw new Error("--rename-default-group must not be blank");

if (args.apply && args.confirm !== database) throw new Error(`--confirm must be exactly ${database}`);

const quoted = (table: string) => `public."${table.replace(/"/g, '""')}"`;

async function tableCounts(client: pg.Client): Promise<Map<string, number>> {
  const { rows } = await client.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
  );
  const counts = new Map<string, number>();
  for (const { tablename } of rows) {
    const result = await client.query<{ n: string }>(`SELECT count(*) AS n FROM ${quoted(tablename)}`);
    counts.set(tablename, Number(result.rows[0]!.n));
  }
  return counts;
}

async function listBlobs(container: ContainerClient): Promise<{ names: string[]; bytes: number }> {
  const names: string[] = [];
  let bytes = 0;
  for await (const blob of container.listBlobsFlat()) {
    names.push(blob.name);
    bytes += blob.properties.contentLength ?? 0;
  }
  return { names, bytes };
}

async function deleteBlobs(container: ContainerClient, names: string[]): Promise<string[]> {
  const failed: string[] = [];
  const queue = [...names];
  let done = 0;
  const worker = async () => {
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
      try {
        await container.getBlobClient(name).deleteIfExists({ deleteSnapshots: "include" });
      } catch (err) {
        failed.push(`${name}: ${(err as Error).message}`);
      }
      if (++done % 25 === 0) console.log(`  ${done}/${names.length} blobs`);
    }
  };
  await Promise.all(Array.from({ length: BLOB_CONCURRENCY }, worker));
  return failed;
}

function printCounts(before: Map<string, number>, after: Map<string, number>) {
  const width = Math.max(...[...before.keys()].map((t) => t.length));
  for (const [table, n] of before) {
    const m = after.get(table) ?? 0;
    console.log(`  ${table.padEnd(width)}  ${String(n).padStart(6)} -> ${String(m).padStart(6)}${n === m ? "" : "  *"}`);
  }
}

// Runs every delete in the open transaction and returns the blob paths the deleted files used.
async function wipe(client: pg.Client): Promise<string[]> {
  await client.query(`SET LOCAL lock_timeout = '10s'`);

  const running = await client.query(`SELECT 1 FROM sync_logs WHERE status = 'running' LIMIT 1`);
  if (running.rowCount) throw new Error("A reindex is running (sync_logs.status = 'running'). Wait for it to finish.");

  await client.query(
    `CREATE TEMP TABLE keep_users ON COMMIT DROP AS
       SELECT id, lower(email) AS email FROM users WHERE lower(email) = ANY($1)`,
    [keep]
  );
  const found = (await client.query<{ email: string }>(`SELECT email FROM keep_users`)).rows.map((r) => r.email);
  const missing = keep.filter((e) => !found.includes(e));
  if (missing.length) throw new Error(`Accounts to keep not found: ${missing.join(", ")}`);

  const notAdmin = await client.query<{ email: string }>(
    `SELECT k.email FROM keep_users k
     WHERE NOT EXISTS (
       SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
       WHERE ur.user_id = k.id AND r.name = 'super_admin')`
  );
  if (notAdmin.rowCount) {
    throw new Error(`Accounts to keep are not super_admin: ${notAdmin.rows.map((r) => r.email).join(", ")}`);
  }

  const defaultGroups = await client.query(`SELECT 1 FROM file_groups WHERE is_default`);
  if (defaultGroups.rowCount !== 1) throw new Error(`Expected exactly one default file group, found ${defaultGroups.rowCount}`);

  const paths = (
    await client.query<{ storage_path: string }>(
      `SELECT DISTINCT storage_path FROM files WHERE storage_path IS NOT NULL ORDER BY storage_path`
    )
  ).rows.map((r) => r.storage_path);

  // Instances first: a trigger refuses to delete an activity that has signed-off occurrences.
  await client.query(`DELETE FROM activity_instances`);
  await client.query(`DELETE FROM activity_visibility_grants`);
  await client.query(`DELETE FROM activities`);
  await client.query(`DELETE FROM draft_documents`); // sessions, messages, edits cascade
  await client.query(`DELETE FROM draft_sessions`);
  await client.query(`DELETE FROM chat_sessions`); // messages, feedback cascade
  await client.query(`DELETE FROM chat_message_feedback`);
  await client.query(`DELETE FROM faq_sections`); // items, permissions cascade
  await client.query(`DELETE FROM files`); // chunks, index state, permissions, children cascade
  await client.query(`DELETE FROM file_groups WHERE NOT is_default`);
  await client.query(`DELETE FROM groups`); // members, grants cascade
  await client.query(`DELETE FROM sync_logs`);
  await client.query(`DELETE FROM auth_tokens`);
  // Profiles, roles, refresh tokens and memberships of the removed users cascade.
  await client.query(`DELETE FROM users WHERE id NOT IN (SELECT id FROM keep_users)`);

  if (renameTo) {
    await client.query(`UPDATE file_groups SET name = $1 WHERE is_default`, [renameTo]);
  }
  return paths;
}

function verify(before: Map<string, number>, after: Map<string, number>) {
  const problems: string[] = [];
  for (const table of EMPTIED) {
    if ((after.get(table) ?? 0) !== 0) problems.push(`${table} has ${after.get(table)} rows`);
  }
  for (const table of KEPT) {
    if (after.get(table) !== before.get(table)) problems.push(`${table} changed ${before.get(table)} -> ${after.get(table)}`);
  }
  if (after.get("users") !== keep.length) problems.push(`users has ${after.get("users")} rows`);
  if (after.get("profiles") !== keep.length) problems.push(`profiles has ${after.get("profiles")} rows`);
  if (after.get("file_groups") !== 1) problems.push(`file_groups has ${after.get("file_groups")} rows`);
  const known = new Set([...EMPTIED, ...KEPT, "users", "profiles", "file_groups", "user_roles", "refresh_tokens"]);
  for (const table of after.keys()) {
    if (!known.has(table)) problems.push(`${table} is not covered by this script`);
  }
  if (problems.length) throw new Error(`Unexpected result, rolled back:\n  ${problems.join("\n  ")}`);
}

const container = BlobServiceClient.fromConnectionString(env.AZURE_STORAGE_CONNECTION_STRING).getContainerClient(
  containerName
);
const blobs = await listBlobs(container);

console.log(`Target: ${url.hostname}/${database}, container ${containerName}`);
console.log(`Keeping: ${keep.join(", ")}`);
if (renameTo) console.log(`Default file group will be renamed to "${renameTo}"`);

const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();
let paths: string[];
try {
  await client.query("BEGIN");
  const before = await tableCounts(client);
  paths = await wipe(client);
  const after = await tableCounts(client);
  console.log("\nRows (before -> after):");
  printCounts(before, after);
  verify(before, after);

  const unknown = paths.filter((p) => !blobs.names.includes(p));
  console.log(`\nBlobs: ${blobs.names.length} in container (${(blobs.bytes / 1048576).toFixed(1)} MB) -> 0`);
  console.log(`  ${paths.length} referenced by files, ${unknown.length} of those already missing from storage`);

  if (!args.apply) {
    await client.query("ROLLBACK");
    console.log(`\nDry run, rolled back. Nothing was written. To wipe: --apply --confirm ${database}`);
    process.exit(0);
  }
  await client.query("COMMIT");
  console.log("\nDatabase committed.");
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  await client.end();
  throw err;
}

try {
  await client.query("VACUUM (ANALYZE)");
  console.log("Vacuumed.");
} finally {
  await client.end();
}

// Every file row is gone, so every blob in the container is orphaned: delete all of them,
// including any that were never referenced.
console.log(`\nDeleting ${blobs.names.length} blobs...`);
const failed = await deleteBlobs(container, blobs.names);
const left = await listBlobs(container);
if (failed.length || left.names.length) {
  console.error(`Blob cleanup incomplete: ${failed.length} failed, ${left.names.length} left in container.`);
  for (const f of failed) console.error(`  ${f}`);
  console.error("The database is already wiped. Run this script again with --apply to retry the blobs.");
  process.exit(1);
}
console.log("Container is empty. Done.");
