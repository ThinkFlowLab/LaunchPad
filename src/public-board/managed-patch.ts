import { fail, object, randomId } from '../core/security.js';
import {
  blockTypeLabel,
  collectSubtreeBlockIds,
  findManagedBoardBlock,
  summarizeBlockForAssistant,
  validateManagedBoardDocument,
  walkManagedBoardBlocks,
  type ManagedBoardAiStep,
  type ManagedBoardBlock,
  type ManagedBoardDocument,
} from './managed-schema.js';

export type ManagedBoardPatchOperation =
  | { op: 'update_block'; block_id: string; patch: Record<string, unknown> }
  | { op: 'insert_block'; parent_id?: string | null; tab_id?: string | null; index?: number; block: Record<string, unknown> }
  | { op: 'remove_block'; block_id: string }
  | { op: 'move_block'; block_id: string; target_parent_id?: string | null; target_tab_id?: string | null; index?: number }
  | { op: 'update_board_meta'; title?: string; subtitle?: string; audience?: string | null; objective?: string | null }
  | { op: 'upsert_ai_step'; step: Record<string, unknown> }
  | { op: 'remove_ai_step'; step_id: string };

export interface ManagedBoardBlockChange {
  block_id: string;
  block_type: string;
  block_title: string;
  breadcrumb: string;
  kind: 'added' | 'updated' | 'removed' | 'moved';
  fields: string[];
  before_summary: Record<string, unknown> | null;
  after_summary: Record<string, unknown> | null;
}

export interface ManagedBoardPatchDiff {
  meta_changed: string[];
  changed_block_ids: string[];
  added_block_ids: string[];
  removed_block_ids: string[];
  moved_block_ids: string[];
  ai_step_changes: Array<{ step_id: string; name: string; kind: 'added' | 'updated' | 'removed' }>;
  changes: ManagedBoardBlockChange[];
}

export interface ManagedBoardPatchPreview {
  preview_id: string;
  project_id: string;
  base_revision: number;
  target_block_id: string | null;
  summary: string;
  operations: ManagedBoardPatchOperation[];
  diff: ManagedBoardPatchDiff;
  candidate_document: ManagedBoardDocument;
}

const MAX_PATCH_OPERATIONS = 30;
const ALLOWED_OPS = new Set([
  'update_block',
  'insert_block',
  'remove_block',
  'move_block',
  'update_board_meta',
  'upsert_ai_step',
  'remove_ai_step',
]);

function cloneDoc(doc: ManagedBoardDocument): ManagedBoardDocument {
  return JSON.parse(JSON.stringify(doc)) as ManagedBoardDocument;
}

function findChildArray(
  blocks: ManagedBoardBlock[],
  parentId: string | null | undefined,
  tabId: string | null | undefined,
): ManagedBoardBlock[] | null {
  if (!parentId) return blocks;
  for (const block of blocks) {
    if (block.id === parentId) {
      if (block.type === 'tabs') {
        if (!tabId) return block.tabs[0]?.children ?? null;
        const tab = block.tabs.find(t => t.id === tabId);
        return tab ? tab.children : null;
      }
      if ('children' in block && Array.isArray(block.children)) {
        return block.children;
      }
      return null;
    }
    if ('children' in block && Array.isArray(block.children)) {
      const nested = findChildArray(block.children, parentId, tabId);
      if (nested) return nested;
    } else if (block.type === 'tabs') {
      for (const tab of block.tabs) {
        const nested = findChildArray(tab.children, parentId, tabId);
        if (nested) return nested;
      }
    }
  }
  return null;
}

function detachBlock(blocks: ManagedBoardBlock[], blockId: string): ManagedBoardBlock | null {
  for (let i = 0; i < blocks.length; i++) {
    const item = blocks[i]!;
    if (item.id === blockId) {
      blocks.splice(i, 1);
      return item;
    }
    if ('children' in item && Array.isArray(item.children)) {
      const found = detachBlock(item.children, blockId);
      if (found) return found;
    } else if (item.type === 'tabs') {
      for (const tab of item.tabs) {
        const found = detachBlock(tab.children, blockId);
        if (found) return found;
      }
    }
  }
  return null;
}

function locateBlockMut(blocks: ManagedBoardBlock[], blockId: string): { list: ManagedBoardBlock[]; index: number; block: ManagedBoardBlock } | null {
  for (let i = 0; i < blocks.length; i++) {
    const item = blocks[i]!;
    if (item.id === blockId) return { list: blocks, index: i, block: item };
    if ('children' in item && Array.isArray(item.children)) {
      const found = locateBlockMut(item.children, blockId);
      if (found) return found;
    } else if (item.type === 'tabs') {
      for (const tab of item.tabs) {
        const found = locateBlockMut(tab.children, blockId);
        if (found) return found;
      }
    }
  }
  return null;
}

