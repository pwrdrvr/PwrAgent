# Official Slack app manifest

PwrAgent maintains this Slack **manifest**, not a Slack **app**.

`pwragent-slack-app.v3.json` and `pwragent-slack-app.v3.yaml` are generated
from `src/slack-app-manifest.ts` and pinned by unit tests. The v1 and v2 files remain
as historical install artifacts. Settings and onboarding open Slack's
create-from-manifest URL with the current JSON document.

Do not put a PwrAgent client secret, OAuth redirect, or Marketplace listing
here. Token rotation, PKCE, and org-wide deploy stay off. Socket Mode stays
on.

The [Slack setup guide](https://pwragent.ai/docs/providers/slack/) lives in
[`pwrdrvr/pwragent.ai/docs/providers/slack.md`](https://github.com/pwrdrvr/pwragent.ai/blob/main/docs/providers/slack.md).
This folder is the contributor source of truth for scopes, events, and the
twelve `pwragent_*` slash commands.
