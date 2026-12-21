# Engineering card recipes

Use these as complete `set_feishu_card` examples. Every value below is illustrative. Substitute verified evidence and localize all visible text and prompts. Include a plain-text fallback. Keep sensitive paths, tenant identifiers and logs out of group cards. Keep the read receipt separate from any follow-up request. The receipt is shared, so never use it to identify who approved something or to count individual readers.

## Review evidence

```json
{
  "card": {
    "header": {
      "title": "Review evidence · #42",
      "template": "blue"
    },
    "elements": [
      {
        "tag": "markdown",
        "content": "**Head** `a1b2c3d` · **Checks** 18/18\nOne open question about the retry limit. The timeout case is covered."
      },
      {
        "tag": "collapsible_panel",
        "header": {
          "title": {
            "tag": "plain_text",
            "content": "Evidence"
          }
        },
        "elements": [
          {
            "tag": "markdown",
            "content": "`test/retry.test.mjs` · retry after a transient failure\n`src/retry.ts` · check the attempt cap"
          }
        ]
      }
    ],
    "receipt": true,
    "actions": [
      {
        "id": "review",
        "label": "Recheck head",
        "type": "primary",
        "prompt": "Read the current PR head and summarize any changes to checks or open findings. Do not approve or merge."
      }
    ]
  }
}
```

## Evaluation comparison

```json
{
  "card": {
    "header": {
      "title": "Evaluation · same 100 cases",
      "template": "turquoise"
    },
    "elements": [
      {
        "tag": "table",
        "page_size": 5,
        "columns": [
          {
            "name": "run",
            "display_name": "Run",
            "data_type": "text"
          },
          {
            "name": "passed",
            "display_name": "Passed",
            "data_type": "number"
          },
          {
            "name": "p95",
            "display_name": "P95 (ms)",
            "data_type": "number"
          }
        ],
        "rows": [
          {
            "run": "Base",
            "passed": 95,
            "p95": 320
          },
          {
            "run": "Candidate",
            "passed": 98,
            "p95": 350
          }
        ]
      },
      {
        "tag": "markdown",
        "content": "**Trade-off** · Three more cases passed. P95 rose by 30 ms."
      }
    ],
    "receipt": true,
    "actions": [
      {
        "id": "compare",
        "label": "Inspect regressions",
        "type": "primary",
        "prompt": "Compare failures on the same evaluation set and report new regressions. Do not start a new run."
      }
    ]
  }
}
```

## Long-running progress and clarification

```json
{
  "card": {
    "header": {
      "title": "Release rehearsal · 2 of 3 steps complete",
      "template": "orange"
    },
    "elements": [
      {
        "tag": "markdown",
        "content": "✓ Build · ✓ Unit tests · **Waiting for environment selection**\nChoose a proposal to inspect. Neither option deploys."
      }
    ],
    "receipt": true,
    "actions": [
      {
        "id": "staging",
        "label": "Inspect staging",
        "type": "primary",
        "prompt": "Check staging availability and return a plan. Do not deploy or reserve resources."
      },
      {
        "id": "sandbox",
        "label": "Inspect sandbox",
        "prompt": "Check sandbox availability and return a plan. Do not start jobs or reserve resources."
      }
    ]
  }
}
```

## Resource diagnosis

```json
{
  "card": {
    "header": {
      "title": "Runner diagnosis · queue delayed",
      "template": "red"
    },
    "elements": [
      {
        "tag": "markdown",
        "content": "**Observed** · 3 pending jobs, 0 idle runners at 10:00 UTC.\n**Hypothesis** · Capacity is exhausted. Check the heartbeat before requesting more machines."
      },
      {
        "tag": "hr"
      },
      {
        "tag": "markdown",
        "content": "Last heartbeat 09:59 UTC · No changes made."
      }
    ],
    "receipt": true,
    "actions": [
      {
        "id": "inspect",
        "label": "Refresh capacity",
        "type": "primary",
        "prompt": "Re-read idle capacity, queue age and heartbeat. Report confirmed facts separately from hypotheses. Do not provision or restart machines."
      }
    ]
  }
}
```
