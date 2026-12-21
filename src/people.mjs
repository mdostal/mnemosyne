// People live exclusively in the directory selected by the space registry.
import { initSearch, indexPerson, removeSearch, searchPerson } from "./people-search.mjs";
import Database from "better-sqlite3";
import path from "node:path";

export const LEVEL_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

async function openPeopleDb(dir, backend, operation) {
  const db = new Database(path.join(dir, "people.sqlite"));
  try {
    db.pragma("secure_delete = ON");
    db.exec(`
      CREATE TABLE IF NOT EXISTS links (
        source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
        since TEXT NOT NULL, level TEXT NOT NULL,
        PRIMARY KEY (source, target, kind, level)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS links_target ON links(target);
      CREATE TABLE IF NOT EXISTS records (
        person TEXT NOT NULL, key TEXT NOT NULL, level TEXT NOT NULL,
        value TEXT NOT NULL, PRIMARY KEY (person, key)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY, person TEXT NOT NULL, day TEXT NOT NULL,
        started_at TEXT NOT NULL, text TEXT NOT NULL, level TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS person_day ON conversations(person, day);
    `);
    initSearch(db, backend.endpoint);
    return await operation(db);
  } catch (error) {
    if (error.status === 400) throw error;
    // Provider errors can include input text. Never forward them to logs.
    return [503, { error: "people store unavailable" }];
  } finally {
    db.close();
  }
}

function badRequest() {
  throw Object.assign(new Error("invalid person request"), { status: 400 });
}

function opaque(segment) {
  let value;
  try {
    value = decodeURIComponent(segment);
  } catch {
    badRequest();
  }
  if (!value || /[/\0]/.test(value) || [...value].length > 128) badRequest();
  return value;
}

function validDay(day) {
  return typeof day === "string" && /^\d{4}-\d\d-\d\d$/.test(day) &&
    Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day);
}

function dateRange(params) {
  const day = params.get("day");
  const from = params.get("from");
  const to = params.get("to");
  if ([day, from, to].some(d => d !== null && !validDay(d)) ||
      (day && (from || to)) || (from && to && from > to)) badRequest();
  return [day ?? from ?? "0000-01-01", day ?? to ?? "9999-12-31"];
}

const missing = [404, { error: "not found" }];
const forbidden = [403, { error: "write level denied" }];

// Each layer uses the same space database and returns its own removal count.
const forgetLayers = {
  links: (db, person) => db.prepare("DELETE FROM links WHERE source = ? OR target = ?")
    .run("person:" + person, "person:" + person).changes,
  search: removeSearch,
  records: (db, person) => db.prepare("DELETE FROM records WHERE person = ?").run(person).changes,
  conversations: (db, person) => db.prepare("DELETE FROM conversations WHERE person = ?").run(person).changes,
};

async function forgetPerson(db, person, backend) {
  const points = await backend.remote?.remove(person);
  const layers = db.transaction(() => Object.fromEntries(
    Object.entries(forgetLayers).map(([name, forget]) => [name, forget(db, person, points)])
  )).immediate();

  // Even a zero-count retry must finish cleanup if a reader pinned the WAL.
  // VACUUM itself writes frames, so truncate after it commits.
  db.exec("VACUUM");
  const [checkpoint] = db.pragma("wal_checkpoint(TRUNCATE)");
  if (checkpoint.busy) return [503, { error: "checkpoint busy, retry forget" }];
  return [200, { person, layers }];
}

function nodeType(node) {
  if (typeof node !== "string" || !node.isWellFormed()) badRequest();
  const match = /^(person|company|file|conversation):([^/\0]{1,128})$/u.exec(node);
  // Dot segments cannot be addressed by the person DELETE route.
  if (!match || match[2] === "." || match[2] === "..") badRequest();
  return match[1];
}

// Nodes are just endpoints. Deleting the last edge leaves no node to scrub.
function linkRequest(db, grant, method, params, body) {
  if (method === "GET") {
    const node = params.get("node");
    if (!node && !grant.admin) return [403, { error: "node required" }];
    if (node !== null) nodeType(node);
    const levels = grant.admin ? null : JSON.stringify(grant.read_levels);
    const links = db.prepare(`SELECT source AS "from", target AS "to", kind, since, level
      FROM links WHERE (@node IS NULL OR source = @node OR target = @node)
      AND (@levels IS NULL OR level IN (SELECT value FROM json_each(@levels)))
      ORDER BY source, target, kind, level`).all({ node, levels });
    return [200, { links }];
  }
  if (method !== "POST" && method !== "DELETE") return missing;
  const { from, to, kind, level, since } = body ?? {};
  const pair = [nodeType(from), nodeType(to)].sort().join("-");
  if (!["company-person", "file-person", "conversation-person", "company-file"].includes(pair) ||
      typeof kind !== "string" || !LEVEL_RE.test(kind) ||
      typeof level !== "string" || !LEVEL_RE.test(level)) badRequest();
  if (!grant.admin && !grant.write_levels.includes(level)) return forbidden;

  // Preserve the caller's orientation but match the same edge either way.
  const match = "kind = @kind AND level = @level AND " +
    "((source = @from AND target = @to) OR (source = @to AND target = @from))";
  const edge = { from, to, kind, level };
  if (method === "DELETE") {
    const { changes } = db.prepare("DELETE FROM links WHERE " + match).run(edge);
    return [200, { removed: changes }];
  }
  if (!validDay(since)) badRequest();
  return db.transaction(() => {
    if (db.prepare("SELECT 1 FROM links WHERE " + match).get(edge)) {
      return [409, { error: "link already exists" }];
    }
    db.prepare("INSERT INTO links(source,target,kind,level,since) VALUES (?,?,?,?,?)")
      .run(from, to, kind, level, since);
    return [201, { ...edge, since }];
  }).immediate();
}