export function parsePatchOperations(raw: unknown): ManagedBoardPatchOperation[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PATCH_OPERATIONS) {
    return fail(400, 'invalid_managed_board_patch', 'operations');
  }
  const out: ManagedBoardPatchOperation[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = object(raw[i]);
    const op = typeof item.op === 'string' ? item.op.trim() : '';
    if (!ALLOWED_OPS.has(op)) return fail(400, 'invalid_managed_board_patch', `operations[${i}].op`);

    if (op === 'update_block') {
      const blockId = typeof item.block_id === 'string' ? item.block_id.trim().toLowerCase() : '';
      if (!blockId) return fail(400, 'invalid_managed_board_patch', `operations[${i}].block_id`);
      const patch = object(item.patch);
      if ('id' in patch && String(patch.id).trim().toLowerCase() !== blockId) {
        return fail(400, 'invalid_managed_board_patch', `operations[${i}].patch.id`);
      }
      out.push({ op: 'update_block', block_id: blockId, patch });
    } else if (op === 'insert_block') {
      const parentId = item.parent_id === undefined || item.parent_id === null || item.parent_id === ''
        ? null
        : (typeof item.parent_id === 'string' ? item.parent_id.trim().toLowerCase() : fail(400, 'invalid_managed_board_patch', `operations[${i}].parent_id`));
      const tabId = item.tab_id === undefined || item.tab_id === null || item.tab_id === ''
        ? null
        : (typeof item.tab_id === 'string' ? item.tab_id.trim().toLowerCase() : fail(400, 'invalid_managed_board_patch', `operations[${i}].tab_id`));
      const index = item.index === undefined || item.index === null
        ? undefined
        : (typeof item.index === 'number' && Number.isSafeInteger(item.index) && item.index >= 0
          ? item.index
          : fail(400, 'invalid_managed_board_patch', `operations[${i}].index`));
      const block = object(item.block);
      out.push({ op: 'insert_block', parent_id: parentId, tab_id: tabId, ...(index !== undefined ? { index } : {}), block });
    } else if (op === 'remove_block') {
      const blockId = typeof item.block_id === 'string' ? item.block_id.trim().toLowerCase() : '';
      if (!blockId) return fail(400, 'invalid_managed_board_patch', `operations[${i}].block_id`);
      out.push({ op: 'remove_block', block_id: blockId });
    } else if (op === 'move_block') {
      const blockId = typeof item.block_id === 'string' ? item.block_id.trim().toLowerCase() : '';
      if (!blockId) return fail(400, 'invalid_managed_board_patch', `operations[${i}].block_id`);
      const targetParentId = item.target_parent_id === undefined || item.target_parent_id === null || item.target_parent_id === ''
        ? null
        : (typeof item.target_parent_id === 'string' ? item.target_parent_id.trim().toLowerCase() : fail(400, 'invalid_managed_board_patch', `operations[${i}].target_parent_id`));
      const targetTabId = item.target_tab_id === undefined || item.target_tab_id === null || item.target_tab_id === ''
        ? null
        : (typeof item.target_tab_id === 'string' ? item.target_tab_id.trim().toLowerCase() : fail(400, 'invalid_managed_board_patch', `operations[${i}].target_tab_id`));
      const index = item.index === undefined || item.index === null
        ? undefined
        : (typeof item.index === 'number' && Number.isSafeInteger(item.index) && item.index >= 0
          ? item.index
          : fail(400, 'invalid_managed_board_patch', `operations[${i}].index`));
      out.push({ op: 'move_block', block_id: blockId, target_parent_id: targetParentId, target_tab_id: targetTabId, ...(index !== undefined ? { index } : {}) });
    } else if (op === 'update_board_meta') {
      const update: Extract<ManagedBoardPatchOperation, { op: 'update_board_meta' }> = { op: 'update_board_meta' };
      const metaSrc = item.patch && typeof item.patch === 'object' && !Array.isArray(item.patch)
        ? (item.patch as Record<string, unknown>)
        : item;
      if (metaSrc.title !== undefined) {
        if (typeof metaSrc.title !== 'string') return fail(400, 'invalid_managed_board_patch', `operations[${i}].title`);
        update.title = metaSrc.title;
      }
      if (metaSrc.subtitle !== undefined) {
        if (typeof metaSrc.subtitle !== 'string') return fail(400, 'invalid_managed_board_patch', `operations[${i}].subtitle`);
        update.subtitle = metaSrc.subtitle;
      }
      if (metaSrc.audience !== undefined) {
        if (metaSrc.audience !== null && typeof metaSrc.audience !== 'string') return fail(400, 'invalid_managed_board_patch', `operations[${i}].audience`);
        update.audience = metaSrc.audience;
      }
      if (metaSrc.objective !== undefined) {
        if (metaSrc.objective !== null && typeof metaSrc.objective !== 'string') return fail(400, 'invalid_managed_board_patch', `operations[${i}].objective`);
        update.objective = metaSrc.objective;
      }
      out.push(update);
    } else if (op === 'upsert_ai_step') {
      out.push({ op: 'upsert_ai_step', step: object(item.step) });
    } else if (op === 'remove_ai_step') {
      const stepId = typeof item.step_id === 'string' ? item.step_id.trim().toLowerCase() : '';
      if (!stepId) return fail(400, 'invalid_managed_board_patch', `operations[${i}].step_id`);
      out.push({ op: 'remove_ai_step', step_id: stepId });
    }
  }
  return out;
}

