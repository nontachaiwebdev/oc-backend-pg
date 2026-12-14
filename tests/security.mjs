import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import pg from "pg";

// Run through `npm test`, which provides the temporary database and server.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

if (!process.env.DATABASE_URL?.endsWith("/oc_test_security")) throw new Error("refusing: not the test database");
const BASE = "http://127.0.0.1:4099";
const api = `${BASE}/api`;
const PASSWORD = "Fixture-pass-123";
let passed = 0;
let failed = 0;
const check = (name, ok, detail) => {
  if (ok) passed++;
  else {
    failed++;
    console.error(`FAIL ${name}${detail === undefined ? "" : `: ${detail}`}`);
  }
};

for (let i = 0; i < 100; i++) {
  try {
    if ((await fetch(`${BASE}/health`)).ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 200));
}

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const one = async (sql, params) => (await db.query(sql, params)).rows[0];

const perms = ["view_chat", "send_chat", "manage_chat", "manage_users", "manage_roles", "manage_settings", "manage_files",
  "manage_file_access", "manage_content_groups", "manage_groups", "manage_faq", "view_faq", "manage_activities",
  "view_sync_logs", "draft_documents"];
const permId = {};
for (const name of perms) permId[name] = (await one(`INSERT INTO permissions (name) VALUES ($1) RETURNING id`, [name])).id;
const roleId = {};
const roleDef = {
  super_admin: perms,
  admin: perms.filter((p) => !["manage_roles", "manage_settings", "manage_file_access", "view_sync_logs"].includes(p)),
  manager: ["view_chat", "send_chat", "manage_chat", "view_faq"],
  member: ["view_chat", "send_chat", "view_faq"],
  custom_high: ["manage_roles"],
};
for (const [name, list] of Object.entries(roleDef)) {
  roleId[name] = (await one(`INSERT INTO roles (name) VALUES ($1) RETURNING id`, [name])).id;
  for (const p of list) await db.query(`INSERT INTO role_permissions VALUES ($1, $2)`, [roleId[name], permId[p]]);
}
await db.query(readFileSync(`${ROOT}/db/migrations/0006_restrict_view_chat.sql`, "utf8"));
const holders = (await db.query(
  `SELECT r.name FROM roles r JOIN role_permissions rp ON rp.role_id=r.id WHERE rp.permission_id=$1 ORDER BY 1`, [permId.view_chat]
)).rows.map((r) => r.name).join(",");
check("view_chat only on admin roles", holders === "admin,super_admin", holders);

