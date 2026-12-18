import { extname } from 'node:path';
import { fail, object } from '../core/security.js';
import { localParts, parseCron } from '../schedules/time.js';
import { BUILTIN_BOARD_TABS } from './config.js';
import { validateBoardDataPath, validateBoardDataPrefix } from './data.js';
import { scanPublicBoardText } from './security-scan.js';

export const MANAGED_BOARD_SCHEMA = 'launchpad.managed-board/v1' as const;
export const DEFAULT_MANAGED_BOARD_SLUG = 'custom-board';

export const LAYOUT_BLOCK_TYPES = [
  'section',
  'responsive_grid',
  'split',
  'stack',
  'card',
  'collapsible',
  'tabs',
  'callout',
] as const;

export const WIDGET_BLOCK_TYPES = [
  'hero_summary',
  'kpi_card',
  'trend_chart',
  'health_matrix',
  'incident_list',
  'ai_insight_card',
  'comparison_table',
] as const;

export const ALL_MANAGED_BLOCK_TYPES = [
  ...LAYOUT_BLOCK_TYPES,
  ...WIDGET_BLOCK_TYPES,
] as const;

export type LayoutBlockType = (typeof LAYOUT_BLOCK_TYPES)[number];
export type WidgetBlockType = (typeof WIDGET_BLOCK_TYPES)[number];
export type ManagedBlockType = (typeof ALL_MANAGED_BLOCK_TYPES)[number];

export const MANAGED_AI_STEP_TRIGGER_KINDS = [
  'manual',
  'schedule',
  'workflow_run',
  'workflow_job',
  'board_data.uploaded',
] as const;
export type ManagedAiStepTriggerKind = (typeof MANAGED_AI_STEP_TRIGGER_KINDS)[number];

export const MANAGED_AI_STEP_DATA_EXTENSIONS = ['.json', '.md', '.txt'] as const;

export const MANAGED_BOARD_LIMITS = {
  max_blocks: 80,
  max_depth: 4,
  max_ai_steps: 12,
  max_title_length: 80,
  max_subtitle_length: 240,
  max_text_length: 2000,
  max_prompt_length: 4000,
  max_tabs_per_block: 8,
  max_series_per_chart: 6,
  max_points_per_series: 60,
  max_matrix_cols: 12,
  max_matrix_rows: 40,
  max_incidents: 40,
  max_table_cols: 12,
  max_table_rows: 60,
  max_links_per_item: 6,
  max_root_causes: 12,
  max_recommendations: 12,
  max_document_bytes: 256 * 1024,
  max_revisions_retained: 50,
  default_ai_cooldown_ms: 300_000,
  max_ai_cooldown_ms: 86_400_000,
  default_ai_max_runs_per_day: 20,
  max_ai_runs_per_day_cap: 100,
} as const;

const BLOCK_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RESERVED_SLUGS = new Set<string>(BUILTIN_BOARD_TABS);
const ALL_BLOCK_TYPE_SET = new Set<string>(ALL_MANAGED_BLOCK_TYPES);
const TRIGGER_KIND_SET = new Set<string>(MANAGED_AI_STEP_TRIGGER_KINDS);
const AI_EXT_SET = new Set<string>(MANAGED_AI_STEP_DATA_EXTENSIONS);
const VALID_CONCLUSIONS = new Set([
  'success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure',
]);

export interface ManagedBoardDataBinding {
  path: string;
  field?: string;
}

export interface ManagedBoardLink {
  label: string;
  href: string;
  kind?: 'issue' | 'pr' | 'actions' | 'other';
}

export interface ManagedBoardTabGroup {
  id: string;
  label: string;
  children: ManagedBoardBlock[];
}

export interface ManagedBoardTrendPoint {
  label: string;
  value: number;
  highlight?: boolean;
}

export interface ManagedBoardTrendSeries {
  name: string;
  tone?: 'brand' | 'good' | 'warning' | 'danger' | 'neutral';
  points: ManagedBoardTrendPoint[];
}

export interface ManagedBoardMatrixCell {
  status: 'pass' | 'warn' | 'fail' | 'running' | 'unknown';
  label: string;
  detail?: string;
  href?: string;
}

export interface ManagedBoardMatrixRow {
  label: string;
  meta?: string;
  cells: ManagedBoardMatrixCell[];
}

export interface ManagedBoardIncidentItem {
  title: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  status?: string;
  scope?: string;
  occurred_at?: string;
  summary?: string;
  links?: ManagedBoardLink[];
}

export interface ManagedBoardRootCause {
  title: string;
  detail: string;
  impact?: string;
  action?: string;
  evidence_links?: ManagedBoardLink[];
}

export interface ManagedBoardTableColumn {
  key: string;
  label: string;
  align?: 'left' | 'right' | 'center';
}

export interface ManagedBoardBlockBase {
  id: string;
  type: ManagedBlockType;
  title?: string;
  subtitle?: string;
  description?: string;
  data_source?: ManagedBoardDataBinding | null;
}

export interface SectionBlock extends ManagedBoardBlockBase {
  type: 'section';
  title: string;
  description?: string;
  divider?: boolean;
  children: ManagedBoardBlock[];
}

export interface ResponsiveGridBlock extends ManagedBoardBlockBase {
  type: 'responsive_grid';
  columns: 1 | 2 | 3 | 4;
  tablet_columns?: 1 | 2;
  mobile_columns?: 1;
  gap?: 'sm' | 'md' | 'lg';
  children: ManagedBoardBlock[];
}

export interface SplitBlock extends ManagedBoardBlockBase {
  type: 'split';
  ratio?: '60-40' | '65-35' | '70-30' | '50-50';
  stack_below?: 'md' | 'lg';
  children: ManagedBoardBlock[];
}

export interface StackBlock extends ManagedBoardBlockBase {
  type: 'stack';
  direction: 'vertical' | 'horizontal';
  gap?: 'sm' | 'md' | 'lg';
  wrap?: boolean;
  children: ManagedBoardBlock[];
}

export interface CardBlock extends ManagedBoardBlockBase {
  type: 'card';
  tone?: 'default' | 'subtle' | 'accent';
  children: ManagedBoardBlock[];
}

export interface CollapsibleBlock extends ManagedBoardBlockBase {
  type: 'collapsible';
  title: string;
  summary?: string;
  default_open?: boolean;
  children: ManagedBoardBlock[];
}

export interface TabsBlock extends ManagedBoardBlockBase {
  type: 'tabs';
  tabs: ManagedBoardTabGroup[];
}

export interface CalloutBlock extends ManagedBoardBlockBase {
  type: 'callout';
  tone: 'info' | 'warning' | 'success' | 'danger' | 'neutral';
  body: string;
  definition_note?: string;
}

export interface HeroSummaryBlock extends ManagedBoardBlockBase {
  type: 'hero_summary';
  title: string;
  conclusion: string;
  status: 'healthy' | 'warning' | 'critical' | 'neutral';
  status_label?: string;
  audience?: string;
  time_range?: string;
  highlights?: string[];
  ai_step_id?: string | null;
}

export interface KpiCardBlock extends ManagedBoardBlockBase {
  type: 'kpi_card';
  title: string;
  value: string | number;
  unit?: string;
  delta?: string;
  delta_direction?: 'up' | 'down' | 'flat';
  tone: 'neutral' | 'good' | 'warning' | 'danger' | 'accent';
  emphasis?: 'normal' | 'highlight';
  definition: string;
  time_range?: string;
  threshold?: {
    warn?: number;
    critical?: number;
    direction?: 'above' | 'below';
    label?: string;
  } | null;
}

export interface TrendChartBlock extends ManagedBoardBlockBase {
  type: 'trend_chart';
  title: string;
  chart_type: 'line' | 'bar';
  granularity?: 'daily' | 'weekly' | 'monthly' | 'run';
  y_unit?: string;
  threshold_value?: number | null;
  threshold_label?: string;
  definition?: string;
  series: ManagedBoardTrendSeries[];
}

export interface HealthMatrixBlock extends ManagedBoardBlockBase {
  type: 'health_matrix';
  title: string;
  columns: string[];
  rows: ManagedBoardMatrixRow[];
}

export interface IncidentListBlock extends ManagedBoardBlockBase {
  type: 'incident_list';
  title: string;
  empty_text?: string;
  items: ManagedBoardIncidentItem[];
}

