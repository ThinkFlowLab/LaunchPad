import { RefreshQueue } from '../db/refresh.js';
import type { Row, Store } from '../storage/database.js';
import { oldRows } from '../tasks/repo/shape.js';
import { changedModels } from './repo.js';
import { fail, fields, type Json } from '../core/security.js';

export type ModelInterfaceType = 'openai-chat-completions' | 'openai-responses' | 'anthropic-messages';
export type ModelAuthHeader = 'bearer' | 'x-api-key';
export const modelInterfaceTypes: readonly ModelInterfaceType[] = ['openai-chat-completions', 'openai-responses', 'anthropic-messages'];
export const modelAuthHeaders: readonly ModelAuthHeader[] = ['bearer', 'x-api-key'];

export interface Capabilities { context_window: number; max_output_tokens: number; reasoning: boolean; image_input: boolean }
export interface CatalogEntry {
  ref: string; provider: string; provider_name: string; model: string; name: string; api: string | null; doc: string | null;
  canonical: string | null; capabilities: Capabilities; attachment: boolean; modalities: { input: string[]; output: string[] };
  cost: { input: number; output: number; cache_read?: number; cache_write?: number } | null;
  interface_type?: ModelInterfaceType; auth_header?: ModelAuthHeader;
}
export interface CatalogStatus {revision:number;fetched_at:string|null;last_attempt_at:string|null;last_error:string|null;rejected:number;skipped:number;source:string;entries:number}
export const DEFAULT_CONTEXT_WINDOW = 128000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 32768;
export const DEFAULT_MODEL_CAPABILITIES: Readonly<Capabilities> = {
  context_window: DEFAULT_CONTEXT_WINDOW,
  max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
  reasoning: false,
  image_input: true,
};
const defaults: Capabilities = { ...DEFAULT_MODEL_CAPABILITIES };
/**
 * Default max_output_tokens for models without a catalog or manual limit.
 * Uses 32768 on standard >=64k windows so reasoning models are not truncated at 8192,
 * while clamping to half of smaller manually configured context windows.
 */
export function defaultMaxOutputTokensForContext(contextWindow: number): number {
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 1) return DEFAULT_MAX_OUTPUT_TOKENS;
  return Math.min(DEFAULT_MAX_OUTPUT_TOKENS, Math.max(1, Math.floor(contextWindow / 2)));
}
/**
 * Recognizes well-known reasoning/thinking model families when a custom-named variant
 * (for example `DeepSeek-V4.1-Flash-1017`) misses exact models.dev catalog matching.
 * Never overrides explicit catalog entries, disabled catalog mode, or manual overrides.
 */
