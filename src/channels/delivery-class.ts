export type DeliveryClass = 'async_personal' | 'interactive' | 'timer' | 'group' | 'security' | 'legacy_unknown';

/**
 * Maps a trusted channel producer (`protection.kind` and server-set protection flags) to a delivery class.
 * This is intentionally based only on server-set metadata, never on message text. Unknown shapes are interactive
 * (never delayed) so a missing mapping can never accidentally defer a real-time or security message.
 */
export function classifyChannelDelivery(protection: Record<string, unknown> | undefined | null, event: { chat_type?: string } | undefined): DeliveryClass {
  const kind = protection && typeof protection.kind === 'string' ? protection.kind : undefined;
  if (kind === 'personal_task') return 'async_personal';
  if (kind === 'personal_conversation') {
    // Progress stages and live replies are interactive; task-origin results to a private chat are asynchronous.
    if (protection?.stage !== undefined) return 'interactive';
    if (protection?.task_id && protection?.chat_id && event?.chat_type === 'p2p') return 'async_personal';
    return 'interactive';
  }
  if (kind === 'group_failure_alert' || kind === 'platform_alert') return 'security';
  if (kind === 'onboarding_request' || kind === 'card_update') return 'interactive';
  if (kind === 'channel_schedule') return protection?.binding_id ? 'group' : 'timer';
  if (kind === 'service_task' || kind === 'service_binding' || kind === 'service_binding_notice' || kind === 'employee') return 'group';
  if (kind) return event?.chat_type === 'group' ? 'group' : 'interactive';
  // Real-time replies and progress messages carry no kind: personal_chat/stage protection is interactive.
  if (protection?.stage !== undefined) return 'interactive';
  return event?.chat_type === 'group' ? 'group' : 'interactive';
}
