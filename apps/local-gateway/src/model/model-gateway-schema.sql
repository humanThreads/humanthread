-- 本地网关模型网关：PostgreSQL schema（JuCode 融合方案 Phase 1）
-- 所有新标识符使用 32 位小写 MD5，不使用可变长标识符或自增序列主键。
-- 本文件只建表，不在网关启动时自动执行；由受控迁移命令应用。

CREATE TABLE IF NOT EXISTS model_account_pool (
    id CHAR(32) PRIMARY KEY,
    name VARCHAR(191) NOT NULL,
    pool_mode VARCHAR(16) NOT NULL DEFAULT 'balanced',
    quota_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS model_upstream_account (
    id CHAR(32) PRIMARY KEY,
    pool_id CHAR(32) REFERENCES model_account_pool(id) ON DELETE SET NULL,
    name VARCHAR(191) NOT NULL,
    provider VARCHAR(64) NOT NULL,
    base_url TEXT NOT NULL,
    encrypted_api_key TEXT NOT NULL,
    credential_version INTEGER NOT NULL DEFAULT 1,
    protocols JSONB NOT NULL DEFAULT '[]'::jsonb,
    models JSONB NOT NULL DEFAULT '[]'::jsonb,
    priority INTEGER NOT NULL DEFAULT 0,
    weight INTEGER NOT NULL DEFAULT 1,
    max_concurrency INTEGER NOT NULL DEFAULT 4,
    in_flight INTEGER NOT NULL DEFAULT 0,
    pool_mode VARCHAR(16),
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    cooldown_until TIMESTAMPTZ,
    disabled_reason VARCHAR(191),
    last_used_at TIMESTAMPTZ,
    last_probe_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS model_upstream_account_schedulable_idx
    ON model_upstream_account (status, priority DESC, cooldown_until);

CREATE TABLE IF NOT EXISTS model_group (
    id CHAR(32) PRIMARY KEY,
    name VARCHAR(191) NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    billing_source VARCHAR(16) NOT NULL DEFAULT 'balance_only',
    rate_multiplier NUMERIC(10, 4) NOT NULL DEFAULT 1.0,
    exclusive BOOLEAN NOT NULL DEFAULT FALSE,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS model_group_account (
    id CHAR(32) PRIMARY KEY,
    group_id CHAR(32) NOT NULL REFERENCES model_group(id) ON DELETE CASCADE,
    account_id CHAR(32) NOT NULL REFERENCES model_upstream_account(id) ON DELETE CASCADE,
    priority_override INTEGER,
    weight_override INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (group_id, account_id)
);

CREATE INDEX IF NOT EXISTS model_group_account_group_idx ON model_group_account (group_id);

CREATE TABLE IF NOT EXISTS model_api_key (
    id CHAR(32) PRIMARY KEY,
    key_hash CHAR(64) NOT NULL UNIQUE,
    name VARCHAR(191) NOT NULL,
    task_id VARCHAR(191),
    project_id VARCHAR(191),
    allowed_group_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    auto_route BOOLEAN NOT NULL DEFAULT FALSE,
    auto_route_mode VARCHAR(16) NOT NULL DEFAULT 'price',
    auto_route_max_rate NUMERIC(10, 4) NOT NULL DEFAULT 0,
    ip_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS model_api_key_task_idx ON model_api_key (task_id, enabled);

CREATE TABLE IF NOT EXISTS model_billing_hold (
    id CHAR(32) PRIMARY KEY,
    idempotency_key VARCHAR(191) NOT NULL,
    api_key_id CHAR(32) REFERENCES model_api_key(id) ON DELETE SET NULL,
    task_id VARCHAR(191),
    project_id VARCHAR(191),
    account_id CHAR(32) REFERENCES model_upstream_account(id) ON DELETE SET NULL,
    group_id CHAR(32) REFERENCES model_group(id) ON DELETE SET NULL,
    model VARCHAR(191) NOT NULL,
    reserved_micro_usd BIGINT NOT NULL,
    settled_micro_usd BIGINT,
    status VARCHAR(16) NOT NULL DEFAULT 'reserved',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    settled_at TIMESTAMPTZ,
    UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS model_billing_hold_task_status_idx ON model_billing_hold (task_id, status, created_at);

CREATE TABLE IF NOT EXISTS model_usage_event (
    id CHAR(32) PRIMARY KEY,
    request_id VARCHAR(191) NOT NULL,
    api_key_id CHAR(32) REFERENCES model_api_key(id) ON DELETE SET NULL,
    task_id VARCHAR(191),
    project_id VARCHAR(191),
    group_id CHAR(32) REFERENCES model_group(id) ON DELETE SET NULL,
    account_id CHAR(32) REFERENCES model_upstream_account(id) ON DELETE SET NULL,
    model VARCHAR(191) NOT NULL,
    protocol VARCHAR(32) NOT NULL,
    input_tokens BIGINT NOT NULL DEFAULT 0,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    cost_micro_usd BIGINT NOT NULL DEFAULT 0,
    latency_ms INTEGER,
    ttft_ms INTEGER,
    status VARCHAR(24) NOT NULL,
    error_code VARCHAR(64),
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (request_id)
);

CREATE INDEX IF NOT EXISTS model_usage_event_occurred_idx ON model_usage_event (occurred_at DESC);
CREATE INDEX IF NOT EXISTS model_usage_event_group_occurred_idx ON model_usage_event (group_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS model_usage_event_account_occurred_idx ON model_usage_event (account_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS model_account_health_event (
    id CHAR(32) PRIMARY KEY,
    account_id CHAR(32) NOT NULL REFERENCES model_upstream_account(id) ON DELETE CASCADE,
    failure_class VARCHAR(64) NOT NULL,
    action VARCHAR(16) NOT NULL,
    reason VARCHAR(191) NOT NULL,
    until TIMESTAMPTZ,
    status_code INTEGER,
    model VARCHAR(191),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS model_account_health_account_created_idx
    ON model_account_health_event (account_id, created_at DESC);
