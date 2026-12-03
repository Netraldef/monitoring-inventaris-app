/**
 * database.js  —  Wrapper synchronous untuk sql.js (SQLite via WebAssembly)
 *
 * Desain:
 * - sql.js menyimpan DB di memori, kita flush ke disk lewat persist()
 * - persist() HANYA dipanggil setelah semua statement dalam satu "unit kerja" selesai
 *   (di luar transaction, bukan di dalam tiap .run())
 * - API meniru better-sqlite3 agar route files mudah dibaca
 */
'use strict';

const path       = require('path');
const fs         = require('fs');
const initSqlJs  = require('sql.js');

const DB_PATH = process.env.DB_PATH || './data/inventaris.db';
const dbFile  = path.resolve(DB_PATH);
const dbDir   = path.dirname(dbFile);

if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

// ── State singleton ───────────────────────────────────────────────────────────
let SQL     = null;
let sqliteDb = null;    // instance sql.js Database (in-memory)
let _dirty  = false;    // apakah ada perubahan yang belum di-flush ke disk

// ── Flush ke disk ─────────────────────────────────────────────────────────────
// Dipanggil oleh transaction() setelah COMMIT, dan oleh Statement.run()
// di luar konteks transaction.
function persist() {
  if (!sqliteDb) return;
  try {
    const data = sqliteDb.export();
    fs.writeFileSync(dbFile, Buffer.from(data));
    _dirty = false;
  } catch (e) {
    // Jangan lempar error persist ke caller — log saja
    console.error('[DB] persist() gagal:', e.message);
  }
}

// ── Statement wrapper ─────────────────────────────────────────────────────────
let _inTransaction = false;   // flag: sedang dalam transaction?

class Statement {
  constructor(sql) { this._sql = sql; }

  _params(args) {
    if (!args || args.length === 0) return [];
    if (typeof args[0] === 'object' && !Array.isArray(args[0]) && args[0] !== null) return args[0];
    return args;
  }

  /** INSERT / UPDATE / DELETE */
  run(...args) {
    const p = this._params(args);
    sqliteDb.run(this._sql, p);
    _dirty = true;
    // Flush ke disk hanya jika kita tidak sedang di dalam transaction
    // (transaction() akan flush setelah COMMIT)
    if (!_inTransaction) persist();
    // Ambil metadata
    const meta = sqliteDb.exec('SELECT last_insert_rowid() as r, changes() as c');
    if (meta.length && meta[0].values.length) {
      return { lastInsertRowid: meta[0].values[0][0], changes: meta[0].values[0][1] };
    }
    return { lastInsertRowid: null, changes: 0 };
  }

  /** SELECT satu baris → object | undefined */
  get(...args) {
    const p  = this._params(args);
    const st = sqliteDb.prepare(this._sql);
    st.bind(p);
    const row = st.step() ? st.getAsObject() : undefined;
    st.free();
    return row;
  }

  /** SELECT banyak baris → array of object */
  all(...args) {
    const p   = this._params(args);
    const res = sqliteDb.exec(this._sql, p);
    if (!res || !res.length) return [];
    const { columns, values } = res[0];
    return values.map(row => {
      const obj = {};
      columns.forEach((c, i) => { obj[c] = row[i]; });
      return obj;
    });
  }
}

// ── Database wrapper ──────────────────────────────────────────────────────────
const db = {
  prepare(sql)  { return new Statement(sql); },

  exec(sql) {
    sqliteDb.run(sql);
    _dirty = true;
    if (!_inTransaction) persist();
  },

  pragma(text)  { sqliteDb.run(`PRAGMA ${text}`); },

  /**
   * transaction(fn) → mengembalikan fungsi yang siap dipanggil.
   * Pola sama dengan better-sqlite3:
   *   const doWork = db.transaction(() => { ... });
   *   doWork();
   */
  transaction(fn) {
    return function (...args) {
      sqliteDb.run('BEGIN');
      _inTransaction = true;
      try {
        const result = fn(...args);
        sqliteDb.run('COMMIT');
        _inTransaction = false;
        persist();          // flush sekali setelah COMMIT
        return result;
      } catch (err) {
        sqliteDb.run('ROLLBACK');
        _inTransaction = false;
        throw err;
      }
    };
  },
};

// ── Inisialisasi async (dipanggil sekali dari server.js) ──────────────────────
async function initDatabase() {
  if (sqliteDb) return db;

  SQL     = await initSqlJs();
  _dirty  = false;

  if (fs.existsSync(dbFile)) {
    sqliteDb = new SQL.Database(fs.readFileSync(dbFile));
    console.log(`[DB] Loaded: ${dbFile}`);
  } else {
    sqliteDb = new SQL.Database();
    console.log(`[DB] Created: ${dbFile}`);
  }

  sqliteDb.run('PRAGMA foreign_keys = ON');

  // Jalankan schema (IF NOT EXISTS → aman diulang)
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8');
  sqliteDb.run(schema);
  persist();

  console.log('[DB] Schema ready. Foreign keys ON.');
  return db;
}

module.exports = { initDatabase, db };
