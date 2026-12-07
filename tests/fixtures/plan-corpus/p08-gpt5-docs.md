```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add GET /health returning shared healthPayload JSON with tests",
  "why": [
    {
      "text": "Add a GET /health endpoint that returns the JSON from healthPayload() in @example-scope/sample-shared, with a supertest test for it. Change only sample-api-node.",
      "author": "request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "GET /health returns healthPayload() JSON with HTTP 200.",
      "evidence": [
        {
          "kind": "sketch",
          "language": "ts",
          "code": "// supertest expectation example\nconst res = await request(app).get(\"/health\");\nexpect(res.status).toBe(200);\nexpect(res.body).toEqual(healthPayload());",
          "note": "Behavior asserted by new test"
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "Route implemented in src/app.ts using healthPayload() from shared.",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/sample-api-node/src/app.ts",
              "startLine": 1,
              "endLine": 22,
              "anchor": "import express from \"express\";",
              "note": "Current app wiring and existing routes"
            },
            {
              "kind": "sketch",
              "language": "ts",
              "code": "import { healthPayload } from \"@example-scope/sample-shared\";\n\napp.get(\"/health\", (_req, res) => {\n  res.json(healthPayload());\n});",
              "note": "New import and route to add"
            }
          ]
        },
        {
          "id": "1.2",
          "text": "Supertest verifies 200 and body equals healthPayload() in app.test.ts.",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/sample-api-node/src/app.test.ts",
              "startLine": 1,
              "endLine": 26,
              "anchor": "import request from \"supertest\";",
              "note": "Existing test style and setup"
            },
            {
              "kind": "sketch",
              "language": "ts",
              "code": "import { healthPayload } from \"@example-scope/sample-shared\";\n\nit(\"returns health payload\", async () => {\n  const res = await request(app).get(\"/health\");\n  expect(res.status).toBe(200);\n  expect(res.body).toEqual(healthPayload());\n});",
              "note": "New test to add"
            }
          ]
        }
      ]
    },
    {
      "id": "2",
      "text": "sample-api-node lints, typechecks and builds cleanly after change.",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/sample-api-node/package.json",
          "startLine": 1,
          "endLine": 36,
          "anchor": "{",
          "note": "lint, typecheck, build scripts and dependencies exist"
        }
      ]
    }
  ],
  "notChanging": [
    "Brands endpoints at /brands and /brands/:slug remain unchanged and still pass tests.",
    "Server bootstrap in src/server.ts is unchanged.",
    "No changes in repositories other than repo/sample-api-node."
  ],
  "risks": [
    "healthPayload() may include dynamic fields causing deep-equality flakiness.",
    "@example-scope/sample-shared may not export healthPayload in current version.",
    "ESM import path or types could differ, causing type errors.",
    "Lint rules may require minor formatting adjustments."
  ],
  "decisions": [
    {
      "id": "d1",
      "claimId": "1.2",
      "question": "How strictly should the test compare the /health response?",
      "options": [
        {
          "id": "full",
          "label": "Deep-equal the whole object",
          "consequence": "Strong guarantee matches shared payload; may fail if payload has dynamic fields."
        },
        {
          "id": "subset",
          "label": "Assert selected stable fields",
          "consequence": "Less brittle if payload changes; weaker guarantee than request asks."
        },
        {
          "id": "snapshot",
          "label": "Use snapshot of payload",
          "consequence": "Captures full shape but adds snapshot maintenance."
        }
      ],
      "recommended": "full"
    }
  ],
  "checks": {
    "checks": [
      {
        "label": "Unit tests (pytest)",
        "cwd": "repo/sample-agent-py",
        "executable": "uv",
        "args": [
          "run",
          "pytest",
          "-q",
          "--junitxml=reports/junit.xml"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "nc3"
        ]
      },
      {
        "label": "Lint (ruff)",
        "cwd": "repo/sample-agent-py",
        "executable": "uv",
        "args": [
          "run",
          "ruff",
          "check",
          "."
        ],
        "timeoutSeconds": 600,
        "proves": [
          "nc3"
        ]
      },
      {
        "label": "Tests",
        "cwd": "repo/sample-api-node",
        "executable": "yarn",
        "args": [
          "test"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "1",
          "1.2",
          "nc1"
        ]
      },
      {
        "label": "Lint",
        "cwd": "repo/sample-api-node",
        "executable": "yarn",
        "args": [
          "lint"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "2",
          "nc2"
        ]
      },
      {
        "label": "Type check",
        "cwd": "repo/sample-api-node",
        "executable": "yarn",
        "args": [
          "typecheck"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "2",
          "nc2"
        ]
      },
      {
        "label": "Build",
        "cwd": "repo/sample-api-node",
        "executable": "yarn",
        "args": [
          "build"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "2",
          "nc2"
        ]
      },
      {
        "label": "Tests",
        "cwd": "repo/sample-brands-web",
        "executable": "yarn",
        "args": [
          "test"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "nc3"
        ]
      },
      {
        "label": "Lint",
        "cwd": "repo/sample-brands-web",
        "executable": "yarn",
        "args": [
          "lint"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "nc3"
        ]
      },
      {
        "label": "Type check",
        "cwd": "repo/sample-brands-web",
        "executable": "yarn",
        "args": [
          "typecheck"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "nc3"
        ]
      },
      {
        "label": "Build",
        "cwd": "repo/sample-brands-web",
        "executable": "yarn",
        "args": [
          "build"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "nc3"
        ]
      },
      {
        "label": "Unit tests (pytest)",
        "cwd": "repo/sample-cloud-fn-py",
        "executable": "uv",
        "args": [
          "run",
          "pytest",
          "-q",
          "--junitxml=reports/junit.xml"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "nc3"
        ]
      }
    ],
    "none_reason": null
  }
}
```