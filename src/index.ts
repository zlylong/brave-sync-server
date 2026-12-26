import { authenticate } from "./auth";
import { SyncChain } from "./chain";

export { SyncChain };

export interface Env {
  CHAINS: DurableObjectNamespace<SyncChain>;
  ALLOWED_CLIENT_IDS?: string;
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/") return new Response(".");
    if (pathname !== "/v2/command/" && pathname !== "/v2/command") {
      return new Response("Not Found", { status: 404 });
    }
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    const clientId = await authenticate(request);
    if (!clientId) return new Response("Unauthorized", { status: 401 });
    if (!isAllowed(clientId, env.ALLOWED_CLIENT_IDS)) {
      console.warn(`Rejected sync chain ${clientId}: not in ALLOWED_CLIENT_IDS`);
      return new Response("Unauthorized", { status: 401 });
    }

    const response = await env.CHAINS.get(env.CHAINS.idFromName(clientId)).fetch(request);
    const headers = new Headers(response.headers);
    headers.set("Sane-Time-Millis", String(Date.now()));
    return new Response(response.body, { status: response.status, headers });
  },
} satisfies ExportedHandler<Env>;

/**
 * The list holds chain IDs separated by commas, or `*` to let every chain in.
 * An empty or missing list lets none in, so that a slip in the configuration
 * does not open the server.
 */
function isAllowed(clientId: string, list = ""): boolean {
  const allowed = list.split(",").map((id) => id.trim().toLowerCase());
  return allowed.includes("*") || allowed.includes(clientId);
}