const hash = await bcrypt.hash(PASSWORD, 4);
const uid = {};
for (const [key, role] of [["sa", "super_admin"], ["admin", "admin"], ["m1", "member"], ["m2", "member"]]) {
  const email = `${key}@example.invalid`;
  uid[key] = (await one(`INSERT INTO users (email, password_hash, email_confirmed_at) VALUES ($1,$2,now()) RETURNING id`, [email, hash])).id;
  await db.query(`INSERT INTO profiles (id, email) VALUES ($1,$2)`, [uid[key], email]);
  await db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)`, [uid[key], roleId[role]]);
}
const group = (await one(`INSERT INTO file_groups (name, is_default) VALUES ('Fixture', true) RETURNING id`)).id;

const login = async (key, password = PASSWORD) => {
  const res = await fetch(`${api}/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `${key}@example.invalid`, password }),
  });
  const body = await res.json();
  return { status: res.status, token: body.access_token, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] };
};
const call = async (session, method, path, body) => {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: { Authorization: `Bearer ${session.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json };
};

const sa = await login("sa");
const admin = await login("admin");
const m1 = await login("m1");
const m2 = await login("m2");
check("fixtures log in", [sa, admin, m1, m2].every((s) => s.status === 200));

// 1. Chats
const m2Session = (await call(m2, "POST", "/chat/sessions", { title: "private" })).json.session.id;
check("member cannot list all chats", (await call(m1, "GET", "/chat/sessions?all=true")).status === 403);
check("member cannot list another user", (await call(m1, "GET", `/chat/sessions?user_id=${uid.m2}`)).status === 403);
check("member cannot read another chat", (await call(m1, "GET", `/chat/sessions/${m2Session}/messages`)).status === 404);
check("owner reads own chat", (await call(m2, "GET", `/chat/sessions/${m2Session}/messages`)).status === 200);
check("admin can list all chats", (await call(admin, "GET", "/chat/sessions?all=true")).status === 200);

// 2. Files
const upload = async (name, parent) => {
  const q = new URLSearchParams({ name, group_id: group, ...(parent ? { parent_id: parent } : {}) });
  const res = await fetch(`${api}/files/upload?${q}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${admin.token}`, "Content-Type": "application/octet-stream" },
    body: Buffer.from("PK-fixture"),
  });
  return (await res.json()).id;
};
const folder = (await call(admin, "POST", "/files/directories", { name: "Granted", group_id: group })).json.id;
await upload("granted.docx", folder);
await upload("secret.docx");
await db.query(`INSERT INTO file_permissions (file_id, user_id, access_level) VALUES ($1,$2,'view')`, [folder, uid.m1]);
const names = async (s) => (await call(s, "GET", "/templates")).json.files.map((f) => f.name).sort().join(",");
const download = async (s, source) => (await call(s, "POST", "/source-files/download", { source })).status;
check("member sees only granted templates", (await names(m1)) === "granted.docx", await names(m1));
check("member without grants sees none", (await names(m2)) === "", await names(m2));
check("manage_files sees all templates", (await names(admin)) === "granted.docx,secret.docx", await names(admin));
check("granted download through folder", (await download(m1, "Root/granted.docx")) === 200);
check("ungranted download blocked", (await download(m1, "secret.docx")) === 404);
check("no-grant user blocked", (await download(m2, "granted.docx")) === 404);
check("manage_files can download", (await download(admin, "secret.docx")) === 200);
const resolveSource = async (s, source) => call(s, "POST", "/source-files/resolve", { source });
const resolved = await resolveSource(m1, "Root/granted.docx");
check("source resolves to a granted file", resolved.status === 200 && resolved.json.name === "granted.docx"
  && typeof resolved.json.id === "string" && resolved.json.ambiguous === false, JSON.stringify(resolved));
check("ungranted source does not resolve", (await resolveSource(m1, "secret.docx")).status === 404);
check("no-grant user cannot resolve", (await resolveSource(m2, "granted.docx")).status === 404);

// 2b. File explorer: without manage_files, only grants and the folders above them
const deep = (await call(admin, "POST", "/files/directories", { name: "Deep", group_id: group })).json.id;
const inner = (await call(admin, "POST", "/files/directories", { name: "Inner", group_id: group, parent_id: deep })).json.id;
const only = await upload("only.docx", inner);
const hidden = await upload("hidden.docx", inner);
await db.query(`INSERT INTO file_permissions (file_id, user_id, access_level) VALUES ($1,$2,'view')`, [only, uid.m1]);
const list = async (s, parent) =>
  (await call(s, "GET", `/files?group_id=${group}${parent ? `&parent_id=${parent}` : ""}`)).json.map((f) => f.name).sort().join(",");
const tree = async (s) => (await call(s, "GET", `/files/tree?group_id=${group}`)).json.map((f) => f.name).sort().join(",");
check("member root lists only paths to grants", (await list(m1)) === "Deep,Granted", await list(m1));
check("member sees only the granted file in a folder", (await list(m1, inner)) === "only.docx", await list(m1, inner));
check("member sees all of a granted folder", (await list(m1, folder)) === "granted.docx", await list(m1, folder));
check("member without grants lists nothing", (await list(m2)) === "", await list(m2));
check("manage_files lists everything", (await list(admin, inner)) === "hidden.docx,only.docx", await list(admin, inner));
check("member tree is filtered", (await tree(m1)) === "Deep,Granted,Inner,granted.docx,only.docx", await tree(m1));
const crumbs = async (s, id) => (await call(s, "GET", `/files/${id}/breadcrumbs`)).json.map((f) => f.name).join("/");
check("member breadcrumbs to a grant", (await crumbs(m1, only)) === "Deep/Inner/only.docx", await crumbs(m1, only));
check("member breadcrumbs of a hidden file are empty", (await crumbs(m1, hidden)) === "", await crumbs(m1, hidden));
check("member reads a granted entry", (await call(m1, "GET", `/files/${only}`)).status === 200);
check("member reads a folder above a grant", (await call(m1, "GET", `/files/${deep}`)).status === 200);
check("member cannot read a hidden entry", (await call(m1, "GET", `/files/${hidden}`)).status === 404);
const lookup = (await call(m1, "GET", `/files/lookup?ids=${only},${hidden}`)).json.map((f) => f.name).join(",");
check("member lookup is filtered", lookup === "only.docx", lookup);
const content = async (s, id) => (await call(s, "GET", `/files/${id}/content`)).status;
const grantedFile = (await call(admin, "GET", `/files?group_id=${group}&parent_id=${folder}`)).json[0].id;
check("member opens a granted file", (await content(m1, only)) === 200);
check("member opens a file in a granted folder", (await content(m1, grantedFile)) === 200);
check("member cannot open a hidden file", (await content(m1, hidden)) === 404);
check("member without grants cannot open", (await content(m2, only)) === 404);
check("manage_files opens anything", (await content(admin, hidden)) === 200);
const groupCount = async (s) => (await call(s, "GET", "/file-groups")).json.length;
check("member sees groups holding grants", (await groupCount(m1)) === 1);
check("member without grants sees no groups", (await groupCount(m2)) === 0);
check("member cannot rename", (await call(m1, "PATCH", `/files/${only}`, { name: "x.docx" })).status === 403);
check("member cannot delete", (await call(m1, "DELETE", `/files/${only}`)).status === 403);
check("member cannot create folders", (await call(m1, "POST", "/files/directories", { name: "X", group_id: group })).status === 403);

// 2c. File relations: two-way, same group only, filtered by grants
const relate = async (s, id, ids) => (await call(s, "POST", `/files/${id}/relations`, { related_file_ids: ids })).status;
const related = async (s, id) => {
  const res = await call(s, "GET", `/files/${id}/relations`);
  return res.status === 200 ? res.json.map((f) => f.name).sort().join(",") : res.status;
};
check("admin relates files", (await relate(admin, only, [hidden, grantedFile])) === 201);
check("relating again is idempotent", (await relate(admin, only, [hidden])) === 201);
check("relations listed from the source", (await related(admin, only)) === "granted.docx,hidden.docx", await related(admin, only));
check("relations listed from the other side", (await related(admin, hidden)) === "only.docx", await related(admin, hidden));
check("member sees only granted related files", (await related(m1, only)) === "granted.docx", await related(m1, only));
check("member cannot list relations of a hidden file", (await related(m1, hidden)) === 404);
check("member cannot add relations", (await relate(m1, only, [grantedFile])) === 403);
check("member cannot remove relations", (await call(m1, "DELETE", `/files/${only}/relations/${hidden}`)).status === 403);
check("cannot relate a file to itself", (await relate(admin, only, [only])) === 400);
check("cannot relate a folder", (await relate(admin, only, [inner])) === 400);
check("cannot relate from a folder", (await relate(admin, inner, [only])) === 404);
const otherGroup = (await one(`INSERT INTO file_groups (name) VALUES ('Other') RETURNING id`)).id;
const foreign = (await one(
  `INSERT INTO files (name, is_directory, group_id, storage_path, mime_type, size_bytes, uploaded_by)
   VALUES ('foreign.docx', false, $1, 'x/y/foreign.docx', 'application/octet-stream', 1, $2) RETURNING id`,
  [otherGroup, uid.admin]
)).id;
check("cannot relate across file groups", (await relate(admin, only, [foreign])) === 400);
check("database rejects cross-group relations", await db
  .query(`INSERT INTO file_relations (file_id, related_file_id, group_id) VALUES (LEAST($1::uuid,$2::uuid), GREATEST($1::uuid,$2::uuid), $3)`, [only, foreign, group])
  .then(() => false, () => true));
check("remove a relation from the other side", (await call(admin, "DELETE", `/files/${hidden}/relations/${only}`)).status === 200);
check("removed relation is gone both ways", (await related(admin, only)) === "granted.docx", await related(admin, only));
const temp = await upload("temp.docx");
await relate(admin, only, [temp]);
await call(admin, "DELETE", `/files/${temp}`);
check("deleting a file removes its relations", (await related(admin, only)) === "granted.docx", await related(admin, only));
await db.query(`DELETE FROM files WHERE id = $1`, [foreign]);

// 2d. File history: every change is recorded, newest first, manage_files only
const history = async (s, id) => {
  const res = await call(s, "GET", `/files/${id}/history`);
  return res.status === 200 ? res.json : res.status;
};
const actions = (events) => events.map((e) => e.action).join(",");
const onlyHistory = await history(admin, only);
check("history records created and relations, newest first",
  actions(onlyHistory) === "relation_removed,relation_added,relation_removed,relation_added,relation_added,created",
  actions(onlyHistory));
check("history removal by delete names the deleted file",
  onlyHistory[0].details.related_file_name === "temp.docx" && onlyHistory[0].details.reason === "related_file_deleted",
  JSON.stringify(onlyHistory[0].details));
check("history names the actor", onlyHistory[0].actor?.email === "admin@example.invalid", JSON.stringify(onlyHistory[0].actor));
check("relation history is on both sides", actions(await history(admin, hidden)) === "relation_removed,relation_added,created",
  actions(await history(admin, hidden)));
check("member without access cannot read history", (await history(m2, only)) === 404);
check("member cannot read history of a hidden file", (await history(m1, hidden)) === 404);
const memberHistory = await history(m1, only);
check("member history leaves out relations to files they can't open",
  actions(memberHistory) === "relation_added,created" && memberHistory[0].details.related_file_name === "granted.docx",
  JSON.stringify(memberHistory));
check("member history keeps folders they can browse", memberHistory[1].details.parent_name === "Inner",
  JSON.stringify(memberHistory[1].details));
const secretDir = (await call(admin, "POST", "/files/directories", { name: "SecretDir", group_id: group })).json.id;
const moved = await upload("moved.docx", secretDir);
await call(admin, "PATCH", `/files/${moved}`, { parent_id: deep });
await db.query(`INSERT INTO file_permissions (file_id, user_id, access_level) VALUES ($1,$2,'view')`, [moved, uid.m1]);
const movedHistory = await history(m1, moved);
const movedEvent = movedHistory.find((e) => e.action === "moved")?.details;
const createdEvent = movedHistory.find((e) => e.action === "created")?.details;
check("member history hides folders they can't browse",
  movedEvent?.from_parent_name === null && movedEvent?.from_parent_id === null && movedEvent?.from_parent_hidden === true
    && movedEvent?.to_parent_name === "Deep" && !movedEvent?.to_parent_hidden
    && createdEvent?.parent_name === null && createdEvent?.parent_hidden === true,
  JSON.stringify(movedHistory));
check("manage_files history is not redacted",
  (await history(admin, moved)).find((e) => e.action === "moved")?.details.from_parent_name === "SecretDir");
await call(admin, "DELETE", `/files/${moved}`);
await call(admin, "DELETE", `/files/${secretDir}`);

const hist = await upload("hist.docx");
await call(admin, "PATCH", `/files/${hist}`, { name: "hist-2.docx" });
await call(admin, "PATCH", `/files/${hist}`, { parent_id: inner });
await call(admin, "PATCH", `/files/${hist}`, { name: "hist-2.docx" });
await fetch(`${api}/files/${hist}/content`, {
  method: "PUT",
  headers: { Authorization: `Bearer ${admin.token}`, "Content-Type": "application/octet-stream" },
  body: Buffer.from("PK-fixture-longer"),
});
await call(admin, "DELETE", `/files/${hist}`);
const histEvents = await history(admin, hist);
check("history covers rename, move, content and delete; a no-op rename logs nothing",
  actions(histEvents) === "deleted,content_updated,moved,renamed,created", actions(histEvents));
const byAction = Object.fromEntries(histEvents.map((e) => [e.action, e.details]));
check("rename keeps old and new name", byAction.renamed?.from === "hist.docx" && byAction.renamed?.to === "hist-2.docx",
  JSON.stringify(byAction.renamed));
check("move names both folders", byAction.moved?.from_parent_name === null && byAction.moved?.to_parent_name === "Inner",
  JSON.stringify(byAction.moved));
check("content update keeps both sizes",
  Number(byAction.content_updated?.size_before) === 10 && Number(byAction.content_updated?.size_after) === 17,
  JSON.stringify(byAction.content_updated));
check("deleted file keeps its history", byAction.deleted?.name === "hist-2.docx", JSON.stringify(byAction.deleted));

const histFolder = (await call(admin, "POST", "/files/directories", { name: "HistFolder", group_id: group })).json.id;
const histChild = await upload("child.docx", histFolder);
await call(admin, "DELETE", `/files/${histFolder}`);
check("deleting a folder logs its contents", actions(await history(admin, histChild)) === "deleted,created",
  actions(await history(admin, histChild)));
const ensured = (await call(admin, "POST", "/files/directories/ensure", { group_id: group, paths: ["E1/E2", "Deep"] })).json.directories;
check("folder upload logs only new folders",
  actions(await history(admin, ensured["E1/E2"])) === "created" && actions(await history(admin, ensured.Deep)) === "created",
  actions(await history(admin, ensured.Deep)));
await call(admin, "POST", "/files/batch-delete", { ids: [ensured.E1] });

// 2e. File owners: several per file, only users who can reach the file, a label only
const candidates = async (s, id) => {
  const res = await call(s, "GET", `/files/${id}/owner-candidates`);
  return res.status === 200 ? res.json.map((u) => u.email.split("@")[0]).sort().join(",") : res.status;
};
const owners = async (s, id) => {
  const res = await call(s, "GET", `/files/${id}/owners`);
  return res.status === 200 ? res.json : res.status;
};
const ownerNames = (list) => list.map((u) => u.email.split("@")[0]).sort().join(",");
const addOwners = async (s, id, ids) => call(s, "POST", `/files/${id}/owners`, { user_ids: ids });
check("owner candidates are users who reach the file", (await candidates(admin, only)) === "admin,m1,sa", await candidates(admin, only));
check("owner candidates exclude users without access", (await candidates(admin, hidden)) === "admin,sa", await candidates(admin, hidden));
check("member cannot list owner candidates", (await candidates(m1, only)) === 403);
check("admin adds several owners", (await addOwners(admin, only, [uid.m1, uid.sa])).status === 201);
check("adding an owner again is idempotent", (await addOwners(admin, only, [uid.m1])).json.added === 0);
check("cannot make a user without access owner", (await addOwners(admin, only, [uid.m2])).status === 400);
check("cannot make owner of a file the user can't reach", (await addOwners(admin, hidden, [uid.m1])).status === 400);
check("member cannot add owners", (await addOwners(m1, only, [uid.m1])).status === 403);
check("member cannot remove owners", (await call(m1, "DELETE", `/files/${only}/owners/${uid.sa}`)).status === 403);
check("member with access sees owners", ownerNames(await owners(m1, only)) === "m1,sa", JSON.stringify(await owners(m1, only)));
check("member cannot see owners of a hidden file", (await owners(m1, hidden)) === 404);
check("member without grants cannot see owners", (await owners(m2, only)) === 404);
await db.query(`DELETE FROM file_permissions WHERE file_id = $1 AND user_id = $2`, [only, uid.m1]);
check("owner who lost access is flagged",
  (await owners(admin, only)).find((u) => u.id === uid.m1)?.has_access === false, JSON.stringify(await owners(admin, only)));
await db.query(`INSERT INTO file_permissions (file_id, user_id, access_level) VALUES ($1,$2,'view')`, [only, uid.m1]);
check("remove an owner", (await call(admin, "DELETE", `/files/${only}/owners/${uid.sa}`)).json.removed === 1);
check("removed owner is gone", ownerNames(await owners(admin, only)) === "m1", ownerNames(await owners(admin, only)));
const ownerHistory = await history(admin, only);
check("owner changes are in the history", actions(ownerHistory.slice(0, 3)) === "owner_removed,owner_added,owner_added",
  actions(ownerHistory));
check("owner history names the user", ownerHistory[0].details.user_name === "sa@example.invalid",
  JSON.stringify(ownerHistory[0].details));
await db.query(`DELETE FROM file_owners`);

await db.query(`DELETE FROM file_relations`);

await db.query(`DELETE FROM file_permissions WHERE file_id = $1`, [only]);

// 3. Escalation
const roles = (...names) => ({ role_ids: names.map((n) => roleId[n]) });
check("admin cannot self-promote", (await call(admin, "PUT", `/users/${uid.admin}/roles`, roles("admin", "super_admin"))).status === 403);
check("admin cannot promote member", (await call(admin, "PUT", `/users/${uid.m1}/roles`, roles("member", "super_admin"))).status === 403);
check("admin cannot grant higher custom role", (await call(admin, "PUT", `/users/${uid.m1}/roles`, roles("member", "custom_high"))).status === 403);
check("admin cannot get super admin recovery link", (await call(admin, "POST", `/users/${uid.sa}/recovery-link`)).status === 403);
check("admin cannot edit super admin", (await call(admin, "PATCH", `/users/${uid.sa}`, { status: "suspended" })).status === 403);
check("admin cannot delete super admin", (await call(admin, "DELETE", `/users/${uid.sa}`)).status === 403);
check("admin cannot strip super admin", (await call(admin, "PUT", `/users/${uid.sa}/roles`, roles("member"))).status === 403);
check("admin can assign equal role", (await call(admin, "PUT", `/users/${uid.m1}/roles`, roles("member", "manager"))).status === 200);
check("admin can restore role", (await call(admin, "PUT", `/users/${uid.m1}/roles`, roles("member"))).status === 200);
check("super admin can promote", (await call(sa, "PUT", `/users/${uid.m1}/roles`, roles("member", "custom_high"))).status === 200);
check("super admin can demote", (await call(sa, "PUT", `/users/${uid.m1}/roles`, roles("member"))).status === 200);

// 4. Suspension
const link = await call(admin, "POST", `/users/${uid.m2}/recovery-link`);
check("admin gets member recovery link", link.status === 200);
const linkToken = new URLSearchParams(link.json.action_link.split("#")[1]).get("token");
const post = (path, body) => fetch(`${api}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
check("cannot deactivate self", (await call(admin, "PATCH", `/users/${uid.admin}`, { status: "inactive" })).status === 400);
for (const status of ["suspended", "inactive"]) {
  check(`set ${status}`, (await call(admin, "PATCH", `/users/${uid.m2}`, { status })).status === 200);
  check(`${status}: access token rejected`, (await call(m2, "GET", "/auth/me")).status === 401);
  check(`${status}: login rejected`, (await login("m2")).status === 401);
  check(`${status}: link verify rejected`, (await post("/auth/token/verify", { token: linkToken })).status === 400);
  check(`${status}: link accept rejected`, (await post("/auth/token/accept", { token: linkToken, password: "Changed-pass-123" })).status === 400);
}
check("reactivate", (await call(admin, "PATCH", `/users/${uid.m2}`, { status: "active" })).status === 200);
const refreshOld = await fetch(`${api}/auth/refresh`, { method: "POST", headers: { Cookie: m2.cookie, "X-Requested-With": "oc-app" } });
check("old session stays revoked", refreshOld.status === 401, refreshOld.status);
const m2Again = await login("m2");
check("password unchanged and login works", m2Again.status === 200, m2Again.status);
check("recovery link still usable after reactivation", (await post("/auth/token/verify", { token: linkToken })).status === 200);

// 5. Sign-off
const type = (await one(`INSERT INTO activity_types (code,name,color) VALUES ('T','T','#000000') RETURNING id`)).id;
const activity = (await call(admin, "POST", "/activities", { name: "Audit", type_id: type, responsible_role: "x", frequency: "monthly", recur_day: 1 })).json.id;
const ack = (s, status, note) => call(s, "POST", "/activities/acknowledge", { activity_id: activity, due_date: "2026-01-01", status, note });
check("member signs off", (await ack(m1, "done", "first")).status === 200);
check("other member cannot overwrite", (await ack(m2Again, "done", "tampered")).status === 403);
check("member cannot reopen", (await ack(m2Again, "in_progress")).status === 403);
const row = await one(`SELECT completed_by, note FROM activity_instances WHERE activity_id=$1`, [activity]);
check("signer and note preserved", row.completed_by === uid.m1 && row.note === "first");
check("activity admin can change", (await ack(admin, "in_progress")).status === 200);

// 6. AI limit. No AI keys are configured, so an allowed call stops at 503 without spending anything.
const m1Session = (await call(m1, "POST", "/chat/sessions", {})).json.session.id;
const statuses = [];
for (let i = 0; i < 61; i++) statuses.push((await call(m1, "POST", `/chat/sessions/${m1Session}/messages`, { message: "hi" })).status);
check("60 AI calls allowed", statuses.slice(0, 60).every((s) => s === 503), [...new Set(statuses.slice(0, 60))]);
check("61st AI call limited", statuses[60] === 429, statuses[60]);
const otherSession = (await call(m2Again, "POST", "/chat/sessions", {})).json.session.id;
check("limit is per user", (await call(m2Again, "POST", `/chat/sessions/${otherSession}/messages`, { message: "hi" })).status === 503);

// FAQ form has no group picker
const faqSection = await call(admin, "POST", "/faq/sections", { title: "No group" });
check("FAQ section without a group uses the default", faqSection.status === 201 && faqSection.json.group_id === group, faqSection.status);

// 7. Nightly reindex
const { isNightlyDue } = await import("../src/rag/nightly.ts");
const { startReindex } = await import("../src/rag/reindex.ts");
const { closePool } = await import("../src/db/pool.ts");
const { sourcesOf } = await import("../src/rag/chain.ts");
const refs = sourcesOf([
  { metadata: { file_id: "a", source: "R/a.docx" } }, { metadata: { file_id: "b", source: "R/b.docx" } },
  { metadata: { file_id: "a", source: "R/a.docx" } }, { metadata: { source: "no-id.docx" } },
]);
check("chat sources carry file ids, one per file", JSON.stringify(refs)
  === JSON.stringify([{ file_id: "a", source: "R/a.docx" }, { file_id: "b", source: "R/b.docx" }]), JSON.stringify(refs));
check("nightly due at 04:00 in winter", isNightlyDue(new Date("2026-01-15T03:00:10Z"), "04:00", null));
check("nightly due at 04:00 in summer", isNightlyDue(new Date("2026-07-15T02:00:10Z"), "04:00", "2026-07-14"));
check("nightly runs once per day", !isNightlyDue(new Date("2026-07-15T02:00:40Z"), "04:00", "2026-07-15"));
check("nightly waits for its time", !isNightlyDue(new Date("2026-07-15T02:01:00Z"), "04:00", null));
const noEmbedder = { embedQuery: async () => [], embedDocuments: async () => [] };
const run = await startReindex("schedule", { embedder: noEmbedder, onlyFileIds: [] });
await run.done.catch(() => undefined);
const log = await one(`SELECT "trigger" FROM sync_logs WHERE id = $1`, [run.logId]);
check("nightly runs are logged", log?.trigger === "schedule", log?.trigger);
await closePool();

await db.end();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
