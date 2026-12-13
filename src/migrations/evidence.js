// Was a migration applied to THIS database? Read-only evidence for `npm run db:baseline`.
//
// Each migration's DDL is parsed for the objects it creates or drops (tables, columns, indexes, named
// constraints, functions, triggers). Replaying all migrations in order gives the final owner of each
// object: a column added by 016 and dropped by 019 is expected by neither 016 nor 019 to EXIST, but 019
// expects it to be GONE. Each migration's expectations are then checked against the live catalogue:
//   present  every expectation holds          -> safe to record as applied
//   absent   none holds                       -> not applied; `db:migrate` will run it
//   partial  some hold                         -> needs a person: never recorded automatically
//   unknown  nothing checkable (data-only)    -> decided by its neighbours, reported as such
// Data changes (UPDATE/INSERT) can't be verified this way; the report says so.

// Blank out comments, string literals and dollar-quoted bodies, keeping every position.
function blankNonCode(sql) {
  const out = sql.split('');
  const blank = (from, to) => { for (let i = from; i < to; i += 1) if (out[i] !== '\n') out[i] = ' '; };
  let i = 0;
  while (i < sql.length) {
    if (sql.startsWith('--', i)) { const end = sql.indexOf('\n', i); const stop = end < 0 ? sql.length : end; blank(i, stop); i = stop; continue; }
    if (sql.startsWith('/*', i)) { const end = sql.indexOf('*/', i + 2); const stop = end < 0 ? sql.length : end + 2; blank(i, stop); i = stop; continue; }
    if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length) { if (sql[j] === "'" && sql[j + 1] === "'") j += 2; else if (sql[j] === "'") break; else j += 1; }
      blank(i, j + 1); i = j + 1; continue;
    }
    const dollar = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 64));
    if (dollar) {
      const end = sql.indexOf(dollar[0], i + dollar[0].length);
      const stop = end < 0 ? sql.length : end + dollar[0].length;
      blank(i, stop); i = stop; continue;
    }
    i += 1;
  }
  return out.join('');
}

