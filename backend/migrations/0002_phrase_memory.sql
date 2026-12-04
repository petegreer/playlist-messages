CREATE TABLE phrase_results (
  phrase TEXT PRIMARY KEY,
  result TEXT NOT NULL,
  missed INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX phrase_results_expiry ON phrase_results (expires);

CREATE TABLE phrase_splits (
  phrase TEXT PRIMARY KEY,
  parts TEXT NOT NULL
);

CREATE TABLE spotify_search_requests (id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
CREATE INDEX spotify_search_requests_time ON spotify_search_requests (at);
