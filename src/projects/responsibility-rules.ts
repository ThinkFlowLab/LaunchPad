import { fail, type Json } from '../core/security.js';

// The rules of project responsibilities (#55): what a component and a role assignment may look like, which components an
// item's labels and paths put it in, and which people a decision goes to. Everything here is a pure function of its
// arguments, so the console's rules and the server's are the same code and the unit tests need no database.
//
// A responsibility routes and explains; it never grants a capability. `fail` is an HttpError the API turns into
// 400 responsibility_invalid with the field that caused it.

export const responsibilityLimits = {
  /** Active components per project. */
  components: 100,
  /** Component SEs per component, and architects per project. */
  holders: 20,
  /** Labels and path prefixes per component, and the length of each. */
  rules: 30,
  ruleLength: 200,
  nameLength: 60,
  descriptionLength: 300,
} as const;

export type ComponentDraft = {
  /** The component this draft keeps, or null for a new one. */
  id: string | null;
  name: string;
  /** The name folded without case: what the unique index of active components compares. */
  name_key: string;
  description: string;
  github_labels: string[];
  path_prefixes: string[];
};
export type ComponentRules = { github_labels: readonly string[]; path_prefixes: readonly string[] };
export type RolesDraft = { architects: string[]; component_ses: { component_id: string; principal_ids: string[] }[] };

const invalid = (field: string, reason: string): never => fail(400, 'responsibility_invalid', field, { reason });
const singleLine = /[\u0000-\u001f\u007f]/;
const printable = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// Glob and regular expression syntax: a prefix is a literal path, never a pattern.
const pattern = /[*?[\]{}()|^$+\\]/;
const length = (value: string) => [...value].length;

/** The key two names or labels are the same at: NFC, trimmed, without case. */
export const foldKey = (value: string) => value.normalize('NFC').trim().toLowerCase();

function objectAt(value: unknown, field: string): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(field, 'expected_object');
  return value as Json;
}
/** The revision a writer read, as the decimal string of a bigint; anything else is not one. */
function revisionAt(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,18})$/.test(value)) return invalid('revision', 'invalid_revision');
  return value;
}
function principalAt(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[\w.:-]{1,64}$/.test(value)) return invalid(field, 'invalid_principal_id');
  return value;
}
function nameAt(value: unknown, field: string): string {
  if (typeof value !== 'string') return invalid(field, 'name_required');
  const name = value.normalize('NFC').trim();
  if (length(name) < 1 || length(name) > responsibilityLimits.nameLength) return invalid(field, 'name_length');
  if (singleLine.test(name)) return invalid(field, 'name_control_character');
  return name;
}
function descriptionAt(value: unknown, field: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return invalid(field, 'description_required');
  const description = value.normalize('NFC').trim();
  if (length(description) > responsibilityLimits.descriptionLength) return invalid(field, 'description_length');
  if (printable.test(description)) return invalid(field, 'description_control_character');
  return description;
}
function labelAt(value: unknown, field: string): string {
  if (typeof value !== 'string') return invalid(field, 'label_required');
  const label = value.normalize('NFC').trim();
  if (!label) return invalid(field, 'label_empty');
  if (length(label) > responsibilityLimits.ruleLength) return invalid(field, 'label_length');
  if (singleLine.test(label)) return invalid(field, 'label_control_character');
  return label;
}
/** A repository-relative POSIX directory or file prefix, without glob or regular expression syntax. */
function prefixAt(value: unknown, field: string): string {
  if (typeof value !== 'string') return invalid(field, 'path_prefix_required');
  const raw = value.normalize('NFC').trim();
  if (raw.startsWith('/')) return invalid(field, 'path_prefix_absolute');
  if (singleLine.test(raw)) return invalid(field, 'path_prefix_control_character');
  if (pattern.test(raw)) return invalid(field, 'path_prefix_glob_or_regex');
  // A trailing separator is how a directory is written; it is not part of the prefix.
  const prefix = raw.replace(/\/+$/, '');
  if (!prefix) return invalid(field, 'path_prefix_empty');
  if (length(prefix) > responsibilityLimits.ruleLength) return invalid(field, 'path_prefix_length');
  if (prefix.split('/').some(segment => !segment || segment === '.' || segment === '..')) return invalid(field, 'path_prefix_segment');
  return prefix;
}
function listAt<T>(value: unknown, field: string, limit: number, item: (value: unknown, field: string) => T, key: (item: T) => string): T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return invalid(field, 'expected_array');
  if (value.length > limit) return invalid(field, 'too_many_items');
  const seen = new Set<string>(), kept: T[] = [];
  for (const [index, entry] of value.entries()) {
    const normalized = item(entry, `${field}[${index}]`), identity = key(normalized);
    if (seen.has(identity)) continue;
    seen.add(identity); kept.push(normalized);
  }
  return kept;
}
function principalsAt(value: unknown, field: string, limit: number): string[] {
  return listAt(value, field, limit, principalAt, principal => principal).sort();
}