export interface AiInsightCardBlock extends ManagedBoardBlockBase {
  type: 'ai_insight_card';
  title: string;
  step_id?: string | null;
  data_path?: string | null;
  fallback_summary?: string;
  headline?: string;
  root_causes?: ManagedBoardRootCause[];
  recommendations?: string[];
  show_refresh_meta?: boolean;
}

export interface ComparisonTableBlock extends ManagedBoardBlockBase {
  type: 'comparison_table';
  title: string;
  mobile_mode?: 'scroll' | 'cards';
  columns: ManagedBoardTableColumn[];
  rows: Array<Record<string, string | number | boolean | null>>;
  highlight_row_key?: string;
  definition?: string;
}

export type ManagedBoardBlock =
  | SectionBlock
  | ResponsiveGridBlock
  | SplitBlock
  | StackBlock
  | CardBlock
  | CollapsibleBlock
  | TabsBlock
  | CalloutBlock
  | HeroSummaryBlock
  | KpiCardBlock
  | TrendChartBlock
  | HealthMatrixBlock
  | IncidentListBlock
  | AiInsightCardBlock
  | ComparisonTableBlock;

export interface ManagedBoardAiStepTrigger {
  kind: ManagedAiStepTriggerKind;
  cron?: string;
  timezone?: string;
  workflow?: string;
  job_name?: string;
  branch?: string;
  conclusions?: string[];
  source_path_prefix?: string;
  cooldown_ms: number;
  max_runs_per_day: number;
}

export interface ManagedBoardAiStep {
  id: string;
  name: string;
  enabled: boolean;
  prompt: string;
  target_block_ids: string[];
  output_path: string;
  trigger: ManagedBoardAiStepTrigger;
}

export interface ManagedBoardDocument {
  schema: typeof MANAGED_BOARD_SCHEMA;
  title: string;
  subtitle: string;
  audience?: string;
  objective?: string;
  blocks: ManagedBoardBlock[];
  ai_steps: ManagedBoardAiStep[];
}

export interface ManagedBoardBlockMeta {
  id: string;
  type: ManagedBlockType;
  title: string;
  breadcrumb: string;
  parent_id: string | null;
  tab_id: string | null;
  depth: number;
  summary: Record<string, unknown>;
}

const BLOCK_TYPE_LABELS: Record<ManagedBlockType, string> = {
  section: '页面分区',
  responsive_grid: '响应式网格',
  split: '主次分栏',
  stack: '堆叠容器',
  card: '卡片容器',
  collapsible: '折叠详情',
  tabs: '分组页签',
  callout: '口径与提示',
  hero_summary: '主题结论头卡',
  kpi_card: 'KPI 指标卡',
  trend_chart: '趋势图',
  health_matrix: '状态健康矩阵',
  incident_list: '异常失败明细',
  ai_insight_card: 'AI 归因洞察卡',
  comparison_table: '结构化对比表',
};

export function blockTypeLabel(type: ManagedBlockType): string {
  return BLOCK_TYPE_LABELS[type] ?? type;
}

export function validateManagedBoardSlug(raw: unknown, field = 'slug'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_managed_board_slug', field);
  const slug = raw.trim().toLowerCase();
  if (!SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) {
    return fail(400, 'invalid_managed_board_slug', field);
  }
  return slug;
}

function cleanString(
  raw: unknown,
  field: string,
  maxLen: number,
  options: { required?: boolean; multiline?: boolean; redactorValues?: readonly string[] } = {},
): string {
  if (raw === undefined || raw === null) {
    if (options.required) return fail(400, 'invalid_managed_board_field', field);
    return '';
  }
  if (typeof raw !== 'string') return fail(400, 'invalid_managed_board_field', field);
  const trimmed = raw.trim();
  if (options.required && !trimmed) return fail(400, 'invalid_managed_board_field', field);
  if (trimmed.length > maxLen) return fail(400, 'invalid_managed_board_field', field, { max: maxLen });
  const badCtrl = options.multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  if (badCtrl.test(trimmed)) return fail(400, 'invalid_managed_board_field', field);
  if (trimmed) {
    const violation = scanPublicBoardText(trimmed, field, options.redactorValues ?? []);
    if (violation) {
      return fail(400, 'managed_board_secret_blocked', field, { reason: violation.reason, code: violation.code });
    }
  }
  return trimmed;
}

export function validateSafePublicUrl(raw: unknown, field: string, redactorValues: readonly string[] = []): string {
  const value = cleanString(raw, field, 2048, { required: true, redactorValues });
  if (value.startsWith('https://') || value.startsWith('http://')) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { return fail(400, 'invalid_managed_board_url', field); }
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
      return fail(400, 'invalid_managed_board_url', field);
    }
    return value;
  }
  if (value.startsWith('#') || value.startsWith('./') || value.startsWith('/boards/')) {
    if (value.includes('\\') || value.includes('..')) return fail(400, 'invalid_managed_board_url', field);
    return value;
  }
  return fail(400, 'invalid_managed_board_url', field);
}

function validateDataBinding(raw: unknown, field: string, redactorValues: readonly string[]): ManagedBoardDataBinding | null {
  if (raw === undefined || raw === null) return null;
  const obj = object(raw);
  const path = validateBoardDataPath(obj.path, `${field}.path`);
  const out: ManagedBoardDataBinding = { path };
  if (obj.field !== undefined && obj.field !== null && obj.field !== '') {
    const f = cleanString(obj.field, `${field}.field`, 120, { redactorValues });
    if (!/^[a-zA-Z0-9_.-]{1,120}$/.test(f)) return fail(400, 'invalid_managed_board_field', `${field}.field`);
    out.field = f;
  }
  return out;
}

function validateLinks(raw: unknown, field: string, redactorValues: readonly string[]): ManagedBoardLink[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MANAGED_BOARD_LIMITS.max_links_per_item) {
    return fail(400, 'invalid_managed_board_field', field);
  }
  return raw.map((item, idx) => {
    const obj = object(item);
    const label = cleanString(obj.label, `${field}[${idx}].label`, 80, { required: true, redactorValues });
    const href = validateSafePublicUrl(obj.href, `${field}[${idx}].href`, redactorValues);
    const kindRaw = obj.kind;
    const kind = kindRaw === 'issue' || kindRaw === 'pr' || kindRaw === 'actions' || kindRaw === 'other'
      ? kindRaw
      : undefined;
    return { label, href, ...(kind ? { kind } : {}) };
  });
}

function validateBlockId(raw: unknown, field: string, seenIds: Set<string>): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_managed_board_block_id', field);
  const id = raw.trim().toLowerCase();
  if (!BLOCK_ID_RE.test(id)) return fail(400, 'invalid_managed_board_block_id', field);
  if (seenIds.has(id)) return fail(400, 'duplicate_managed_board_block_id', field, { id });
  seenIds.add(id);
  return id;
}