function diffObjectFields(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (key === 'children' || key === 'tabs') continue;
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) {
      changed.push(key);
    }
  }
  return changed;
}

/**
 * Applies a validated patch against `currentDoc`, enforcing optional `targetBlockId` scope so a block-scoped
 * edit can NEVER mutate sibling blocks (#120). Returns the validated candidate document and structured diff.
 */
export function applyManagedBoardPatch(
  currentDoc: ManagedBoardDocument,
  operations: readonly ManagedBoardPatchOperation[],
  options: {
    projectId: string;
    baseRevision: number;
    targetBlockId?: string | null;
    summary?: string;
    redactorValues?: readonly string[];
  },
): ManagedBoardPatchPreview {
  const targetBlockId = options.targetBlockId ? options.targetBlockId.trim().toLowerCase() : null;
  let allowedSubtreeIds: Set<string> | null = null;
  if (targetBlockId) {
    const found = findManagedBoardBlock(currentDoc, targetBlockId);
    if (!found) {
      return fail(404, 'target_block_not_found', 'target_block_id', { block_id: targetBlockId });
    }
    allowedSubtreeIds = collectSubtreeBlockIds(found.block);
  }

  const assertInScope = (blockId: string | null | undefined, field: string): void => {
    if (!allowedSubtreeIds) return;
    if (!blockId || !allowedSubtreeIds.has(blockId)) {
      fail(400, 'patch_out_of_target_scope', field, {
        target_block_id: targetBlockId,
        attempted_block_id: blockId ?? null,
      });
    }
  };

  const draft = cloneDoc(currentDoc);
  const movedSet = new Set<string>();

  for (let i = 0; i < operations.length; i++) {
    const op = operations[i]!;
    if (op.op === 'update_board_meta') {
      if (targetBlockId) {
        return fail(400, 'patch_out_of_target_scope', `operations[${i}]`, { target_block_id: targetBlockId });
      }
      if (op.title !== undefined) draft.title = op.title;
      if (op.subtitle !== undefined) draft.subtitle = op.subtitle;
      if (op.audience !== undefined) {
        if (op.audience === null || !op.audience.trim()) delete draft.audience;
        else draft.audience = op.audience;
      }
      if (op.objective !== undefined) {
        if (op.objective === null || !op.objective.trim()) delete draft.objective;
        else draft.objective = op.objective;
      }
      continue;
    }

    if (op.op === 'update_block') {
      assertInScope(op.block_id, `operations[${i}].block_id`);
      const loc = locateBlockMut(draft.blocks, op.block_id);
      if (!loc) return fail(404, 'managed_board_block_not_found', `operations[${i}].block_id`, { block_id: op.block_id });
      const merged = { ...loc.block, ...op.patch, id: loc.block.id } as ManagedBoardBlock;
      loc.list[loc.index] = merged;
      if (allowedSubtreeIds) {
        for (const id of collectSubtreeBlockIds(merged)) allowedSubtreeIds.add(id);
      }
      continue;
    }

    if (op.op === 'insert_block') {
      if (targetBlockId) {
        assertInScope(op.parent_id, `operations[${i}].parent_id`);
      }
      const container = findChildArray(draft.blocks, op.parent_id, op.tab_id);
      if (!container) {
        return fail(404, 'managed_board_parent_not_found', `operations[${i}].parent_id`, {
          parent_id: op.parent_id ?? null,
          tab_id: op.tab_id ?? null,
        });
      }
      const inserted = op.block as unknown as ManagedBoardBlock;
      const idx = op.index === undefined ? container.length : Math.min(op.index, container.length);
      container.splice(idx, 0, inserted);
      if (allowedSubtreeIds && typeof inserted.id === 'string') {
        for (const id of collectSubtreeBlockIds(inserted)) allowedSubtreeIds.add(id);
      }
      continue;
    }

    if (op.op === 'remove_block') {
      assertInScope(op.block_id, `operations[${i}].block_id`);
      const removed = detachBlock(draft.blocks, op.block_id);
      if (!removed) return fail(404, 'managed_board_block_not_found', `operations[${i}].block_id`, { block_id: op.block_id });
      continue;
    }

    if (op.op === 'move_block') {
      assertInScope(op.block_id, `operations[${i}].block_id`);
      if (targetBlockId) {
        assertInScope(op.target_parent_id, `operations[${i}].target_parent_id`);
      }
      const moving = locateBlockMut(draft.blocks, op.block_id);
      if (!moving) return fail(404, 'managed_board_block_not_found', `operations[${i}].block_id`, { block_id: op.block_id });
      // Prevent moving a container into its own descendant.
      if (op.target_parent_id && collectSubtreeBlockIds(moving.block).has(op.target_parent_id)) {
        return fail(400, 'invalid_managed_board_move', `operations[${i}].target_parent_id`);
      }
      const detached = detachBlock(draft.blocks, op.block_id)!;
      const dest = findChildArray(draft.blocks, op.target_parent_id, op.target_tab_id);
      if (!dest) {
        return fail(404, 'managed_board_parent_not_found', `operations[${i}].target_parent_id`);
      }
      const idx = op.index === undefined ? dest.length : Math.min(op.index, dest.length);
      dest.splice(idx, 0, detached);
      movedSet.add(op.block_id);
      continue;
    }

    if (op.op === 'upsert_ai_step') {
      const rawStep = op.step as unknown as ManagedBoardAiStep;
      const stepId = typeof rawStep.id === 'string' ? rawStep.id.trim().toLowerCase() : '';
      if (!stepId) return fail(400, 'invalid_managed_ai_step_id', `operations[${i}].step.id`);
      if (targetBlockId) {
        const targets = Array.isArray(rawStep.target_block_ids) ? rawStep.target_block_ids : [];
        if (targets.some(t => !allowedSubtreeIds!.has(String(t).trim().toLowerCase()))) {
          return fail(400, 'patch_out_of_target_scope', `operations[${i}].step.target_block_ids`, { target_block_id: targetBlockId });
        }
      }
      const idx = draft.ai_steps.findIndex(s => s.id === stepId);
      if (idx >= 0) draft.ai_steps[idx] = rawStep;
      else draft.ai_steps.push(rawStep);
      continue;
    }

    if (op.op === 'remove_ai_step') {
      const idx = draft.ai_steps.findIndex(s => s.id === op.step_id);
      if (idx < 0) return fail(404, 'managed_ai_step_not_found', `operations[${i}].step_id`, { step_id: op.step_id });
      if (targetBlockId) {
        const step = draft.ai_steps[idx]!;
        if (step.target_block_ids.some(t => !allowedSubtreeIds!.has(t))) {
          return fail(400, 'patch_out_of_target_scope', `operations[${i}].step_id`, { target_block_id: targetBlockId });
        }
      }
      draft.ai_steps.splice(idx, 1);
      continue;
    }
  }

  // Validate the complete candidate document + fail-closed secret/private-key/presigned-URL scan.
  const candidate = validateManagedBoardDocument(draft, { redactorValues: options.redactorValues });

  // Compute precise structural diff between currentDoc and candidate.
  const beforeBlocks = new Map<string, { block: ManagedBoardBlock; breadcrumb: string; parentId: string | null; tabId: string | null }>();
  const afterBlocks = new Map<string, { block: ManagedBoardBlock; breadcrumb: string; parentId: string | null; tabId: string | null }>();

  walkManagedBoardBlocks(currentDoc.blocks, (block, meta) => {
    beforeBlocks.set(block.id, { block, breadcrumb: meta.breadcrumb, parentId: meta.parent_id, tabId: meta.tab_id });
  });
  walkManagedBoardBlocks(candidate.blocks, (block, meta) => {
    afterBlocks.set(block.id, { block, breadcrumb: meta.breadcrumb, parentId: meta.parent_id, tabId: meta.tab_id });
  });

  const metaChanged: string[] = [];
  for (const field of ['title', 'subtitle', 'audience', 'objective'] as const) {
    if ((currentDoc[field] ?? '') !== (candidate[field] ?? '')) metaChanged.push(field);
  }

  const changedBlockIds: string[] = [];
  const addedBlockIds: string[] = [];
  const removedBlockIds: string[] = [];
  const movedBlockIds: string[] = [];
  const changes: ManagedBoardBlockChange[] = [];

  for (const [id, after] of afterBlocks.entries()) {
    const before = beforeBlocks.get(id);
    const title = (after.block.title && after.block.title.trim()) || blockTypeLabel(after.block.type);
    if (!before) {
      addedBlockIds.push(id);
      changes.push({
        block_id: id,
        block_type: after.block.type,
        block_title: title,
        breadcrumb: after.breadcrumb,
        kind: 'added',
        fields: Object.keys(after.block),
        before_summary: null,
        after_summary: summarizeBlockForAssistant(after.block),
      });
      continue;
    }
    const fieldsChanged = diffObjectFields(
      before.block as unknown as Record<string, unknown>,
      after.block as unknown as Record<string, unknown>,
    );
    const parentChanged = before.parentId !== after.parentId || before.tabId !== after.tabId || movedSet.has(id);
    if (fieldsChanged.length > 0) {
      changedBlockIds.push(id);
      changes.push({
        block_id: id,
        block_type: after.block.type,
        block_title: title,
        breadcrumb: after.breadcrumb,
        kind: 'updated',
        fields: fieldsChanged,
        before_summary: summarizeBlockForAssistant(before.block),
        after_summary: summarizeBlockForAssistant(after.block),
      });
    } else if (parentChanged) {
      movedBlockIds.push(id);
      changes.push({
        block_id: id,
        block_type: after.block.type,
        block_title: title,
        breadcrumb: after.breadcrumb,
        kind: 'moved',
        fields: ['position'],
        before_summary: summarizeBlockForAssistant(before.block),
        after_summary: summarizeBlockForAssistant(after.block),
      });
    }
  }

  for (const [id, before] of beforeBlocks.entries()) {
    if (!afterBlocks.has(id)) {
      removedBlockIds.push(id);
      const title = (before.block.title && before.block.title.trim()) || blockTypeLabel(before.block.type);
      changes.push({
        block_id: id,
        block_type: before.block.type,
        block_title: title,
        breadcrumb: before.breadcrumb,
        kind: 'removed',
        fields: [],
        before_summary: summarizeBlockForAssistant(before.block),
        after_summary: null,
      });
    }
  }

  const aiStepChanges: ManagedBoardPatchDiff['ai_step_changes'] = [];
  const beforeSteps = new Map(currentDoc.ai_steps.map(s => [s.id, s]));
  const afterSteps = new Map(candidate.ai_steps.map(s => [s.id, s]));
  for (const [id, step] of afterSteps.entries()) {
    const prev = beforeSteps.get(id);
    if (!prev) aiStepChanges.push({ step_id: id, name: step.name, kind: 'added' });
    else if (JSON.stringify(prev) !== JSON.stringify(step)) aiStepChanges.push({ step_id: id, name: step.name, kind: 'updated' });
  }
  for (const [id, prev] of beforeSteps.entries()) {
    if (!afterSteps.has(id)) aiStepChanges.push({ step_id: id, name: prev.name, kind: 'removed' });
  }

  const summary = typeof options.summary === 'string' && options.summary.trim()
    ? options.summary.trim().slice(0, 240)
    : changes.length
      ? `计划变更 ${changes.length} 个区块：${changes.slice(0, 3).map(c => c.block_title).join('、')}${changes.length > 3 ? ' 等' : ''}`
      : aiStepChanges.length
        ? `计划更新 ${aiStepChanges.length} 个 AI 刷新步骤`
        : metaChanged.length
          ? '计划更新看板基础信息'
          : '无实质结构变更';

  return {
    preview_id: `mbp_${randomId().slice(0, 16)}`,
    project_id: options.projectId,
    base_revision: options.baseRevision,
    target_block_id: targetBlockId,
    summary,
    operations: [...operations],
    diff: {
      meta_changed: metaChanged,
      changed_block_ids: changedBlockIds,
      added_block_ids: addedBlockIds,
      removed_block_ids: removedBlockIds,
      moved_block_ids: movedBlockIds,
      ai_step_changes: aiStepChanges,
      changes,
    },
    candidate_document: candidate,
  };
}
