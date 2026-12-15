// Labels an agent chooses for its pull request (#845). A repository's own rules (for example a contribution guide or a
// create-github-pr skill asking for one release:* label) tell the agent which to pick.

/** The optional labels argument of create_pull_request. */
export const pullRequestLabelsSchema = { type: 'array', maxItems: 8, items: { type: 'string' }, description: 'Optional labels for the pull request, '
  + 'each an existing label of this repository. Use them when the repository\'s contribution rules or skills ask for them (for example one '
  + 'release:* category). Reserved labels (agent/*, pr/*, gate/*, blocker, priority/critical) and the bot\'s review and development labels are '
  + 'refused. The control plane adds them after the pull request is created; a label is skipped when a person already set another label of the '
  + 'same prefix (such as type/…) on the pull request, and at most one priority/… label is added.' };
