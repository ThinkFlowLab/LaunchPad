-- Allow Feishu app connectors to target a multi-organization allowlist in addition to platform-wide or single-organization scope.
-- `owner_tenants` stores a canonical sorted, deduplicated JSON array of GitHub organization tenant_ids:
--   '[]' (with owner_tenant='') -> platform-wide shared app
--   '["github.com:10"]' -> single-organization app
--   '["github.com:10","github.com:20"]' -> multi-organization allowlist app
ALTER TABLE channel_connectors ADD COLUMN IF NOT EXISTS owner_tenants text NOT NULL DEFAULT '[]';

UPDATE channel_connectors
SET owner_tenants = json_build_array(owner_tenant)::text
WHERE owner_tenant <> '' AND (owner_tenants = '[]' OR owner_tenants = '');
