-- v3.51: one row per POST /kit-faults that passed its checks: a new hub-lane job (sighting 0) or a sighting on one (1).
CREATE TABLE kit_faults (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  job_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  lane TEXT NOT NULL,
  source_job_id TEXT NOT NULL,
  sighting INTEGER NOT NULL CHECK (sighting IN (0, 1)),
  created_at TEXT NOT NULL
);
CREATE INDEX kit_faults_fingerprint ON kit_faults (fingerprint);
CREATE INDEX kit_faults_device_created ON kit_faults (device_id, created_at);
