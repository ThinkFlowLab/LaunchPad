import type { Store } from '../storage/database.js';
import { type Actor, repository } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import { queryCosts, type CostsQueryInput } from './costs-query.js';

function date(value: string): string {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value+'T00:00:00Z'))||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value)fail(400,'invalid_cost_date');
  return value;
}
export async function costsApi(store: Store, user: Actor, url: URL): Promise<Json | undefined> {
  if(url.pathname!=='/api/costs')return undefined;
  const timezone=url.searchParams.get('timezone')||'UTC';
  let calendar: Intl.DateTimeFormat;
  try { calendar=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}); }
  catch { fail(400,'invalid_statistics_timezone'); }
  const localDate=(value: string | null): string | null => {
    if(!value)return null;
    const time=new Date(value);if(!Number.isFinite(time.getTime()))return null;
    const parts=calendar.formatToParts(time),part=(type: string)=>parts.find(p=>p.type===type)!.value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
  const end=date(url.searchParams.get('to')||localDate(new Date().toISOString())!);
  const start=date(url.searchParams.get('from')||new Date(Date.parse(end+'T00:00:00Z')-29*86400000).toISOString().slice(0,10));
  const days=(Date.parse(end+'T00:00:00Z')-Date.parse(start+'T00:00:00Z'))/86400000+1;
  if(days<1||days>366)fail(400,'cost_range_1_to_366_days');
  const currency=url.searchParams.get('currency')||'USD';if(!['USD','CNY'].includes(currency))fail(400,'invalid_pricing_currency');
  // Keep the indexed timestamp bounds; the local date predicate removes the padding on either side.
  const since=new Date(Date.parse(start+'T00:00:00Z')-86400000).toISOString();
  const until=new Date(Date.parse(end+'T00:00:00Z')+2*86400000).toISOString();
  const repo=url.searchParams.get('repository_id');if(repo)repository(store,user,repo);
  // As scope(): a super administrator outside a tenant sees every project, anyone else the projects they were given.
  const repositories=user.role==='super_admin'&&!user.context?.tenant_id?null:[...user.repositories];
  const input: CostsQueryInput = {
    start, end, since, until, currency, timezone, repo, repositories,
    nowMs: Date.now(),
    collectionStartedAt: typeof store.settings.get('task_metrics_v1') === 'string' ? store.settings.get('task_metrics_v1') as string : null,
  };
  return queryCosts(store.pg, input);
}
