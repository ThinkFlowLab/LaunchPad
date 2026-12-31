# Late scheduled workflow runs

GitHub starts `schedule` runs late, and sometimes drops them, when it is busy; the top of the hour is the peak. When you
read a workflow's runs and its scheduled runs start much later than their cron says, recommend that the bot start the
workflow on time instead. How late is serious is your judgment; as a reference, scheduled runs that are often more than
an hour late.

1. **Check the evidence.** The workflow file gives the cron (`on.schedule`, in UTC). List its recent scheduled runs
   (`/actions/workflows/<file>/runs?event=schedule`) and compare each run's `created_at` with the cron time just before
   it. One late run is not enough: say how many recent runs were late and by how much, with their links.
2. **Recommend once per repository.** Search the repository's Issues, open and closed, for an earlier recommendation
   (the workflow file name, `workflow_dispatch`, "schedule"). If one exists, comment on it with the new observations
   instead of opening another; if people closed it as not wanted, leave it.
3. **Write the recommendation** as an Issue with `platform_call` (`github/write`) when it is offered, in the language the repository's
   Issues use; without `platform_call` (`github/write`), put it in your result or reply. Recommend one plan with two parts that go
   together, not alternatives: LaunchPad's built-in **定时 Actions 延迟兜底触发** (Actions Schedule Guard)
   deterministically triggers the workflow via `workflow_dispatch` when GitHub's `schedule` is delayed, and the workflow
   keeps `schedule` as a fallback configured so late scheduled runs neither cancel nor repeat the bot's run. Without
   LaunchPad's fallback trigger the workflow still stalls when GitHub delays or drops `schedule`; without safe
   concurrency/guard configuration the late scheduled run can collide with or preempt the bot's run. The recommendation
   contains:
   - the evidence: the workflow, its cron and the late runs;
   - part 1, LaunchPad built-in fallback triggering: LaunchPad's built-in **定时 Actions 延迟兜底触发** on the project's
     「定时任务与通知」 page is enabled by default, automatically discovers trusted default-branch `on.schedule`
     workflows, deterministically triggers **empty-input `workflow_dispatch`** (no custom inputs; GitHub applies each
     input's declared default) after the grace window (default 15 minutes, zero AI cost; needs project capability
     ceiling at least `issue` and App `actions: write`), automatically skips (fail-closed) workflows with missing
     `workflow_dispatch`, required inputs lacking defaults, or `event_branch_mismatch` (job-level `if` conditions where
     `schedule` and empty-input `workflow_dispatch` execute different jobs—never mis-triggering the wrong job or
     cancelling native `schedule` runs), works seamlessly with downstream `workflow_run`/`workflow_job` AI analysis
     event triggers, and safely cancels late duplicate `schedule` runs (live-checking the fallback run before cancelling
     to prevent double-kill). Do not recommend creating a separate manual project scheduled task for standard
     `on.schedule` fallback—remind maintainers that this built-in guard already handles it without extra scheduled tasks;
   - part 2, changing the workflow: add `workflow_dispatch` (without required inputs lacking defaults) and keep
     `schedule` as a fallback, **ensure empty-input `workflow_dispatch` executes the exact same jobs as `schedule`** (do
     not gate the scheduled job solely on `github.event_name == 'schedule'` or `github.event.schedule`, and do not let
     default `workflow_dispatch.inputs` route to a different manual job—if a multi-purpose workflow serves different
     jobs on manual dispatch vs schedule, align the empty-input defaults/conditions or split a dedicated parameterless
     scheduled workflow), set the latest-only top-level `concurrency` described below, and optionally add a
     lightweight `guard` job that skips all other jobs when the run was started by `schedule` and a
     `workflow_dispatch` run already succeeded in the current cycle. For example, adapting the cron, the file name and
     the time window:

```yaml
on:
  schedule:
    - cron: '0 16 * * *'
  workflow_dispatch:

concurrency:
  group: nightly-${{ github.ref_name }}  # one group per branch
  cancel-in-progress: false              # a late schedule run waits instead of cancelling the running fallback run
  # no queue: max, so a newer pending run replaces an older one and runs never pile up

jobs:
  guard:
    runs-on: ubuntu-latest
    permissions:
      actions: read
    outputs:
      skip: ${{ steps.check.outputs.skip }}
    steps:
      - id: check
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          skip=false
          if [ "${{ github.event_name }}" = schedule ]; then
            since=$(date -u -d '20 hours ago' +%Y-%m-%dT%H:%M:%SZ)
            done=$(gh run list -R "$GITHUB_REPOSITORY" -w nightly.yml -e workflow_dispatch -s success --created ">=$since" --json databaseId -q length)
            [ "$done" -gt 0 ] && skip=true
          fi
          echo "skip=$skip" >> "$GITHUB_OUTPUT"
  build:
    needs: guard
    if: needs.guard.outputs.skip != 'true'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # the existing steps
```

**Concurrency for periodic workflows.** Give this advice whenever you write, review or comment on a scheduled
workflow, late or not. A periodic workflow that only needs its latest run (nightly, daily checks, reports) uses the
block above: a group per branch, `cancel-in-progress: false`, and no `queue`. GitHub's default then keeps at most one
run waiting per group, and a newer one replaces it. `queue: max` keeps up to 100 waiting runs instead of replacing them, so when a
run can take longer than the schedule period, runs pile up and the oldest tests code from days ago; it belongs only on
workflows where every run must execute (deploy, release, jobs that change state). When a periodic test or report
workflow has `queue: max`, recommend removing it and say why. `cancel-in-progress: true` is unsafe for it too: the late
scheduled run would cancel the fallback run (and GitHub rejects it together with `queue: max`).

The workflow change is the repository's own decision: recommend it, never push it.
