-- migrate:up
-- Public datasets (DATASETS.md; backend/dataset_export.py): a least-privilege group role for the exporter, which
-- writes the history as static Parquet files. It reads only what the files publish: blocks (with stale_blocks, for
-- which ones are on the active chain), chain_reorgs, pools and the transaction-set counts. No templates, sources,
-- ingest records or mempool tables, and no writes. NOLOGIN: environments create a login user and GRANT it this role,
-- as for the others (20261112000004_roles.sql).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stratum_export') THEN CREATE ROLE stratum_export NOLOGIN; END IF;
END $$;

GRANT USAGE ON SCHEMA public TO stratum_export;
GRANT SELECT ON blocks, stale_blocks, chain_reorgs, pools,
                template_set_heights, template_set_feeds, template_set_pairs TO stratum_export;

-- migrate:down
REVOKE ALL ON blocks, stale_blocks, chain_reorgs, pools,
              template_set_heights, template_set_feeds, template_set_pairs FROM stratum_export;
REVOKE USAGE ON SCHEMA public FROM stratum_export;
DROP ROLE IF EXISTS stratum_export;
