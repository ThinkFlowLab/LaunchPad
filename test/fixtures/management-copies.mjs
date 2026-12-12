// Legacy row shapes of the management and onboarding tables only PostgreSQL keeps (W4c), for the SQLite-shaped test
// helpers (seed, copyGet, copyAll). Times read back as the ISO text SQLite held.
const iso = column => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${column}`;
const copy = (table, columns, projection, order) => ({
  columns,
  read: pg => pg.unsafe(`SELECT ${projection} FROM ${table} ORDER BY ${order}`),
});

export const managementCopies = {
  management_policies: copy('management_policies', `tenant_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 1,
    approval_operations TEXT NOT NULL DEFAULT '[]',role_fields TEXT NOT NULL DEFAULT '["enabled","controller","roles","skills"]'`,
  'tenant_id,revision,approval_operations,role_fields', 'tenant_id'),
  management_events: copy('management_events', `sequence INTEGER PRIMARY KEY,message_id TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL`,
    `sequence,message_id,type,data,${iso('created_at')}`, 'sequence'),
  onboarding_sessions: copy('onboarding_sessions', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,conversation_id TEXT NOT NULL,state TEXT NOT NULL,
    questions TEXT,created_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,closed_by TEXT,closed_at TEXT`,
  `id,repository_id,conversation_id,state,questions,created_by,${iso('created_at')},${iso('updated_at')},closed_by,${iso('closed_at')}`, 'id'),
  onboarding_plans: copy('onboarding_plans', `id TEXT PRIMARY KEY,session_id TEXT NOT NULL,repository_id TEXT NOT NULL,version INTEGER NOT NULL,plan TEXT NOT NULL,
    message_id TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(repository_id,version)`,
  `id,session_id,repository_id,version,plan,message_id,created_by,${iso('created_at')}`, 'id'),
  onboarding_applications: copy('onboarding_applications', `id TEXT PRIMARY KEY,plan_id TEXT NOT NULL UNIQUE,repository_id TEXT NOT NULL,version INTEGER NOT NULL,
    confirmed_by TEXT NOT NULL,confirmed_at TEXT NOT NULL,changes TEXT NOT NULL,options TEXT NOT NULL`,
  `id,plan_id,repository_id,version,confirmed_by,${iso('confirmed_at')},changes,options`, 'confirmed_at,id'),
  onboarding_receipts: copy('onboarding_receipts', `application_id TEXT NOT NULL,item TEXT NOT NULL,position INTEGER NOT NULL,state TEXT NOT NULL,error TEXT,detail TEXT,
    executed_by TEXT,attempts INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL,PRIMARY KEY(application_id,item)`,
  `application_id,item,position,state,error,detail,executed_by,attempts,${iso('updated_at')}`, 'application_id,position'),
  onboarding_requests: copy('onboarding_requests', `id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,application_id TEXT,requested_by TEXT NOT NULL,requested_at TEXT NOT NULL,
    state TEXT NOT NULL,decided_by TEXT,decided_at TEXT,reason TEXT,decision TEXT,summary TEXT,updated_at TEXT NOT NULL`,
  `id,repository_id,application_id,requested_by,${iso('requested_at')},state,decided_by,${iso('decided_at')},reason,decision,summary,${iso('updated_at')}`, 'seq'),
  app_manifest_states: copy('app_manifest_states', `state TEXT PRIMARY KEY,user_id TEXT NOT NULL,account_id TEXT NOT NULL,endpoint_id TEXT NOT NULL,expires_at INTEGER NOT NULL,
    status TEXT NOT NULL,scope_owner_id TEXT,mode TEXT NOT NULL DEFAULT 'onboarding',return_path TEXT`,
  'state,user_id,account_id,endpoint_id,expires_at,status,scope_owner_id,mode,return_path', 'state'),
};