export function inferReasoningModelName(modelName: string): boolean {
  const name = normalizeModelName(String(modelName ?? ''));
  if (!name) return false;
  if (/(?:^|[-_])(?:thinking|reasoner|reasoning)(?:$|[-_])/.test(name)) return true;
  if (/^deepseek(?:[-_]|$)/.test(name) && /(?:^|[-_])(?:r1|v4(?:[-_]|$)|flash|reasoner|thinking)/.test(name)) return true;
  if (/^o[134](?:$|[-_])/.test(name)) return true;
  if (/^(?:qwq|qvq|glm-z1)(?:$|[-_])/.test(name)) return true;
  return false;
}
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const positive = (v: unknown, max: number) => Number.isSafeInteger(v) && Number(v) > 0 && Number(v) <= max;
const id = (v: unknown, max = 512): v is string => typeof v === 'string' && !!v && v.length <= max && !/[\s\x00-\x1f]/.test(v);
const address = (v: unknown): string | null => { try { const u = new URL(String(v)); return u.protocol === 'https:' && !u.username && !u.password ? u.href : null; } catch { return null; } };
export const normalizeModelName = (v: string) => v.replace(/^[^/]+\//, '').replaceAll('.', '-').toLowerCase();

/** Only the public fields used for matching, limits and billing survive validation; provider instructions never do. */
export function parseCatalog(value: unknown) {
  if (!object(value) || Object.keys(value).length > 1000) throw new Error('catalog_invalid');
  const entries: CatalogEntry[] = []; let rejected = 0, skipped = 0;
  for (const [provider, p] of Object.entries(value)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(provider) || !object(p) || !object(p.models)) { rejected++; continue; }
    for (const [key, m] of Object.entries(p.models)) {
      if (entries.length + rejected + skipped > 100000) throw new Error('catalog_too_large');
      if (object(m) && m.type !== undefined && m.type !== 'chat') { skipped++; continue; }
      if (!object(m) || !id(key) || !id(m.id) || m.id !== key || typeof m.name !== 'string' || m.name.length > 500 ||
        !object(m.limit) || !positive(m.limit.context, 32000000) || !positive(m.limit.output, 16000000) || m.limit.output > m.limit.context ||
        typeof m.reasoning !== 'boolean' || typeof m.attachment !== 'boolean' || !object(m.modalities) ||
        !['input','output'].every(k => Array.isArray(m.modalities[k]) && m.modalities[k].length > 0 && m.modalities[k].length <= 16 && m.modalities[k].every((v: unknown) => id(v, 32)))) { rejected++; continue; }
      if (!m.modalities.input.includes('text') || !m.modalities.output.includes('text')) { skipped++; continue; }
      let cost: CatalogEntry['cost'] = null;
      if (m.cost !== undefined) {
        if (!object(m.cost) || ['input','output','cache_read','cache_write'].some(k => (k === 'input' || k === 'output' || Object.hasOwn(m.cost,k)) &&
          (typeof m.cost[k] !== 'number' || !Number.isFinite(m.cost[k]) || m.cost[k] < 0 || m.cost[k] > 1000000))) { rejected++; continue; }
        cost = { input: m.cost.input, output: m.cost.output, ...(m.cost.cache_read !== undefined ? {cache_read:m.cost.cache_read}:{}), ...(m.cost.cache_write !== undefined ? {cache_write:m.cost.cache_write}:{}) };
      }
      entries.push({ ref: provider + '/' + key, provider, provider_name: typeof p.name === 'string' ? p.name.slice(0,200) : provider,
        model: key, name: m.name, api: address(p.api), doc: address(p.doc), canonical: id(m.canonical_model_id) ? m.canonical_model_id : null,
        capabilities: { context_window:m.limit.context, max_output_tokens:m.limit.output, reasoning:m.reasoning, image_input:m.modalities.input.includes('image') }, attachment:m.attachment,
        modalities:{input:[...m.modalities.input],output:[...m.modalities.output]}, cost,
        ...parseEntryProtocol(provider, p, m) });
    }
  }
  if (!entries.length) throw new Error('catalog_empty');
  return { entries, rejected, skipped };
}
function isOpenAiCodexResponsesModel(provider: string, npm: string, modelId: string): boolean {
  return (provider.toLowerCase() === 'openai' || npm === '@ai-sdk/openai' || npm === '@ai-sdk/openai-responses')
    && /(?:^|[-/])codex(?:[-.]|$)/i.test(modelId);
}
function parseEntryProtocol(provider: string, p: Record<string, any>, m: Record<string, any>): { interface_type: ModelInterfaceType; auth_header: ModelAuthHeader } {
  const npm = typeof m.provider?.npm === 'string' ? m.provider.npm : typeof p.npm === 'string' ? p.npm : '';
  const explicitInterface = m.interface_type ?? p.interface_type;
  const interface_type: ModelInterfaceType = modelInterfaceTypes.includes(explicitInterface) ? explicitInterface
    : npm === '@ai-sdk/anthropic' || (!npm && provider.toLowerCase() === 'anthropic') ? 'anthropic-messages'
    : npm === '@ai-sdk/openai-responses' || isOpenAiCodexResponsesModel(provider, npm, String(m.id ?? '')) ? 'openai-responses'
    : 'openai-chat-completions';
  const explicitAuth = m.auth_header ?? p.auth_header;
  const auth_header: ModelAuthHeader = modelAuthHeaders.includes(explicitAuth) ? explicitAuth
    : interface_type === 'anthropic-messages' && (provider.toLowerCase() === 'anthropic' || npm === '@ai-sdk/anthropic') ? 'x-api-key' : 'bearer';
  return { interface_type, auth_header };
}

