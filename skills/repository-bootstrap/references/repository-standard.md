# Repository creation standard

Use this standard for the first commit of a new project. For an existing project, use it to identify gaps and deliver the agreed additions through its normal PR flow.

The [bootstrap workflow](bootstrap-workflow.md) defines the route between these steps, including retries and publication approval.

## Plan, generate, adapt, verify, publish

| Step | Owner | Required result |
| --- | --- | --- |
| Plan | Agent | Identify the purpose, first usable behavior, owner, name, visibility, default branch, language and runtime. Check whether the repository or destination already exists. State reversible defaults and resolve any material ambiguity before creating the remote. |
| Generate | Versioned scaffold | Create the baseline files from the chosen template and explicit inputs. Support a write-free preview and reject an existing destination. The same template and inputs produce the same files. Keep this step local and independent of credentials and network. |
| Adapt | Agent | Implement the first real behavior for a product request. For a scaffold-only request, keep a clearly labeled runnable example. Update docs, tests, and CI to match the requested scope and stack. |
| Verify | Agent and CI | Test from a clean checkout with locked dependencies. Run the required local commands, execute a real entry point, and record actual results. Validate the workflow definitions and distinguish this evidence from hosted runs. |
| Publish | Authorized maintainer or connection | Initialize the agreed remote and publish the verified commit. Confirm the remote branch, SHA, and visibility. Read back the first CI run, then apply or report any required checks, queue settings, or other repository protections as authorized. |

If publication is blocked, preserve the local commit and report the exact permission or setup gap. A generated directory, a pushed commit, a passing run and an enabled branch rule are separate facts. LaunchPad onboarding begins once the repository has a commit and the App is installed.

## Required baseline

| Area | Acceptance criteria |
| --- | --- |
| Project | A runnable entry point, a documented runtime, and locked dependencies when the toolchain supports them. |
| Agent instructions | Root `AGENTS.md` lists shared checks and routes common tasks to focused workflows. Each workflow links to the relevant design, source, or verification reference only as needed. |
| Developer documentation | A runnable README, contributor guide, a design map with source ownership and contracts, and a feature verification map with setup, actions, expected results and pitfalls. |
| Tests | At least one executable assertion for project behavior and an integration check through its real entry point. Local commands and CI share the same test discovery rules. A suite must find the expected test files, and a test outside the registered suites must be reported. |
| PR handoff | A PR template covering the trigger, before/after behavior, tested revision, actual results and relevant unrun checks. |
| CI | Workflow files and local commands for the gates below. Include the same stable required check for PRs and merge queue if the provider supports it. |

## Layered gates

Each later gate includes the earlier checks and adds work that addresses a different risk. Choose checks that exercise real behavior for the stack. For example, a CLI integration gate can launch the built entry point, while a web application can drive its user path in a browser. Use `layered-ci-gates` for additional placement and security guidance.

| Stage | Trigger | Required coverage |
| --- | --- | --- |
| L1 static | PR updates | Type, format, documentation or test-discovery checks suited to the project. |
| L2 PR | `pull_request` | L1 plus hermetic unit tests and a build. Use read-only permissions and keep secrets out of the job. |
| L3 merge queue | `merge_group` where supported | Rerun PR checks on the candidate merge SHA and run integration or end-to-end checks against the built project. |
| L3 post-merge | Push to the default branch | Rerun the merge-stage checks against the actual merged commit. This is the post-merge check even when a queue is unavailable. |
| L4 nightly | Schedule and manual dispatch | Repeat L3 and cover additional supported environments or wider scenarios. Choose a representative extension such as a runtime matrix or another browser. |
| L5 release | Version tag or approved release trigger | Repeat L4 for the release revision, check version consistency, and verify any artifact before publication. |

Use one source of test selection for local and CI runs. A small project can use suite directories or runner configuration, while a larger project can use a tagged catalog. Route checks by event and bind results to the tested SHA. The stable aggregate check reports success only after all jobs required by that event succeed. Use the same name for PR and merge queue protection.

These practices follow ScienceDiscovery's cumulative profiles, shared test catalog and stable merge gate. The basic template also runs L3 on default-branch pushes to cover repositories without a configured queue. [Test profiles and catalog](https://github.com/ScienceDiscovery/sciencediscovery/blob/278773060d699c3756570f7fa56c4f6a9804ab/.ci/README.md) · [Event routing and merge gate](https://github.com/ScienceDiscovery/sciencediscovery/blob/278773060d699c3756570f7fa56c4f6a9804ab/.github/workflows/ci.yml)

Document which stages actually ran and which depend on settings or a future event. In particular, declaring `merge_group` does not enable the queue. A scheduled or tag-triggered job has its own execution evidence.

## Completion record

Report the template revision, selected inputs, repository URL when present, default branch and verified commit SHA. List each validation command with its result, hosted run links where available, and settings or checks that remain pending. A first commit is locally ready once the required files are present and its clean-checkout commands succeed. Treat remote publication and required hosted checks as complete only after reading back the corresponding commit and check results.
