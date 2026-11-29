/**
 * EVENTS-2: the event log adds one construct (`EventLog`: the events table, its queues and dead letters, the collector with its role, policy and mappings, the alarms and the relay-failure filter) to a control plane, and nothing
 * else (the broker is given its right to send by the queues' own policies, and derives its queue URLs). Taken out here by its logical ids, so the rest of the template must still match what was recorded before it.
 *
 * EVENTS-3 adds two things on the sign-in function, taken out here too so every older pin still holds as recorded: the sign-in role's one State `PutItem` gains the `signin_` and `company_` outbox keys beside the company's `AUDIT` rows (put back to
 * the recorded keys), the broker's read of the sign-in table gains the `INSTALL_COMPANY` key (put back too), and the alarm on a sign-in outcome that could not be recorded (a metric filter and an alarm). The new key is asserted where the grant is: tests/contract/developer-signin-infrastructure.test.ts.
 * Takes the resources out of `input` itself (like the other withoutX helpers) and returns it; clone first to keep the original.
 */
export function withoutEventLog<T>(input: T): T {
  const resources = (input as { Resources: Record<string, unknown> }).Resources;
  for (const id of Object.keys(resources)) if (id.startsWith("EventLog") || id.includes("SignInAuditFailed")) delete resources[id];
  revertSignInKey(resources);
  return input;
}

const RECORDED = "ORG#org_????????????????????#AUDIT";
const STAGED = [RECORDED, "ORG#org_????????????????????#OUTBOX#signin_*", "ORG#org_????????????????????#OUTBOX#company_*"];
const isStaged = (value: unknown): boolean => Array.isArray(value) && value.length === STAGED.length && STAGED.every((entry, index) => value[index] === entry);
function revertSignInKey(node: unknown): void {
  if (Array.isArray(node)) {
    for (const entry of node) revertSignInKey(entry);
  } else if (node !== null && typeof node === "object") {
    const record = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      if (isStaged(value)) record[key] = [RECORDED];
      // The broker's read of the install's company setting (an admin change's audit event is attributed to it): put back to the recorded keys.
      else if (Array.isArray(value) && value.includes("INSTALL_COMPANY") && value.includes("ORG#org_????????????????????#SIGNIN_ISSUER")) record[key] = value.filter((entry) => entry !== "INSTALL_COMPANY");
      else revertSignInKey(value);
    }
  }
}