export function inferCatalogEntryProtocol(entry: CatalogEntry | null | undefined): { interface_type: ModelInterfaceType; auth_header: ModelAuthHeader } | null {
  if (!entry) return null;
  if (entry.interface_type && entry.auth_header) return { interface_type: entry.interface_type, auth_header: entry.auth_header };
  const anthropic = entry.provider.toLowerCase() === 'anthropic';
  return {
    interface_type: entry.interface_type ?? (anthropic ? 'anthropic-messages' : 'openai-chat-completions'),
    auth_header: entry.auth_header ?? (anthropic ? 'x-api-key' : 'bearer'),
  };
}

const catalogs = new WeakMap<Store,ModelCatalog>();
export function modelCatalog(store:Store) { let catalog=catalogs.get(store);if(!catalog){catalog=new ModelCatalog(store);catalogs.set(store,catalog);}return catalog; }
/** The tables the catalog view holds; a write of one notifies `model_catalog` (db/migrations/control/0028, 0035). */
const viewTables = ['models', 'model_projects', 'model_pricing', 'model_catalog_overrides', 'model_catalog_snapshot'];
const logReloadFailure = (error: unknown) => console.error('[models] catalog view reload failed:', error);
/**
 * The models.dev catalog and the configured models: each model's row (its key still sealed), the projects a restricted
 * shared model is granted to (`model_projects`), its catalog choice and manual settings (`model_catalog_overrides`) and
 * its manual price (`model_pricing`). Every model request reads them (the gateway resolves, prices and describes each
 * model), so do the synchronous checks of roles, service roles and the redactor, and they are small, so each process
 * keeps them in memory: loaded at start (`follow`), again once a write of this process commits (its writers announce it
 * through `changedModels`), and when another process's write notifies `model_catalog`, or its listening connection comes
 * back. The catalog entries are read again only when the snapshot's revision moved.
 */
