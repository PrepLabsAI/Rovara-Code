```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add GET /health and a supertest test in sample-api-node",
  "why": [
    {
      "text": "In sample-api-node only, add GET /health returning {status:'ok'} with a supertest test appended to src/app.test.ts. Use exactly these checks.",
      "author": "request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "GET /health returns 200 with JSON { status: 'ok' }.",
      "evidence": [
        {
          "kind": "sketch",
          "language": "ts",
          "code": "app.get(\"/health\", (_req, res) => {\n  res.json({ status: \"ok\" });\n});",
          "note": "New route added inside createApp() in src/app.ts"
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "Implemented in src/app.ts within createApp() using app.get('/health', ...).",
          "children": [
            {
              "id": "1.1.1",
              "text": "createApp defines routes; health route added before return app.",
              "evidence": [
                {
                  "kind": "code",
                  "path": "repo/sample-api-node/src/app.ts",
                  "startLine": 1,
                  "endLine": 18,
                  "anchor": "import express from \"express\";",
                  "note": "Shows Express app and existing routes; health is additive."
                }
              ]
            }
          ]
        },
        {
          "id": "1.2",
          "text": "Endpoint has no inputs; ignores request body and query parameters."
        }
      ]
    },
    {
      "id": "2",
      "text": "A supertest test verifies /health returns { status: 'ok' }.",
      "evidence": [
        {
          "kind": "sketch",
          "language": "ts",
          "code": "describe(\"health endpoint\", () => {\n  const app = createApp();\n  it(\"returns ok\", async () => {\n    const res = await request(app).get(\"/health\");\n    expect(res.status).toBe(200);\n    expect(res.body).toEqual({ status: \"ok\" });\n  });\n});",
          "note": "Appended to src/app.test.ts; matches current style."
        }
      ],
      "children": [
        {
          "id": "2.1",
          "text": "Test is appended to src/app.test.ts without altering existing tests.",
          "children": [
            {
              "id": "2.1.1",
              "text": "Existing brands tests remain unchanged and still pass.",
              "evidence": [
                {
                  "kind": "code",
                  "path": "repo/sample-api-node/src/app.test.ts",
                  "startLine": 1,
                  "endLine": 22,
                  "anchor": "import request from \"supertest\";",
                  "note": "Shows current brands tests to be preserved."
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "3",
      "text": "Lint and TypeScript typecheck pass after the change."
    },
    {
      "id": "4",
      "text": "Existing /brands endpoints continue to behave exactly as before.",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/sample-api-node/src/app.ts",
          "startLine": 1,
          "endLine": 18,
          "anchor": "import express from \"express\";",
          "note": "Brands routes are present; health route does not affect them."
        }
      ]
    }
  ],
  "notChanging": [
    "repo/sample-api-node/src/server.ts remains unchanged.",
    "repo/sample-api-node/src/brands.ts remains unchanged.",
    "repo/sample-api-node/package.json scripts remain unchanged.",
    "repo/sample-api-node/eslint.config.js remains unchanged."
  ],
  "filesChanged": [
    "repo/sample-api-node/src/app.ts",
    "repo/sample-api-node/src/app.test.ts"
  ],
  "risks": [
    "Vitest may not create parent directory for reports/junit.xml; cannot add mkdir due to exact checks.",
    "New test must satisfy lint rules.",
    "Route must not interfere with existing paths; /health is unique."
  ],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "Tests (vitest junit)",
        "cwd": "repo/sample-api-node",
        "executable": "yarn",
        "args": [
          "vitest",
          "run",
          "--reporter=junit",
          "--outputFile=reports/junit.xml"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "1",
          "1.1",
          "1.1.1",
          "1.2",
          "2",
          "2.1",
          "2.1.1",
          "4"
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
          "3",
          "nc1",
          "nc2",
          "nc3",
          "nc4"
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
          "3"
        ]
      }
    ],
    "none_reason": null
  }
}
```