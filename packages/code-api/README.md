# @preplabsai/rovara-code-api

The contracts of Rovara Code's API that a client may build against: the route table (`ROUTES`), the refusal codes and the error envelope (`errors.ts`), the client scopes, and the API version
(`CODE_API_VERSION`, `CODE_API_MIN_CLIENT`). Browser-safe: no `node:` import, and `zod` is the only peer dependency. Nothing here runs the engine.

Code owns this package. It is not published on its own: each release carries its built files inside the npm package `@preplabsai/rovara-code`, as the `@preplabsai/rovara-code/api` subpath (docs/npm-package.md), at the release's version (the tag without its `v`). The npm version names a release of Code; the API's own version is `CODE_API_VERSION`, and a client reads that to know which routes exist.

## Install

```sh
npm install --save-exact @preplabsai/rovara-code zod
```

Pin an exact version, never a range: a range lets a later install pick up a Code release your client was not tested against, and the skew rules below assume the client's pin is a version you chose. It loads in a browser bundle as well as in Node (no `node:` import); `zod` (`^4.6.6`) is the one peer dependency.

```ts
import { ROUTES, CODE_API_VERSION } from "@preplabsai/rovara-code/api";
import { agentXError } from "@preplabsai/rovara-code/api/errors";
```

This folder's `package.json` is `private`, with the workspace name `@preplabsai/rovara-code-api`, which the workspace links internally; the CLI's pack script (`scripts/release/pack-cli.ts`) copies its built `dist/` into the CLI tarball under `api/`.

The subpath ships compiled JavaScript and TypeScript types only. It holds the contracts, not the engine: it imports nothing but `zod` and its own files, and none of the broker's or worker's code.

## Who may do what (`src/capabilities.ts`)

One table of actions and who may take each: company roles, roles in the project asked about, relation to the task asked about, and (for the few rows a script token may reach) the token permission it needs. `standingOf` turns the facts a caller just read into a standing (unknown words hold nothing; a company role that does not parse gives no standing at all; a key is a required input and never defaults to a person) and `can(standing, row, { companyId, project })` answers yes or no. Pure, browser-safe, never throws. A client uses the same table to decide what to show; Code decides what is allowed. Changing who is in a row does not change the API shape; changing the table's types does.

## The company's connected-app reads (`src/company-connections.ts`)

`company.github.read`, `company.slack.read` and `company.linear.read` are the three status reads behind the Connections page. Each may carry `reapprove` (one plain sentence), `missing` (the permissions the app lacks, as a person reads them) and `reapproveUrl` whenever the connected app lacks a permission Rovara needs; all three are optional and read tolerantly. GitHub always gives `reapproveUrl` (the installation's own GitHub settings page, where its owner approves the permissions) with `reapprove`; Slack and Linear are fixed from Rovara and give none. The permission fields (with Slack's granted `scopes`), and GitHub's installation ids and operator records, are given only to a company owner or admin, decided by Code from the person's live role, for all three apps alike; any member still sees the account name and status. GitHub's missing permissions are compared from a stored snapshot (the permissions GitHub last said the installation holds), never a live GitHub call.

## The event formats (`src/events/`)

`AuditEventV2` (an entry of the audit trail) and `UsageEventV1` (a charge: an AI call or machine time, revised from an estimate to a final amount under one id) are the formats of the shared event log.
Each has a strict schema for a writer and a tolerant reader for a client (an unknown action, kind or purpose stays a string; an unknown member is dropped; a sensitive change never shows a value). `CODE_AUDIT_ACTIONS` lists only the
actions Code itself emits; it is not the hosted product's catalog. **The formats are unfrozen**: nothing writes or collects them yet (a collector is a later step), so a field may still change until one exists. The latest revision of a charge wins, and its `time` is the time of the charge in every revision. Formats only: no store, no writer.

## Skew

```
Additions go Code first: new rows, optional response fields, new codes. Cloud's readers ignore what they do not know, and Cloud cannot call a route until it pins a version that has it.
Removals and narrowings go Cloud first: Code marks the item deprecated and publishes N, Cloud pins at least N and stops using it, then Code raises CODE_API_MIN_CLIENT to N and removes it.
The deployed Cloud's drift gate refuses a Code whose CODE_API_MIN_CLIENT is above Cloud's pin; the candidate Cloud's pin must not be above the live Code's CODE_API_VERSION.
```

## Rules for a change here

- The refusal codes are append-only: no code changes meaning, none is removed or reordered (`tests/contract/code-api-errors.test.ts`).
- A change to the contract surface (a row that carries a schema or `webAppOnly`, the code list, `CODE_API_MIN_CLIENT`) needs a bump of `CODE_API_VERSION` and a new line in `tests/contract/code-api-version.test.ts`.
- A stored record is read tolerantly by every release that may run after a rollback, or the new facts go in a sibling attribute.
- Keep the package self-contained: its own `tsconfig.json` (no `extends` outside the folder), no import of any other Code file, no `node:` import. A test builds it the way a client's fetch script does.
