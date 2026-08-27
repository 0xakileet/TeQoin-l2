-- Keep the rolling Sepolia log window reusable instead of allowing a public
-- chain-wide log mirror to exhaust the host filesystem.
ALTER TABLE public.logs SET (
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold = 50000,
  autovacuum_analyze_scale_factor = 0.02,
  autovacuum_analyze_threshold = 50000
);

COMMENT ON TABLE public.logs IS
  'Rolling hot log window. Historical cold archives are managed outside PostgreSQL.';
