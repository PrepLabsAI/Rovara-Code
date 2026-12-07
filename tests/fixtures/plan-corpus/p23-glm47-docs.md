```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add test command line to README",
  "why": [
    {
      "text": "Request asks to append one line to README.md with the pnpm recursive test command.",
      "author": "task request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "README.md contains the new test command line",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/e2e-monorepo/README.md",
          "startLine": 1,
          "endLine": 14,
          "anchor": "# e2e-monorepo",
          "note": "Current README content before change"
        },
        {
          "kind": "code",
          "path": "repo/e2e-monorepo/package.json",
          "startLine": 10,
          "endLine": 10,
          "anchor": "    \"test\": \"pnpm -r test\",",
          "note": "The pnpm -r test command is already in package.json scripts"
        }
      ]
    },
    {
      "id": "2",
      "text": "All package tests pass with pnpm -r test",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/e2e-monorepo/packages/core/test/core.test.js",
          "startLine": 1,
          "endLine": 12,
          "anchor": "import { describe, expect, it } from \"vitest\";",
          "note": "Core tests verify add and greet functions"
        },
        {
          "kind": "code",
          "path": "repo/e2e-monorepo/packages/cli/src/index.js",
          "startLine": 1,
          "endLine": 12,
          "anchor": "import { add, greet } from \"@e2e/core\";",
          "note": "CLI imports and uses core functions"
        }
      ]
    },
    {
      "id": "3",
      "text": "Only README.md changed, other files untouched",
      "evidence": [
        {
          "kind": "flow",
          "participants": [
            "README.md",
            "other files"
          ],
          "steps": [
            {
              "from": "other files",
              "to": "README.md",
              "label": "all unchanged"
            }
          ]
        }
      ]
    }
  ],
  "notChanging": [
    "All package tests continue to pass",
    "Source code and package configs unchanged",
    "Test files and test behavior unchanged"
  ],
  "filesChanged": [
    "repo/e2e-monorepo/README.md"
  ],
  "risks": [
    "None"
  ],
  "decisions": [],
  "scenarioProves": {
    "run-all-tests": ["2"]
  },
  "checks": {
    "checks": [
      {
        "label": "README contains new test command line",
        "cwd": "repo/e2e-monorepo",
        "executable": "grep",
        "args": [
          "-qxF",
          "Run all package tests with pnpm -r test.",
          "README.md"
        ],
        "proves": [
          "1"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "Only README.md changed",
        "cwd": "repo/e2e-monorepo",
        "executable": "git",
        "args": [
          "diff",
          "--quiet",
          "$ROVARA_BASE_SHA",
          "HEAD",
          "--",
          ".",
          ":(exclude)README.md"
        ],
        "proves": [
          "3"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Run all package tests",
        "cwd": "repo/e2e-monorepo",
        "executable": "pnpm",
        "args": [
          "-r",
          "test"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "2",
          "nc1"
        ],
        "expectOnBase": "pass"
      }
    ],
    "none_reason": null
  }
}
```