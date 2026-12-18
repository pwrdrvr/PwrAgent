// Bundled only by scripts/connect-workerd.test.ts. Supply synthetic JWKS
// and platform service bindings, keeping production authentication intact.
import { ConnectAccount, serve } from "./worker";
import { Cloudflare } from "./cloudflare";

export class LocalAccount extends ConnectAccount {
  protected platform() {
    const { PLATFORM } = this.env as Parameters<typeof serve>[1] & { PLATFORM: Fetcher };
    return new Cloudflare(this.env, (url, init) => PLATFORM.fetch(url, init));
  }

  async fetch(request: Request) {
    if (request.method === "GET") {
      const state = await this.ctx.storage.get("account");
      return Response.json(state ?? {});
    }
    return super.fetch(request);
  }
}

export default {
  fetch(request: Request, env: Parameters<typeof serve>[1] & { JWK: JsonWebKey }) {
    return serve(request, env, async () => Response.json({ keys: [env.JWK] }));
  },
};
