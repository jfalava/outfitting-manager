CREATE TABLE machine_fingerprints (
  machine TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  claimed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE status_sections (
  machine TEXT NOT NULL,
  section TEXT NOT NULL,
  measured_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  schema INTEGER NOT NULL,
  cli_version TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (machine, section)
);
