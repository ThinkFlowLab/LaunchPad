# Bootstrap workflow

The [bootstrap blueprint](bootstrap-blueprint.yaml) describes stage inputs, outputs, conditional transitions and publication approval. The [repository creation standard](repository-standard.md) defines the required files, checks and handoff evidence.

The bundled file is an Open Factory Spec Blueprint fragment. In LaunchPad the current Manager or management assistant reads it as work guidance and uses its existing tools and permissions. A Factory that imports the fragment supplies its own `foreman` binding, repository configuration and authorization controls.

1. Start at `intake`. A new target goes to local preparation. An existing repository goes through read-only inspection of its trusted base, then through its normal PR path for agreed additions.
2. Verify the candidate before any remote write. A recoverable failure returns to `adapt` with the failure evidence, then to `verify` on the revised candidate.
3. Resolve changes to publication scope in `authorize_publish` before entering `publish`. Follow existing authorization for the exact action. Record unavailable permissions as a blocker and preserve the local work.
4. Read back the remote SHA and checks before handoff. Record local verification, publication, hosted CI and repository settings separately.

The structure follows the [Open Factory Spec Blueprint documentation](https://github.com/warpdotdev/open-factory-spec/blob/b1eb020dfc8de1c475c6bfdc8d2a9b6274370785/docs/blueprints.md).
