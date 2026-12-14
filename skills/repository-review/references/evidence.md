# Review evidence

For each important claim, identify a user or caller entry point, the scenario, and its observable result. Check whether the cited test enters through the right path and whether its assertion would catch a regression. Compare relevant results with the base when needed.

Use this shape for the summary:

- **Reviewed revisions** — base SHA and head SHA. Name any integrated commit that was tested.
- **Findings** — regression condition, concrete impact, and a location in the current diff.
- **Verified** — commands or steps, actual results, and the scenario each result supports.
- **Failed or unverified** — what failed, could not be run, or needs another environment, with the reason. Identify any known baseline failures separately.

When commands cannot safely run, ground the review in the diff, surrounding code, and available CI for the exact revision. A previous review's result is evidence for the revision it names.
