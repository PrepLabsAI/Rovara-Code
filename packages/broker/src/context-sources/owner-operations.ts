// What the owner's page does with context sources and registered MCP servers, as plain operations over `settings.ts` and `mcp-servers.ts`. The page (core/local-pages) is the only caller:
// adding a source, ticking a tool and approving a server are the owner's acts on a page they opened (decision 66), so no route a token can reach calls these. Reads for tools are separate.
//
// A body is never echoed back in an error: it can carry a secret by mistake.
import type { OrgId } from "@agentx/contracts";
import { type SettingsDependencies } from "./settings.js";

export interface ContextSourceOwnerDependencies extends SettingsDependencies {
  /** Called before every listing of a server's tools (a call out to the server); false refuses it. Counted in this process (the style of `probeLimiter`). Absent: no limit. */
  discoverAllowed?: ((orgId: OrgId) => boolean) | undefined;
}







