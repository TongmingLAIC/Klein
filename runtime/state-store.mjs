import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

// Runtime data only. No application paths, connections or business rollback.
export class StateStore {
  constructor(directory) {
    this.db = new DatabaseSync(join(directory, 'runtime.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checkpoints (name TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS returns (id TEXT PRIMARY KEY, expected_version INTEGER NOT NULL, status TEXT NOT NULL, body TEXT, run_id TEXT);
      CREATE TABLE IF NOT EXISTS actions (id TEXT PRIMARY KEY, effect_key TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS facts (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL);`);
    try {
      this.transaction(() => {
        const owner = this.db.prepare('SELECT pid FROM owner WHERE id=1').get();
        if (owner) {
          let alive = true;
          try { process.kill(owner.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
          if (alive) throw Object.assign(new Error('RUNTIME_ALREADY_ACTIVE'), { code: 'RUNTIME_ALREADY_ACTIVE' });
        }
        this.db.prepare('INSERT OR REPLACE INTO owner VALUES (1,?)').run(process.pid);
        if (!this.db.prepare('PRAGMA table_info(returns)').all().some(column => column.name === 'run_id')) this.db.exec('ALTER TABLE returns ADD COLUMN run_id TEXT');
      });
    } catch (error) { this.db.close(); throw error; }
  }
  transaction(operation) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  load() {
    const row = this.db.prepare('SELECT version, body FROM state WHERE id=1').get();
    return row ? { version: row.version, ...JSON.parse(row.body) } : null;
  }
  lastSequence() { return this.db.prepare('SELECT coalesce(max(seq),0) AS seq FROM events').get().seq; }
  events() { return this.db.prepare('SELECT body FROM events ORDER BY seq DESC LIMIT 120').all().reverse().map(row => JSON.parse(row.body)); }
  event(event, fact) {
    this.transaction(() => {
      this.db.prepare('INSERT INTO events VALUES (?,?)').run(event.seq, JSON.stringify(event));
      if (fact) this.db.prepare('INSERT INTO facts VALUES (?,?)').run(event.seq, JSON.stringify(fact));
    });
  }
  returned(id) {
    const row = this.db.prepare('SELECT * FROM returns WHERE id=?').get(id);
    return row && { expectedVersion: row.expected_version, status: row.status, result: row.body && JSON.parse(row.body) };
  }
  pendingActions() { return this.db.prepare("SELECT body FROM actions WHERE status IN ('started','unknown')").all().map(row => JSON.parse(row.body)); }
  actionsForRun(runId) { return this.db.prepare('SELECT body FROM actions').all().map(row => JSON.parse(row.body)).filter(action => action.run_id === runId); }
  processingReturns(runId) { return this.db.prepare("SELECT id FROM returns WHERE status='processing' AND run_id=?").all(runId).map(row => row.id); }
  save(snapshot, { expectedVersion, checkpoint, claim, returned, action } = {}) {
    return this.transaction(() => {
      const version = this.db.prepare('SELECT version FROM state WHERE id=1').get()?.version ?? 0;
      if (expectedVersion !== version) throw Object.assign(new Error('STATE_VERSION_CONFLICT'), { code: 'STATE_VERSION_CONFLICT' });
      if (claim) this.db.prepare("INSERT INTO returns (id,expected_version,status,body,run_id) VALUES (?,?,'processing',NULL,?)").run(claim.id, claim.version, snapshot.run?.id ?? null);
      if (checkpoint) this.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES (?,?)').run(checkpoint.name, JSON.stringify(checkpoint.body));
      if (action) this.db.prepare('INSERT OR REPLACE INTO actions VALUES (?,?,?,?)').run(action.action_id, action.effect_key, action.status, JSON.stringify(action));
      if (returned) this.db.prepare('UPDATE returns SET status=?, body=? WHERE id=?').run(returned.status, JSON.stringify(returned.result), returned.id);
      this.db.prepare('INSERT OR REPLACE INTO state VALUES (1,?,?)').run(version + 1, JSON.stringify(snapshot));
      return version + 1;
    });
  }
  close() { this.db.prepare('DELETE FROM owner WHERE id=1 AND pid=?').run(process.pid); this.db.close(); }
}
