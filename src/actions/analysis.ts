import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Store } from '../storage/database.js';
import type { GitHub } from '../github/client.js';
import { publicText } from '../core/redaction.js';
import { recordEvent } from '../dispatch/store.js';
import type { failedStepOutput } from './classifier.js';

export const actionsFailurePrompt = readFileSync(resolve(import.meta.dirname, '../../docs/prompts/actions-failures.md'), 'utf8');

type Failed = { job: any; output: ReturnType<typeof failedStepOutput> };

export async function requestAnalysis(store: Store, github: GitHub, run: any, failed: Failed[], tag: string | null): Promise<void> {
  const facts = github.redactor.clean({
    run: {
      id: run.id, attempt: run.run_attempt, workflow: run.name,
      ...(typeof run.display_title === 'string' && run.display_title.trim() ? { display_title: run.display_title.trim() } : {}),
      ...(typeof run.path === 'string' && run.path.trim() ? { workflow_path: run.path.trim() } : {}),
      event: run.event,
      ...(tag ? { tag_run: true, tag } : { branch: run.head_branch }), head_sha: run.head_sha,
      url: `https://github.com/${github.fullName}/actions/runs/${run.id}`,
    },
    failed_jobs: failed.map(({ job, output }) => {
      // Redact the complete line before clipping the excerpt at the event boundary.
      const tail = publicText(output.lines.slice(-400).join('\n'), github.redactor).slice(-1500);
      return { job_id: job.id, name: job.name, ...(output.problem ? { log_problem: output.problem } : {}), output_tail: tail };
    }),
  });
  const repositoryId = String(github.repository.id);
  const tagged = tag ? `（版本标签运行 ${github.redactor.text(tag).slice(0, 100)}）` : '';
  const title = `Actions 失败分析${tagged} run ${run.id} / attempt ${run.run_attempt}`;
  await recordEvent(store, {
    repositoryId, key: `${repositoryId}:actions.run_failed:${run.id}:${run.run_attempt}`, type: 'actions.run_failed', source: 'actions',
    summary: `Actions 运行失败${tagged}：${String(facts.run.workflow || '').slice(0, 120)} run ${run.id} / attempt ${run.run_attempt}`,
    facts, options: [{ id: 'analysis', work: 'task.request', title, default: true, spec: { type: 'generic' } }],
  }, true);
}
