# @preplabsai/rovara-gateway-client

The model gateway's shared client surface. One source, two users: the gateway (`packages/model-gateway`, which imports it by this package name)
and the settings service in Rovara Cloud, which writes the sealed product keys and signs the service calls with its own role, so it needs the same
code, byte for byte.

## What is in it

One module per file, no barrel (`import ... from "@preplabsai/rovara-gateway-client/product-keys"`):

| Module | What |
|---|---|
| `product-keys`, `product-seal`, `dynamo-product-keys`, `agent-own-key-backfill` | the sealed key store: shapes, KMS envelope, DynamoDB rows, the backfill |
| `bedrock-byo`, `bedrock-model-ids`, `product-vertex-credential`, `endpoint-connection`, `endpoint-guard`, `provider-key-check` | what a company connects (its Bedrock role, Vertex credential, own endpoint, provider keys) and how each is checked |
| `service-call-wire`, `service-call-client`, `probe-results` | the signed service calls to the gateway: the wire both ends read, and the signing client |
| `aws`, `aws-kms`, `dynamo`, `model-gateway-token`, `price-identity`, `price-limits`, `rovara-ai-models` | the hand-written SigV4 client, its KMS and DynamoDB adapters, token claims, model naming, rate limits, Rovara's AI model list |
| `release-guard` | the release guard's judgement: a settings-service release stops ("ship the Code release first") when the live gateway runs an older version of this package than the release holds |

One file besides code: `contracts/model-gateway-token.v1.json`, the task-token ("pass") contract. It is the only copy; reach it as `@preplabsai/rovara-gateway-client/contracts/model-gateway-token.v1.json`.

It imports only `node:` built-ins and itself, never the gateway (a test holds this). It names no Cloud-only code (the port guard and a test hold this).

## Rules

- Change it here, in Code. Cloud never holds a source copy.
- `npm run gateway-client:pack -- --out <dir>` builds the tarball (`npm pack`) and writes its sha256. The same source, Code commit, Node and TypeScript
  versions always give the same bytes. The manifest inside carries `rovaraCodeSha`, the Code commit it was packed from.
- CI packs one for every commit its `build` job runs on and uploads it as the `gateway-client` artifact (tarball, `gateway-client.sha256`, `gateway-client.json`).
- Versions: any change to the package's source (`src`, `contracts`, `package.json`, `tsconfig.json`) needs a new `version` and a new line in `versions.json`; `npm run gateway-client:version` prints the line, and a contract test fails without it (the exact `@preplabsai/rovara-gateway-client` version in `packages/model-gateway/package.json` and the two matching `package-lock.json` lines follow the bump). The gateway stack records the version its image holds (output `GatewayClientVersion`), and the settings service's release compares it with the version it was built with.
- Order rule: a Cloud release may pin a Code commit only after a Code release containing it is live in every environment Cloud serves. The key rows the
  package writes are read by the gateway.