export class ModelCatalog {
  private revision = -1;
  private entries: CatalogEntry[] = [];
  private state: Omit<CatalogStatus,'source'|'entries'> = {revision:0,fetched_at:null,last_attempt_at:null,last_error:null,rejected:0,skipped:0};
  private overrides = new Map<string,Row>();
  private prices = new Map<string,Row>();
  private rows = new Map<string,Row>();
  private grants = new Map<string,Set<string>>();
  private loaded = false;
  private readonly refreshes = new RefreshQueue('model catalog', () => this.read());
  private unlisten?: () => Promise<void>;
  private pending?: Promise<any>;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  constructor(readonly store:Store,readonly fetcher:typeof fetch=fetch) {}
  /** Loads the view and follows the writes of every process; the store calls it once at start. */
  async follow(): Promise<void> {
    if (this.unlisten) return;
    this.refreshes.start();
    this.store.changes.observe(async tables => { if (tables.some(table => viewTables.includes(table))) await this.store.pg.afterCommit(() => this.reload()); });
    let initialized = false;
    this.unlisten = await this.store.notifications.listen(
      'model_catalog',
      () => void this.reload().catch(logReloadFailure),
      () => {
        if (!initialized) return;
        void this.reload().catch(logReloadFailure);
      },
    );
    initialized = true;
    await this.reload();
  }
  async stopFollowing(): Promise<void> { this.refreshes.stop(); const unlisten=this.unlisten;this.unlisten=undefined;await unlisten?.(); }
  /** Reads the view again; a call while a read runs is served by the next one, which starts after it. */
  reload(): Promise<void> {
    return this.refreshes.refresh();
  }
  private async read(): Promise<void> {
    const { entries, revision, overrides, prices, models, grants, state } = await this.store.pg.outside(() => this.store.pg.transaction(async sql => {
      const [[status], rawOverrides, rawPrices, rawModels, grants] = await Promise.all([
        sql`SELECT revision,fetched_at,last_attempt_at,last_error,rejected,skipped,
          CASE WHEN revision <> ${this.revision} THEN data END AS data FROM model_catalog_snapshot WHERE id=1`,
        sql`SELECT * FROM model_catalog_overrides`,
        sql`SELECT model_id,currency,input_per_million,output_per_million,cache_per_million FROM model_pricing`,
        // In id order, so lists built from the view come out the same in every process.
        sql`SELECT * FROM models ORDER BY id`,
        sql`SELECT model_id,repository_id FROM model_projects`,
      ]);
      let entries = this.entries, revision = this.revision;
      if (status && Number(status.revision) !== revision) {
        entries = status.data ? JSON.parse(String(status.data)) : []; revision = Number(status.revision);
      }
      const overrides = oldRows(rawOverrides) as Row[];
      const prices = oldRows(rawPrices) as Row[];
      const models = oldRows(rawModels) as Row[];
      const [state] = status ? oldRows([status]) as Row[] : [];
      return { entries, revision, overrides, prices, models, grants, state };
    }, { isolation: 'repeatable read', readOnly: true }));
    this.state = state ? {revision:Number(state.revision),fetched_at:state.fetched_at??null,last_attempt_at:state.last_attempt_at??null,last_error:state.last_error??null,
        rejected:Number(state.rejected),skipped:Number(state.skipped)} : this.state;
    this.entries = entries; this.revision = revision;
    this.overrides = new Map(overrides.map(row => [String(row.model_id), row]));
    this.prices = new Map(prices.map(row => [String(row.model_id), row]));
    this.rows = new Map(models.map(row => [String(row.id), row]));
    this.grants = new Map();
    for (const row of grants) {
      const id = String(row.model_id);
      if (!this.grants.has(id)) this.grants.set(id, new Set());
      this.grants.get(id)!.add(String(row.repository_id));
    }
    this.loaded = true;
  }
  /** The loaded view: this one, or (for another instance over the store, such as one with its own fetcher) the store's. */
  private view(): ModelCatalog {
    this.refreshes.check();
    if (this.loaded) return this;
    const shared = catalogs.get(this.store);
    if (shared?.loaded) { shared.refreshes.check(); return shared; }
    throw new Error('model catalog read before it was loaded');
  }
  status():CatalogStatus {const view=this.view();return {...view.state,source:'https://models.dev/api.json',entries:view.entries.length};}
  snapshot(): CatalogEntry[] { return this.view().entries; }
  /** A model's catalog choice and manual settings (`model_catalog_overrides`), as the view holds them. */
  override(modelId: string): Row | undefined { return this.view().overrides.get(modelId); }
  /** A model's manual price (`model_pricing`). */
  manualPrice(modelId: string): Row | undefined { return this.view().prices.get(modelId); }
  /** The address and name of a model the catalog matches; undefined for a model that is gone. */
  identity(modelId: string): {api_url:string;model_name:string} | undefined { const row=this.view().rows.get(modelId);return row?{api_url:String(row.api_url),model_name:String(row.model_name)}:undefined; }
  /** A model's row in its old SQLite shape (0/1 restricted, ISO times), its key still sealed; undefined when it is gone. */
  model(modelId: string): Row | undefined { return this.view().rows.get(modelId); }
  /** Every model, in id order. */
  models(): Row[] { return [...this.view().rows.values()]; }
  /** The projects a restricted shared model is granted to (`model_projects`). */
  grantedProjects(modelId: string): string[] { return [...this.view().grants.get(modelId) ?? []]; }
  /** Whether `model` serves `project`: its own, or a shared one not restricted or granted to it (servesProject in SQL). */
  serves(model: Row, project: string): boolean {
    const view = this.view();
    if (model.repository_id !== null && model.repository_id !== undefined) return model.repository_id === project;
    return !Number(model.restricted) || !!view.grants.get(String(model.id))?.has(project);
  }
  /** A model `project` may use, or undefined. */
  visible(project: string, modelId: string): Row | undefined { const row=this.model(modelId);return row&&this.serves(row,project)?row:undefined; }
  refresh():Promise<any> {
    if(this.pending)return this.pending;
    const controller=new AbortController();this.controller=controller;
    this.pending=(async()=>{
      const sql=this.store.pg.sql;
      await sql`UPDATE model_catalog_snapshot SET last_attempt_at=${new Date()} WHERE id=1`;await changedModels(this.store,'model_catalog_snapshot');
      try {
        const response=await this.fetcher('https://models.dev/api.json',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]),redirect:'error'});
        if(!response.ok)throw new Error('catalog_http_'+response.status);
        if(!response.body)throw new Error('catalog_response_empty');
        const chunks:Uint8Array[]=[];let bytes=0;
        for await(const part of response.body as any){bytes+=part.length;if(bytes>16*1024*1024){controller.abort();throw new Error('catalog_too_large');}chunks.push(part);}
        const parsed=parseCatalog(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        if(controller.signal.aborted)throw new Error('catalog_refresh_cancelled');
        await sql`UPDATE model_catalog_snapshot SET revision=revision+1,fetched_at=${new Date()},last_error=NULL,rejected=${parsed.rejected},
          skipped=${parsed.skipped},data=${JSON.stringify(parsed.entries)} WHERE id=1`;
      } catch(error) {
        const message=String((error as Error).message),code=/^catalog_(?:invalid|empty|too_large|response_empty|refresh_cancelled|http_\d+)$/.test(message)?message:'catalog_refresh_failed';
        await sql`UPDATE model_catalog_snapshot SET last_error=${code} WHERE id=1`;
      }
      await changedModels(this.store,'model_catalog_snapshot');
      // What it returns includes its own write.
      await this.view().reload();
      return this.status();
    })().finally(()=>{this.pending=undefined;this.controller=undefined;});
    return this.pending;
  }
  start() {if(this.timer)return;void this.refresh().catch(logReloadFailure);this.timer=setInterval(()=>void this.refresh().catch(logReloadFailure),6*60*60*1000);this.timer.unref();}
  async close(){clearInterval(this.timer);this.timer=undefined;this.controller?.abort();await this.pending;}
  match(model:{id?:string;api_url:string;model_name:string}) {
    const saved=model.id?this.override(model.id):undefined;
    const base={fetched_at:this.status().fetched_at,mode:saved?.mode??'auto',selected_ref:saved?.catalog_ref??null};
    if(saved?.mode==='disabled')return {...base,state:'disabled' as const,entry:null};
    const entries=this.snapshot();if(!entries.length)return {...base,state:'unavailable' as const,entry:null};
    if(saved?.mode==='manual'){const entry=entries.find(e=>e.ref===saved.catalog_ref)??null;return {...base,state:entry?'matched' as const:'missing' as const,entry};}
    const sameName=entries.filter(e=>normalizeModelName(e.model)===normalizeModelName(model.model_name));
    let host='';try{host=new URL(model.api_url).hostname.toLowerCase();}catch{}
    const providers=new Set(entries.filter(e=>{
      if(e.api&&new URL(e.api).hostname.toLowerCase()===host)return true;
      if(!e.doc)return false;
      const domain=new URL(e.doc).hostname.replace(/^(?:docs?|api-docs|platform|console)\./,'').toLowerCase();
      return host===domain||host.endsWith('.'+domain);
    }).map(e=>e.provider));
    let candidates:CatalogEntry[];
    if(providers.size)candidates=sameName.filter(e=>providers.has(e.provider));
    else {
      const prefix=model.model_name.includes('/')?model.model_name.split('/')[0]!.toLowerCase():null;
      const official=new Set(sameName.flatMap(e=>e.canonical?[e.canonical.split('/')[0]!]:e.model.includes('/')?[e.model.split('/')[0]!]:[]));
      candidates=sameName.filter(e=>prefix?e.provider.toLowerCase()===prefix:official.has(e.provider));
      // A unique provider record needs no guess. Ambiguous identities remain visible for manual selection.
      if(!candidates.length&&sameName.length===1)candidates=sameName;
    }
    const entry=candidates.length===1?candidates[0]!:null;
    return {...base,state:entry?'matched' as const:candidates.length?'ambiguous' as const:'unmatched' as const,entry,...(candidates.length>1?{candidates:candidates.slice(0,20).map(e=>e.ref)}:{})};
  }
}
export function entryCapabilities(entry: CatalogEntry): Capabilities {
  return {
    context_window: entry.capabilities.context_window,
    max_output_tokens: entry.capabilities.max_output_tokens,
    reasoning: entry.capabilities.reasoning,
    image_input: typeof entry.capabilities.image_input === 'boolean'
      ? entry.capabilities.image_input
      : Array.isArray(entry.modalities?.input)
        ? entry.modalities.input.includes('image')
        : defaults.image_input,
  };
}
export function modelCapabilities(store:Store,model:{id:string;api_url:string;model_name:string}):Capabilities & {source:string;catalog:ReturnType<ModelCatalog['match']>} {
  const catalog=modelCatalog(store),match=catalog.match(model),saved=catalog.override(model.id);
  const manual=saved?JSON.parse(saved.capabilities):{};
  const fromCatalog=match.entry?entryCapabilities(match.entry):undefined;
  const inferredReasoning=!fromCatalog&&match.mode!=='disabled'&&inferReasoningModelName(model.model_name);
  const contextWindow=manual.context_window??fromCatalog?.context_window??defaults.context_window;
  const maxOutputTokens=manual.max_output_tokens??fromCatalog?.max_output_tokens??defaultMaxOutputTokensForContext(contextWindow);
  const reasoning=manual.reasoning??fromCatalog?.reasoning??(inferredReasoning?true:defaults.reasoning);
  const imageInput=manual.image_input??fromCatalog?.image_input??defaults.image_input;
  return { context_window:contextWindow,max_output_tokens:maxOutputTokens,reasoning,image_input:imageInput,source:Object.keys(manual).length?'manual':match.entry?'catalog':'default',catalog:match };
}
export function catalogPricing(store:Store,model:{id?:string;api_url:string;model_name:string}) {
  const entry=modelCatalog(store).match(model).entry;if(!entry?.cost)return null;
  return {currency:'USD' as const,input_per_million:entry.cost.input,output_per_million:entry.cost.output,cache_per_million:entry.cost.cache_read??entry.cost.input};
}
/**
 * The interface a model uses and why: manual → URL suffix → catalog → default. `draft` replaces the saved manual
 * interface (null = "auto"), so a form can show and probe what the model would use once saved with that choice.
 */