function validateBlock(
  raw: unknown,
  field: string,
  depth: number,
  state: { count: number; seenIds: Set<string>; redactorValues: readonly string[] },
): ManagedBoardBlock {
  if (depth > MANAGED_BOARD_LIMITS.max_depth) {
    return fail(400, 'managed_board_depth_exceeded', field, { max_depth: MANAGED_BOARD_LIMITS.max_depth });
  }
  state.count++;
  if (state.count > MANAGED_BOARD_LIMITS.max_blocks) {
    return fail(400, 'managed_board_too_many_blocks', field, { max_blocks: MANAGED_BOARD_LIMITS.max_blocks });
  }
  const obj = object(raw);
  const id = validateBlockId(obj.id, `${field}.id`, state.seenIds);
  if (typeof obj.type !== 'string' || !ALL_BLOCK_TYPE_SET.has(obj.type)) {
    return fail(400, 'invalid_managed_board_block_type', `${field}.type`);
  }
  const type = obj.type as ManagedBlockType;
  const rv = state.redactorValues;
  const dataSource = validateDataBinding(obj.data_source, `${field}.data_source`, rv);

  const validateChildren = (rawChildren: unknown, childField: string): ManagedBoardBlock[] => {
    if (rawChildren === undefined || rawChildren === null) return [];
    if (!Array.isArray(rawChildren)) return fail(400, 'invalid_managed_board_field', childField);
    return rawChildren.map((child, idx) => validateBlock(child, `${childField}[${idx}]`, depth + 1, state));
  };

  switch (type) {
    case 'section': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { required: true, redactorValues: rv });
      const description = cleanString(obj.description, `${field}.description`, MANAGED_BOARD_LIMITS.max_subtitle_length, { redactorValues: rv });
      const divider = obj.divider === true;
      const children = validateChildren(obj.children, `${field}.children`);
      return { id, type, title, ...(description ? { description } : {}), divider, children };
    }
    case 'responsive_grid': {
      const cols = Number(obj.columns ?? 3);
      if (![1, 2, 3, 4].includes(cols)) return fail(400, 'invalid_managed_board_field', `${field}.columns`);
      const tabletCols = obj.tablet_columns === undefined ? (cols >= 3 ? 2 : (cols as 1 | 2)) : Number(obj.tablet_columns);
      if (![1, 2].includes(tabletCols)) return fail(400, 'invalid_managed_board_field', `${field}.tablet_columns`);
      const gap = obj.gap === 'sm' || obj.gap === 'md' || obj.gap === 'lg' ? obj.gap : 'md';
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { redactorValues: rv });
      const children = validateChildren(obj.children, `${field}.children`);
      return {
        id,
        type,
        ...(title ? { title } : {}),
        columns: cols as 1 | 2 | 3 | 4,
        tablet_columns: tabletCols as 1 | 2,
        mobile_columns: 1,
        gap,
        children,
      };
    }
    case 'split': {
      const ratio = obj.ratio === '60-40' || obj.ratio === '65-35' || obj.ratio === '70-30' || obj.ratio === '50-50'
        ? obj.ratio
        : '60-40';
      const stackBelow = obj.stack_below === 'lg' ? 'lg' : 'md';
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { redactorValues: rv });
      const children = validateChildren(obj.children, `${field}.children`);
      if (children.length > 2) return fail(400, 'invalid_managed_board_field', `${field}.children`, { max: 2 });
      return { id, type, ...(title ? { title } : {}), ratio, stack_below: stackBelow, children };
    }
    case 'stack': {
      const direction = obj.direction === 'horizontal' ? 'horizontal' : 'vertical';
      const gap = obj.gap === 'sm' || obj.gap === 'md' || obj.gap === 'lg' ? obj.gap : 'md';
      const wrap = obj.wrap !== false;
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { redactorValues: rv });
      const children = validateChildren(obj.children, `${field}.children`);
      return { id, type, ...(title ? { title } : {}), direction, gap, wrap, children };
    }
    case 'card': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { redactorValues: rv });
      const subtitle = cleanString(obj.subtitle, `${field}.subtitle`, MANAGED_BOARD_LIMITS.max_subtitle_length, { redactorValues: rv });
      const tone = obj.tone === 'subtle' || obj.tone === 'accent' ? obj.tone : 'default';
      const children = validateChildren(obj.children, `${field}.children`);
      return { id, type, ...(title ? { title } : {}), ...(subtitle ? { subtitle } : {}), tone, children };
    }
    case 'collapsible': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { required: true, redactorValues: rv });
      const summary = cleanString(obj.summary, `${field}.summary`, MANAGED_BOARD_LIMITS.max_subtitle_length, { redactorValues: rv });
      const defaultOpen = obj.default_open === true;
      const children = validateChildren(obj.children, `${field}.children`);
      return { id, type, title, ...(summary ? { summary } : {}), default_open: defaultOpen, children };
    }
    case 'tabs': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { redactorValues: rv });
      if (!Array.isArray(obj.tabs) || obj.tabs.length === 0 || obj.tabs.length > MANAGED_BOARD_LIMITS.max_tabs_per_block) {
        return fail(400, 'invalid_managed_board_field', `${field}.tabs`);
      }
      const seenTabs = new Set<string>();
      const tabs: ManagedBoardTabGroup[] = obj.tabs.map((rawTab, idx) => {
        const t = object(rawTab);
        const tabId = cleanString(t.id, `${field}.tabs[${idx}].id`, 40, { required: true, redactorValues: rv }).toLowerCase();
        if (!BLOCK_ID_RE.test(tabId) || seenTabs.has(tabId)) {
          return fail(400, 'invalid_managed_board_field', `${field}.tabs[${idx}].id`);
        }
        seenTabs.add(tabId);
        const label = cleanString(t.label, `${field}.tabs[${idx}].label`, 40, { required: true, redactorValues: rv });
        const children = validateChildren(t.children, `${field}.tabs[${idx}].children`);
        return { id: tabId, label, children };
      });
      return { id, type, ...(title ? { title } : {}), tabs };
    }
    case 'callout': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { redactorValues: rv });
      const tone = obj.tone === 'warning' || obj.tone === 'success' || obj.tone === 'danger' || obj.tone === 'neutral'
        ? obj.tone
        : 'info';
      const body = cleanString(obj.body, `${field}.body`, MANAGED_BOARD_LIMITS.max_text_length, { required: true, multiline: true, redactorValues: rv });
      const definitionNote = cleanString(obj.definition_note, `${field}.definition_note`, 320, { redactorValues: rv });
      return { id, type, ...(title ? { title } : {}), tone, body, ...(definitionNote ? { definition_note: definitionNote } : {}) };
    }
    case 'hero_summary': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { required: true, redactorValues: rv });
      const conclusion = cleanString(obj.conclusion, `${field}.conclusion`, 600, { required: true, multiline: true, redactorValues: rv });
      const status = obj.status === 'healthy' || obj.status === 'warning' || obj.status === 'critical' ? obj.status : 'neutral';
      const statusLabel = cleanString(obj.status_label, `${field}.status_label`, 40, { redactorValues: rv });
      const audience = cleanString(obj.audience, `${field}.audience`, 120, { redactorValues: rv });
      const timeRange = cleanString(obj.time_range, `${field}.time_range`, 80, { redactorValues: rv });
      const highlights: string[] = [];
      if (Array.isArray(obj.highlights)) {
        if (obj.highlights.length > 6) return fail(400, 'invalid_managed_board_field', `${field}.highlights`);
        for (let i = 0; i < obj.highlights.length; i++) {
          const item = cleanString(obj.highlights[i], `${field}.highlights[${i}]`, 160, { required: true, redactorValues: rv });
          highlights.push(item);
        }
      }
      const aiStepId = obj.ai_step_id === null || obj.ai_step_id === undefined || obj.ai_step_id === ''
        ? null
        : cleanString(obj.ai_step_id, `${field}.ai_step_id`, 48, { redactorValues: rv }).toLowerCase();
      return {
        id,
        type,
        title,
        conclusion,
        status,
        ...(statusLabel ? { status_label: statusLabel } : {}),
        ...(audience ? { audience } : {}),
        ...(timeRange ? { time_range: timeRange } : {}),
        ...(highlights.length ? { highlights } : {}),
        ...(aiStepId ? { ai_step_id: aiStepId } : {}),
        ...(dataSource ? { data_source: dataSource } : {}),
      };
    }
    case 'kpi_card': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { required: true, redactorValues: rv });
      let value: string | number;
      if (typeof obj.value === 'number' && Number.isFinite(obj.value)) value = obj.value;
      else value = cleanString(obj.value, `${field}.value`, 64, { required: true, redactorValues: rv });
      const unit = cleanString(obj.unit, `${field}.unit`, 24, { redactorValues: rv });
      const delta = cleanString(obj.delta, `${field}.delta`, 48, { redactorValues: rv });
      const deltaDir = obj.delta_direction === 'up' || obj.delta_direction === 'down' || obj.delta_direction === 'flat'
        ? obj.delta_direction
        : undefined;
      const tone = obj.tone === 'good' || obj.tone === 'warning' || obj.tone === 'danger' || obj.tone === 'accent'
        ? obj.tone
        : 'neutral';
      const emphasis = obj.emphasis === 'highlight' ? 'highlight' : 'normal';
      const definition = cleanString(obj.definition, `${field}.definition`, 280, { required: true, redactorValues: rv });
      const timeRange = cleanString(obj.time_range, `${field}.time_range`, 80, { redactorValues: rv });
      let threshold: KpiCardBlock['threshold'] = null;
      if (obj.threshold && typeof obj.threshold === 'object' && !Array.isArray(obj.threshold)) {
        const th = obj.threshold as Record<string, unknown>;
        const warn = typeof th.warn === 'number' && Number.isFinite(th.warn) ? th.warn : undefined;
        const critical = typeof th.critical === 'number' && Number.isFinite(th.critical) ? th.critical : undefined;
        const direction = th.direction === 'below' ? 'below' : 'above';
        const label = cleanString(th.label, `${field}.threshold.label`, 80, { redactorValues: rv });
        threshold = {
          ...(warn !== undefined ? { warn } : {}),
          ...(critical !== undefined ? { critical } : {}),
          direction,
          ...(label ? { label } : {}),
        };
      }
      return {
        id,
        type,
        title,
        value,
        ...(unit ? { unit } : {}),
        ...(delta ? { delta } : {}),
        ...(deltaDir ? { delta_direction: deltaDir } : {}),
        tone,
        emphasis,
        definition,
        ...(timeRange ? { time_range: timeRange } : {}),
        ...(threshold ? { threshold } : {}),
        ...(dataSource ? { data_source: dataSource } : {}),
      };
    }
    case 'trend_chart': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { required: true, redactorValues: rv });
      const subtitle = cleanString(obj.subtitle, `${field}.subtitle`, MANAGED_BOARD_LIMITS.max_subtitle_length, { redactorValues: rv });
      const chartType = obj.chart_type === 'bar' ? 'bar' : 'line';
      const granularity = obj.granularity === 'daily' || obj.granularity === 'weekly' || obj.granularity === 'monthly' || obj.granularity === 'run'
        ? obj.granularity
        : 'daily';
      const yUnit = cleanString(obj.y_unit, `${field}.y_unit`, 24, { redactorValues: rv });
      const thresholdValue = typeof obj.threshold_value === 'number' && Number.isFinite(obj.threshold_value)
        ? obj.threshold_value
        : null;
      const thresholdLabel = cleanString(obj.threshold_label, `${field}.threshold_label`, 80, { redactorValues: rv });
      const definition = cleanString(obj.definition, `${field}.definition`, 280, { redactorValues: rv });
      if (!Array.isArray(obj.series) || obj.series.length > MANAGED_BOARD_LIMITS.max_series_per_chart) {
        return fail(400, 'invalid_managed_board_field', `${field}.series`);
      }
      const series: ManagedBoardTrendSeries[] = obj.series.map((rawS, sIdx) => {
        const s = object(rawS);
        const name = cleanString(s.name, `${field}.series[${sIdx}].name`, 60, { required: true, redactorValues: rv });
        const tone = s.tone === 'brand' || s.tone === 'good' || s.tone === 'warning' || s.tone === 'danger' || s.tone === 'neutral'
          ? s.tone
          : 'brand';
        if (!Array.isArray(s.points) || s.points.length > MANAGED_BOARD_LIMITS.max_points_per_series) {
          return fail(400, 'invalid_managed_board_field', `${field}.series[${sIdx}].points`);
        }
        const points: ManagedBoardTrendPoint[] = s.points.map((rawP, pIdx) => {
          const p = object(rawP);
          const label = cleanString(p.label, `${field}.series[${sIdx}].points[${pIdx}].label`, 40, { required: true, redactorValues: rv });
          if (typeof p.value !== 'number' || !Number.isFinite(p.value)) {
            return fail(400, 'invalid_managed_board_field', `${field}.series[${sIdx}].points[${pIdx}].value`);
          }
          return { label, value: p.value, ...(p.highlight === true ? { highlight: true } : {}) };
        });
        return { name, tone, points };
      });
      return {
        id,
        type,
        title,
        ...(subtitle ? { subtitle } : {}),
        chart_type: chartType,
        granularity,
        ...(yUnit ? { y_unit: yUnit } : {}),
        ...(thresholdValue !== null ? { threshold_value: thresholdValue } : {}),
        ...(thresholdLabel ? { threshold_label: thresholdLabel } : {}),
        ...(definition ? { definition } : {}),
        series,
        ...(dataSource ? { data_source: dataSource } : {}),
      };
    }
    case 'health_matrix': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { required: true, redactorValues: rv });
      const subtitle = cleanString(obj.subtitle, `${field}.subtitle`, MANAGED_BOARD_LIMITS.max_subtitle_length, { redactorValues: rv });
      if (!Array.isArray(obj.columns) || obj.columns.length === 0 || obj.columns.length > MANAGED_BOARD_LIMITS.max_matrix_cols) {
        return fail(400, 'invalid_managed_board_field', `${field}.columns`);
      }
      const columns = obj.columns.map((c, idx) => cleanString(c, `${field}.columns[${idx}]`, 48, { required: true, redactorValues: rv }));
      if (!Array.isArray(obj.rows) || obj.rows.length > MANAGED_BOARD_LIMITS.max_matrix_rows) {
        return fail(400, 'invalid_managed_board_field', `${field}.rows`);
      }
      const rows: ManagedBoardMatrixRow[] = obj.rows.map((rawRow, rIdx) => {
        const r = object(rawRow);
        const label = cleanString(r.label, `${field}.rows[${rIdx}].label`, 80, { required: true, redactorValues: rv });
        const meta = cleanString(r.meta, `${field}.rows[${rIdx}].meta`, 80, { redactorValues: rv });
        if (!Array.isArray(r.cells) || r.cells.length > MANAGED_BOARD_LIMITS.max_matrix_cols) {
          return fail(400, 'invalid_managed_board_field', `${field}.rows[${rIdx}].cells`);
        }
        const cells: ManagedBoardMatrixCell[] = r.cells.map((rawCell, cIdx) => {
          const c = object(rawCell);
          const status = c.status === 'pass' || c.status === 'warn' || c.status === 'fail' || c.status === 'running'
            ? c.status
            : 'unknown';
          const cellLabel = cleanString(c.label, `${field}.rows[${rIdx}].cells[${cIdx}].label`, 40, { required: true, redactorValues: rv });
          const detail = cleanString(c.detail, `${field}.rows[${rIdx}].cells[${cIdx}].detail`, 160, { redactorValues: rv });
          const href = c.href !== undefined && c.href !== null && c.href !== ''
            ? validateSafePublicUrl(c.href, `${field}.rows[${rIdx}].cells[${cIdx}].href`, rv)
            : undefined;
          return { status, label: cellLabel, ...(detail ? { detail } : {}), ...(href ? { href } : {}) };
        });
        return { label, ...(meta ? { meta } : {}), cells };
      });
      return {
        id,
        type,
        title,
        ...(subtitle ? { subtitle } : {}),
        columns,
        rows,
        ...(dataSource ? { data_source: dataSource } : {}),
      };
    }
    case 'incident_list': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { required: true, redactorValues: rv });
      const subtitle = cleanString(obj.subtitle, `${field}.subtitle`, MANAGED_BOARD_LIMITS.max_subtitle_length, { redactorValues: rv });
      const emptyText = cleanString(obj.empty_text, `${field}.empty_text`, 120, { redactorValues: rv });
      if (!Array.isArray(obj.items) || obj.items.length > MANAGED_BOARD_LIMITS.max_incidents) {
        return fail(400, 'invalid_managed_board_field', `${field}.items`);
      }
      const items: ManagedBoardIncidentItem[] = obj.items.map((rawItem, idx) => {
        const it = object(rawItem);
        const itemTitle = cleanString(it.title, `${field}.items[${idx}].title`, 140, { required: true, redactorValues: rv });
        const severity = it.severity === 'critical' || it.severity === 'high' || it.severity === 'medium' ? it.severity : 'low';
        const status = cleanString(it.status, `${field}.items[${idx}].status`, 40, { redactorValues: rv });
        const scope = cleanString(it.scope, `${field}.items[${idx}].scope`, 80, { redactorValues: rv });
        const occurredAt = cleanString(it.occurred_at, `${field}.items[${idx}].occurred_at`, 48, { redactorValues: rv });
        const summary = cleanString(it.summary, `${field}.items[${idx}].summary`, 400, { multiline: true, redactorValues: rv });
        const links = validateLinks(it.links, `${field}.items[${idx}].links`, rv);
        return {
          title: itemTitle,
          severity,
          ...(status ? { status } : {}),
          ...(scope ? { scope } : {}),
          ...(occurredAt ? { occurred_at: occurredAt } : {}),
          ...(summary ? { summary } : {}),
          ...(links.length ? { links } : {}),
        };
      });
      return {
        id,
        type,
        title,
        ...(subtitle ? { subtitle } : {}),
        ...(emptyText ? { empty_text: emptyText } : {}),
        items,
        ...(dataSource ? { data_source: dataSource } : {}),
      };
    }
    case 'ai_insight_card': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { required: true, redactorValues: rv });
      const subtitle = cleanString(obj.subtitle, `${field}.subtitle`, MANAGED_BOARD_LIMITS.max_subtitle_length, { redactorValues: rv });
      const stepId = obj.step_id === null || obj.step_id === undefined || obj.step_id === ''
        ? null
        : cleanString(obj.step_id, `${field}.step_id`, 48, { redactorValues: rv }).toLowerCase();
      const dataPath = obj.data_path === null || obj.data_path === undefined || obj.data_path === ''
        ? null
        : validateBoardDataPath(obj.data_path, `${field}.data_path`);
      const fallbackSummary = cleanString(obj.fallback_summary, `${field}.fallback_summary`, 600, { multiline: true, redactorValues: rv });
      const headline = cleanString(obj.headline, `${field}.headline`, 200, { redactorValues: rv });
      const rootCauses: ManagedBoardRootCause[] = [];
      if (Array.isArray(obj.root_causes)) {
        if (obj.root_causes.length > MANAGED_BOARD_LIMITS.max_root_causes) {
          return fail(400, 'invalid_managed_board_field', `${field}.root_causes`);
        }
        for (let i = 0; i < obj.root_causes.length; i++) {
          const rc = object(obj.root_causes[i]);
          const rcTitle = cleanString(rc.title, `${field}.root_causes[${i}].title`, 120, { required: true, redactorValues: rv });
          const detail = cleanString(rc.detail, `${field}.root_causes[${i}].detail`, 600, { required: true, multiline: true, redactorValues: rv });
          const impact = cleanString(rc.impact, `${field}.root_causes[${i}].impact`, 200, { redactorValues: rv });
          const action = cleanString(rc.action, `${field}.root_causes[${i}].action`, 240, { redactorValues: rv });
          const evidenceLinks = validateLinks(rc.evidence_links, `${field}.root_causes[${i}].evidence_links`, rv);
          rootCauses.push({
            title: rcTitle,
            detail,
            ...(impact ? { impact } : {}),
            ...(action ? { action } : {}),
            ...(evidenceLinks.length ? { evidence_links: evidenceLinks } : {}),
          });
        }
      }
      const recommendations: string[] = [];
      if (Array.isArray(obj.recommendations)) {
        if (obj.recommendations.length > MANAGED_BOARD_LIMITS.max_recommendations) {
          return fail(400, 'invalid_managed_board_field', `${field}.recommendations`);
        }
        for (let i = 0; i < obj.recommendations.length; i++) {
          recommendations.push(cleanString(obj.recommendations[i], `${field}.recommendations[${i}]`, 240, { required: true, redactorValues: rv }));
        }
      }
      return {
        id,
        type,
        title,
        ...(subtitle ? { subtitle } : {}),
        ...(stepId ? { step_id: stepId } : {}),
        ...(dataPath ? { data_path: dataPath } : {}),
        ...(fallbackSummary ? { fallback_summary: fallbackSummary } : {}),
        ...(headline ? { headline } : {}),
        ...(rootCauses.length ? { root_causes: rootCauses } : {}),
        ...(recommendations.length ? { recommendations } : {}),
        show_refresh_meta: obj.show_refresh_meta !== false,
        ...(dataSource ? { data_source: dataSource } : {}),
      };
    }
    case 'comparison_table': {
      const title = cleanString(obj.title, `${field}.title`, MANAGED_BOARD_LIMITS.max_title_length, { required: true, redactorValues: rv });
      const subtitle = cleanString(obj.subtitle, `${field}.subtitle`, MANAGED_BOARD_LIMITS.max_subtitle_length, { redactorValues: rv });
      const mobileMode = obj.mobile_mode === 'cards' ? 'cards' : 'scroll';
      if (!Array.isArray(obj.columns) || obj.columns.length === 0 || obj.columns.length > MANAGED_BOARD_LIMITS.max_table_cols) {
        return fail(400, 'invalid_managed_board_field', `${field}.columns`);
      }
      const colKeys = new Set<string>();
      const columns: ManagedBoardTableColumn[] = obj.columns.map((rawCol, idx) => {
        const c = object(rawCol);
        const key = cleanString(c.key, `${field}.columns[${idx}].key`, 48, { required: true, redactorValues: rv });
        if (!/^[a-zA-Z0-9_-]{1,48}$/.test(key) || colKeys.has(key)) {
          return fail(400, 'invalid_managed_board_field', `${field}.columns[${idx}].key`);
        }
        colKeys.add(key);
        const label = cleanString(c.label, `${field}.columns[${idx}].label`, 60, { required: true, redactorValues: rv });
        const align = c.align === 'right' || c.align === 'center' ? c.align : 'left';
        return { key, label, align };
      });
      if (!Array.isArray(obj.rows) || obj.rows.length > MANAGED_BOARD_LIMITS.max_table_rows) {
        return fail(400, 'invalid_managed_board_field', `${field}.rows`);
      }
      const rows = obj.rows.map((rawRow, rIdx) => {
        const r = object(rawRow);
        const cleanRow: Record<string, string | number | boolean | null> = {};
        for (const col of columns) {
          const val = r[col.key];
          if (val === undefined || val === null) {
            cleanRow[col.key] = null;
          } else if (typeof val === 'number' && Number.isFinite(val)) {
            cleanRow[col.key] = val;
          } else if (typeof val === 'boolean') {
            cleanRow[col.key] = val;
          } else {
            cleanRow[col.key] = cleanString(String(val), `${field}.rows[${rIdx}].${col.key}`, 240, { redactorValues: rv });
          }
        }
        if (typeof r._highlight === 'boolean') cleanRow._highlight = r._highlight;
        return cleanRow;
      });
      const highlightRowKey = cleanString(obj.highlight_row_key, `${field}.highlight_row_key`, 48, { redactorValues: rv });
      const definition = cleanString(obj.definition, `${field}.definition`, 280, { redactorValues: rv });
      return {
        id,
        type,
        title,
        ...(subtitle ? { subtitle } : {}),
        mobile_mode: mobileMode,
        columns,
        rows,
        ...(highlightRowKey ? { highlight_row_key: highlightRowKey } : {}),
        ...(definition ? { definition } : {}),
        ...(dataSource ? { data_source: dataSource } : {}),
      };
    }
  }
}

