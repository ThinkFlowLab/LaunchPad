-- Draft proposals and their transition history for the experimental skill-candidate API.
CREATE TABLE skill_candidates (
    id text PRIMARY KEY,
    repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    skill_id text NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
    slug text NOT NULL,
    base_version_id text NOT NULL,
    base_version integer NOT NULL CHECK (base_version >= 1),
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    files text NOT NULL,
    file_count integer NOT NULL,
    total_bytes integer NOT NULL,
    content_hash text NOT NULL,
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','evaluating','promoted','rejected')),
    rejection_reason text,
    created_at timestamptz NOT NULL,
    created_by text NOT NULL,
    updated_at timestamptz NOT NULL,
    updated_by text
);
CREATE INDEX skill_candidates_project_skill ON skill_candidates (repository_id, skill_id, created_at DESC, id DESC);
CREATE INDEX skill_candidates_skill ON skill_candidates (skill_id);

CREATE TABLE skill_candidate_events (
    id text PRIMARY KEY,
    candidate_id text NOT NULL REFERENCES skill_candidates(id) ON DELETE CASCADE,
    event text NOT NULL,
    from_status text,
    to_status text NOT NULL,
    detail text NOT NULL DEFAULT '{}',
    actor text NOT NULL,
    created_at timestamptz NOT NULL
);
CREATE INDEX skill_candidate_events_candidate ON skill_candidate_events (candidate_id, created_at, id);