export function modelProtocol(store: Store, model: { id?: string; api_url: string; model_name: string }, draft?: { interface_type: ModelInterfaceType | null }): {
  interface_type: ModelInterfaceType; auth_header: ModelAuthHeader; source: 'manual' | 'url' | 'catalog' | 'default';
  override: { interface_type: ModelInterfaceType | null; auth_header: ModelAuthHeader | null };
} {
  const saved = model.id ? modelCatalog(store).override(model.id) : undefined;
  const manualInterface = draft ? draft.interface_type : modelInterfaceTypes.includes(saved?.interface_type) ? saved!.interface_type as ModelInterfaceType : null;
  const manualAuth = modelAuthHeaders.includes(saved?.auth_header) ? saved!.auth_header as ModelAuthHeader : null;
  const trimmed = String(model.api_url ?? '').replace(/\/$/, '');
  const urlInterface: ModelInterfaceType | null = /\/messages$/.test(trimmed) ? 'anthropic-messages'
    : /\/responses$/.test(trimmed) ? 'openai-responses'
    : /\/chat\/completions$/.test(trimmed) ? 'openai-chat-completions' : null;
  const matched = inferCatalogEntryProtocol(modelCatalog(store).match(model).entry);
  let host = ''; try { host = new URL(model.api_url).hostname.toLowerCase(); } catch {}
  const codexDefault: ModelInterfaceType | null = !matched
    && (host === 'api.openai.com' || host.endsWith('.openai.com'))
    && /(?:^|[-/])codex(?:[-.]|$)/i.test(model.model_name)
    ? 'openai-responses'
    : null;
  const interface_type: ModelInterfaceType = manualInterface ?? urlInterface ?? matched?.interface_type ?? codexDefault ?? 'openai-chat-completions';
  const source = manualInterface || manualAuth ? 'manual' : urlInterface ? 'url' : matched ? 'catalog' : 'default';
  // A manual interface decides the automatic header too: the catalog's header belongs to the catalog's interface, so a
  // Messages provider over a model the catalog lists for Chat Completions sends x-api-key, not the catalog's Bearer.
  const defaultAuth: ModelAuthHeader = manualInterface ? (manualInterface === 'anthropic-messages' ? 'x-api-key' : 'bearer')
    : matched?.auth_header ?? (interface_type === 'anthropic-messages' || host === 'api.anthropic.com' || host.endsWith('.anthropic.com') ? 'x-api-key' : 'bearer');
  return { interface_type, auth_header: manualAuth ?? defaultAuth, source, override: { interface_type: manualInterface, auth_header: manualAuth } };
}

