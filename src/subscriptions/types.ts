export const SUBSCRIPTION_CLIS = ['antigravity_cli'] as const;
export type SubscriptionCli = (typeof SUBSCRIPTION_CLIS)[number];

export const ANTIGRAVITY_EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AntigravityEffortLevel = (typeof ANTIGRAVITY_EFFORT_LEVELS)[number];

export type SubscriptionAccountStatus = 'active' | 'expired' | 'error' | 'disabled';

export interface SubscriptionCliInfo {
  cli: SubscriptionCli;
  name: string;
  installed: boolean;
  selected_version: string | null;
}

export interface UsageBucket {
  id?: string;
  label: string;
  window: '5h' | 'weekly' | 'daily' | 'other';
  remaining_fraction: number | null;
  remaining_percent: number | null;
  remaining_amount: number | null;
  reset_time: string | null;
  disabled?: boolean;
}

export interface UsageGroup {
  display_name: string;
  description: string | null;
  buckets: UsageBucket[];
}

export interface UsageCredits {
  balance: number | null;
  remaining: number | null;
  unit: string | null;
  overage_enabled: boolean | null;
  summary: string | null;
}

export interface UsageSnapshot {
  supported: boolean;
  plan: string | null;
  groups: UsageGroup[];
  credits: UsageCredits | null;
  note: string | null;
  checked_at: string;
}

export interface SubscriptionModelOption {
  id: string;
  display_name: string;
  efforts: string[];
  default_effort: string | null;
  recommended?: boolean;
}

/** Sealed credential payload stored AES-256-GCM encrypted in `cli_subscription_accounts.credentials_enc`. */
export interface SealedSubscriptionCredentials {
  version: 1;
  access_token: string;
  refresh_token: string;
  token_type: string;
  expiry: string | null;
  auth_method: string;
  id_token?: string;
  id_token_email?: string;
  project_id?: string;
  region?: string;
  user_tier?: string;
  unified?: boolean;
  /** Raw relative files under `~/.gemini/` captured verbatim from `agy login` / refresh for lossless CLI restore. */
  files?: Record<string, string>;
}

/** Non-secret metadata passed into project computer containers to construct the placeholder token file. */
export interface AntigravityAccountContainerMetadata {
  auth_method: string;
  email: string | null;
  project_id: string | null;
  region: string | null;
  user_tier: string | null;
}

/** Non-sensitive account view returned to super administrators in System Settings. */
export interface SubscriptionAccountView {
  id: string;
  cli: SubscriptionCli;
  label: string;
  email: string | null;
  auth_method: string | null;
  user_tier: string | null;
  status: SubscriptionAccountStatus;
  status_detail: string | null;
  enabled: boolean;
  token_expires_at: string | null;
  usage: UsageSnapshot | null;
  usage_checked_at: string | null;
  models: SubscriptionModelOption[];
  models_checked_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/** Slim non-sensitive account summary exposed to project administrators for role binding. */
export interface SubscriptionAccountSummary {
  id: string;
  cli: SubscriptionCli;
  label: string;
  email: string | null;
  user_tier: string | null;
  status: SubscriptionAccountStatus;
  usage: UsageSnapshot | null;
  usage_checked_at: string | null;
  models: SubscriptionModelOption[];
  models_checked_at: string | null;
}

export interface SubscriptionLoginStartResult {
  session_id: string;
  cli: SubscriptionCli;
  auth_url: string;
  expires_at: string;
  account_id: string | null;
}

export function isSubscriptionCli(value: unknown): value is SubscriptionCli {
  return typeof value === 'string' && (SUBSCRIPTION_CLIS as readonly string[]).includes(value);
}

export function isAntigravityEffortLevel(value: unknown): value is AntigravityEffortLevel {
  return typeof value === 'string' && (ANTIGRAVITY_EFFORT_LEVELS as readonly string[]).includes(value);
}

export function subscriptionCliName(cli: SubscriptionCli): string {
  switch (cli) {
    case 'antigravity_cli':
      return 'Antigravity CLI';
  }
}
