-- The optional daily check against buf.build (registry/parity.ts): one row per day, claimed by the first worker.
CREATE TABLE parity_reports (
  day     date PRIMARY KEY,
  ok      boolean,
  report  jsonb,
  done_at timestamptz
);
COMMENT ON TABLE parity_reports IS 'agc:kept: one small row per day while the check runs, the record of each comparison with buf.build';