export function deriveAiStepPrefix(outputPath: string): string {
  const slash = outputPath.lastIndexOf('/');
  if (slash <= 0) return '';
  return outputPath.slice(0, slash);
}

function prefixesOverlap(a: string, b: string): boolean {
  const na = a.replace(/^\/+|\/+$/g, '').toLowerCase();
  const nb = b.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

function validateAiStep(
  raw: unknown,
  field: string,
  seenStepIds: Set<string>,
  blockIds: ReadonlySet<string>,
  redactorValues: readonly string[],
): ManagedBoardAiStep {
  const obj = object(raw);
  const rawId = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
  if (!BLOCK_ID_RE.test(rawId) || seenStepIds.has(rawId)) {
    return fail(400, 'invalid_managed_ai_step_id', `${field}.id`);
  }
  seenStepIds.add(rawId);

  const name = cleanString(obj.name, `${field}.name`, 80, { required: true, redactorValues });
  const enabled = obj.enabled !== false;
  const prompt = cleanString(obj.prompt, `${field}.prompt`, MANAGED_BOARD_LIMITS.max_prompt_length, {
    required: true,
    multiline: true,
    redactorValues,
  });

  const targetBlockIds: string[] = [];
  if (obj.target_block_ids !== undefined && obj.target_block_ids !== null) {
    if (!Array.isArray(obj.target_block_ids) || obj.target_block_ids.length > 20) {
      return fail(400, 'invalid_managed_ai_step_targets', `${field}.target_block_ids`);
    }
    const seenTargets = new Set<string>();
    for (let i = 0; i < obj.target_block_ids.length; i++) {
      const tid = typeof obj.target_block_ids[i] === 'string' ? obj.target_block_ids[i].trim().toLowerCase() : '';
      if (!tid || !BLOCK_ID_RE.test(tid)) {
        return fail(400, 'invalid_managed_ai_step_targets', `${field}.target_block_ids[${i}]`);
      }
      if (!seenTargets.has(tid)) {
        seenTargets.add(tid);
        targetBlockIds.push(tid);
      }
    }
  }
  // Keep blockIds referenced (blocks may still be added later in the same edit, so warn-free validation only requires valid ID format).
  void blockIds;

  const outputPath = validateBoardDataPath(obj.output_path, `${field}.output_path`);
  const prefix = deriveAiStepPrefix(outputPath);
  if (!prefix) {
    return fail(400, 'invalid_managed_ai_step_output_path', `${field}.output_path`, {
      reason: 'AI step output_path must reside inside a subdirectory prefix under $BOARD_DATA_DIR (e.g. "ai-board/nightly.json").',
    });
  }
  const ext = extname(outputPath).toLowerCase();
  if (!ext || !AI_EXT_SET.has(ext)) {
    return fail(400, 'invalid_managed_ai_step_output_extension', `${field}.output_path`, {
      allowed: [...MANAGED_AI_STEP_DATA_EXTENSIONS],
    });
  }

  const trigObj = obj.trigger === undefined || obj.trigger === null ? { kind: 'manual' } : object(obj.trigger);
  const kindRaw = typeof trigObj.kind === 'string' ? trigObj.kind.trim() : 'manual';
  if (!TRIGGER_KIND_SET.has(kindRaw)) {
    return fail(400, 'invalid_managed_ai_step_trigger', `${field}.trigger.kind`);
  }
  const kind = kindRaw as ManagedAiStepTriggerKind;

  const cooldownMs = trigObj.cooldown_ms === undefined || trigObj.cooldown_ms === null
    ? MANAGED_BOARD_LIMITS.default_ai_cooldown_ms
    : Number(trigObj.cooldown_ms);
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > MANAGED_BOARD_LIMITS.max_ai_cooldown_ms) {
    return fail(400, 'invalid_managed_ai_step_trigger', `${field}.trigger.cooldown_ms`);
  }
  const maxRunsPerDay = trigObj.max_runs_per_day === undefined || trigObj.max_runs_per_day === null
    ? MANAGED_BOARD_LIMITS.default_ai_max_runs_per_day
    : Number(trigObj.max_runs_per_day);
  if (!Number.isSafeInteger(maxRunsPerDay) || maxRunsPerDay < 1 || maxRunsPerDay > MANAGED_BOARD_LIMITS.max_ai_runs_per_day_cap) {
    return fail(400, 'invalid_managed_ai_step_trigger', `${field}.trigger.max_runs_per_day`);
  }

  const trigger: ManagedBoardAiStepTrigger = {
    kind,
    cooldown_ms: cooldownMs,
    max_runs_per_day: maxRunsPerDay,
  };

  if (kind === 'schedule') {
    const cron = cleanString(trigObj.cron, `${field}.trigger.cron`, 120, { required: true, redactorValues });
    parseCron(cron);
    const timezone = cleanString(trigObj.timezone ?? 'Asia/Shanghai', `${field}.trigger.timezone`, 80, { required: true, redactorValues });
    localParts(Date.now(), timezone);
    trigger.cron = cron;
    trigger.timezone = timezone;
  } else if (kind === 'workflow_run' || kind === 'workflow_job') {
    const workflow = cleanString(trigObj.workflow, `${field}.trigger.workflow`, 200, { redactorValues });
    if (workflow) trigger.workflow = workflow;
    if (kind === 'workflow_job') {
      const jobName = cleanString(trigObj.job_name, `${field}.trigger.job_name`, 200, { redactorValues });
      if (jobName) trigger.job_name = jobName;
    }
    const branch = cleanString(trigObj.branch, `${field}.trigger.branch`, 160, { redactorValues });
    if (branch) trigger.branch = branch.startsWith('refs/heads/') ? branch.slice('refs/heads/'.length) : branch;
    if (Array.isArray(trigObj.conclusions) && trigObj.conclusions.length > 0) {
      if (trigObj.conclusions.length > 10) return fail(400, 'invalid_managed_ai_step_trigger', `${field}.trigger.conclusions`);
      const cleaned: string[] = [];
      for (const c of trigObj.conclusions) {
        const v = typeof c === 'string' ? c.trim().toLowerCase() : '';
        if (!VALID_CONCLUSIONS.has(v)) return fail(400, 'invalid_managed_ai_step_trigger', `${field}.trigger.conclusions`);
        if (!cleaned.includes(v)) cleaned.push(v);
      }
      trigger.conclusions = cleaned;
    }
  } else if (kind === 'board_data.uploaded') {
    const srcPrefix = trigObj.source_path_prefix !== undefined && trigObj.source_path_prefix !== null && trigObj.source_path_prefix !== ''
      ? validateBoardDataPrefix(trigObj.source_path_prefix, `${field}.trigger.source_path_prefix`)
      : '';
    if (!srcPrefix) {
      return fail(400, 'invalid_managed_ai_step_trigger', `${field}.trigger.source_path_prefix`, {
        reason: 'board_data.uploaded trigger requires a non-empty source_path_prefix distinct from output_path prefix.',
      });
    }
    if (prefixesOverlap(srcPrefix, prefix)) {
      return fail(400, 'managed_ai_step_self_recursion', `${field}.trigger.source_path_prefix`, {
        reason: `source_path_prefix "${srcPrefix}" must not overlap with output_path directory "${prefix}" to prevent self-recursion.`,
      });
    }
    trigger.source_path_prefix = srcPrefix;
  }

  return {
    id: rawId,
    name,
    enabled,
    prompt,
    target_block_ids: targetBlockIds,
    output_path: outputPath,
    trigger,
  };
}

