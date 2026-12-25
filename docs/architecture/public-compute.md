# Operating public compute

The broker applies these controls to companies with a server-issued `org_plg1` or `org_inv1` prefix followed by 16 lowercase letters or digits. Public GitHub signup issues `org_plg1`; `org_inv1` is no longer issued, and any company that has one keeps these controls. Existing companies keep their existing controls. A customer's own AI key does not exempt their machines.

## Before opening a cohort

1. Keep the stack parameter `PublicRuns` at its default of `off`. Confirm the model gateway, broker, dispatcher, session steps and reaper all run the compatible release. Confirm the per-run stop path, fresh funding proof, alarm delivery and a separately approved machine budget. Signup, grants and runs have independent controls.
2. Set the install's vCPU limit through the existing release configuration or `SETTINGS / MACHINE_CAPACITY` row. Public work needs at least four vCPUs configured and leaves two free for a pilot. Public machines use the default two-vCPU size. The emergency queue drain cannot waive their limits.
3. Only for a fresh cohort with no previous usage or live machines, conditionally insert this Code state table row if absent. Replace the date with today's UTC date. A missing row after first use requires reconciliation and recovery from records. Never create a fresh balance to recover a lost meter.

```json
{"pk":"SETTINGS","sk":"PUBLIC_RUNS","version":1,"enabled":false,"revision":0,"day":"YYYY-MM-DD","spentMs":{},"leases":[]}
```

4. After approval, set `PublicRuns=on` (sets `ROVARA_PUBLIC_RUNS=on`) and enable the gateway's separate runs policy. Last, change only `enabled` to true and increment `revision` in one conditional update matching the previously read revision and version. Preserve leases, day and charges. Resolve write conflicts by reading again. Do not write a stale snapshot.
5. In an authorized test environment, verify a funded setup, a rejected unfunded start, a queued task, forced shutdown, settlement, pause and recovery. Check that a pilot can still start under public load. Confirm an actual worker arms the poweroff timer and that the reaper can find and terminate only this deployment's instances. Local tests exercise fakes and templates.

## Limits and recovery

A project claim pins one name and one GitHub repository, including after archival. Setup and task admissions count at acceptance, including queued work, up to three setups and five new tasks per UTC day per company. Duplicate requests and dequeuing do not count twice. A machine retry still consumes time. A person's manual wiki build counts as a new task. Automatic wiki builds, scheduled jobs, bulk creation, script starts and automatic rebuilds are unavailable.

The queue and machine ledger independently enforce one worker per public company and five globally. Each new machine generation reserves the remaining time before provisioning, up to 60 minutes per company and 600 pooled per UTC day. The reservation ends no later than midnight. This conservative approach may temporarily show no capacity until a machine ends. Provisioning, idle time and cleanup count. The reaper returns unused time only after a terminal session and an EC2 check. Midnight never frees a live hold.

- **Pause** by conditionally changing the Code row's `enabled` to false and incrementing `revision`. Also switch off `runs` on the gateway policy `COMPANY#PUBLIC_POLICY / V1` to stop new model calls. For rollback, disable the stack parameter and confirm all leases settled before removing the compatible code. Keep the reaper running during shutdown.
- **Watch** the `PublicMachineWarning` alarm at 80% of either budget, `PublicMachineStopSlow` for a machine still stopping after its reservation ended, and `PublicMachineMeterError` for reconciliation faults (one failed read of the public row is retried once before it counts). Disable runs on a meter alarm. Failed session reads or overdue unresolved leases also trigger an attempted automatic pause. Inspect the generation, session, provisioning execution and matching EC2 instance tags. Keep uncertain leases until disappearance is confirmed. Resume only after reconciling the meter and addressing the fault.
- **Allow for shutdown**. The reaper runs every minute and a boot-time host timer independently requests poweroff five minutes before the reservation ends, and the reaper starts the stop at the same time. A machine already ending when its reservation ends (stopping, deleting, still provisioning after its stop, or ended but not yet gone from EC2) is given ten more minutes before the pool pauses; the `PublicMachineStopSlow` alarm sounds while it is overdue and new public starts wait; companies whose own reservation is still running continue. A machine that is still ready pauses the pool at once. An operator pause stops new work first. Termination of existing instances is asynchronous. Check provider billing separately for delayed shutdown, storage, network and other costs. The reservation cap cannot guarantee a cloud invoice during infrastructure failures.
