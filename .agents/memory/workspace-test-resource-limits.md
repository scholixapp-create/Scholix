---
name: Workspace test resource limits
description: Replit workspace process and worker limits affecting local validation.
---

When parallel Node test workers fail with `EAGAIN`, run the same test set through the workspace's Node binary with `--test-concurrency=1`. If shell startup fails, invoke the installed Node and package entrypoint directly without printing inherited environment variables.

**Why:** This workspace can hit process or worker limits even when the tests themselves pass serially.

**How to apply:** Keep opt-in integration flags disabled for routine tests, run unit suites serially after a parallel-worker failure, and report any skipped integration tests separately.
