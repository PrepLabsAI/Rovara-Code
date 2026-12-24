# The browser executor for Rovara's real-Chromium E2E checks (linux/amd64). It runs the pinned e2e
# runner (e2e@0.20.0, @e2e-dev/web@0.14.0) against an application that sits on the same internal
# network; the entrypoint and the smoke check live in packages/verifier/src/executor.
# It never holds credentials: the runtime starts it with every capability dropped and no AWS_*, AGENTX_*,
# PI_*, GIT_* or token variables. The command is a default, so the CI smoke check can replace it.
# Chromium runs with its own sandbox (no --no-sandbox), which needs the pinned seccomp profile
# packages/verifier/assets/executor-seccomp.json: the runtime starts this image with it, and without it Chromium does not start.
# Base images come from ECR Public by digest: CodeBuild's shared IPs hit Docker Hub pull limits.
FROM public.ecr.aws/docker/library/node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build

WORKDIR /opt/agentx
COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY packages/model-runtime/package.json packages/model-runtime/package.json
COPY packages/code-api/package.json packages/code-api/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/environment/package.json packages/environment/package.json
COPY packages/verifier/package.json packages/verifier/package.json
COPY packages/gateway/package.json packages/gateway/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY packages/worker/package.json packages/worker/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/orchestrator/package.json packages/orchestrator/package.json
COPY packages/broker/package.json packages/broker/package.json
COPY packages/aws-adapters/package.json packages/aws-adapters/package.json
COPY packages/testing/package.json packages/testing/package.json
COPY packages/slack-service/package.json packages/slack-service/package.json
COPY upstream/e2e-0.20.0.tgz upstream/e2e-0.20.0.tgz
COPY infra/package.json infra/package.json
RUN npm ci --ignore-scripts

COPY packages/code-api packages/code-api
COPY packages/contracts packages/contracts
COPY packages/verifier packages/verifier
RUN npx tsc -b packages/contracts packages/verifier --pretty false
RUN npm prune --omit=dev --workspaces
# The official Firebase Auth emulator for the hosted-auth stand-in (lane R3-11): firebase-tools at one exact version from its own lockfile, installed with no install scripts, nothing fetched at run time.
# The Auth emulator needs no Java; the Firestore emulator does and is not in this image.
COPY environments/e2e-executor/firebase-tools/package.json environments/e2e-executor/firebase-tools/package-lock.json /opt/firebase-tools/
RUN npm ci --prefix /opt/firebase-tools --ignore-scripts --omit=dev --no-audit --no-fund

FROM public.ecr.aws/docker/library/node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

WORKDIR /opt/agentx
COPY --from=build /opt/agentx/package-lock.json ./package-lock.json
COPY --from=build /opt/agentx/node_modules ./node_modules
COPY --from=build /opt/agentx/packages/code-api ./packages/code-api
COPY --from=build /opt/agentx/packages/contracts ./packages/contracts
COPY --from=build /opt/agentx/packages/verifier ./packages/verifier
COPY --from=build /opt/firebase-tools /opt/firebase-tools

# Chromium and the system libraries it needs, as root. `npm ci --ignore-scripts` ran no install script of
# playwright-core, so the browser comes from this explicit step: npx finds the locked 1.63.0 in node_modules
# and does not download another copy. The browsers live outside any home directory so the unprivileged
# user below reads them.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx playwright-core@1.63.0 install --with-deps chromium \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
# This image's model channel client syncs the browser's session values before every model call (MIDSTEPCOOKIE). The worker lists task.workflowE2EMidStepSync.v1 only while its image has this label.
LABEL io.rovara.e2e.session-sync="v1"
# This image's browser evidence capture program evaluates the approved plan's page assertions (rung 2). The worker lists task.browserEvidenceAssertions.v1 only while its image has this label.
LABEL io.rovara.browser-evidence.assertions="v1"
# This image's capture program reads the approved plan's measure checks (typed browser assertions, packages/verifier/src/executor/page-measure.ts) with the pinned axe-core 4.14.1 from the root lockfile (the smoke check
# refuses an image without it). The worker lists task.browserEvidenceMeasures.v1 only while its image has this label.
LABEL io.rovara.browser-evidence.measures="v1"
# PCV: the capture program takes one picture per measure visit after its steps (`statePictures`, browser-evidence-chromium.ts); the worker lists task.browserEvidenceStates.v1 only while the image carries this.
LABEL io.rovara.browser-evidence.states="v1"
# LOC: the measure kit resolves container locators ({ containerOf }, the section around one shown element); the worker lists task.browserEvidenceMeasureContainers.v1 only while the image carries this.
LABEL io.rovara.browser-evidence.measure-containers="v1"
# GAP: the executor judges a distance between two elements (gapAtLeast, gapAtMost); the worker lists task.browserEvidenceMeasureGaps.v1 only while the image carries this.
LABEL io.rovara.browser-evidence.measure-gaps="v1"
USER node
CMD ["node", "/opt/agentx/packages/verifier/dist/executor/entry.js"]
