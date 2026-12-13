# Recorded requests in Give work

## What a person can do

In Cloud, select an active project and the Code workflow. Choose **Add recording** in Give work or on the project page. Use an MP4 or WebM, or share a window in a browser that supports screen capture. Keep secrets, customer records and unrelated conversations out of view.

Review the four suggested frames. Remove any frame, pause the video and add a better moment. Describe the change, then choose **Draft request**. The default sends selected stills and written notes to the workspace Answers model. A person who selects Astra can also include audio from the entire clip. Recording the microphone and sending narration are two distinct decisions.

Review each observation against its timestamp. Amend the proposed change, constraints and checks. Resolve questions in the text before choosing **Use draft**. Give work keeps the existing text and appends the reviewed draft. It uses the normal estimate and path controls. The person still has to press **Start**.

## Where this fits

| Step | Owner | Responsibility |
| --- | --- | --- |
| Record and review | Cloud UI, StartComposer, RecordingRequestBox and recording-media | Browser permission, preview, frame selection, optional mono audio and cleanup on cancel or navigation |
| Send once | Cloud UI Answers API and cloud-server answers-routes | Existing signed-in web session, origin and CSRF handling, company lookup, validated request, no automatic model retry |
| Authorize | Code API routes and broker core-host dev-routes | Full session, company membership and current project standing. Script tokens cannot call this endpoint. |
| Draft | Broker core-host recording-route | Validate input, enforce the hourly allowance, use one bounded Answers turn and validate the response including frame references |
| Pay for analysis | Gateway Answers route | Signed purpose and project, source restrictions, a priced model, provider key, Answers limit, combined company limit and settlement |
| Start work | Existing Cloud Code API and Code task flow | Separate authorization, normal request ID, chosen or suggested path, cost preview, shared session and existing task policy |
| Deliver | Existing workflow, worker and code host | Teammates can steer as usual. The project controls checks, review and pull request creation. No delivery result is synthesized by recording analysis. |

The project-scoped operation ends in `POST /projects/{project}/code/recording-draft`. The browser uses the normal Cloud web prefix. Cloud forwards it as the person under `/v1/app`. Cloud contracts in `packages/contracts/src/recording.ts` and Code's `packages/broker/src/core/answers/recording.ts` define the same strict input and output. Keep them synchronized across releases.

The model has no task, code tools, repository context or prior conversation. Its observations are untrusted text. Frame numbers are validated against the selected set. A valid reference does not establish that an observation is accurate. Explanations and unanswered questions remain in local review. Only the accepted request text enters the normal project workflow. The task author retains responsibility for that text.

## Provider choices

- **Workspace** uses the installation's existing Claude-compatible Answers model through the Messages route. It needs vision support on the selected source. A model that cannot read images can refuse. Notes are required.
- **Astra** uses GPT-6.3 Astra through a separate, narrowly guarded Responses path inside the Answers gateway. The source must permit OpenAI and supply a matching OpenAI quote and company key. Image inputs and optional WAV come from the browser samples. See [OpenAI audio inputs](https://developers.openai.com/api/docs/guides/audio-understanding).
- The route cannot pass tools, remote media URLs or provider file handles. It requests no response storage. It does not use [OpenAI's video_read tool](https://developers.openai.com/api/docs/guides/tools-video-understanding). It cannot see motion or events between selected moments. Changing the analyst never changes the coding model. Neither mode retries through the other.
- The gateway must know a current price. The reviewed Astra override is a temporary gap filler. Recheck [provider pricing](https://developers.openai.com/api/docs/pricing) before its expiry if the feed still lacks a row.

## Bounds and data handling

The local video is limited to 45 seconds and 32 MiB. The browser extracts one to four JPEGs of at most 150,000 base64 characters each and optionally 16 kHz mono signed 16-bit audio. The request includes timestamps and up to 1,500 characters of notes. The broker rejects payloads larger than 2,600,000 bytes. Each person can make six draft attempts per project per clock hour. A turn allows 1,800 output tokens, an 18-second model deadline and a conservative preflight ceiling of $1.60. The gateway independently enforces spend limits. The draft may incur a charge even if the person never starts work.

The video stays local. Selected inputs leave the browser on **Draft request** and are subject to the selected provider's data policy. No raw media, generated proposal or Ask history is written by the draft endpoint. It uses a short-lived rate counter and the usual gateway accounting. Discarding stops capture and removes the local preview. It cannot retract an analysis already sent. An accepted request follows normal task storage and visibility. Write the request manually if the recording cannot be decoded, the provider refuses, the result is invalid or the estimate is above budget.

## Rollout and acceptance

1. Ship the gateway and Code changes before enabling the matching Cloud build. Verify the price snapshot, provider access and Answers spending policy in the target company. Keep the existing text composer available throughout.
2. On staging use a disposable repository and a recording with no customer data. Test the default mode with actual vision input. Repeat with an authorized OpenAI source and a narrated clip in which the spoken constraint cannot be inferred from the screen. Confirm the real usage entry and that the proposal distinguishes each requirement.
3. Discard once and confirm there is no task. Edit and use the next proposal. Confirm the real estimate, then press Start once. Invite an authorized second project member to steer the task. Confirm one shared session, the chosen model and the revised scope.
4. Verify the actual diff, configured tests and reviewable pull request at the code host. Verify a non-member and a script token are refused. Check logs for absence of recording content. Confirm behavior in each supported browser with native screen and microphone permissions.
5. Roll back Cloud first if needed. No media store, schema migration or worker upgrade is required for this feature.

## Local verification

Code tests cover access, hourly limits, signed requests, guarded provider inputs, source and model refusals, invalid evidence and gateway settlement. The relevant suites include `gateway-answers`, `model-gateway-answers`, `start-suggest-dev-routes` and the Code API contract tests.

Cloud tests cover the signed-in relay, both composer locations, the browser contract and the web permissions policy. The Playwright recording spec uses real media encoding with synthetic screen and microphone tracks. It supplies a test proposal and quote and starts a session against the existing fake Code service. Local checks do not establish provider accuracy, real microphone permissions, deployed operation or a completed pull request.
