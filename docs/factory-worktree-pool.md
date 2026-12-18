# Factory warm worktrees

Factory starts each item in a fresh worktree by default. Repositories that benefit from keeping ignored build output can opt in through the **Warm worktrees** control in Setup or Autopilot, or through the YAML frontmatter of `.pwragent/FACTORY.md`:

```yaml
---
placement:
  worktree_pool_size: 2
---
```

Set an integer from 0 through 8. The pool is local to the Factory owner running the build. An enabled pool leases up to its configured capacity and uses fresh worktrees for overflow. Each pooled checkout has its own cache directories. A profile override can reduce the size to 0 and let active slots drain.

On terminal cleanup, Factory archives the thread, checks checkout ownership, snapshots work, and recycles the checkout. It aborts in-progress Git operations, detaches and hard-resets to the base, and runs `git clean -fd`. Ignored paths such as Cargo's `target/` and Node's `node_modules/` are retained. A checkout whose cleanup or Git registration cannot be verified stays quarantined and is never leased.

Use **Measure disk** to check allocated disk space. **Purge** removes available pooled checkouts and their caches. Git or active-owner checks can keep a quarantined checkout in place for inspection. A thread archived from a pooled checkout can be restored after that checkout leaves the pool.
