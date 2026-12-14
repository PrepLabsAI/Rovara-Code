# Hosted Slack orchestrator for ECS Fargate (linux/amd64). It consumes the Slack request queue and runs the
# Pi orchestrator with AgentX tools and approved MCP tools; coding still runs in the EC2 worker.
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
COPY packages/gateway-client/package.json packages/gateway-client/package.json
COPY packages/model-gateway/package.json packages/model-gateway/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY packages/worker/package.json packages/worker/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/orchestrator/package.json packages/orchestrator/package.json
COPY packages/broker/package.json packages/broker/package.json
COPY packages/aws-adapters/package.json packages/aws-adapters/package.json
COPY packages/testing/package.json packages/testing/package.json
COPY packages/slack-service/package.json packages/slack-service/package.json
COPY packages/stacks/package.json packages/stacks/package.json
COPY upstream/e2e-0.20.0.tgz upstream/e2e-0.20.0.tgz
COPY infra/package.json infra/package.json
RUN npm ci --ignore-scripts

COPY packages/model-runtime packages/model-runtime
COPY packages/code-api packages/code-api
COPY packages/gateway-client packages/gateway-client
COPY packages/contracts packages/contracts
COPY packages/orchestrator packages/orchestrator
COPY packages/slack-service packages/slack-service
RUN npx tsc -b packages/contracts packages/orchestrator packages/slack-service --pretty false
RUN npm prune --omit=dev --workspaces

FROM public.ecr.aws/docker/library/node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/agentx
COPY --from=build /opt/agentx/node_modules ./node_modules
COPY --from=build /opt/agentx/packages/model-runtime ./packages/model-runtime
COPY --from=build /opt/agentx/packages/code-api ./packages/code-api
COPY --from=build /opt/agentx/packages/gateway-client ./packages/gateway-client
COPY --from=build /opt/agentx/packages/contracts ./packages/contracts
COPY --from=build /opt/agentx/packages/orchestrator ./packages/orchestrator
COPY --from=build /opt/agentx/packages/slack-service ./packages/slack-service

ENV NODE_ENV=production \
    STATE_DIRECTORY=/tmp/agentx-slack
USER node
CMD ["node", "packages/slack-service/dist/main.js"]
