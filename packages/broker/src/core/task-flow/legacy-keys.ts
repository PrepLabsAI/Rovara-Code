// Legacy addressing: the unscoped `WORKSPACE#<id>/META` row is the thin company-discovery pointer (start writes it; workspace-location and the setup/test-env readers follow it).
import type { DocumentKey } from "@agentx/contracts";
export const legacyWorkspaceKey = (workspaceId: string): DocumentKey => ({ pk: `WORKSPACE#${workspaceId}`, sk: "META" });
