// People live exclusively in the directory selected by the space registry.
import Database from "better-sqlite3";
import path from "node:path";

export const LEVEL_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function withPeopleDb(dir, operation) {
  const db = new Database(path.join(dir, "people.sqlite"));
  try {
    db.pragma("secure_delete = ON");
    db.exec(`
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
    return operation(db);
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
  records: (db, person) => db.prepare("DELETE FROM records WHERE person = ?").run(person).changes,
  conversations: (db, person) => db.prepare("DELETE FROM conversations WHERE person = ?").run(person).changes,
};

function forgetPerson(db, person) {
  const layers = db.transaction(() => Object.fromEntries(
    Object.entries(forgetLayers).map(([name, forget]) => [name, forget(db, person)])
  )).immediate();

  // Even a zero-count retry must finish cleanup if a reader pinned the WAL.
  // VACUUM itself writes frames, so truncate after it commits.
  db.exec("VACUUM");
  const [checkpoint] = db.pragma("wal_checkpoint(TRUNCATE)");
  if (checkpoint.busy) return [503, { error: "checkpoint busy, retry forget" }];
  return [200, { person, layers }];
}

export function peopleRequest(dir, grant, method, rest, params, body) {
  const [, rawPerson, resource, rawKey] = rest;
  if (rest.length === 2 && method === "DELETE") {
    if (!grant.admin && !grant.write_levels.length) return forbidden;
    const person = opaque(rawPerson);
    return withPeopleDb(dir, db => forgetPerson(db, person));
  }
  const records = resource === "records";
  if (rest.length !== 3 && !(records && rest.length === 4)) return missing;
  if (!records && resource !== "conversations") return missing;
  const person = opaque(rawPerson);
  const key = rawKey === undefined ? null : opaque(rawKey);
  const canWrite = level => grant.admin || grant.write_levels.includes(level);
  // A null filter means operator access. An empty grant reads zero rows.
  const levels = grant.admin ? null : JSON.stringify(grant.read_levels);
  const readable = "(? IS NULL OR level IN (SELECT value FROM json_each(?)))";

  if (method === "GET") {
    if (!records) {
      const [from, to] = dateRange(params);
      return withPeopleDb(dir, db => [200, {
        conversations: db.prepare(`SELECT id, day, started_at, text, level FROM conversations
          WHERE person = ? AND day BETWEEN ? AND ? AND ${readable}
          ORDER BY day, julianday(started_at), id`).all(person, from, to, levels, levels),
      }]);
    }
    return withPeopleDb(dir, db => {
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
      return withPeopleDb(dir, db => {
        const result = db.prepare(`INSERT INTO conversations(person, day, started_at, text, level)
          VALUES (?, ?, ?, ?, ?)`).run(person, day, started_at, text, level);
        return [201, { id: result.lastInsertRowid }];
      });
    }
    if (!Object.hasOwn(body, "value")) badRequest();
  }

  // Lock before checking the old level so a relabel cannot bypass write grants.
  return withPeopleDb(dir, db => db.transaction(() => {
    const old = db.prepare("SELECT level FROM records WHERE person = ? AND key = ?").get(person, key);
    if (old && !canWrite(old.level)) return forbidden;
    if (remove) {
      if (!old) return missing;
      db.prepare("DELETE FROM records WHERE person = ? AND key = ?").run(person, key);
      return [200, { deleted: true }];
    }
    db.prepare(`INSERT INTO records(person, key, level, value) VALUES (?, ?, ?, ?)
      ON CONFLICT(person, key) DO UPDATE SET level = excluded.level, value = excluded.value`)
      .run(person, key, body.level, JSON.stringify(body.value));
    return [200, { stored: true }];
  }).immediate());
}
