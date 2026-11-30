export interface GatewayMigration {
  version: number;
  sql: string;
}

export const gatewayMigrations: readonly GatewayMigration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE gateway_identity (
        node_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(node_id) = 32 AND node_id GLOB '[0-9a-f]*'),
        public_key TEXT NOT NULL CHECK (length(public_key) BETWEEN 1 AND 16384),
        encrypted_private_key TEXT NOT NULL CHECK (length(encrypted_private_key) BETWEEN 1 AND 1048576),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE gateway_meta (
        key TEXT NOT NULL PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 191),
        value TEXT NOT NULL CHECK (length(value) <= 1048576),
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE gateway_task_model_keys (
        key_hash TEXT NOT NULL PRIMARY KEY CHECK (length(key_hash) = 64),
        task_id TEXT NOT NULL CHECK (length(task_id) BETWEEN 1 AND 191),
        company_id TEXT NOT NULL CHECK (length(company_id) BETWEEN 1 AND 191),
        gateway_id TEXT NOT NULL CHECK (length(gateway_id) BETWEEN 1 AND 191),
        project_id TEXT NOT NULL CHECK (length(project_id) BETWEEN 1 AND 191),
        route_version INTEGER NOT NULL CHECK (route_version > 0),
        provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
        expires_with_task INTEGER NOT NULL CHECK (expires_with_task = 1),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      ) STRICT;

      CREATE INDEX gateway_task_model_keys_task
        ON gateway_task_model_keys (task_id, revoked_at);

      CREATE TABLE gateway_task_budgets (
        task_id TEXT NOT NULL PRIMARY KEY CHECK (length(task_id) BETWEEN 1 AND 191),
        budget_version INTEGER NOT NULL CHECK (budget_version > 0),
        limit_micro_usd INTEGER NOT NULL CHECK (limit_micro_usd >= 0),
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE gateway_budget_reservations (
        task_id TEXT NOT NULL CHECK (length(task_id) BETWEEN 1 AND 191),
        request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 191),
        reserved_micro_usd INTEGER NOT NULL CHECK (reserved_micro_usd >= 0),
        budget_version INTEGER NOT NULL CHECK (budget_version > 0),
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, request_id),
        FOREIGN KEY (task_id) REFERENCES gateway_task_budgets (task_id)
      ) STRICT;

      CREATE TABLE gateway_budget_usage (
        task_id TEXT NOT NULL CHECK (length(task_id) BETWEEN 1 AND 191),
        request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 191),
        input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
        output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
        cost_micro_usd INTEGER NOT NULL CHECK (cost_micro_usd >= 0),
        measurement TEXT NOT NULL CHECK (measurement IN ('exact', 'estimated')),
        estimated_by TEXT CHECK (estimated_by IS NULL OR length(estimated_by) BETWEEN 1 AND 64),
        budget_version INTEGER NOT NULL CHECK (budget_version > 0),
        settled_at TEXT NOT NULL,
        PRIMARY KEY (task_id, request_id),
        FOREIGN KEY (task_id, request_id)
          REFERENCES gateway_budget_reservations (task_id, request_id)
      ) STRICT;
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE gateway_environment_credentials (
        scope_digest TEXT NOT NULL CHECK (length(scope_digest) = 64),
        version INTEGER NOT NULL CHECK (version > 0),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 191),
        purpose TEXT NOT NULL CHECK (purpose IN ('database', 'git', 'license', 'mcp', 'other')),
        status TEXT NOT NULL CHECK (status IN ('configured', 'superseded', 'revoked')),
        algorithm TEXT NOT NULL CHECK (algorithm = 'aes-256-gcm'),
        key_version INTEGER NOT NULL CHECK (key_version > 0),
        nonce TEXT NOT NULL CHECK (length(nonce) BETWEEN 1 AND 64),
        tag TEXT NOT NULL CHECK (length(tag) BETWEEN 1 AND 64),
        ciphertext TEXT NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 2097152),
        value_fingerprint TEXT NOT NULL CHECK (length(value_fingerprint) = 71),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT,
        PRIMARY KEY (scope_digest, version)
      ) STRICT;

      CREATE UNIQUE INDEX gateway_environment_credentials_active
        ON gateway_environment_credentials (scope_digest)
        WHERE status = 'configured';

      CREATE TABLE gateway_credential_audit (
        id TEXT NOT NULL PRIMARY KEY
          CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
        scope_digest TEXT NOT NULL CHECK (length(scope_digest) = 64),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 191),
        purpose TEXT NOT NULL CHECK (purpose IN ('database', 'git', 'license', 'mcp', 'other')),
        version INTEGER CHECK (version IS NULL OR version > 0),
        action TEXT NOT NULL CHECK (action IN ('created', 'revoked', 'granted', 'denied', 'brokered')),
        occurred_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX gateway_credential_audit_scope_time
        ON gateway_credential_audit (scope_digest, occurred_at);

      CREATE TABLE gateway_task_credential_assignments (
        worker_session_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(worker_session_id) = 32 AND worker_session_id NOT GLOB '*[^0-9a-f]*'),
        attempt_id TEXT NOT NULL
          CHECK (length(attempt_id) = 32 AND attempt_id NOT GLOB '*[^0-9a-f]*'),
        task_id TEXT NOT NULL
          CHECK (length(task_id) = 32 AND task_id NOT GLOB '*[^0-9a-f]*'),
        project_id TEXT NOT NULL
          CHECK (length(project_id) = 32 AND project_id NOT GLOB '*[^0-9a-f]*'),
        slot_id TEXT NOT NULL
          CHECK (length(slot_id) = 32 AND slot_id NOT GLOB '*[^0-9a-f]*'),
        credential_names TEXT NOT NULL CHECK (json_valid(credential_names)),
        plugin_package_id TEXT CHECK (plugin_package_id IS NULL OR length(plugin_package_id) BETWEEN 3 AND 191),
        plugin_version TEXT CHECK (plugin_version IS NULL OR length(plugin_version) BETWEEN 1 AND 128),
        plugin_digest TEXT CHECK (plugin_digest IS NULL OR length(plugin_digest) = 71),
        plugin_node_type TEXT CHECK (plugin_node_type IS NULL OR length(plugin_node_type) BETWEEN 3 AND 191),
        plugin_credential_scopes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(plugin_credential_scopes)),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      ) STRICT;

      CREATE INDEX gateway_task_credential_assignments_task
        ON gateway_task_credential_assignments (task_id, attempt_id, revoked_at);


      CREATE TABLE gateway_credential_assignment_identities (
        worker_session_id TEXT NOT NULL PRIMARY KEY,
        worker_session_ref TEXT NOT NULL CHECK (length(worker_session_ref) BETWEEN 1 AND 191),
        attempt_id TEXT NOT NULL,
        attempt_ref TEXT NOT NULL CHECK (length(attempt_ref) BETWEEN 1 AND 191),
        task_id TEXT NOT NULL,
        task_ref TEXT NOT NULL CHECK (length(task_ref) BETWEEN 1 AND 191),
        project_id TEXT NOT NULL,
        project_ref TEXT NOT NULL CHECK (length(project_ref) BETWEEN 1 AND 191),
        CHECK (length(worker_session_id) = 32 AND worker_session_id NOT GLOB '*[^0-9a-f]*'),
        CHECK (length(attempt_id) = 32 AND attempt_id NOT GLOB '*[^0-9a-f]*'),
        CHECK (length(task_id) = 32 AND task_id NOT GLOB '*[^0-9a-f]*'),
        CHECK (length(project_id) = 32 AND project_id NOT GLOB '*[^0-9a-f]*')
      ) STRICT;

      CREATE TABLE gateway_worker_sessions (
        token_hash TEXT NOT NULL PRIMARY KEY CHECK (length(token_hash) = 64),
        worker_session_id TEXT NOT NULL
          CHECK (length(worker_session_id) = 32 AND worker_session_id NOT GLOB '*[^0-9a-f]*'),
        attempt_id TEXT NOT NULL
          CHECK (length(attempt_id) = 32 AND attempt_id NOT GLOB '*[^0-9a-f]*'),
        task_id TEXT NOT NULL
          CHECK (length(task_id) = 32 AND task_id NOT GLOB '*[^0-9a-f]*'),
        project_id TEXT NOT NULL
          CHECK (length(project_id) = 32 AND project_id NOT GLOB '*[^0-9a-f]*'),
        slot_id TEXT NOT NULL
          CHECK (length(slot_id) = 32 AND slot_id NOT GLOB '*[^0-9a-f]*'),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      ) STRICT;

      CREATE UNIQUE INDEX gateway_worker_sessions_active
        ON gateway_worker_sessions (worker_session_id)
        WHERE revoked_at IS NULL;
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE gateway_worker_sessions
        ADD COLUMN expires_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z';

      UPDATE gateway_worker_sessions
      SET revoked_at = COALESCE(revoked_at, created_at)
      WHERE expires_at = '1970-01-01T00:00:00.000Z';

      UPDATE gateway_environment_credentials
      SET value_fingerprint = 'retired:' || printf('%063d', 0)
      WHERE value_fingerprint NOT LIKE 'hmacv1:%';
    `,
  },
  {
    version: 5,
    sql: `
      CREATE TABLE gateway_worker_slots (
        slot_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(slot_id) = 32 AND slot_id NOT GLOB '*[^0-9a-f]*'),
        ha_group_id TEXT NOT NULL
          CHECK (length(ha_group_id) = 32 AND ha_group_id NOT GLOB '*[^0-9a-f]*'),
        capacity_kind TEXT NOT NULL CHECK (capacity_kind IN ('resident', 'elastic')),
        lifecycle TEXT NOT NULL CHECK (lifecycle IN (
          'dormant', 'provisioning', 'idle', 'assigned', 'preparing', 'running',
          'blocked', 'restarting', 'maintenance', 'quarantined', 'terminating'
        )),
        previous_lifecycle TEXT CHECK (previous_lifecycle IS NULL OR previous_lifecycle IN (
          'dormant', 'provisioning', 'idle', 'assigned', 'preparing', 'running',
          'blocked', 'restarting', 'maintenance', 'quarantined', 'terminating'
        )),
        health TEXT NOT NULL CHECK (health IN ('online', 'degraded', 'offline')),
        block_reason TEXT CHECK (block_reason IS NULL OR block_reason IN (
          'platform_unreachable', 'gateway_unreachable', 'upstream_unavailable',
          'rate_limited', 'budget_exhausted', 'approval_pending', 'storage_maintenance',
          'waiting_resume', 'task_stalled', 'credential_required'
        )),
        capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
        current_task_id TEXT
          CHECK (current_task_id IS NULL OR length(current_task_id) BETWEEN 1 AND 191),
        runtime_id TEXT CHECK (runtime_id IS NULL OR length(runtime_id) BETWEEN 1 AND 191),
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE UNIQUE INDEX gateway_worker_slots_one_task
        ON gateway_worker_slots (current_task_id)
        WHERE current_task_id IS NOT NULL;

      CREATE INDEX gateway_worker_slots_group_capacity
        ON gateway_worker_slots (ha_group_id, capacity_kind, lifecycle);

      CREATE TABLE gateway_worker_capacity (
        ha_group_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(ha_group_id) = 32 AND ha_group_id NOT GLOB '*[^0-9a-f]*'),
        resident_slots INTEGER NOT NULL CHECK (resident_slots BETWEEN 1 AND 1024),
        elastic_limit INTEGER NOT NULL CHECK (elastic_limit BETWEEN 0 AND 1024),
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE gateway_worker_tasks (
        task_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(task_id) BETWEEN 1 AND 191),
        slot_id TEXT NOT NULL UNIQUE
          CHECK (length(slot_id) = 32 AND slot_id NOT GLOB '*[^0-9a-f]*'),
        ha_group_id TEXT NOT NULL
          CHECK (length(ha_group_id) = 32 AND ha_group_id NOT GLOB '*[^0-9a-f]*'),
        project_slug TEXT NOT NULL
          CHECK (length(project_slug) BETWEEN 1 AND 64),
        task_short_id TEXT NOT NULL
          CHECK (length(task_short_id) BETWEEN 3 AND 33),
        task_path TEXT NOT NULL UNIQUE CHECK (length(task_path) BETWEEN 1 AND 1024),
        capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
        checkpoint_ref TEXT CHECK (
          checkpoint_ref IS NULL OR (length(checkpoint_ref) BETWEEN 1 AND 512)
        ),
        checkpoint_json TEXT CHECK (checkpoint_json IS NULL OR json_valid(checkpoint_json)),
        fencing_epoch INTEGER NOT NULL CHECK (fencing_epoch > 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (slot_id) REFERENCES gateway_worker_slots (slot_id)
      ) STRICT;

      CREATE INDEX gateway_worker_tasks_group
        ON gateway_worker_tasks (ha_group_id, task_id);
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE gateway_scheduler_tasks (
        task_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(task_id) = 32 AND task_id NOT GLOB '*[^0-9a-f]*'),
        task_ref TEXT NOT NULL CHECK (length(task_ref) BETWEEN 1 AND 191),
        task_short_ref TEXT NOT NULL CHECK (length(task_short_ref) BETWEEN 3 AND 33),
        project_id TEXT NOT NULL
          CHECK (length(project_id) = 32 AND project_id NOT GLOB '*[^0-9a-f]*'),
        project_ref TEXT NOT NULL CHECK (length(project_ref) BETWEEN 1 AND 191),
        project_slug TEXT NOT NULL CHECK (length(project_slug) BETWEEN 1 AND 64),
        ha_group_id TEXT NOT NULL
          CHECK (length(ha_group_id) = 32 AND ha_group_id NOT GLOB '*[^0-9a-f]*'),
        attempt_id TEXT NOT NULL
          CHECK (length(attempt_id) = 32 AND attempt_id NOT GLOB '*[^0-9a-f]*'),
        attempt_ref TEXT NOT NULL CHECK (length(attempt_ref) BETWEEN 1 AND 191),
        gateway_epoch INTEGER NOT NULL CHECK (gateway_epoch > 0),
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        priority INTEGER NOT NULL,
        budget_version INTEGER NOT NULL CHECK (budget_version > 0),
        model_route_ref TEXT NOT NULL CHECK (length(model_route_ref) BETWEEN 1 AND 191),
        model_policy_json TEXT NOT NULL CHECK (json_valid(model_policy_json)),
        workflow_version_ref TEXT NOT NULL CHECK (length(workflow_version_ref) BETWEEN 1 AND 191),
        plugin_version_refs_json TEXT NOT NULL CHECK (json_valid(plugin_version_refs_json)),
        credential_requirements_json TEXT NOT NULL CHECK (json_valid(credential_requirements_json)),
        capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
        resources_json TEXT NOT NULL CHECK (json_valid(resources_json)),
        idempotency_key TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 191),
        slot_id TEXT NOT NULL
          CHECK (length(slot_id) = 32 AND slot_id NOT GLOB '*[^0-9a-f]*'),
        task_path TEXT NOT NULL UNIQUE CHECK (length(task_path) BETWEEN 1 AND 1024),
        execution_state TEXT NOT NULL CHECK (execution_state IN (
          'queued', 'slot_reserved', 'dispatching', 'preparing', 'running', 'blocked',
          'awaiting_approval', 'resuming', 'cleanup_pending', 'succeeded', 'failed',
          'cancelled', 'released'
        )),
        block_reason TEXT CHECK (block_reason IS NULL OR length(block_reason) BETWEEN 1 AND 64),
        manual_pause INTEGER NOT NULL CHECK (manual_pause IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX gateway_scheduler_tasks_group_state
        ON gateway_scheduler_tasks (ha_group_id, execution_state, priority, created_at);

      CREATE TABLE gateway_scheduler_queue (
        queue_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(queue_id) = 32 AND queue_id NOT GLOB '*[^0-9a-f]*'),
        task_id TEXT NOT NULL
          CHECK (length(task_id) = 32 AND task_id NOT GLOB '*[^0-9a-f]*'),
        task_ref TEXT NOT NULL CHECK (length(task_ref) BETWEEN 1 AND 191),
        project_id TEXT NOT NULL
          CHECK (length(project_id) = 32 AND project_id NOT GLOB '*[^0-9a-f]*'),
        project_ref TEXT NOT NULL CHECK (length(project_ref) BETWEEN 1 AND 191),
        project_slug TEXT NOT NULL CHECK (length(project_slug) BETWEEN 1 AND 64),
        ha_group_id TEXT NOT NULL
          CHECK (length(ha_group_id) = 32 AND ha_group_id NOT GLOB '*[^0-9a-f]*'),
        priority INTEGER NOT NULL,
        enqueued_at TEXT NOT NULL,
        due_at TEXT,
        idempotency_key TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 191),
        model_route_ref TEXT NOT NULL CHECK (length(model_route_ref) BETWEEN 1 AND 191),
        model_policy_json TEXT NOT NULL CHECK (json_valid(model_policy_json)),
        workflow_version_ref TEXT NOT NULL CHECK (length(workflow_version_ref) BETWEEN 1 AND 191),
        plugin_version_refs_json TEXT NOT NULL CHECK (json_valid(plugin_version_refs_json)),
        credential_requirements_json TEXT NOT NULL CHECK (json_valid(credential_requirements_json)),
        task_short_ref TEXT NOT NULL CHECK (length(task_short_ref) BETWEEN 3 AND 33),
        budget_version INTEGER NOT NULL CHECK (budget_version > 0)
      ) STRICT;

      CREATE INDEX gateway_scheduler_queue_due
        ON gateway_scheduler_queue (ha_group_id, due_at, priority DESC, enqueued_at, queue_id);
    `,
  },
  {
    version: 7,
    sql: `
      CREATE TABLE gateway_worker_execution_assignments (
        task_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(task_id) = 32 AND task_id NOT GLOB '*[^0-9a-f]*'),
        slot_id TEXT NOT NULL
          CHECK (length(slot_id) = 32 AND slot_id NOT GLOB '*[^0-9a-f]*'),
        assignment_json TEXT NOT NULL CHECK (json_valid(assignment_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (slot_id) REFERENCES gateway_worker_slots (slot_id)
      ) STRICT;

      CREATE UNIQUE INDEX gateway_worker_execution_assignments_slot
        ON gateway_worker_execution_assignments (slot_id);
    `,
  },
  {
    version: 8,
    sql: `
      CREATE TABLE gateway_worker_execution_reports (
        report_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(report_id) = 32 AND report_id NOT GLOB '*[^0-9a-f]*'),
        task_id TEXT NOT NULL
          CHECK (length(task_id) = 32 AND task_id NOT GLOB '*[^0-9a-f]*'),
        slot_id TEXT NOT NULL
          CHECK (length(slot_id) = 32 AND slot_id NOT GLOB '*[^0-9a-f]*'),
        report_kind TEXT NOT NULL CHECK (report_kind IN ('event', 'result')),
        sequence INTEGER CHECK (sequence IS NULL OR sequence >= 0),
        report_json TEXT NOT NULL CHECK (json_valid(report_json)),
        created_at TEXT NOT NULL,
        FOREIGN KEY (slot_id) REFERENCES gateway_worker_slots (slot_id),
        CHECK ((report_kind = 'event' AND sequence IS NOT NULL)
          OR (report_kind = 'result' AND sequence IS NULL))
      ) STRICT;

      CREATE INDEX gateway_worker_execution_reports_task
        ON gateway_worker_execution_reports (task_id, slot_id, created_at);

      CREATE TABLE gateway_worker_execution_report_outbox (
        report_id TEXT NOT NULL PRIMARY KEY,
        task_id TEXT NOT NULL,
        task_ref TEXT NOT NULL CHECK (length(task_ref) BETWEEN 1 AND 191),
        slot_id TEXT NOT NULL,
        delivery_state TEXT NOT NULL CHECK (delivery_state IN ('pending', 'delivered')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at TEXT NOT NULL,
        last_error TEXT CHECK (last_error IS NULL OR length(last_error) BETWEEN 1 AND 191),
        delivered_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (report_id) REFERENCES gateway_worker_execution_reports (report_id),
        CHECK ((delivery_state = 'pending' AND delivered_at IS NULL)
          OR (delivery_state = 'delivered' AND delivered_at IS NOT NULL))
      ) STRICT;

      CREATE INDEX gateway_worker_execution_report_outbox_due
        ON gateway_worker_execution_report_outbox (delivery_state, next_attempt_at, created_at);
    `,
  },
  {
    version: 9,
    sql: `
      CREATE TABLE gateway_management_settings_audit (
        audit_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(audit_id) = 32 AND audit_id NOT GLOB '*[^0-9a-f]*'),
        actor_user_digest TEXT NOT NULL
          CHECK (length(actor_user_digest) = 32 AND actor_user_digest NOT GLOB '*[^0-9a-f]*'),
        company_digest TEXT NOT NULL
          CHECK (length(company_digest) = 32 AND company_digest NOT GLOB '*[^0-9a-f]*'),
        ha_group_digest TEXT NOT NULL
          CHECK (length(ha_group_digest) = 32 AND ha_group_digest NOT GLOB '*[^0-9a-f]*'),
        settings_version INTEGER NOT NULL CHECK (settings_version > 0),
        changed_fields_json TEXT NOT NULL CHECK (json_valid(changed_fields_json)),
        occurred_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX gateway_management_settings_audit_version
        ON gateway_management_settings_audit (settings_version DESC);

      CREATE TABLE gateway_management_launch_tickets (
        jti TEXT NOT NULL PRIMARY KEY
          CHECK (length(jti) BETWEEN 16 AND 160),
        expires_at TEXT NOT NULL,
        consumed_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX gateway_management_launch_tickets_expiry
        ON gateway_management_launch_tickets (expires_at);

      CREATE TABLE gateway_management_sessions (
        session_hash TEXT NOT NULL PRIMARY KEY CHECK (length(session_hash) = 64),
        session_id TEXT NOT NULL UNIQUE
          CHECK (length(session_id) = 32 AND session_id NOT GLOB '*[^0-9a-f]*'),
        user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 1 AND 191),
        company_id TEXT NOT NULL CHECK (length(company_id) BETWEEN 1 AND 191),
        company_digest TEXT NOT NULL
          CHECK (length(company_digest) = 32 AND company_digest NOT GLOB '*[^0-9a-f]*'),
        ha_group_id TEXT NOT NULL CHECK (length(ha_group_id) BETWEEN 1 AND 191),
        ha_group_digest TEXT NOT NULL
          CHECK (length(ha_group_digest) = 32 AND ha_group_digest NOT GLOB '*[^0-9a-f]*'),
        node_id TEXT NOT NULL
          CHECK (length(node_id) = 32 AND node_id NOT GLOB '*[^0-9a-f]*'),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      ) STRICT;

      CREATE INDEX gateway_management_sessions_expiry
        ON gateway_management_sessions (expires_at, revoked_at);
    `,
  },
  {
    version: 10,
    sql: `
      CREATE TABLE gateway_model_sites (
        site_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(site_id) = 32 AND site_id NOT GLOB '*[^0-9a-f]*'),
        company_digest TEXT NOT NULL
          CHECK (length(company_digest) = 32 AND company_digest NOT GLOB '*[^0-9a-f]*'),
        ha_group_digest TEXT NOT NULL
          CHECK (length(ha_group_digest) = 32 AND ha_group_digest NOT GLOB '*[^0-9a-f]*'),
        project_digest TEXT NOT NULL
          CHECK (length(project_digest) = 32 AND project_digest NOT GLOB '*[^0-9a-f]*'),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 191),
        provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
        protocol TEXT NOT NULL CHECK (protocol IN ('openai_responses', 'anthropic_messages')),
        endpoint_host TEXT NOT NULL CHECK (length(endpoint_host) BETWEEN 1 AND 255),
        upstream_base_url TEXT NOT NULL CHECK (length(upstream_base_url) BETWEEN 1 AND 2048),
        credential_name TEXT NOT NULL CHECK (length(credential_name) BETWEEN 1 AND 191),
        credential_version INTEGER NOT NULL CHECK (credential_version > 0),
        timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 100 AND 600000),
        max_retries INTEGER NOT NULL CHECK (max_retries BETWEEN 0 AND 10),
        max_concurrency INTEGER NOT NULL CHECK (max_concurrency BETWEEN 1 AND 10000),
        priority INTEGER NOT NULL CHECK (priority >= 0),
        status TEXT NOT NULL CHECK (status IN ('enabled', 'disabled', 'deleted')),
        health TEXT NOT NULL CHECK (health IN ('healthy', 'degraded', 'unavailable', 'unknown')),
        config_version INTEGER NOT NULL CHECK (config_version > 0),
        revision INTEGER NOT NULL CHECK (revision > 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      ) STRICT;

      CREATE INDEX gateway_model_sites_scope
        ON gateway_model_sites (company_digest, ha_group_digest, project_digest, status);

      CREATE TABLE gateway_model_site_models (
        site_id TEXT NOT NULL
          CHECK (length(site_id) = 32 AND site_id NOT GLOB '*[^0-9a-f]*'),
        model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 191),
        display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 191),
        input_price_micro_usd_per_million_tokens INTEGER NOT NULL CHECK (input_price_micro_usd_per_million_tokens >= 0),
        output_price_micro_usd_per_million_tokens INTEGER NOT NULL CHECK (output_price_micro_usd_per_million_tokens >= 0),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        PRIMARY KEY (site_id, model),
        FOREIGN KEY (site_id) REFERENCES gateway_model_sites (site_id)
      ) STRICT;

      CREATE TABLE gateway_model_routes (
        route_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(route_id) = 32 AND route_id NOT GLOB '*[^0-9a-f]*'),
        site_id TEXT NOT NULL
          CHECK (length(site_id) = 32 AND site_id NOT GLOB '*[^0-9a-f]*'),
        project_digest TEXT NOT NULL
          CHECK (length(project_digest) = 32 AND project_digest NOT GLOB '*[^0-9a-f]*'),
        provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
        model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 191),
        priority INTEGER NOT NULL CHECK (priority >= 0),
        same_model_compatible INTEGER NOT NULL CHECK (same_model_compatible IN (0, 1)),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        route_version INTEGER NOT NULL CHECK (route_version > 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (site_id) REFERENCES gateway_model_sites (site_id)
      ) STRICT;

      CREATE UNIQUE INDEX gateway_model_routes_site_model
        ON gateway_model_routes (site_id, provider, model);

      CREATE INDEX gateway_model_routes_lookup
        ON gateway_model_routes (project_digest, provider, model, enabled, priority);

      CREATE TABLE gateway_model_site_probes (
        probe_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(probe_id) = 32 AND probe_id NOT GLOB '*[^0-9a-f]*'),
        site_id TEXT NOT NULL
          CHECK (length(site_id) = 32 AND site_id NOT GLOB '*[^0-9a-f]*'),
        config_version INTEGER NOT NULL CHECK (config_version > 0),
        outcome TEXT NOT NULL CHECK (outcome IN (
          'healthy', 'unreachable', 'authentication_failed', 'rate_limited', 'model_not_found', 'unknown'
        )),
        http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
        latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
        error_code TEXT CHECK (error_code IS NULL OR length(error_code) BETWEEN 1 AND 191),
        checked_at TEXT NOT NULL,
        FOREIGN KEY (site_id) REFERENCES gateway_model_sites (site_id)
      ) STRICT;

      CREATE INDEX gateway_model_site_probes_latest
        ON gateway_model_site_probes (site_id, checked_at DESC);

      CREATE TABLE gateway_model_site_audit (
        audit_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(audit_id) = 32 AND audit_id NOT GLOB '*[^0-9a-f]*'),
        site_id TEXT NOT NULL
          CHECK (length(site_id) = 32 AND site_id NOT GLOB '*[^0-9a-f]*'),
        action TEXT NOT NULL CHECK (action IN (
          'created', 'updated', 'rotated', 'enabled', 'disabled', 'deleted', 'probe_succeeded', 'probe_failed'
        )),
        actor_user_digest TEXT NOT NULL
          CHECK (length(actor_user_digest) = 32 AND actor_user_digest NOT GLOB '*[^0-9a-f]*'),
        config_version INTEGER NOT NULL CHECK (config_version > 0),
        occurred_at TEXT NOT NULL,
        FOREIGN KEY (site_id) REFERENCES gateway_model_sites (site_id)
      ) STRICT;

      CREATE INDEX gateway_model_site_audit_latest
        ON gateway_model_site_audit (site_id, occurred_at DESC);

      ALTER TABLE gateway_task_model_keys ADD COLUMN ha_group_id TEXT
        CHECK (ha_group_id IS NULL OR (length(ha_group_id) = 32 AND ha_group_id NOT GLOB '*[^0-9a-f]*'));
      ALTER TABLE gateway_task_model_keys ADD COLUMN node_id TEXT
        CHECK (node_id IS NULL OR (length(node_id) = 32 AND node_id NOT GLOB '*[^0-9a-f]*'));
      ALTER TABLE gateway_task_model_keys ADD COLUMN site_id TEXT
        CHECK (site_id IS NULL OR (length(site_id) = 32 AND site_id NOT GLOB '*[^0-9a-f]*'));
      ALTER TABLE gateway_task_model_keys ADD COLUMN route_id TEXT
        CHECK (route_id IS NULL OR (length(route_id) = 32 AND route_id NOT GLOB '*[^0-9a-f]*'));
      ALTER TABLE gateway_task_model_keys ADD COLUMN model TEXT
        CHECK (model IS NULL OR length(model) BETWEEN 1 AND 191);
      ALTER TABLE gateway_task_model_keys ADD COLUMN scope_version INTEGER
        CHECK (scope_version IS NULL OR scope_version > 0);

      UPDATE gateway_task_model_keys
      SET revoked_at = COALESCE(revoked_at, created_at)
      WHERE site_id IS NULL OR route_id IS NULL OR model IS NULL
        OR ha_group_id IS NULL OR node_id IS NULL OR scope_version IS NULL;
    `,
  },
  {
    version: 11,
    sql: `
      CREATE TABLE gateway_project_bindings (
        binding_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(binding_id) = 32 AND binding_id NOT GLOB '*[^0-9a-f]*'),
        company_digest TEXT NOT NULL
          CHECK (length(company_digest) = 32 AND company_digest NOT GLOB '*[^0-9a-f]*'),
        ha_group_digest TEXT NOT NULL
          CHECK (length(ha_group_digest) = 32 AND ha_group_digest NOT GLOB '*[^0-9a-f]*'),
        project_digest TEXT NOT NULL
          CHECK (length(project_digest) = 32 AND project_digest NOT GLOB '*[^0-9a-f]*'),
        project_ref TEXT NOT NULL CHECK (length(project_ref) BETWEEN 1 AND 191),
        project_name TEXT NOT NULL CHECK (length(project_name) BETWEEN 1 AND 191),
        status TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
        config_version INTEGER NOT NULL CHECK (config_version > 0),
        observed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (company_digest, ha_group_digest, project_digest)
      ) STRICT;

      CREATE INDEX gateway_project_bindings_active
        ON gateway_project_bindings (company_digest, ha_group_digest, status, project_name);
    `,
  },
  {
    version: 12,
    sql: `
      ALTER TABLE gateway_project_bindings
        ADD COLUMN credential_requirements_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(credential_requirements_json));
    `,
  },
  {
    version: 13,
    sql: `
      ALTER TABLE gateway_task_credential_assignments
        ADD COLUMN credential_requirements_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(credential_requirements_json));

      CREATE INDEX gateway_task_credential_assignments_requirements
        ON gateway_task_credential_assignments (credential_requirements_json);

    `,
  },
  {
    version: 14,
    sql: `
      ALTER TABLE gateway_worker_slots
        ADD COLUMN image_reference TEXT CHECK (image_reference IS NULL OR length(image_reference) BETWEEN 1 AND 2048);
      ALTER TABLE gateway_worker_slots
        ADD COLUMN image_digest TEXT CHECK (image_digest IS NULL OR image_digest GLOB 'sha256:*');
      ALTER TABLE gateway_worker_slots
        ADD COLUMN image_version_id TEXT
          CHECK (image_version_id IS NULL OR (length(image_version_id) = 32 AND image_version_id NOT GLOB '*[^0-9a-f]*'));
    `,
  },
  {
    version: 15,
    sql: `
      ALTER TABLE gateway_management_settings_audit
        ADD COLUMN worker_image_version_json TEXT
          CHECK (worker_image_version_json IS NULL OR json_valid(worker_image_version_json));
    `,
  },
  {
    version: 16,
    sql: `
      ALTER TABLE gateway_scheduler_queue
        ADD COLUMN budget_limit_micro_usd INTEGER NOT NULL DEFAULT 0
        CHECK (budget_limit_micro_usd >= 0);
    `,
  },
  {
    version: 17,
    sql: `
      CREATE TABLE logs_index (
        id TEXT NOT NULL PRIMARY KEY
          CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
        company_digest TEXT NOT NULL
          CHECK (length(company_digest) = 32 AND company_digest NOT GLOB '*[^0-9a-f]*'),
        project TEXT NOT NULL CHECK (length(project) BETWEEN 1 AND 64),
        task_short_id TEXT NOT NULL CHECK (length(task_short_id) BETWEEN 3 AND 33),
        attempt TEXT NOT NULL CHECK (length(attempt) BETWEEN 1 AND 64),
        level TEXT NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
        ts TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK (seq >= 0),
        "offset" INTEGER NOT NULL CHECK ("offset" >= 0),
        size INTEGER NOT NULL CHECK (size > 0),
        path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 1024),
        redacted INTEGER NOT NULL CHECK (redacted IN (0, 1)),
        indexed_at TEXT NOT NULL
      ) STRICT;

      CREATE UNIQUE INDEX logs_index_path_offset
        ON logs_index (path, "offset");

      CREATE INDEX logs_index_scope_time
        ON logs_index (company_digest, project, task_short_id, attempt, ts, "offset");

      CREATE INDEX logs_index_level
        ON logs_index (company_digest, task_short_id, attempt, level, "offset");
    `,
  },
  {
    version: 18,
    sql: `
      CREATE TABLE gateway_credential_audit_v18 (
        id TEXT NOT NULL PRIMARY KEY
          CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
        scope_digest TEXT NOT NULL CHECK (length(scope_digest) = 64),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 191),
        purpose TEXT NOT NULL CHECK (purpose IN ('database', 'git', 'license', 'mcp', 'other')),
        version INTEGER CHECK (version IS NULL OR version > 0),
        action TEXT NOT NULL CHECK (action IN (
          'created', 'rotated', 'revoked', 'deleted', 'granted', 'denied', 'brokered'
        )),
        result TEXT NOT NULL DEFAULT 'succeeded'
          CHECK (result IN ('succeeded', 'denied', 'failed')),
        actor_digest TEXT
          CHECK (actor_digest IS NULL OR (length(actor_digest) = 32 AND actor_digest NOT GLOB '*[^0-9a-f]*')),
        task_digest TEXT
          CHECK (task_digest IS NULL OR (length(task_digest) = 32 AND task_digest NOT GLOB '*[^0-9a-f]*')),
        occurred_at TEXT NOT NULL
      ) STRICT;

      INSERT INTO gateway_credential_audit_v18 (
        id, scope_digest, name, purpose, version, action, result, actor_digest, task_digest, occurred_at
      )
      SELECT id, scope_digest, name, purpose, version, action,
        CASE WHEN action = 'denied' THEN 'denied' ELSE 'succeeded' END,
        NULL, NULL, occurred_at
      FROM gateway_credential_audit;

      DROP TABLE gateway_credential_audit;

      ALTER TABLE gateway_credential_audit_v18 RENAME TO gateway_credential_audit;

      CREATE INDEX gateway_credential_audit_scope_time
        ON gateway_credential_audit (scope_digest, occurred_at);

      CREATE INDEX gateway_credential_audit_name_time
        ON gateway_credential_audit (scope_digest, name, occurred_at);
    `,
  },
  {
    version: 19,
    sql: `
      CREATE TABLE gateway_migration_sessions (
        batch_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(batch_id) = 32 AND batch_id NOT GLOB '*[^0-9a-f]*'),
        company_digest TEXT NOT NULL
          CHECK (length(company_digest) = 32 AND company_digest NOT GLOB '*[^0-9a-f]*'),
        ha_group_digest TEXT NOT NULL
          CHECK (length(ha_group_digest) = 32 AND ha_group_digest NOT GLOB '*[^0-9a-f]*'),
        project_digest TEXT NOT NULL
          CHECK (length(project_digest) = 32 AND project_digest NOT GLOB '*[^0-9a-f]*'),
        binding_version INTEGER NOT NULL CHECK (binding_version > 0),
        status TEXT NOT NULL CHECK (status IN ('applying', 'verified', 'failed')),
        entry_count INTEGER NOT NULL CHECK (entry_count > 0),
        receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
        backup_digest TEXT
          CHECK (backup_digest IS NULL OR (length(backup_digest) = 64 AND backup_digest NOT GLOB '*[^0-9a-f]*')),
        restart_verified INTEGER NOT NULL DEFAULT 0 CHECK (restart_verified IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE gateway_migration_receipts (
        receipt_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(receipt_id) = 32 AND receipt_id NOT GLOB '*[^0-9a-f]*'),
        batch_id TEXT NOT NULL
          CHECK (length(batch_id) = 32 AND batch_id NOT GLOB '*[^0-9a-f]*'),
        source_ref TEXT NOT NULL
          CHECK (length(source_ref) = 32 AND source_ref NOT GLOB '*[^0-9a-f]*'),
        kind TEXT NOT NULL CHECK (kind IN ('model_site', 'environment_credential')),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 191),
        purpose TEXT CHECK (purpose IS NULL OR purpose IN ('database', 'git', 'license', 'mcp', 'other')),
        version INTEGER NOT NULL CHECK (version > 0),
        scope_ref TEXT NOT NULL
          CHECK (length(scope_ref) = 32 AND scope_ref NOT GLOB '*[^0-9a-f]*'),
        gateway_ref TEXT NOT NULL
          CHECK (length(gateway_ref) = 32 AND gateway_ref NOT GLOB '*[^0-9a-f]*'),
        route_version INTEGER CHECK (route_version IS NULL OR route_version > 0),
        result TEXT NOT NULL CHECK (result IN ('applied', 'already_applied')),
        applied_at TEXT NOT NULL,
        UNIQUE (batch_id, source_ref)
      ) STRICT;

      CREATE INDEX gateway_migration_sessions_scope_time
        ON gateway_migration_sessions (company_digest, ha_group_digest, project_digest, created_at);

      CREATE INDEX gateway_migration_receipts_batch
        ON gateway_migration_receipts (batch_id, applied_at);
    `,
  },
  {
    version: 20,
    sql: `
      CREATE TABLE gateway_project_mounts (
        mount_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(mount_id) = 32 AND mount_id NOT GLOB '*[^0-9a-f]*'),
        company_digest TEXT NOT NULL
          CHECK (length(company_digest) = 32 AND company_digest NOT GLOB '*[^0-9a-f]*'),
        ha_group_digest TEXT NOT NULL
          CHECK (length(ha_group_digest) = 32 AND ha_group_digest NOT GLOB '*[^0-9a-f]*'),
        project_digest TEXT NOT NULL
          CHECK (length(project_digest) = 32 AND project_digest NOT GLOB '*[^0-9a-f]*'),
        project_slug TEXT NOT NULL CHECK (length(project_slug) BETWEEN 1 AND 63),
        mount_name TEXT NOT NULL CHECK (length(mount_name) BETWEEN 1 AND 63),
        backend TEXT NOT NULL CHECK (backend IN ('nfs', 'webdav', 'minio-csi', 'pvc')),
        target_path TEXT NOT NULL,
        writable INTEGER NOT NULL CHECK (writable IN (0, 1)),
        capacity_bytes INTEGER CHECK (capacity_bytes IS NULL OR capacity_bytes >= 0),
        health_status TEXT CHECK (health_status IS NULL OR health_status IN ('healthy', 'degraded', 'unavailable', 'unknown')),
        health_reason TEXT,
        health_checked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (company_digest, ha_group_digest, project_digest, mount_name)
      ) STRICT;

      CREATE INDEX gateway_project_mounts_project
        ON gateway_project_mounts (company_digest, ha_group_digest, project_digest, mount_name);
    `,
  },
  {
    version: 21,
    sql: `
      ALTER TABLE gateway_project_mounts ADD COLUMN source TEXT;
    `,
  },
  {
    version: 22,
    sql: `
      CREATE TABLE gateway_storage_sources (
        source_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(source_id) = 32 AND source_id NOT GLOB '*[^0-9a-f]*'),
        company_digest TEXT NOT NULL
          CHECK (length(company_digest) = 32 AND company_digest NOT GLOB '*[^0-9a-f]*'),
        ha_group_digest TEXT NOT NULL
          CHECK (length(ha_group_digest) = 32 AND ha_group_digest NOT GLOB '*[^0-9a-f]*'),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 63),
        kind TEXT NOT NULL CHECK (kind IN ('pvc', 'nfs', 'webdav', 'minio-csi')),
        endpoint TEXT NOT NULL CHECK (length(endpoint) BETWEEN 1 AND 512),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (company_digest, ha_group_digest, name)
      ) STRICT;
    `,
  },
  {
    version: 23,
    sql: `
      ALTER TABLE gateway_storage_sources ADD COLUMN options_json TEXT;
    `,
  },
  {
    version: 24,
    sql: `
      ALTER TABLE gateway_project_mounts ADD COLUMN storage_source_id TEXT;
    `,
  },
  {
    version: 25,
    sql: `
      CREATE TABLE gateway_upgrade_audit (
        upgrade_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(upgrade_id) = 32 AND upgrade_id NOT GLOB '*[^0-9a-f]*'),
        action TEXT NOT NULL CHECK (action IN ('upgrade', 'rollback')),
        from_image TEXT NOT NULL,
        to_image TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('applied', 'failed')),
        actor_digest TEXT NOT NULL
          CHECK (length(actor_digest) = 32 AND actor_digest NOT GLOB '*[^0-9a-f]*'),
        created_at TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 26,
    sql: `
      -- 引导令牌：每槽位一条长期稳定令牌，Worker 用它换短期会话。
      -- 它不写进 K8s Secret，所以不会随会话签发累积集群凭证。
      CREATE TABLE gateway_worker_bootstrap_tokens (
        slot_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(slot_id) BETWEEN 8 AND 191),
        token TEXT NOT NULL UNIQUE
          CHECK (token GLOB 'htboot_*' AND length(token) BETWEEN 40 AND 128),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `,
  },
  {
    version: 27,
    sql: `
      -- 执行尝试账本：网关侧执行身份索引，供控制台「执行队列」只读展示。
      -- 它不承载平台业务状态；父任务与验收仍由平台维护。
      CREATE TABLE gateway_execution_attempts (
        attempt_id TEXT NOT NULL PRIMARY KEY
          CHECK (length(attempt_id) = 32 AND attempt_id NOT GLOB '*[^0-9a-f]*'),
        request_id TEXT NOT NULL
          CHECK (length(request_id) = 32 AND request_id NOT GLOB '*[^0-9a-f]*'),
        task_short_id TEXT NOT NULL CHECK (length(task_short_id) BETWEEN 1 AND 64),
        project_slug TEXT NOT NULL CHECK (length(project_slug) BETWEEN 1 AND 64),
        state TEXT NOT NULL
          CHECK (state IN ('queued', 'claimed', 'running', 'succeeded', 'failed', 'cancelled')),
        lease_generation INTEGER NOT NULL CHECK (lease_generation >= 0),
        lease_owner TEXT,
        started_at TEXT,
        reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 191),
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX gateway_execution_attempts_recent
        ON gateway_execution_attempts (state, updated_at DESC);
    `,
  },
  {
    version: 28,
    sql: `
      -- 历史日志清理：策略、尝试元数据、清理运行与清理项。
      -- 网关只索引元数据，不复制日志正文；删除动作只发生在 /logs 共享存储上。
      CREATE TABLE gateway_log_cleanup_policy (
        scope TEXT NOT NULL PRIMARY KEY CHECK (length(scope) BETWEEN 1 AND 64),
        policy_json TEXT NOT NULL CHECK (json_valid(policy_json)),
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE gateway_log_attempts (
        attempt_key TEXT NOT NULL PRIMARY KEY CHECK (length(attempt_key) BETWEEN 1 AND 191),
        task_short_id TEXT NOT NULL CHECK (length(task_short_id) BETWEEN 1 AND 64),
        project_slug TEXT NOT NULL CHECK (length(project_slug) BETWEEN 1 AND 64),
        path TEXT NOT NULL UNIQUE CHECK (length(path) BETWEEN 1 AND 4096),
        bytes INTEGER NOT NULL CHECK (bytes >= 0),
        files INTEGER NOT NULL CHECK (files >= 0),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed')),
        archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX gateway_log_attempts_retention
        ON gateway_log_attempts (state, ended_at);

      CREATE TABLE gateway_log_cleanup_runs (
        cleanup_id TEXT NOT NULL PRIMARY KEY CHECK (length(cleanup_id) BETWEEN 1 AND 191),
        scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 64),
        policy_json TEXT NOT NULL CHECK (json_valid(policy_json)),
        planned_bytes INTEGER NOT NULL CHECK (planned_bytes >= 0),
        deleted_bytes INTEGER NOT NULL CHECK (deleted_bytes >= 0),
        archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
        status TEXT NOT NULL CHECK (status IN ('completed', 'partial', 'dry_run')),
        operator TEXT NOT NULL CHECK (length(operator) BETWEEN 1 AND 191),
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        error TEXT CHECK (error IS NULL OR length(error) BETWEEN 1 AND 191)
      ) STRICT;

      CREATE TABLE gateway_log_cleanup_items (
        cleanup_id TEXT NOT NULL,
        path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 4096),
        bytes INTEGER NOT NULL CHECK (bytes >= 0),
        action TEXT NOT NULL CHECK (action IN ('delete', 'archive_delete')),
        status TEXT NOT NULL CHECK (status IN ('deleted', 'failed')),
        error TEXT CHECK (error IS NULL OR length(error) BETWEEN 1 AND 191),
        PRIMARY KEY (cleanup_id, path),
        FOREIGN KEY (cleanup_id) REFERENCES gateway_log_cleanup_runs (cleanup_id)
      ) STRICT;
    `,
  },
];