/** Validates and normalizes an entire managed structured board document (fail-closed on credentials/private keys/presigned URLs). */
export function validateManagedBoardDocument(
  raw: unknown,
  options: { redactorValues?: readonly string[] } = {},
): ManagedBoardDocument {
  const rv = options.redactorValues ?? [];
  const obj = object(raw);
  if (obj.schema !== undefined && obj.schema !== MANAGED_BOARD_SCHEMA) {
    return fail(400, 'invalid_managed_board_schema', 'schema');
  }
  const title = cleanString(obj.title, 'title', MANAGED_BOARD_LIMITS.max_title_length, { required: true, redactorValues: rv });
  const subtitle = cleanString(obj.subtitle ?? '', 'subtitle', MANAGED_BOARD_LIMITS.max_subtitle_length, { redactorValues: rv });
  const audience = cleanString(obj.audience, 'audience', 120, { redactorValues: rv });
  const objective = cleanString(obj.objective, 'objective', MANAGED_BOARD_LIMITS.max_subtitle_length, { redactorValues: rv });

  if (!Array.isArray(obj.blocks)) {
    return fail(400, 'invalid_managed_board_blocks', 'blocks');
  }
  const state = { count: 0, seenIds: new Set<string>(), redactorValues: rv };
  const blocks = obj.blocks.map((rawBlock, idx) => validateBlock(rawBlock, `blocks[${idx}]`, 0, state));

  const seenStepIds = new Set<string>();
  const rawSteps = obj.ai_steps === undefined || obj.ai_steps === null ? [] : obj.ai_steps;
  if (!Array.isArray(rawSteps) || rawSteps.length > MANAGED_BOARD_LIMITS.max_ai_steps) {
    return fail(400, 'invalid_managed_board_ai_steps', 'ai_steps', { max: MANAGED_BOARD_LIMITS.max_ai_steps });
  }
  const aiSteps = rawSteps.map((rawStep, idx) =>
    validateAiStep(rawStep, `ai_steps[${idx}]`, seenStepIds, state.seenIds, rv),
  );

  const doc: ManagedBoardDocument = {
    schema: MANAGED_BOARD_SCHEMA,
    title,
    subtitle,
    ...(audience ? { audience } : {}),
    ...(objective ? { objective } : {}),
    blocks,
    ai_steps: aiSteps,
  };

  const serializedBytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
  if (serializedBytes > MANAGED_BOARD_LIMITS.max_document_bytes) {
    return fail(400, 'managed_board_document_too_large', 'document', {
      bytes: serializedBytes,
      limit: MANAGED_BOARD_LIMITS.max_document_bytes,
    });
  }

  // Belt-and-suspenders scan on the serialized payload as a whole.
  const fullViolation = scanPublicBoardText(JSON.stringify(doc), 'document', rv);
  if (fullViolation) {
    return fail(400, 'managed_board_secret_blocked', 'document', {
      reason: fullViolation.reason,
      code: fullViolation.code,
    });
  }

  return doc;
}