export function peopleRequest(dir, grant, method, rest, params, body, backend) {
  const withPeopleDb = operation => openPeopleDb(dir, backend, operation);
  if (rest[0] === "links") return withPeopleDb(db => linkRequest(db, grant, method, params, body));
  const [, rawPerson, resource, rawKey] = rest;
  if (rest.length === 2 && method === "DELETE") {
    if (!grant.admin && !grant.write_levels.length) return forbidden;
    const person = opaque(rawPerson);
    return withPeopleDb(db => forgetPerson(db, person, backend));
  }
  const records = resource === "records";
  if (rest.length !== 3 && !(records && rest.length === 4)) return missing;
  const search = resource === "search" && method === "POST";
  if (!records && resource !== "conversations" && !search) return missing;
  const person = opaque(rawPerson);
  const key = rawKey === undefined ? null : opaque(rawKey);
  const canWrite = level => grant.admin || grant.write_levels.includes(level);
  // A null filter means operator access. An empty grant reads zero rows.
  const levels = grant.admin ? null : JSON.stringify(grant.read_levels);
  const readable = "(? IS NULL OR level IN (SELECT value FROM json_each(?)))";

  if (search) return withPeopleDb(db => searchPerson(db, person, levels, body, backend));

  // Keep source rows and FTS/embedded vectors atomic even when embedding fails.
  const write = operation => withPeopleDb(async db => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = await operation(db);
      if (result[0] < 300 && method !== "DELETE") await indexPerson(db, person, backend);
      if (!backend.current()) return [401, { error: "revoked key" }];
      db.exec("COMMIT");
      return result;
    } finally {
      if (db.inTransaction) db.exec("ROLLBACK");
    }
  });

  if (method === "GET") {
    if (!records) {
      const [from, to] = dateRange(params);
      return withPeopleDb(db => [200, {
        conversations: db.prepare(`SELECT id, day, started_at, text, level FROM conversations
          WHERE person = ? AND day BETWEEN ? AND ? AND ${readable}
          ORDER BY day, julianday(started_at), id`).all(person, from, to, levels, levels),
      }]);
    }
    return withPeopleDb(db => {
      if (key !== null) {
        const row = db.prepare(`SELECT level, value FROM records
          WHERE person = ? AND key = ? AND ${readable}`).get(person, key, levels, levels);
        return row ? [200, { level: row.level, value: JSON.parse(row.value) }] : missing;
      }
      const rows = db.prepare(`SELECT key, level, value FROM records
        WHERE person = ? AND ${readable} ORDER BY key`).all(person, levels, levels);
      return [200, { records: rows.map(row => ({ ...row, value: JSON.parse(row.value) })) }];
    });
  }

  const remove = records && key !== null && method === "DELETE";
  if (!remove) {
    if (records ? method !== "PUT" || key === null : method !== "POST") return missing;
    if (typeof body?.level !== "string" || !LEVEL_RE.test(body.level)) badRequest();
    if (!canWrite(body.level)) return forbidden;
    if (!records) {
      const { day, started_at, text, level } = body;
      if (!validDay(day) || typeof started_at !== "string" || !Number.isFinite(Date.parse(started_at)) ||
          typeof text !== "string" || text.includes("\0")) badRequest();
      return write(db => {
        const result = db.prepare(`INSERT INTO conversations(person, day, started_at, text, level)
          VALUES (?, ?, ?, ?, ?)`).run(person, day, started_at, text, level);
        db.prepare(`INSERT INTO person_fts(content,person,level,chat,point)
          VALUES (?,?,?,?,lower(hex(randomblob(16))))`).run(text, person, level, result.lastInsertRowid);
        return [201, { id: result.lastInsertRowid }];
      });
    }
    if (!Object.hasOwn(body, "value")) badRequest();
  }

  // Lock before checking the old level so a relabel cannot bypass write grants.
  return write(async db => {
    const old = db.prepare("SELECT level FROM records WHERE person = ? AND key = ?").get(person, key);
    if (old && !canWrite(old.level)) return forbidden;
    // Reuse a point on replacement so a failed embedding never deletes the old vector.
    let point;
    if (old) {
      point = db.prepare("SELECT point FROM person_fts WHERE person = ? AND record_key = ?").pluck().get(person, key);
      if (remove && point) await backend.remote?.remove(person, point);
      db.prepare("DELETE FROM person_fts WHERE person = ? AND record_key = ?").run(person, key);
    }
    if (remove) {
      if (!old) return missing;
      db.prepare("DELETE FROM records WHERE person = ? AND key = ?").run(person, key);
      return [200, { deleted: true }];
    }
    db.prepare(`INSERT INTO records(person, key, level, value) VALUES (?, ?, ?, ?)
      ON CONFLICT(person, key) DO UPDATE SET level = excluded.level, value = excluded.value`)
      .run(person, key, body.level, JSON.stringify(body.value));
    db.prepare(`INSERT INTO person_fts(content,person,level,record_key,point)
      VALUES (?,?,?,?,coalesce(?,lower(hex(randomblob(16)))))`)
      .run(key + " " + JSON.stringify(body.value), person, body.level, key, point ?? null);
    return [200, { stored: true }];
  });
}
