import { Redactor } from '../../agent/common.js';
import { requestModel } from '../../agent/gateway.js';
import { selectedModel, type RuntimeModel } from '../../agent/model.js';
import type { Store } from '../../storage/database.js';
import { GATE_CLASSIFIER_MAX_OUTPUT_TOKENS, GATE_CLASSIFIER_TIMEOUT_MS } from './classifier.js';

export type GateClassifierCall = (messages: { system: string; user: string }) => Promise<unknown>;

/** The project has no model the gate may use. The caller records it as a classifier error and fails closed. */
export class GateClassifierUnavailable extends Error {
  constructor() {
    super('model_not_configured');
    this.name = 'GateClassifierUnavailable';
  }
}

/**
 * The task descriptor of one gate classification. It is an in-memory row in the shape the management assistant uses for
 * a generated title: the request is billed to the project, and no task is created.
 */
export const gateClassifierTask = (repositoryId: string) => ({ id: null, kind: 'approval.gate', repository_id: repositoryId });

export interface GateClassifierCallOptions {
  timeoutMs?: number;
  maxOutputTokens?: number;
}

/**
 * Binds the project's default model for classification. The model key stays inside the request boundary; the returned
 * function only yields the model's message content. The second request of approval stickiness reuses it with its own
 * time and output limits.
 */
export async function createProjectClassifier(
  store: Store,
  repositoryId: string,
  now: () => number = () => Date.now(),
  limits: GateClassifierCallOptions = {},
): Promise<GateClassifierCall> {
  const timeoutMs = limits.timeoutMs ?? GATE_CLASSIFIER_TIMEOUT_MS;
  const maxOutputTokens = limits.maxOutputTokens ?? GATE_CLASSIFIER_MAX_OUTPUT_TOKENS;
  let model: RuntimeModel;
  try {
    model = await selectedModel(store, repositoryId);
  } catch {
    throw new GateClassifierUnavailable();
  }
  return async messages => {
    const { value } = await requestModel({
      store,
      task: gateClassifierTask(repositoryId) as unknown as Parameters<typeof requestModel>[0]['task'],
      model,
      redactor: new Redactor(),
      requestId: `approval-gate:${now()}`,
      maxOutputTokens,
      executionSignal: AbortSignal.timeout(timeoutMs),
      body: {
        model: model.model,
        messages: [
          { role: 'system', content: messages.system },
          { role: 'user', content: messages.user },
        ],
        max_tokens: maxOutputTokens,
        temperature: 0,
        stream: false,
      },
    });
    const content = value?.choices?.[0]?.message?.content;
    return content ?? value;
  };
}

/** `timeout` when the request ran out of time; `failed` for every other refused or broken request. */
export const classifierFailureCategory = (error: unknown): 'timeout' | 'failed' => {
  const name = error instanceof Error ? error.name : '';
  const code = (error as { code?: unknown } | null)?.code;
  return name === 'TimeoutError' || name === 'AbortError' || (typeof code === 'string' && code.includes('timeout')) ? 'timeout' : 'failed';
};