const ident = (s) => String(s).replace(/"/g, '').replace(/^public\./i, '').toLowerCase();
const ID = '((?:"[^"]+"|[\\w]+)(?:\\.(?:"[^"]+"|[\\w]+))?)';

// Split on commas that are not inside parentheses.
function topLevelParts(s) {
  const parts = []; let depth = 0; let start = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '(') depth += 1;
    else if (s[i] === ')') depth -= 1;
    else if (s[i] === ',' && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
  }
  parts.push(s.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

// The objects one migration creates and drops, in statement order: [{ op: 'create'|'drop', key, table }]
function parseMigration(sql) {
  const ops = [];
  const code = blankNonCode(sql);
  for (const raw of code.split(';')) {
    const st = raw.replace(/\s+/g, ' ').trim();
    if (!st) continue;
    let m;
    if ((m = new RegExp(`^CREATE (?:UNLOGGED )?TABLE (?:IF NOT EXISTS )?${ID}`, 'i').exec(st))) {
      ops.push({ op: 'create', key: `table:${ident(m[1])}`, table: ident(m[1]) });
    } else if ((m = new RegExp(`^DROP TABLE (?:IF EXISTS )?${ID}`, 'i').exec(st))) {
      ops.push({ op: 'drop', key: `table:${ident(m[1])}`, table: ident(m[1]) });
    } else if ((m = new RegExp(`^CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?${ID} ON (?:ONLY )?${ID}`, 'i').exec(st))) {
      ops.push({ op: 'create', key: `index:${ident(m[1])}`, table: ident(m[2]) });
    } else if ((m = /^DROP INDEX (?:CONCURRENTLY )?(?:IF EXISTS )?(.+?)(?: CASCADE| RESTRICT)?$/i.exec(st))) {
      for (const name of m[1].split(',')) ops.push({ op: 'drop', key: `index:${ident(name.trim())}` });
    } else if ((m = new RegExp(`^CREATE (?:OR REPLACE )?FUNCTION ${ID}`, 'i').exec(st))) {
      ops.push({ op: 'create', key: `function:${ident(m[1])}` });
    } else if ((m = new RegExp(`^DROP FUNCTION (?:IF EXISTS )?${ID}`, 'i').exec(st))) {
      ops.push({ op: 'drop', key: `function:${ident(m[1])}` });
    } else if ((m = new RegExp(`^CREATE (?:OR REPLACE )?(?:CONSTRAINT )?TRIGGER ${ID} .*? ON ${ID}`, 'i').exec(st))) {
      ops.push({ op: 'create', key: `trigger:${ident(m[2])}.${ident(m[1])}`, table: ident(m[2]) });
    } else if ((m = new RegExp(`^DROP TRIGGER (?:IF EXISTS )?${ID} ON ${ID}`, 'i').exec(st))) {
      ops.push({ op: 'drop', key: `trigger:${ident(m[2])}.${ident(m[1])}`, table: ident(m[2]) });
    } else if ((m = new RegExp(`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?${ID} (.*)$`, 'i').exec(st))) {
      const table = ident(m[1]);
      for (const action of topLevelParts(m[2])) {
        let a;
        if ((a = new RegExp(`^ADD CONSTRAINT ${ID}`, 'i').exec(action))) ops.push({ op: 'create', key: `constraint:${table}.${ident(a[1])}`, table });
        else if ((a = new RegExp(`^DROP CONSTRAINT (?:IF EXISTS )?${ID}`, 'i').exec(action))) ops.push({ op: 'drop', key: `constraint:${table}.${ident(a[1])}`, table });
        else if ((a = new RegExp(`^DROP (?:COLUMN )?(?:IF EXISTS )?${ID}`, 'i').exec(action))) ops.push({ op: 'drop', key: `column:${table}.${ident(a[1])}`, table });
        else if ((a = new RegExp(`^ADD (?:COLUMN )?(?:IF NOT EXISTS )?${ID}`, 'i').exec(action))
          && !/^(constraint|primary|unique|check|foreign|exclude)$/i.test(a[1])) {
          ops.push({ op: 'create', key: `column:${table}.${ident(a[1])}`, table });
        }
      }
    }
  }
  return ops;
}

// Replays every migration; returns, per migration, what must exist and what must be gone.
function expectations(migrations) {
  const owner = new Map();        // key -> { name, op, table }
  const indexTable = new Map();
  for (const { name, sql } of migrations) {
    for (const o of parseMigration(sql)) {
      if (o.key.startsWith('index:') && o.table) indexTable.set(o.key, o.table);
      owner.set(o.key, { name, op: o.op });
      if (o.op === 'drop' && o.key.startsWith('table:')) {
        // Dropping a table takes its columns, constraints, triggers and indexes with it.
        const t = o.table;
        for (const [k, v] of owner) {
          const belongs = k.startsWith(`column:${t}.`) || k.startsWith(`constraint:${t}.`) || k.startsWith(`trigger:${t}.`)
            || (k.startsWith('index:') && indexTable.get(k) === t);
          if (belongs && v.op === 'create') owner.delete(k);
        }
      }
    }
  }
  const result = new Map(migrations.map((m) => [m.name, { exists: [], gone: [] }]));
  for (const [key, { name, op }] of owner) result.get(name)[op === 'create' ? 'exists' : 'gone'].push(key);
  return result;
}

// Everything the checks need from the live database, in six read-only catalogue queries.
async function catalogue(client) {
  const keys = new Set();
  const add = (rows, f) => rows.forEach((r) => keys.add(f(r)));
  add((await client.query(`SELECT tablename AS t FROM pg_tables WHERE schemaname='public'`)).rows, (r) => `table:${r.t}`);
  add((await client.query(`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema='public'`)).rows, (r) => `column:${r.t}.${r.c}`);
  add((await client.query(`SELECT indexname AS i FROM pg_indexes WHERE schemaname='public'`)).rows, (r) => `index:${r.i}`);
  add((await client.query(`SELECT c.relname AS t, k.conname AS n FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid
                            JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='public'`)).rows, (r) => `constraint:${r.t}.${r.n}`);
  add((await client.query(`SELECT p.proname AS f FROM pg_proc p JOIN pg_namespace s ON s.oid=p.pronamespace WHERE s.nspname='public'`)).rows, (r) => `function:${r.f}`);
  add((await client.query(`SELECT c.relname AS t, g.tgname AS n FROM pg_trigger g JOIN pg_class c ON c.oid=g.tgrelid
                            JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='public' AND NOT g.tgisinternal`)).rows, (r) => `trigger:${r.t}.${r.n}`);
  return keys;
}

// [{ name, verdict, missing: [keys], stillThere: [keys], checks: n, dataChanges: bool }]
async function inspect(client, migrations) {
  const live = await catalogue(client);
  const expected = expectations(migrations);
  return migrations.map(({ name, sql }) => {
    const { exists, gone } = expected.get(name);
    const missing = exists.filter((k) => !live.has(k));
    const stillThere = gone.filter((k) => live.has(k));
    const checks = exists.length + gone.length;
    const ok = checks - missing.length - stillThere.length;
    const verdict = checks === 0 ? 'unknown' : ok === checks ? 'present' : ok === 0 ? 'absent' : 'partial';
    const dataChanges = /^\s*(UPDATE|INSERT|DELETE)\b/im.test(blankNonCode(sql));
    return { name, verdict, missing, stillThere, checks, dataChanges };
  });
}

module.exports = { parseMigration, expectations, inspect, blankNonCode };
