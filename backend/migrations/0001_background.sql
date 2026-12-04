CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
INSERT INTO kv VALUES ('settings', '{"testMode":true,"standDownSec":60}');
CREATE TABLE leases (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);

CREATE TABLE playlists (
  pid TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  snap TEXT NOT NULL,
  seen INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE items (
  pid TEXT NOT NULL,
  pos INTEGER NOT NULL,
  key TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (pid, pos)
);
-- Pages are staged until the Spotify snapshot has been checked again.
CREATE TABLE scans (
  pid TEXT PRIMARY KEY,
  snap TEXT NOT NULL,
  offset INTEGER NOT NULL
);
CREATE TABLE scan_items (
  pid TEXT NOT NULL,
  pos INTEGER NOT NULL,
  key TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (pid, pos)
);
CREATE TABLE msg_keys (
  pid TEXT NOT NULL,
  key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('msg', 'song')),
  PRIMARY KEY (pid, key)
);
CREATE TABLE item_checks (
  pid TEXT NOT NULL,
  key TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (pid, key)
);
CREATE TABLE archive (
  id TEXT PRIMARY KEY,
  pid TEXT NOT NULL,
  json TEXT NOT NULL,
  test INTEGER NOT NULL
);
CREATE INDEX archive_by_pid ON archive (pid);
CREATE TABLE test_sent (
  id TEXT PRIMARY KEY,
  pid TEXT NOT NULL,
  at INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX test_sent_by_pid ON test_sent (pid);
CREATE TABLE queue (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('add', 'del')),
  pid TEXT NOT NULL,
  due INTEGER NOT NULL,
  json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'verifying', 'done', 'failed', 'cancelled')),
  test INTEGER NOT NULL,
  check_result TEXT,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX queue_due ON queue (status, due);
CREATE INDEX queue_recent ON queue (updated DESC);
CREATE TABLE learn (phrase TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE watch (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner TEXT NOT NULL,
  snap TEXT NOT NULL,
  total INTEGER,
  fresh TEXT NOT NULL DEFAULT '',
  changed_at INTEGER NOT NULL DEFAULT 0,
  next_check INTEGER NOT NULL DEFAULT 0,
  problem TEXT NOT NULL DEFAULT ''
);
CREATE INDEX watch_due ON watch (next_check);
CREATE TABLE push_subs (endpoint TEXT PRIMARY KEY, json TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  due INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX outbox_due ON outbox (due);
CREATE TABLE search_cache (k TEXT PRIMARY KEY, json TEXT NOT NULL, t INTEGER NOT NULL);
CREATE INDEX search_cache_expiry ON search_cache (t);
CREATE TABLE log (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, level TEXT NOT NULL, msg TEXT NOT NULL);
