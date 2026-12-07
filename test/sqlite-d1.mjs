import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

/** Real SQLite/trigger semantics behind the D1 surface, not a string-matching SQL mock. */
export class SQLiteD1 {
  sqlite = new DatabaseSync(":memory:");
  constructor() {
    for (const name of readdirSync(new URL("../migrations/", import.meta.url)).sort()) {
      if (name.endsWith(".sql")) this.sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
    }
  }
  prepare(sql) {
    const stmt = this.sqlite.prepare(sql); let values = [];
    const isSelect = /^\s*SELECT\b/i.test(sql);
    const wrapped = {
      bind(...args) { values = args; return wrapped; },
      _run() {
        if (isSelect) return { success: true, results: stmt.all(...values), meta: { changes: 0 } };
        const result = stmt.run(...values);
        return { success: true, results: [], meta: { changes: Number(result.changes) } };
      },
      async run() { return wrapped._run(); },
      async first() { return stmt.get(...values) ?? null; },
      async all() { return { success: true, results: stmt.all(...values), meta: {} }; },
    };
    return wrapped;
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try { const results = statements.map(x => x._run()); this.sqlite.exec("COMMIT"); return results; }
    catch (error) { this.sqlite.exec("ROLLBACK"); throw error; }
  }
  close() { this.sqlite.close(); }
}
