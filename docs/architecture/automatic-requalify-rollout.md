# Automatic renewal of the browser and API test machine: rollout

A `linux-x64-web-api-v1` registration lasts 7 days and is also lost when the worker or executor image changes, so browser proof used to go off on its own. The renewal that fixes this already exists (`infra/lib/runtime-requalify.ts`: a Step Functions machine, one Lambda, a daily check and four alarms). From this release it is on in beta and production, the same in both, through the release data (`scripts/release-data/control-plane.ts`, `CONTROL_PLANE_RELEASE_CONTEXT`):

| CDK context | Value | Effect |
| --- | --- | --- |
| `agentx:autoRequalify` | `enabled` | the machine, the Lambda and the alarms |
| `agentx:e2eQualificationTransport` | `enabled` | the runner's standing transport (its challenge and proposal files) |
| `agentx:autoRequalifySchedule` | `enabled` | the daily `due` check, 06:00 UTC, is created ENABLED |
| `agentx:autoRequalifyPin` | `machine-image` | the renewal never writes the worker AMI pin |

## What starts a renewal

- **The daily check** (06:00 UTC) renews when a registration is missing (the install was never qualified: the first qualification is automatic too), within 72 hours of its end, or the deployed images differ from the last renewal's. Otherwise it does nothing. Where a qualification cannot succeed, that is one failed renewal and one alert a day until it is fixed.
- **The release**, right after the control plane deploy, invokes the same check once (`scripts/release-requalify.ts`), so a release that changed the images renews at once (on the first release, the one that installs the renewal, this can be the first renewal). It runs after that deploy so a renewal never runs on while its own Lambda and state machine are replaced. The step never fails a release: where the renewal is not installed or the release role cannot invoke the function, the log says `REQUALIFY-DUE: ... not installed` or `REQUALIFY-NOT-STARTED: ...` and the daily check takes over.
- The check is safe to repeat: the execution is named by the hour and the renewal holds a lock, so a second start while one runs ends at once without touching anything.

## The pin has one writer

`agentx:autoRequalifyPin=machine-image` makes the machine image step the only writer of `worker-qualified-ami-x86` (`docs/architecture/machine-image-pin.md`). With it the state machine has no `RecordAmi` state, the Lambda's role has no `ssm:PutParameter` on the pin, and `pinAmi` launches the renewal runner from the AMI the pin names when that AMI is available, owned by this account and tagged `rovara:purpose=machine-image` (the role may read the pin and launch only such images). Any other pin, or none, launches from the public Amazon Linux image as before. The runner then shares a kernel with the workers.

## When it fails

- The failure alert (SNS, the operator topic) carries a fixed reason code, and the failure is also written to `RUNTIME_REQUALIFY#linux-x64-web-api-v1 / LAST_FAILURE`.
- If the registration has expired and the last renewal failed (and no success is newer), the planner's refusal says `the automatic renewal last failed at <time>` beside the runtime-expired words.
- Alarms (all four on both environments; the tests synthesize each environment's release context and check them): `RuntimeRequalifyStepErrors`, `RuntimeRequalifyMachineFailures`, `RuntimeRequalifyStale` (nothing renewed in 6 days) and `RuntimeRequalifyAgeUnreadable`.

## Rollout: supervised on beta first, then production after the owner's approval

1. **Release roles.** Redeploy `AgentXReleasePipeline` (release account) and the beta access stack (beta account) once, so the release role may invoke the renewal Lambda and the approval report may read the runtime stack. Until then the release step and the report only say so in their logs.
2. **Beta.** The release that carries this adds the renewal to beta's control plane. Before the first renewal, check that the current runner and its volume carry the three renewal tags (`DeploymentMode=e2e-qualification`, `Environment=<env>`, `agentx:requalify-managed=true`); without them the retire step cannot end the old runner and alerts `retire-failed` (the new one serves; end the old one by hand). Watch the first renewal: it starts at the end of that release if one is due (no registration yet, or one within 72 hours of its end), otherwise at the next release that changes the images, at 06:00 UTC if one is due, or by hand (below). Follow the execution in Step Functions (`agentx-production-runtime-requalify`), then confirm the two catalog rows are new (`expiresAt` about 7 days out), the old runner is gone, the pin is unchanged, and no alarm fired.
3. **Production.** Only after the owner approves, once beta's renewal has finished cleanly. The same release carries it; the same checks apply. The approval summary now also lists the runtime stack's install parameters (the worker and executor images, the OpenRouter secret as set or not set).
4. **Undo.** Remove `agentx:autoRequalifySchedule` from the release data to create the daily check DISABLED again at the next release (or disable the schedule in the console), which stops automatic starts and leaves everything else.

Start a renewal by hand (the owner runs this; `force` starts one even when none is due):

```
aws lambda invoke --profile <env profile> --region <region> --function-name agentx-production-runtime-requalify-steps \
  --cli-binary-format raw-in-base64-out --payload '{"action":"due","force":true}' /dev/stdout
```
