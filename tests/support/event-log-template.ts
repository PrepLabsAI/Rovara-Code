/**
 * EVENTS-2: the event log adds one construct (`EventLog`: the events table, its queues and dead letters, the collector with its role, policy and mappings, the alarms and the relay-failure filter) to a control plane, and nothing
 * else (the broker is given its right to send by the queues' own policies, and derives its queue URLs). Taken out here by its logical ids, so the rest of the template must still match what was recorded before it.
 * Takes the resources out of `input` itself (like the other withoutX helpers) and returns it; clone first to keep the original.
 */
export function withoutEventLog<T>(input: T): T {
  const resources = (input as { Resources: Record<string, unknown> }).Resources;
  for (const id of Object.keys(resources)) if (id.startsWith("EventLog")) delete resources[id];
  return input;
}