function componentAt(value: unknown, field: string): ComponentDraft {
  const item = objectAt(value, field);
  for (const key of Object.keys(item)) if (!['id', 'name', 'description', 'github_labels', 'path_prefixes'].includes(key)) return invalid(`${field}.${key}`, 'unknown_field');
  const id = item.id === undefined || item.id === null ? null : principalAt(item.id, `${field}.id`);
  const name = nameAt(item.name, `${field}.name`);
  return {
    id, name, name_key: foldKey(name),
    description: descriptionAt(item.description, `${field}.description`),
    github_labels: listAt(item.github_labels, `${field}.github_labels`, responsibilityLimits.rules, labelAt, foldKey),
    path_prefixes: listAt(item.path_prefixes, `${field}.path_prefixes`, responsibilityLimits.rules, prefixAt, prefix => prefix),
  };
}

/** The body of `PUT .../responsibilities/components`: the whole active set, with the revision it was read at. */
export function parseComponentsInput(input: Json): { revision: string; components: ComponentDraft[] } {
  for (const key of Object.keys(input)) if (!['revision', 'components'].includes(key)) return invalid(key, 'unknown_field');
  const revision = revisionAt(input.revision);
  if (!Array.isArray(input.components)) return invalid('components', 'expected_array');
  if (input.components.length > responsibilityLimits.components) return invalid('components', 'too_many_components');
  const components = input.components.map((item, index) => componentAt(item, `components[${index}]`));
  const ids = new Set<string>(), names = new Set<string>();
  for (const [index, component] of components.entries()) {
    if (component.id) {
      if (ids.has(component.id)) return invalid(`components[${index}].id`, 'duplicate_component_id');
      ids.add(component.id);
    }
    if (names.has(component.name_key)) return invalid(`components[${index}].name`, 'duplicate_component_name');
    names.add(component.name_key);
  }
  return { revision, components };
}

/** The body of `PUT .../responsibilities/roles`: every architect and every component's SEs; the Owner is not among them. */
export function parseRolesInput(input: Json): { revision: string; architects: string[]; component_ses: RolesDraft['component_ses'] } {
  for (const key of Object.keys(input)) if (!['revision', 'architects', 'component_ses'].includes(key)) return invalid(key, 'unknown_field');
  const revision = revisionAt(input.revision);
  const architects = principalsAt(input.architects, 'architects', responsibilityLimits.holders);
  if (!Array.isArray(input.component_ses)) return invalid('component_ses', 'expected_array');
  if (input.component_ses.length > responsibilityLimits.components) return invalid('component_ses', 'too_many_components');
  const seen = new Set<string>();
  const component_ses = input.component_ses.map((value, index) => {
    const field = `component_ses[${index}]`, item = objectAt(value, field);
    for (const key of Object.keys(item)) if (!['component_id', 'principal_ids'].includes(key)) return invalid(`${field}.${key}`, 'unknown_field');
    const component_id = principalAt(item.component_id, `${field}.component_id`);
    if (seen.has(component_id)) return invalid(`${field}.component_id`, 'duplicate_component_id');
    seen.add(component_id);
    return { component_id, principal_ids: principalsAt(item.principal_ids, `${field}.principal_ids`, responsibilityLimits.holders) };
  });
  return { revision, architects, component_ses };
}

