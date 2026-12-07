```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add test confirmation note to README",
  "why": [
    {
      "text": "Add a one-line note to README.md confirming tests pass with npm run test",
      "author": "task requester"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "README.md ends with a note that tests pass with npm run test",
      "evidence": [
        {
          "kind": "sketch",
          "language": "markdown",
          "code": "Tests pass with npm run test.",
          "note": "The one-line note to be added at the end of README.md"
        },
        {
          "kind": "code",
          "path": "repo/e2e-needs-secret/README.md",
          "startLine": 1,
          "endLine": 14,
          "anchor": "# e2e-needs-secret"
        }
      ]
    },
    {
      "id": "2",
      "text": "Tests pass when run with npm run test",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/e2e-needs-secret/package.json",
          "startLine": 1,
          "endLine": 8,
          "anchor": "{"
        },
        {
          "kind": "code",
          "path": "repo/e2e-needs-secret/test/secret.test.js",
          "startLine": 1,
          "endLine": 10,
          "anchor": "import assert from \"node:assert/strict\";"
        }
      ]
    },
    {
      "id": "3",
      "text": "Only README.md is changed",
      "evidence": [
        {
          "kind": "sketch",
          "language": "text",
          "code": "git diff --name-only $ROVARA_BASE_SHA HEAD",
          "note": "Shows only README.md changed"
        }
      ]
    }
  ],
  "notChanging": [
    "No other files are modified",
    "Test files, code, and configuration remain unchanged"
  ],
  "filesChanged": [
    "repo/e2e-needs-secret/README.md"
  ],
  "risks": [
    "None"
  ],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "README contains test confirmation note",
        "cwd": "repo/e2e-needs-secret",
        "executable": "grep",
        "args": [
          "-qF",
          "Tests pass with npm run test.",
          "README.md"
        ],
        "proves": [
          "1",
          "3"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "Tests pass with npm run test",
        "cwd": "repo/e2e-needs-secret",
        "executable": "npm",
        "args": [
          "run",
          "test"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "2"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Only README.md changed",
        "cwd": "repo/e2e-needs-secret",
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
      }
    ],
    "none_reason": null
  }
}
```