/** Walks all blocks in the document tree in pre-order, yielding each block with its visible breadcrumb & summary. */
export function walkManagedBoardBlocks(
  blocks: readonly ManagedBoardBlock[],
  visitor: (block: ManagedBoardBlock, meta: ManagedBoardBlockMeta) => void,
  parent: { id: string | null; tabId: string | null; trail: string[]; depth: number } = { id: null, tabId: null, trail: [], depth: 0 },
): void {
  for (const block of blocks) {
    const label = (block.title && block.title.trim()) || blockTypeLabel(block.type);
    const nextTrail = [...parent.trail, label];
    const meta: ManagedBoardBlockMeta = {
      id: block.id,
      type: block.type,
      title: label,
      breadcrumb: nextTrail.join(' › '),
      parent_id: parent.id,
      tab_id: parent.tabId,
      depth: parent.depth,
      summary: summarizeBlockForAssistant(block),
    };
    visitor(block, meta);
    if ('children' in block && Array.isArray(block.children)) {
      walkManagedBoardBlocks(block.children, visitor, {
        id: block.id,
        tabId: null,
        trail: nextTrail,
        depth: parent.depth + 1,
      });
    } else if (block.type === 'tabs') {
      for (const tab of block.tabs) {
        walkManagedBoardBlocks(tab.children, visitor, {
          id: block.id,
          tabId: tab.id,
          trail: [...nextTrail, tab.label],
          depth: parent.depth + 1,
        });
      }
    }
  }
}

