---
name: merge-queue
description: Use before enqueueing a pull request into the rebase merge queue of main, before rewriting the history of a pull request, and when the queue removed a pull request, especially with reason invalid_merge_commit while the pull request still shows as mergeable. Covers the pre-enqueue checks, keeping history rebase-safe, and diagnosing a rebase that differs from the merge.
---

# Merge queue (rebase)

`main` accepts changes only through a merge queue that rebases the commits of each pull request one by one onto `main`. Before any check runs, GitHub compares that rebase with a three-way merge of the pull request head. If the two differ, the queue removes the pull request with "invalid changes in the merge commit" (`RemovedFromMergeQueueEvent.reason` is `invalid_merge_commit`). `mergeable` describes only the merge, so the pull request page can still say clean while the REST field `rebaseable` is `false`.

Who may enqueue is set by the project's rules; this skill covers doing it safely. The `gh` commands below assume a maintainer whose `gh` can write. Inside launchpad the shell `gh` token is read-only: read the pull request with `github_read` (`/pulls/<n>`), and only when your role and the project's merge policy allow merging, enqueue with `github_write` `PUT /pulls/<n>/merge` with `sha` set to the checked head. The control plane turns that into `enqueuePullRequest` pinned to that head.

## Before enqueueing

1. Read the head and its state:
   ```sh
   gh api repos/{owner}/{repo}/pulls/<n> --jq '{head: .head.sha, mergeable, rebaseable, mergeable_state}'
   ```
   `rebaseable: true` means go on. `null` means GitHub is still computing; read it again after a short wait. `false` means fix the history first (below): enqueueing the same head again fails for the same reason.
2. The required checks for that head have passed.
3. Enqueue exactly the head you checked, so a later push cannot slip in:
   ```sh
   id=$(gh pr view <n> --json id --jq .id)
   gh api graphql -f query='mutation($id:ID!,$oid:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$oid}){mergeQueueEntry{state position}}}' -f id="$id" -f oid=<checked head>
   ```
   Never bypass the queue with `gh pr merge` (`--rebase`, `--merge`, `--squash` or `--admin`).

## Keeping history rebase-safe

The queue replays every commit, not only the final diff. A commit that adds a change and a later commit that takes it back cancel out on the original base of the pull request. When `main` already contains the same change (for example, it was split into its own pull request that merged first), the replay turns the add into a no-op and the take-back deletes the copy on `main`. The merge keeps that copy, so the two results differ.

- To move a change out of a pull request, remove it from the commit that introduced it. Do not append a revert commit.
- Trap: squashing or fixing up during a rebase onto `main`, or a plain `git rebase origin/main`, applies the take-back to the version on `main`. The pull request then explicitly deletes that change: `rebaseable` turns `true`, the queue merges it, and `main` silently loses the change.
- Correct order:
  1. Combine or drop the add and take-back pair on the original base: `git rebase -i "$(git merge-base origin/main HEAD)"`.
  2. `git diff <old head> HEAD` prints nothing: the final code has not changed.
  3. Only then `git rebase origin/main`.

## Diagnosing

This replays the pull request onto `main` the way the queue does and compares the result with the merge, without touching the work tree (git 2.38 or newer). Any diff it prints is exactly what the rebase would add or drop compared with the merge. If it stops at a commit instead, that commit conflicts (exit 1) or git failed (any other exit); there is no comparison to read.

```sh
head=<pull request head>
(
  set -e; onto=$(git rev-parse origin/main)
  for c in $(git rev-list --reverse "$(git merge-base origin/main "$head")..$head"); do
    # Cherry-pick c onto $onto: a three-way merge whose base is c's parent. Parentless stand-in
    # commits pin that base without merge-tree --merge-base, which needs git 2.40.
    base=$(git commit-tree "$c^^{tree}" -m base)
    tree=$(git merge-tree --write-tree "$(git commit-tree "$onto^{tree}" -p "$base" -m ours)" "$(git commit-tree "$c^{tree}" -p "$base" -m theirs)") \
      || { echo "stopped at $c (exit $?)"; exit 1; }
    onto=$(git commit-tree "$tree" -p "$onto" -m replay)
  done
  git diff "$(git merge-tree --write-tree origin/main "$head" | head -1)" "$onto^{tree}"
)
```

To read why the queue removed a pull request:

```sh
gh api graphql -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){timelineItems(last:5,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{createdAt reason}}}}}}' -F o=<owner> -F r=<repo> -F n=<n>
```

## After fixing

1. The diagnosis on the new head prints nothing.
2. The new head matches what merging the old head into the same `main` commit would have produced. `git merge-base origin/main HEAD` is the `main` commit the new head is based on; comparing with a newer `origin/main` would list the commits that landed since as differences.
   ```sh
   git diff "$(git merge-tree --write-tree "$(git merge-base origin/main HEAD)" <old head> | head -1)" HEAD
   ```
   Any difference must be a change you made on purpose. Deleted lines that `main` had added mean the take-back landed on the version on `main`. The diagnosis alone cannot catch that trap, because after a bad rebase the replay and the merge agree on the wrong result.
3. Push with `--force-with-lease`, wait for the required checks on the new head, read `rebaseable` again, then enqueue the new head.
