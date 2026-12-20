# Perchance-API (vendored)

Vendored copy of [afrozthalam/perchance-api](https://github.com/afrozthalam/perchance-api)
(fetched 2026-12-10) used by FREECODE's `generate_image` tool as the primary
Perchance image backend: it drives the real generator page
(https://perchance.org/ufsykzlant, 106 style presets) with a persistent
off-screen headed Chrome (perchancy + DrissionPage) behind a local
FastAPI server.

Files vendored: `app.py`, `all_styles.json`, `requirements.txt`.
(`cli.py` omitted — FREECODE is the client.)

Local modifications vs upstream:

- Port via `PERCHANCE_API_PORT` env (default 8000, unchanged behavior).
- Attribution header comment at the top of `app.py`.

The upstream repository ships no LICENSE file; this copy is kept for
local/personal use inside FREECODE. Generated images land in `gens/`
(gitignored); FREECODE downloads them into the workspace asset paths.

Setup (once):

```bash
python3 -m pip install -r packages/server/python/perchance-api/requirements.txt
# needs Google Chrome installed
```

FREECODE spawns this server on demand (`PERCHANCE_API_PORT`, default 8000),
reuses one already listening there, and falls back to the embed-iframe
harness (`../perchance_gen.py`) when this backend is unavailable.
