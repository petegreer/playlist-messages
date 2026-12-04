export class Problem extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const query = (db, sql, ...args) => db.prepare(sql).bind(...args);
export const rows = async (db, sql, ...args) => (await query(db, sql, ...args).all()).results;
export const read = async (db, k, fallback = null) => {
  const value = await query(db, 'SELECT v FROM kv WHERE k = ?', k).first('v');
  return value === null ? fallback : JSON.parse(value);
};
export const save = (db, k, value) => query(db, 'INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, JSON.stringify(value));
export const log = (db, msg, level = 'info') => query(db, 'INSERT INTO log (t, level, msg) VALUES (?, ?, ?)', Date.now(), level, msg);
export const outbox = (db, id, notification) => query(db,
  'INSERT OR IGNORE INTO outbox (id, json, due) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM push_subs)',
  id, JSON.stringify(notification), Date.now());

const LEASE_MS = 120_000;
export async function withLease(db, name, work) {
  const owner = crypto.randomUUID();
  const now = Date.now();
  const acquired = await query(db, `INSERT INTO leases VALUES (?,?,?)
    ON CONFLICT(name) DO UPDATE SET owner=excluded.owner, expires=excluded.expires
    WHERE leases.expires <= ? RETURNING owner`, name, owner, now + LEASE_MS, now).first();
  if (!acquired) throw new Problem('A background check is in progress. Try again shortly.', 409);
  const assertLease = async () => {
    const valid = await query(db, 'SELECT 1 AS valid FROM leases WHERE name=? AND owner=? AND expires>?', name, owner, Date.now() + 12_000).first();
    if (!valid) throw new Problem('Background check ran out of time', 503);
  };
  try {
    return await work(assertLease);
  } finally {
    await query(db, 'DELETE FROM leases WHERE name=? AND owner=?', name, owner).run();
  }
}
