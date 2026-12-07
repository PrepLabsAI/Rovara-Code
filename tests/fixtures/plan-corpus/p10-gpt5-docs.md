```agentx-plan
{
  "schemaVersion": 1,
  "title": "Append one line to README.md",
  "why": [
    {
      "text": "Ensure README ends with the exact line 'Beta check Full 1204.'",
      "author": "requester"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "Readers see 'Beta check Full 1204.' appended as README's final line.",
      "evidence": [
        {
          "kind": "sketch",
          "language": "text",
          "code": "...\nMain branch note added to test conflict handling.\nBeta check Full 1204.\n",
          "note": "Resulting tail of README after change, with trailing newline"
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "The exact text and punctuation are preserved."
        },
        {
          "id": "1.2",
          "text": "Existing README content remains unchanged.",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/sample-agent-py/README.md",
              "startLine": 1,
              "endLine": 8,
              "anchor": "# sample-agent-py",
              "note": "Current README content before appending"
            }
          ]
        },
        {
          "id": "1.4",
          "text": "File ends with a trailing newline after the appended line."
        }
      ]
    }
  ],
  "notChanging": [
    "README header line remains unchanged."
  ],
  "filesChanged": [
    "repo/sample-agent-py/README.md"
  ],
  "risks": [
    "Concurrent edits to README could cause a merge conflict.",
    "Line-ending conventions (LF vs CRLF) may differ across environments."
  ],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "README has the new line",
        "kind": "file-contains",
        "cwd": "repo/sample-agent-py",
        "path": "README.md",
        "text": "Beta check Full 1204.",
        "proves": [
          "1"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "README ends with newline and Beta line precedes EOF",
        "cwd": "repo/sample-agent-py",
        "executable": "python3",
        "args": [
          "-c",
          "import sys, pathlib; p=pathlib.Path('README.md'); b=p.read_bytes(); s=b.decode('utf-8','replace'); ok=b.endswith(b'\\n') and (len(s.split('\\n'))>=2) and s.split('\\n')[-2]=='Beta check Full 1204.'; sys.exit(0 if ok else 1)"
        ],
        "proves": [
          "1",
          "1.4"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "README keeps prior last content line",
        "kind": "file-contains",
        "cwd": "repo/sample-agent-py",
        "path": "README.md",
        "text": "Main branch note added to test conflict handling.",
        "proves": [
          "1.2"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "README header remains unchanged",
        "kind": "file-contains",
        "cwd": "repo/sample-agent-py",
        "path": "README.md",
        "text": "# sample-agent-py",
        "proves": [
          "nc1"
        ],
        "expectOnBase": "pass"
      }
    ],
    "none_reason": null
  }
}
```