export function findManagedBoardBlock(
  doc: ManagedBoardDocument,
  blockId: string,
): { block: ManagedBoardBlock; meta: ManagedBoardBlockMeta } | null {
  let found: { block: ManagedBoardBlock; meta: ManagedBoardBlockMeta } | null = null;
  walkManagedBoardBlocks(doc.blocks, (block, meta) => {
    if (!found && block.id === blockId) found = { block, meta };
  });
  return found;
}

export function collectSubtreeBlockIds(block: ManagedBoardBlock): Set<string> {
  const ids = new Set<string>([block.id]);
  if ('children' in block && Array.isArray(block.children)) {
    for (const child of block.children) {
      for (const id of collectSubtreeBlockIds(child)) ids.add(id);
    }
  } else if (block.type === 'tabs') {
    for (const tab of block.tabs) {
      for (const child of tab.children) {
        for (const id of collectSubtreeBlockIds(child)) ids.add(id);
      }
    }
  }
  return ids;
}

/**
 * Produces strictly bounded, visible-only metadata for a selected block so the side assistant
 * understands what the user pointed at without leaking full-page dumps or hidden fields (#120).
 */
export function summarizeBlockForAssistant(block: ManagedBoardBlock): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: block.id,
    type: block.type,
    type_label: blockTypeLabel(block.type),
    ...(block.title ? { title: block.title } : {}),
    ...(block.subtitle ? { subtitle: block.subtitle } : {}),
    ...(block.data_source ? { data_source: block.data_source } : {}),
  };
  switch (block.type) {
    case 'section':
      return { ...base, description: block.description ?? null, divider: !!block.divider, child_count: block.children.length };
    case 'responsive_grid':
      return { ...base, columns: block.columns, tablet_columns: block.tablet_columns ?? 2, mobile_columns: 1, child_count: block.children.length };
    case 'split':
      return { ...base, ratio: block.ratio ?? '60-40', stack_below: block.stack_below ?? 'md', child_count: block.children.length };
    case 'stack':
      return { ...base, direction: block.direction, gap: block.gap ?? 'md', child_count: block.children.length };
    case 'card':
      return { ...base, tone: block.tone ?? 'default', child_count: block.children.length };
    case 'collapsible':
      return { ...base, summary: block.summary ?? null, default_open: !!block.default_open, child_count: block.children.length };
    case 'tabs':
      return { ...base, tabs: block.tabs.map(t => ({ id: t.id, label: t.label, child_count: t.children.length })) };
    case 'callout':
      return { ...base, tone: block.tone, body_preview: block.body.slice(0, 160), definition_note: block.definition_note ?? null };
    case 'hero_summary':
      return { ...base, status: block.status, status_label: block.status_label ?? null, conclusion: block.conclusion.slice(0, 240), audience: block.audience ?? null, time_range: block.time_range ?? null, ai_step_id: block.ai_step_id ?? null };
    case 'kpi_card':
      return { ...base, value: block.value, unit: block.unit ?? null, delta: block.delta ?? null, tone: block.tone, emphasis: block.emphasis ?? 'normal', definition: block.definition, time_range: block.time_range ?? null, threshold: block.threshold ?? null };
    case 'trend_chart':
      return { ...base, chart_type: block.chart_type, granularity: block.granularity ?? 'daily', y_unit: block.y_unit ?? null, threshold_value: block.threshold_value ?? null, threshold_label: block.threshold_label ?? null, definition: block.definition ?? null, series_names: block.series.map(s => s.name), point_count: block.series[0]?.points.length ?? 0 };
    case 'health_matrix':
      return { ...base, columns: block.columns, row_labels: block.rows.map(r => r.label).slice(0, 10), row_count: block.rows.length };
    case 'incident_list':
      return { ...base, item_count: block.items.length, items_preview: block.items.slice(0, 5).map(i => ({ title: i.title, severity: i.severity, status: i.status ?? null })) };
    case 'ai_insight_card':
      return { ...base, step_id: block.step_id ?? null, data_path: block.data_path ?? null, headline: block.headline ?? null, root_cause_count: block.root_causes?.length ?? 0 };
    case 'comparison_table':
      return { ...base, mobile_mode: block.mobile_mode ?? 'scroll', columns: block.columns.map(c => c.label), row_count: block.rows.length, definition: block.definition ?? null };
  }
}