/** Catalog choice and manual capabilities are model metadata; they do not rotate the endpoint/model identity version. */
export async function saveModelMetadata(store:Store,modelId:string,input:Json):Promise<void> {
  // Read and written in PostgreSQL, in the caller's transaction when there is one (a model created in it has no copy yet).
  const sql=store.pg.sql,catalog=modelCatalog(store);
  const [previous]=oldRows(await sql`SELECT * FROM model_catalog_overrides WHERE model_id=${modelId}`) as Row[];
  let mode=previous?.mode??'auto',ref=previous?.catalog_ref??null,capabilities=previous?JSON.parse(previous.capabilities):{};
  let interfaceType: string | null = previous?.interface_type ?? null, authHeader: string | null = previous?.auth_header ?? null;
  if(input.catalog!==undefined){const value=input.catalog;if(!object(value))return fail(400,'invalid_model_catalog');fields(value,['mode','ref']);
    if(!['auto','manual','disabled'].includes(String(value.mode)))fail(400,'invalid_model_catalog');
    mode=String(value.mode);ref=mode==='manual'?value.ref:null;
    if(mode==='manual'&&(typeof ref!=='string'||!catalog.snapshot().some(e=>e.ref===ref)))fail(400,'model_catalog_entry_not_found');}
  if(input.capabilities!==undefined){const value=input.capabilities;if(!object(value))return fail(400,'invalid_model_capabilities');fields(value,['context_window','max_output_tokens','reasoning','image_input']);
    if(value.context_window!==undefined&&!positive(value.context_window,32000000)||value.max_output_tokens!==undefined&&!positive(value.max_output_tokens,16000000)||value.reasoning!==undefined&&typeof value.reasoning!=='boolean'||value.image_input!==undefined&&typeof value.image_input!=='boolean')fail(400,'invalid_model_capabilities');
    capabilities={...value};}
  if(input.interface_type!==undefined){
    if(input.interface_type===null||input.interface_type==='auto')interfaceType=null;
    else if(typeof input.interface_type==='string'&&modelInterfaceTypes.includes(input.interface_type as ModelInterfaceType))interfaceType=input.interface_type;
    else fail(400,'invalid_model_interface');
  }
  if(input.auth_header!==undefined){
    if(input.auth_header===null||input.auth_header==='auto')authHeader=null;
    else if(typeof input.auth_header==='string'&&modelAuthHeaders.includes(input.auth_header as ModelAuthHeader))authHeader=input.auth_header;
    else fail(400,'invalid_model_auth_header');
  }
  const [identity]=await sql`SELECT api_url,model_name FROM models WHERE id=${modelId}`;
  const entry=mode==='manual'?catalog.snapshot().find(e=>e.ref===ref):mode==='disabled'?undefined:catalog.match(identity as any).entry;
  const effectiveContextWindow=capabilities.context_window??entry?.capabilities.context_window??defaults.context_window;
  const effectiveMaxOutput=capabilities.max_output_tokens??entry?.capabilities.max_output_tokens??defaultMaxOutputTokensForContext(effectiveContextWindow);
  if(effectiveMaxOutput>effectiveContextWindow)fail(400,'invalid_model_capabilities','max_output_tokens');
  await sql`INSERT INTO model_catalog_overrides(model_id,mode,catalog_ref,capabilities,interface_type,auth_header)
    VALUES(${modelId},${mode},${ref as string|null},${JSON.stringify(capabilities)},${interfaceType},${authHeader})
    ON CONFLICT(model_id) DO UPDATE SET mode=excluded.mode,catalog_ref=excluded.catalog_ref,capabilities=excluded.capabilities,interface_type=excluded.interface_type,auth_header=excluded.auth_header`;
  await changedModels(store,'model_catalog_overrides');
}
