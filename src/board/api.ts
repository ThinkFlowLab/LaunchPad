import type { Store } from '../storage/database.js';
import { type Actor } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import { boardIssueDetail, listBoardIssues } from './issues.js';
import { boardPrDetail, listBoardPrs } from './prs.js';
import { attachMainlineToIssueRows, attachMainlineToPrRows, deliveryProgressDetail, listDeliveryProgress } from './delivery-progress.js';

export const boardRetiredMessage =
  '控制台旧任务看板与自定义字段已下线：单项目请使用项目总览（协作看板、交付进展、项目体检），全局异常请使用待处理中心。';

/**
 * Serves the unified Delivery Progress (`/api/board/delivery-progress*`) endpoints, backward-compatible
 * Issue Progress (`/api/board/issues*`) and PR Progress (`/api/board/prs*`) endpoints (enriched with additive
 * `mainline` projections), and returns 410 `board_retired` for the retired legacy console Kanban endpoints (#1222, #608).
 */
export async function boardApi(store: Store, user: Actor, method: string, url: URL, _body: Json): Promise<Json | undefined> {
  const path = url.pathname;
  if (path !== '/api/board' && !path.startsWith('/api/board/')) return undefined;

  if (method === 'GET' && path === '/api/board/delivery-progress') {
    return listDeliveryProgress(store, user, url);
  }
  const deliveryRepoDetail = /^\/api\/board\/delivery-progress\/([^/]+)\/(issue|pr)\/([1-9]\d*)$/.exec(path);
  if (method === 'GET' && deliveryRepoDetail) {
    return deliveryProgressDetail(store, user, decodeURIComponent(deliveryRepoDetail[1]!), deliveryRepoDetail[2] as 'issue' | 'pr', Number(deliveryRepoDetail[3]!));
  }
  const deliveryQueryDetail = /^\/api\/board\/delivery-progress\/(issue|pr)\/([1-9]\d*)$/.exec(path);
  if (method === 'GET' && deliveryQueryDetail) {
    const repoId = url.searchParams.get('repository_id')?.trim() || '';
    if (!repoId) fail(400, 'missing_repository_id');
    return deliveryProgressDetail(store, user, repoId, deliveryQueryDetail[1] as 'issue' | 'pr', Number(deliveryQueryDetail[2]!));
  }

  if (method === 'GET' && path === '/api/board/issues') {
    const res = await listBoardIssues(store, user, url) as Record<string, any>;
    if (Array.isArray(res.issues)) await attachMainlineToIssueRows(store, res.issues);
    return res as Json;
  }
  const issueDetail = /^\/api\/board\/issues\/([^/]+)\/([1-9]\d*)$/.exec(path);
  if (method === 'GET' && issueDetail) {
    const res = await boardIssueDetail(store, user, decodeURIComponent(issueDetail[1]!), Number(issueDetail[2]!)) as Record<string, any>;
    if (res.issue) await attachMainlineToIssueRows(store, [res.issue]);
    return res as Json;
  }

  if (method === 'GET' && path === '/api/board/prs') {
    const res = await listBoardPrs(store, user, url) as Record<string, any>;
    if (Array.isArray(res.prs)) await attachMainlineToPrRows(store, res.prs);
    return res as Json;
  }
  const prDetail = /^\/api\/board\/prs\/([^/]+)\/([1-9]\d*)$/.exec(path);
  if (method === 'GET' && prDetail) {
    const res = await boardPrDetail(store, user, decodeURIComponent(prDetail[1]!), Number(prDetail[2]!)) as Record<string, any>;
    if (res.pr) await attachMainlineToPrRows(store, [res.pr]);
    return res as Json;
  }

  if (
    path === '/api/board'
    || path === '/api/board/cards'
    || path.startsWith('/api/board/cards/')
    || path === '/api/board/fields'
    || path.startsWith('/api/board/fields/')
    || path === '/api/board/views'
    || path.startsWith('/api/board/views/')
  ) {
    fail(410, 'board_retired', boardRetiredMessage);
  }
  return undefined;
}
