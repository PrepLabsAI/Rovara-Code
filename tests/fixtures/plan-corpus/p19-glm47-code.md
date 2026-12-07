```agentx-plan
{
  "schemaVersion": 1,
  "title": "Change greet() message in core package",
  "why": [
    {
      "text": "Change the greeting message from 'Hello' to 'Hi' in the core package's greet function",
      "author": "request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "greet(name) returns 'Hi, {name}!' instead of 'Hello, {name}!'",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/e2e-monorepo/packages/core/src/index.js",
          "startLine": 5,
          "endLine": 5,
          "anchor": "export function greet(name) {",
          "note": "Current implementation returns 'Hello, ${name}!'"
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "Function greeting text changed from 'Hello' to 'Hi'",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/e2e-monorepo/packages/core/src/index.js",
              "startLine": 6,
              "endLine": 6,
              "anchor": "  return `Hello, ${name}!`;",
              "note": "This line will change to return `Hi, ${name}!`"
            }
          ]
        }
      ]
    },
    {
      "id": "2",
      "text": "Core package tests pass with pnpm",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/e2e-monorepo/packages/core/test/core.test.js",
          "startLine": 8,
          "endLine": 10,
          "anchor": "  it(\"greets\", () => {",
          "note": "Test expects 'Hello, Rovara!' and will need updating"
        }
      ],
      "children": [
        {
          "id": "2.1",
          "text": "Test expectation updated to 'Hi, {name}!'",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/e2e-monorepo/packages/core/test/core.test.js",
              "startLine": 9,
              "endLine": 9,
              "anchor": "    expect(greet(\"Rovara\")).toBe(\"Hello, Rovara!\");",
              "note": "This assertion will change to expect 'Hi, Rovara!'"
            }
          ]
        }
      ]
    }
  ],
  "notChanging": [
    "The add() function remains unchanged",
    "The test for add() remains unchanged",
    "Package configuration and dependencies remain unchanged"
  ],
  "filesChanged": [
    "repo/e2e-monorepo/packages/core/src/index.js",
    "repo/e2e-monorepo/packages/core/test/core.test.js"
  ],
  "expectedTestChanges": [
    {
      "test": "repo/e2e-monorepo/packages/core/test/core.test.js",
      "change": "update",
      "reason": "Test expects 'Hello, Rovara!' but greet() will return 'Hi, Rovara!' after the change"
    }
  ],
  "risks": [
    "None"
  ],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "greet() returns 'Hi, {name}!'",
        "cwd": "repo/e2e-monorepo/packages/core/src",
        "executable": "grep",
        "args": [
          "-qxF",
          "  return `Hi, ${name}!`;",
          "index.js"
        ],
        "proves": [
          "1.1"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "Test expects 'Hi, Rovara!'",
        "cwd": "repo/e2e-monorepo/packages/core/test",
        "executable": "grep",
        "args": [
          "-qxF",
          "    expect(greet(\"Rovara\")).toBe(\"Hi, Rovara!\");",
          "core.test.js"
        ],
        "proves": [
          "2.1"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "Core package tests pass",
        "cwd": "repo/e2e-monorepo/packages/core",
        "executable": "pnpm",
        "args": [
          "test"
        ],
        "timeoutSeconds": 60,
        "proves": [
          "2"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Only expected files changed",
        "cwd": "repo/e2e-monorepo",
        "executable": "git",
        "args": [
          "diff",
          "--quiet",
          "$ROVARA_BASE_SHA",
          "HEAD",
          "--",
          ".",
          ":(exclude)packages/core/src/index.js",
          ":(exclude)packages/core/test/core.test.js"
        ],
        "proves": [
          "nc1",
          "nc2",
          "nc3"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "add() function unchanged",
        "cwd": "repo/e2e-monorepo/packages/core/src",
        "executable": "grep",
        "args": [
          "-qxF",
          "export function add(a, b) {",
          "index.js"
        ],
        "proves": [
          "nc1"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "add() test unchanged",
        "cwd": "repo/e2e-monorepo/packages/core/test",
        "executable": "grep",
        "args": [
          "-qxF",
          "    expect(add(2, 3)).toBe(5);",
          "core.test.js"
        ],
        "proves": [
          "nc2"
        ],
        "expectOnBase": "pass"
      }
    ],
    "none_reason": null
  }
}
```