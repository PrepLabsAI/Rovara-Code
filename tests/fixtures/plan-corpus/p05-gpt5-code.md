```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add GET /ping with supertest test in sample-api-node",
  "why": [
    {
      "text": "Add GET /ping returning {pong:true} with a supertest test appended; run the specified checks.",
      "author": "request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "GET /ping returns 200 with JSON body { pong: true }.",
      "children": [
        {
          "id": "1.1",
          "text": "Express app defines GET /ping that responds with JSON.",
          "children": [
            {
              "id": "1.1.1",
              "text": "Add app.get(\"/ping\", ...) before returning app in src/app.ts.",
              "evidence": [
                {
                  "kind": "sketch",
                  "language": "ts",
                  "code": "app.get(\"/ping\", (_req, res) => {\n  res.json({ pong: true });\n});",
                  "note": "Minimal new route"
                },
                {
                  "kind": "code",
                  "path": "repo/sample-api-node/src/app.ts",
                  "startLine": 4,
                  "endLine": 22,
                  "anchor": "export function createApp() {",
                  "note": "Current app structure to extend"
                }
              ]
            }
          ]
        },
        {
          "id": "1.2",
          "text": "A vitest test asserts 200 and body { pong: true } via supertest.",
          "children": [
            {
              "id": "1.2.1",
              "text": "Append new describe block for /ping in src/app.test.ts.",
              "evidence": [
                {
                  "kind": "sketch",
                  "language": "ts",
                  "code": "describe(\"ping\", () => {\n  const app = createApp();\n  it(\"responds with pong\", async () => {\n    const res = await request(app).get(\"/ping\");\n    expect(res.status).toBe(200);\n    expect(res.body).toEqual({ pong: true });\n  });\n});",
                  "note": "Appended after existing tests"
                },
                {
                  "kind": "code",
                  "path": "repo/sample-api-node/src/app.test.ts",
                  "startLine": 5,
                  "endLine": 26,
                  "anchor": "describe(\"brands api\", () => {",
                  "note": "Existing test pattern to follow"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "2",
      "text": "Existing brands endpoints and tests continue to pass unchanged.",
      "children": [
        {
          "id": "2.1",
          "text": "Keep /brands and /brands/:slug routes unmodified.",
          "children": [
            {
              "id": "2.1.1",
              "text": "Existing routes in src/app.ts remain as-is.",
              "evidence": [
                {
                  "kind": "code",
                  "path": "repo/sample-api-node/src/app.ts",
                  "startLine": 8,
                  "endLine": 19,
                  "anchor": "  app.get(\"/brands\", (_req, res) => {",
                  "note": "Routes to remain unchanged"
                }
              ]
            }
          ]
        }
      ]
    }
  ],
  "notChanging": [
    "No package.json scripts, dependencies, or configs are modified.",
    "No changes in other repositories; sample-api-node only.",
    "Brands API response shapes and error handling remain identical.",
    "No new dependencies are added.",
    "Node and TypeScript configs remain unchanged."
  ],
  "filesChanged": [
    "repo/sample-api-node/src/app.ts",
    "repo/sample-api-node/src/app.test.ts"
  ],
  "risks": [
    "ESLint style or import ordering could fail if code style mismatches.",
    "TypeScript types for Express handlers must be compatible.",
    "Route placement must not interfere with existing dynamic routes.",
    "Test scoping must avoid reliance on other describe blocks' state."
  ],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "Vitest with JUnit output",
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
          "1.2",
          "2"
        ]
      },
      {
        "label": "ESLint",
        "cwd": "repo/sample-api-node",
        "executable": "yarn",
        "args": [
          "lint"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "1.1.1",
          "1.2.1"
        ]
      },
      {
        "label": "TypeScript typecheck",
        "cwd": "repo/sample-api-node",
        "executable": "yarn",
        "args": [
          "typecheck"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "1.1.1",
          "1.2.1"
        ]
      }
    ],
    "none_reason": null
  }
}
```