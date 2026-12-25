# Optimisation pass, 2026-12-25

Branch `perf/deep-optimisation`. Nothing was pushed or deployed.

## Decisions made without asking

| Decision | Why | How to undo |
|---|---|---|
| Load the Markdown renderer, code editor, highlighter and report charts only when needed | They were most of the browser download | Revert the web client merge |
| If one of those parts fails to load, show plain text or uncoloured code | A failed download should not lose a reply | Revert `f297e29` |
| Hold a chat message sent before the thread's history arrives, keeping the typed text | The history would have replaced it | Revert `4fa7235` |
| Remove chainlit, textual, fire and backtrader from the API image | Nothing in the API uses them | Restore the old `apps/api/Dockerfile` |
| Check Postgres and Redis every 30 s once they are up | Each check starts a process on a small server | Revert `83a8840` |
| Check Postgres over TCP | The old check passed during first-time setup, before the real server was up | Revert `16007d5` |
| Leave Docker's build cache alone although the laptop's Docker disk is full | Other projects share it | Not applicable |

## Questions

1. May the Docker build cache be pruned? The final API and web images were not rebuilt from the finished branch because the disk is full.
2. Should this be merged and deployed? No timing has been taken on the production server.

## Before deploying

- Dockge rewrites `docker-compose.yml` on the server, so `git pull --ff-only` there may refuse until that local edit is dealt with.
- After a TradingAgents upgrade, recheck the list of packages removed in `apps/api/Dockerfile`.