/** The body of `PUT .../responsibilities/owner`: the person the Owner becomes, with the revision it was read at. */
export function parseOwnerInput(input: Json): { revision: string; principal_id: string } {
  for (const key of Object.keys(input)) if (!['revision', 'principal_id'].includes(key)) return invalid(key, 'unknown_field');
  return { revision: revisionAt(input.revision), principal_id: principalAt(input.principal_id, 'principal_id') };
}

// What an item's persisted facts say about where it belongs. A component matches when a label is the same as one of its
// labels (NFC, without case) or a changed path starts with one of its prefixes at a path segment boundary.
export type ItemFacts = { labels?: readonly string[]; paths?: readonly string[] };

const segments = (value: string) => value.normalize('NFC').split('/').filter(segment => segment.length && segment !== '.');

/** Whether `path` is the prefix itself or lies below it: `src/api` covers `src/api/x.ts`, never `src/apiary`. */
export function pathPrefixMatches(prefix: string, path: string): boolean {
  const wanted = segments(prefix), actual = segments(path);
  if (!wanted.length || wanted.length > actual.length) return false;
  return wanted.every((segment, index) => segment === actual[index]);
}

export function componentMatches(component: ComponentRules, facts: ItemFacts): boolean {
  const labels = new Set((facts.labels ?? []).map(label => foldKey(String(label))));
  if (component.github_labels.some(label => labels.has(foldKey(label)))) return true;
  return (facts.paths ?? []).some(path => component.path_prefixes.some(prefix => pathPrefixMatches(prefix, String(path))));
}

/** The active components an item belongs to: the union of the label and path rules; none when nothing matches. */
export function matchComponents<T extends ComponentRules & { id: string; name: string }>(components: readonly T[], facts: ItemFacts): T[] {
  return components.filter(component => componentMatches(component, facts));
}

// Deterministic routing (#55 §3.3): the first layer with an eligible person takes the item, and everyone of that layer
// shares it. An ineligible holder keeps the row but is never routed to.
export type RouteReason = 'explicit_assignee' | 'component_se' | 'architect' | 'owner_fallback' | 'unassigned';
export type RouteCandidate = { principal_id: string; eligible: boolean };
export type RouteInput = {
  /** The one person the platform assigned inside it, if any. */
  explicit_assignee?: RouteCandidate | null;
  /** The components the item belongs to, and whether it needs an architecture decision. */
  components?: readonly { id: string; name: string }[];
  architecture_required?: boolean;
  component_ses?: readonly (RouteCandidate & { component_id: string })[];
  architects?: readonly RouteCandidate[];
  owner?: RouteCandidate | null;
};
export type RouteResult = { reason_code: RouteReason; principal_ids: string[]; component_id: string | null };

export function routeResponsibility(input: RouteInput): RouteResult {
  const explicit = input.explicit_assignee;
  if (explicit?.eligible) return { reason_code: 'explicit_assignee', principal_ids: [explicit.principal_id], component_id: null };
  // A component's SEs answer for it only when the item is in exactly one component and is no architecture decision.
  const single = input.components?.length === 1 && !input.architecture_required ? input.components[0]! : null;
  if (single) {
    const ses = [...new Set((input.component_ses ?? []).filter(se => se.component_id === single.id && se.eligible).map(se => se.principal_id))].sort();
    if (ses.length) return { reason_code: 'component_se', principal_ids: ses, component_id: single.id };
  }
  const architects = [...new Set((input.architects ?? []).filter(architect => architect.eligible).map(architect => architect.principal_id))].sort();
  if (architects.length) return { reason_code: 'architect', principal_ids: architects, component_id: null };
  if (input.owner?.eligible) return { reason_code: 'owner_fallback', principal_ids: [input.owner.principal_id], component_id: null };
  return { reason_code: 'unassigned', principal_ids: [], component_id: null };
}
