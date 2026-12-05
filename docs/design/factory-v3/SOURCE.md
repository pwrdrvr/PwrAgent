# Factory v3 design bundle — provenance

This bundle is the design for **Factory v3 — Morning Decision Queue & Tight
Daily Driver**. It covers seven areas: the two-row shell, the Queue home, the
30-second proof strip and decision card, the batch merge sheet, Board and
Backlog, keyboard triage, and the build split.

Build spec: [HANDOFF.md](HANDOFF.md). Where the prototype and HANDOFF differ,
HANDOFF wins. The prototype simplifies three things:
- method choice cycles instead of opening a menu;
- the batch sheet has no `Stop after current` control;
- the tab bodies are summaries of the shipped panels.

## Source

- Authored on 2026-12-05 in a PwrAgent handoff thread, in worktree
  `mxa1yn7v`, detached at origin/main `1462de375` (v1.6.5).
- Inputs:
  - the Grok-4.7 SOTA research pass (`01a244ea-cc84-7e01-9de0-549ba172a961`);
  - the origin/main audit against the Linear Factory PRD (`abc3ffc72950`);
  - the factory-v2 bundle (`docs/design/factory-v2/`, read from worktree
    `mx6tkhdm`), whose token blocks, icon paths and loader are reused here.
- Shipped code reviewed:
  - `FactoryWindow.tsx`, `FactoryDecisionDrawer.tsx` (including the dead end
    at L865), `FactoryPrChip.tsx`, `factory-pr-next-action.ts` and
    `factory.css`;
  - the `merge_factory_pr` path in `main/factory/factory-agent-tools-service.ts`;
  - `evaluateImmediateFactoryMergeGate` in owner-core.
- **Review copy:** a private Claude Artifact built from these same sources as
  one self-contained page (CSS inlined, JSX precompiled, production React
  from cdnjs): <https://claude.ai/artifact/CeHAfehT3sSuQmBk8E56Fo>. Only its
  owner can open it until it is shared from its Share menu.
- **Claude Design project `PwrAgent`** (`019df437-879b-7ea9-89a7-aa689d28f06f`):
  **not synced.** Two things blocked it:
  - The `claude-design` MCP server rejected this session's claude.ai login
    (HTTP 403, first-party auth rejected).
  - `DesignSync` may only be used inside a user-started `/design-sync` run on
    a design-system project. It is not for prototypes.

  To place this bundle there, upload `project/*` by hand. Every file
  references only its siblings.

## What's checked in

- `project/Factory v3.html` is the entry point. It loads React 18.3.1 and
  Babel standalone 7.29.0 from unpkg (pinned, with SRI), the same loader as
  v2. Serve the folder over HTTP (`python3 -m http.server`); `file://` cannot
  load the JSX.
- URL hash routes: `#queue`, `#merge-all`, `#board`, `#timeline`, `#backlog`,
  `#policy`, `#keys`, `#empty`.
- The review bar switches themes: Auto, Dark, Light, and Both side by side.
  Keyboard shortcuts drive the first frame.

| File | Contents |
|---|---|
| `project/factory-v3.css` | Shipped token blocks (dark on `:root`; light on `prefers-color-scheme: light`, `[data-theme="light"]` and `.pa-light`), v3 geometry tokens, component styles, review chrome |
| `project/factory-v3-data.jsx` | Fixture covering every decision state across PwrAgent, PwrGit, PwrSnap and PwrDisk |
| `project/factory-v3-primitives.jsx` | Icons (paths from `src/renderer/src/icons/`), reason pill, repo pill, a `FactoryPrChip` stand-in, host badge, `Kbd` |
| `project/factory-v3-queue.jsx` | Queue rail, proof strip, decision card (all states), drawer tabs |
| `project/factory-v3-overlays.jsx` | Merge-all sheet, Brief slide-over, Autopilot & delivery slide-over, keyboard sheet |
| `project/factory-v3-board.jsx` | Board (Kanban, column rail, Timeline) and Backlog |
| `project/factory-v3-app.jsx` | Window shell, view state, keyboard model, review chrome |

## Data

The repository names are the operator's own products: PwrAgent, PwrGit,
PwrSnap and PwrDisk. Host names are M5-Max, Mac Studio and MacBook Pro.
Everything else is invented: PR numbers, titles, OIDs, file paths, timings,
spend, Linear IDs and runs. The fixture contains no personal data,
credentials or uploads.

## Relationship to the desktop codebase

The bundle is a reference, not code to copy. Production reuses:
- the tokens in `app.css`;
- the real `FactoryPrChip`, `BrandLockup`, `useModalDialog`,
  `useMenuNavigation` and `.button` variants;
- `FactoryTimelineView`, `FactoryReviewTriageSection`,
  `FactoryPolicyPanel` and `FactoryDeliveryLoopPanel`.

Class names in production take the `factory-` prefix (see HANDOFF §6.2).
