-- Paired evaluation runs belong to the draft, independent of the normal eval ledger.
CREATE TABLE skill_candidate_evals(
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES skill_candidates(id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL,
  set_id TEXT NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  model_name TEXT NOT NULL,
  split TEXT CHECK(split IS NULL OR split IN ('train','validation','test')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','completed','failed','cancelled')),
  baseline_version INTEGER NOT NULL CHECK(baseline_version >= 1),
  tasks_total INTEGER NOT NULL DEFAULT 0,
  tasks_skipped INTEGER NOT NULL DEFAULT 0,
  baseline_scored INTEGER NOT NULL DEFAULT 0,
  baseline_failed INTEGER NOT NULL DEFAULT 0,
  baseline_passed INTEGER NOT NULL DEFAULT 0,
  baseline_score_sum DOUBLE PRECISION,
  candidate_scored INTEGER NOT NULL DEFAULT 0,
  candidate_failed INTEGER NOT NULL DEFAULT 0,
  candidate_passed INTEGER NOT NULL DEFAULT 0,
  candidate_score_sum DOUBLE PRECISION,
  coverage DOUBLE PRECISION,
  baseline_complete DOUBLE PRECISION,
  candidate_complete DOUBLE PRECISION,
  baseline_valid DOUBLE PRECISION,
  candidate_valid DOUBLE PRECISION,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  created_by TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);
CREATE INDEX skill_candidate_evals_candidate ON skill_candidate_evals(candidate_id, created_at);
CREATE INDEX skill_candidate_evals_repository ON skill_candidate_evals(repository_id, created_at);
CREATE TABLE skill_candidate_eval_results(
  id TEXT PRIMARY KEY,
  eval_id TEXT NOT NULL REFERENCES skill_candidate_evals(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  split TEXT NOT NULL CHECK(split IN ('train','validation','test')),
  arm TEXT NOT NULL CHECK(arm IN ('baseline','candidate')),
  status TEXT NOT NULL CHECK(status IN ('scored','skipped','failed')),
  passed INTEGER,
  score DOUBLE PRECISION,
  layers TEXT,
  observed TEXT,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ
);
CREATE INDEX skill_candidate_eval_results_eval ON skill_candidate_eval_results(eval_id, started_at);
CREATE INDEX skill_candidate_eval_results_task ON skill_candidate_eval_results(task_id);
CREATE TABLE skill_candidate_eval_usage(
  id TEXT PRIMARY KEY,
  eval_id TEXT NOT NULL REFERENCES skill_candidate_evals(id) ON DELETE CASCADE,
  task_id TEXT,
  arm TEXT NOT NULL CHECK(arm IN ('baseline','candidate')),
  model_id TEXT NOT NULL,
  model_name TEXT NOT NULL,
  request_id TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL,
  duration_ms INTEGER,
  http_status INTEGER,
  state TEXT NOT NULL CHECK(state IN ('received','failed','timeout','cancelled')),
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_input_tokens INTEGER,
  currency TEXT,
  input_per_million DOUBLE PRECISION,
  output_per_million DOUBLE PRECISION,
  cache_per_million DOUBLE PRECISION,
  cost DOUBLE PRECISION,
  error TEXT
);
CREATE INDEX skill_candidate_eval_usage_eval ON skill_candidate_eval_usage(eval_id, requested_at);
