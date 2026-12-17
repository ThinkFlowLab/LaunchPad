import type { PendingItem } from './text.js';

// Missing-item dedupe compares whole normalized phrases (case/full-width/punctuation/whitespace ignored), never substrings:
// "id"/"width", "URL"/"URL 有效期" or "配置"/"配置文件示例" are distinct items, while a single character stays valid.
const missingTokenKey = (value: unknown) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[`*_#]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');

interface MissingItem {
  text?: string;
  items: PendingItem[];
}

export function groupIssueFindings(pending: readonly PendingItem[], missingTexts: readonly string[], needsInfo: boolean): {
  missingItems: MissingItem[];
  confirmedFindings: PendingItem[];
} {
  const missingItems: (MissingItem & { keys: Set<string> })[] = [];
  const confirmedFindings: PendingItem[] = [];
  for (const value of missingTexts) {
    const text = String(value).trim();
    const key = missingTokenKey(text);
    if (key && !missingItems.some(entry => entry.keys.has(key))) {
      missingItems.push({ text, items: [], keys: new Set([key]) });
    }
  }
  for (const item of pending) {
    if (item.requires_human_decision !== true || (!needsInfo && !missingTexts.length)) {
      confirmedFindings.push(item);
      continue;
    }
    // Several distinct requests can share a generic action. Prefer the finding's own words.
    const keys = [item.title, item.body].map(missingTokenKey).filter(Boolean);
    if (!keys.length) {
      const action = missingTokenKey(item.human_action);
      if (action) keys.push(action);
    }
    // Preserve the first matching group, including when title and body match different requests.
    const match = missingItems.find(entry => keys.some(key => entry.keys.has(key)));
    if (match) {
      if (!match.items.includes(item)) match.items.push(item);
      for (const key of keys) match.keys.add(key);
    } else {
      missingItems.push({ items: [item], keys: new Set(keys) });
    }
  }
  return { missingItems, confirmedFindings };
}

export function missingDetails(entry: MissingItem, title: string): string {
  const seen = new Set<string>(), seenRaw = new Set([title.trim()]);
  const titleKey = missingTokenKey(title);
  if (titleKey) seen.add(titleKey);
  const extra = [
    entry.text,
    ...entry.items.flatMap(item => [item.title, item.human_action, item.body]),
  ].filter(value => {
    const text = String(value ?? '').trim();
    if (!text) return false;
    const key = missingTokenKey(text);
    if (key ? seen.has(key) : seenRaw.has(text)) return false;
    if (key) seen.add(key); else seenRaw.add(text);
    return true;
  });
  return extra.join('\n\n');
}
