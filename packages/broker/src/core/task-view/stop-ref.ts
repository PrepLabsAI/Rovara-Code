// The reference a person can quote to support, in ONE format on every surface (the task page, a chat reply, the log): "INC-" and eight hex characters of a SHA-256 of a seed (the event or task the failure belongs to), so the
// same failure has the same ref wherever it is said. Never made from an error's words.
import { createHash } from "node:crypto";

export function stopRefOf(seed: string): string {
  return `INC-${createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 8).toUpperCase()}`;
}