/** Out-of-the-box structured board starter following all 5 good-board principles and responsive layout standards. */
export function defaultManagedBoardDocument(repoFullName: string): ManagedBoardDocument {
  return {
    schema: MANAGED_BOARD_SCHEMA,
    title: `${repoFullName} 工程质量与运行态势`,
    subtitle: '面向团队与协作者展示关键交付指标、核心流水线健康状态与 AI 自动归因结论。',
    audience: '项目维护者、研发团队与外部协作者',
    objective: '一屏看清当前主干质量是否健康、最值得关注的重点指标变化以及近期异常的底层原因。',
    blocks: [
      {
        id: 'blk_hero_overview',
        type: 'hero_summary',
        title: `${repoFullName} 总体态势`,
        conclusion: '主干核心构建整体稳定，近期存在 1 项定时集成测试波动需关注；AI 刷新步骤会在定时或 CI 完成后自动更新失败归因。',
        status: 'healthy',
        status_label: '整体可控',
        audience: '维护者与协作者',
        time_range: '最近 7 天',
        highlights: [
          '客观指标数据由确定性数据源提供，不受 AI 刷新状态影响',
          '异常明细直接附带可追溯的 Issue / PR / Actions 链接',
        ],
        ai_step_id: 'step_ci_diagnosis',
      },
      {
        id: 'blk_sec_kpis',
        type: 'section',
        title: '核心重点指标',
        description: '克制强调最关键的 3 项结果指标，每项均标明口径与统计周期。',
        divider: true,
        children: [
          {
            id: 'blk_grid_kpis',
            type: 'responsive_grid',
            columns: 3,
            tablet_columns: 2,
            mobile_columns: 1,
            gap: 'md',
            children: [
              {
                id: 'blk_kpi_pass_rate',
                type: 'kpi_card',
                title: '主干 CI 通过率',
                value: '96.4',
                unit: '%',
                delta: '+1.8% 较上周',
                delta_direction: 'up',
                tone: 'good',
                emphasis: 'highlight',
                definition: '默认分支最近 7 天所有已完成必需工作流的成功占比（不含已取消运行）。',
                time_range: '最近 7 天',
                threshold: { warn: 95, critical: 90, direction: 'below', label: '低于 95% 预警' },
              },
              {
                id: 'blk_kpi_merge_p50',
                type: 'kpi_card',
                title: 'PR 合入耗时 P50',
                value: '4.2',
                unit: '小时',
                delta: '-0.6 小时',
                delta_direction: 'down',
                tone: 'accent',
                emphasis: 'normal',
                definition: '非草稿 PR 从打开到合入默认分支的中位耗时，排除待作者响应阶段。',
                time_range: '最近 7 天',
                threshold: { warn: 12, critical: 24, direction: 'above', label: '超过 12h 关注' },
              },
              {
                id: 'blk_kpi_open_anomalies',
                type: 'kpi_card',
                title: '待处理异常项',
                value: 2,
                unit: '项',
                delta: '含 1 项定时回归失败',
                delta_direction: 'flat',
                tone: 'warning',
                emphasis: 'highlight',
                definition: '近 24 小时仍处于失败或连续重试状态的工作流与高优先缺陷数量。',
                time_range: '最近 24 小时',
                threshold: { warn: 1, critical: 3, direction: 'above', label: '≥1 项需跟进' },
              },
            ],
          },
        ],
      },
      {
        id: 'blk_sec_trends',
        type: 'section',
        title: '趋势与健康矩阵',
        description: '左栏观察变化趋势，右栏按分支与套件核对实时状态。',
        divider: true,
        children: [
          {
            id: 'blk_split_trends',
            type: 'split',
            ratio: '60-40',
            stack_below: 'md',
            children: [
              {
                id: 'blk_trend_ci_rate',
                type: 'trend_chart',
                title: 'CI 通过率变化趋势',
                subtitle: '每日默认分支必需检查通过率（%）',
                chart_type: 'line',
                granularity: 'daily',
                y_unit: '%',
                threshold_value: 95,
                threshold_label: '健康基线 95%',
                definition: '按 UTC 自然日汇总默认分支 CI 运行通过率，低于 95% 的日期自动标记。',
                series: [
                  {
                    name: '主干通过率',
                    tone: 'brand',
                    points: [
                      { label: 'D-6', value: 97.2 },
                      { label: 'D-5', value: 98.0 },
                      { label: 'D-4', value: 93.5, highlight: true },
                      { label: 'D-3', value: 96.1 },
                      { label: 'D-2', value: 97.4 },
                      { label: 'D-1', value: 96.8 },
                      { label: '今日', value: 96.4 },
                    ],
                  },
                ],
              },
              {
                id: 'blk_matrix_health',
                type: 'health_matrix',
                title: '核心流水线健康矩阵',
                subtitle: '主干与主要测试套件最新状态',
                columns: ['单元测试', '集成测试', '浏览器 E2E'],
                rows: [
                  {
                    label: 'main',
                    meta: '默认分支',
                    cells: [
                      { status: 'pass', label: '通过' },
                      { status: 'pass', label: '通过' },
                      { status: 'warn', label: '偶发重试' },
                    ],
                  },
                  {
                    label: 'nightly',
                    meta: '定时回归',
                    cells: [
                      { status: 'pass', label: '通过' },
                      { status: 'fail', label: '失败 1 次', detail: '等待排查超时用例' },
                      { status: 'pass', label: '通过' },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        id: 'blk_sec_diagnosis',
        type: 'section',
        title: '异常明细与 AI 底层归因',
        description: '结合客观失败证据与 AI 刷新步骤，穿透表层红绿状态，直接说明根因与建议动作。',
        divider: true,
        children: [
          {
            id: 'blk_split_diagnosis',
            type: 'split',
            ratio: '50-50',
            stack_below: 'md',
            children: [
              {
                id: 'blk_incident_failures',
                type: 'incident_list',
                title: '近期异常与失败明细',
                subtitle: '按严重程度排序，附可追溯链接',
                empty_text: '当前无未处理异常项。',
                items: [
                  {
                    title: 'Nightly 集成测试偶发连接超时',
                    severity: 'high',
                    status: '跟进中',
                    scope: 'nightly / integration',
                    occurred_at: '最近 24h',
                    summary: '在并发清理阶段出现连接池等待超时，已保留重试日志供归因分析。',
                    links: [
                      { label: '查看仓库 Actions', href: `https://github.com/${repoFullName}/actions`, kind: 'actions' },
                    ],
                  },
                ],
              },
              {
                id: 'blk_ai_root_cause',
                type: 'ai_insight_card',
                title: 'AI 失败归因与改进洞察',
                subtitle: '由 AI 刷新步骤自动分析并回写至 $BOARD_DATA_DIR',
                step_id: 'step_ci_diagnosis',
                data_path: 'ai-board/ci-diagnosis.json',
                fallback_summary: '尚未触发首次 AI 刷新；点击上方「AI 刷新步骤」配置定时或 Actions 触发后，AI 会自动写入最新归因结论。',
                headline: '近期波动集中在长耗时集成测试连接复用，主干核心功能稳定',
                root_causes: [
                  {
                    title: '并发清理阶段连接池争用',
                    detail: '连续两次 Nightly 超时均发生在高并发清理前后，非业务逻辑回归。',
                    impact: '仅影响夜间定时回归套件，不阻塞主干常规 PR 合并。',
                    action: '建议为清理用例增加独立连接上限并缩短超时等待。',
                  },
                ],
                recommendations: [
                  '将 Nightly 失败自动绑定至本 AI 刷新步骤，确保每次失败后 5 分钟内更新根因。',
                ],
                show_refresh_meta: true,
              },
            ],
          },
        ],
      },
      {
        id: 'blk_collapsible_notes',
        type: 'collapsible',
        title: '指标口径与分组对比（可展开）',
        summary: '查看各维度对比表与数据口径说明',
        default_open: false,
        children: [
          {
            id: 'blk_callout_definition',
            type: 'callout',
            tone: 'info',
            title: '数据来源与口径说明',
            body: '客观指标与 CI 状态可经由 GitHub Actions OIDC 上传至 $BOARD_DATA_DIR 实时更新；AI 归因步骤仅持有窄写权限（board_data），排队或失败时自动保留上次有效分析，不阻塞客观数据展示。',
            definition_note: '支持在 1440px / 1024px / 768px / 390px 多端自适应排布。',
          },
          {
            id: 'blk_table_comparison',
            type: 'comparison_table',
            title: '套件耗时与稳定性对比',
            subtitle: '窄屏自动切换卡片排布或平滑横向滚动',
            mobile_mode: 'cards',
            columns: [
              { key: 'suite', label: '检查套件', align: 'left' },
              { key: 'pass_rate', label: '7 日通过率', align: 'right' },
              { key: 'p50', label: 'P50 耗时', align: 'right' },
              { key: 'note', label: '备注', align: 'left' },
            ],
            rows: [
              { suite: 'unit', pass_rate: '99.2%', p50: '1m 40s', note: '稳定' },
              { suite: 'integration', pass_rate: '95.1%', p50: '4m 15s', note: '夜间偶发超时' },
              { suite: 'e2e', pass_rate: '97.6%', p50: '6m 05s', note: '偶发重试通过' },
            ],
            definition: '统计周期为最近 7 天默认分支已完成运行。',
          },
        ],
      },
    ],
    ai_steps: [
      {
        id: 'step_ci_diagnosis',
        name: 'CI 异常与关键指标 AI 归因',
        enabled: false,
        prompt: '结合近期 CI 运行失败、异常明细与 $BOARD_DATA_DIR 中最新上传的指标数据，分析核心指标波动与失败的底层原因、影响范围与下一步建议，输出清晰的中文结构化 JSON 写入目标路径。',
        target_block_ids: ['blk_ai_root_cause', 'blk_hero_overview'],
        output_path: 'ai-board/ci-diagnosis.json',
        trigger: {
          kind: 'manual',
          cooldown_ms: MANAGED_BOARD_LIMITS.default_ai_cooldown_ms,
          max_runs_per_day: MANAGED_BOARD_LIMITS.default_ai_max_runs_per_day,
        },
      },
    ],
  };
}
