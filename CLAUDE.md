# CLAUDE.md

The [README](README.md) covers architecture, local setup (`docker compose up --build`), the schema and the test
commands per component; words follow [docs/glossary.md](docs/glossary.md). Lints, tests and CI enforce the
mechanical conventions: run the component's tests before a PR. What they can't check:

## Conventions
- **Defaults preserve existing behavior.** A new setting is optional and defaults to the previous value. Never commit
  machine-specific values (hostnames, IPs, credentials, node URLs). This repository is public.
- **Secrets** come from env or files, never command lines. RPC over https verifies certificates
  (`BITCOIN_RPC_CA_FILE` for a private CA); never disable verification.
- **Database changes are migrations** in `db/migrations/`; services connect as their least-privilege role
  (`stratum_collector`, `stratum_backend`, `stratum_web`, `stratum_mempool`, `stratum_export`), never as the owner.
- **Deployment** is elsewhere: CI builds the images; never build or push images by hand.
- **PRs** say what was broken or missing, what changed, and how it was tested (commands and results).
  Squash merges keep contributor credit with `Co-authored-by:` trailers.

## Data gotchas
- **Not every template is a Bitcoin template.** Some pools mine other chains on the same endpoints, so a template's
  height can be far from Bitcoin's. Take the tip from `blocks`, never `max(height)` of templates; judge the chain at
  read time by parent (`bitcoin_parents`) ([design](docs/design/one-templates-table.md)).
- **`templates` is a large append-only hypertable on `received_at`.** Every height read also bounds `received_at`:
  pass `height_window()`'s result as parameters so TimescaleDB can skip chunks.
- **Several connections per pool:** one raw row per collector is not one template; count through
  `templates_dedup()` (exact-match only).
- Templates for height `h` are the work for the block *after* tip `h-1`.

Adding a visual: [web/visuals/AGENTS.md](web/visuals/AGENTS.md).
