# Subsystem design

Use this index to find the current contract and the code that owns it. Follow the source links when making or reviewing a change.

| Subsystem | Responsibility |
| --- | --- |
| [Greeting CLI](greeting.md) | Convert the first command-line argument to a greeting and write it to standard output. |
| [CI layers](ci.md) | Define the checks and supported runtime coverage for each repository event. |

For a new subsystem page, name its responsibility, public entry points, source of truth and main runtime path. Include state, failure cases, and compatibility rules when they apply. Link to the implementation by file and symbol, and to the matching page in the [verification index](../verification/README.md).

When a change affects a documented contract, update the owning page in the same PR. Keep a single reference for each contract so readers can follow links from the documentation to the implementation.
