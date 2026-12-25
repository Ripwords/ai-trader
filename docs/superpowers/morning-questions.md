# Optimisation pass, 2026-12-25

Branch `perf/deep-optimisation`, merged to `main` as `e606be0` and deployed to production on 2026-12-25.

## Decisions made without asking

| Decision | Why | How to undo |
|---|---|---|
| Load the Markdown renderer, code editor, highlighter and report charts only when needed | They were most of the browser download | Revert the web client merge |
| If one of those parts fails to load, show plain text or uncoloured code | A failed download should not lose a reply | Revert `f297e29` |
| Hold a chat message sent before the thread's history arrives, keeping the typed text | The history would have replaced it | Revert `4fa7235` |
| Remove chainlit, textual, fire and backtrader from the API image | Nothing in the API uses them | Restore the old `apps/api/Dockerfile` |
| Check Postgres and Redis every 30 s once they are up | Each check starts a process on a small server | Revert `83a8840` |
| Check Postgres over TCP | The old check passed during first-time setup, before the real server was up | Revert `16007d5` |
| Leave Docker's build cache alone until asked | Other projects share it. Cleared on 2026-12-25 with approval | Not applicable |

## Questions

1. May the Docker build cache be pruned? **Yes.** Cleared, and all four images were rebuilt from the finished branch.
2. Should this be merged and deployed? **Yes.** Done. The images it replaced are tagged `before-perf` on the server.

## Before deploying

- Dockge rewrites `docker-compose.yml` on the server, so `git pull --ff-only` there may refuse until that local edit is dealt with.
- After a TradingAgents upgrade, recheck the list of packages removed in `apps/api/Dockerfile`.
