const RESERVATION_MS = 2 * 60_000;
const BOUND_LEASE_MS = 15 * 60_000;

export type AppAgentSlotKey = { slotId: string } | { runId: string };
export type AppAgentSlotReservation =
  | { ok: true; slotId: string | null }
  | { ok: false; active: number; limit: number };

export class OrgAppAgentRunSlots {
  constructor(private readonly sql: SqlStorage) {}

  static ensureSchema(sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS app_agent_run_slots (
      slot_id TEXT PRIMARY KEY, app_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      run_id TEXT UNIQUE, lease_expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS idx_app_agent_slot_expiry ON app_agent_run_slots(lease_expires_at)");
    sql.exec("CREATE INDEX IF NOT EXISTS idx_app_agent_slot_agent ON app_agent_run_slots(agent_id)");
    // A terminal webhook can arrive while its run-start response is still in flight.
    sql.exec(`CREATE TABLE IF NOT EXISTS app_agent_early_run_ends (
      run_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
    )`);
  }

  reserve({ appId, agentId }: { appId: string; agentId: string }, limit: number | null): AppAgentSlotReservation {
    if (limit === null) return { ok: true, slotId: null };
    const now = Date.now();
    this.sql.exec("DELETE FROM app_agent_early_run_ends WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM app_agent_run_slots WHERE lease_expires_at <= ?", now);
    const { active } = this.sql.exec<{ active: number }>("SELECT COUNT(*) AS active FROM app_agent_run_slots").one();
    if (active >= limit) return { ok: false, active, limit };
    const slotId = crypto.randomUUID();
    this.sql.exec(`INSERT INTO app_agent_run_slots (slot_id, app_id, agent_id, lease_expires_at, created_at)
      VALUES (?, ?, ?, ?, ?)`, slotId, appId, agentId, now + RESERVATION_MS, now);
    return { ok: true, slotId };
  }

  bind(slotId: string, runId: string) {
    // Two idempotent submissions can receive the same run. Keep its original slot.
    const now = Date.now();
    this.sql.exec(`UPDATE OR IGNORE app_agent_run_slots SET run_id = ?, lease_expires_at = ?
      WHERE slot_id = ? AND run_id IS NULL AND lease_expires_at > ?
      AND NOT EXISTS (SELECT 1 FROM app_agent_early_run_ends WHERE run_id = ?)`,
      runId, now + BOUND_LEASE_MS, slotId, now, runId);
    this.sql.exec("DELETE FROM app_agent_run_slots WHERE slot_id = ? AND run_id IS NULL", slotId);
  }

  release(key: AppAgentSlotKey) {
    if ("slotId" in key) {
      this.sql.exec("DELETE FROM app_agent_run_slots WHERE slot_id = ?", key.slotId);
      return;
    }
    this.sql.exec("DELETE FROM app_agent_run_slots WHERE run_id = ?", key.runId);
    // Only outstanding reservations can still bind this run id. Keep the receipt
    // until those reservations expire, including concurrent idempotent submissions.
    this.sql.exec(`INSERT OR IGNORE INTO app_agent_early_run_ends (run_id, expires_at)
      SELECT ?, MAX(lease_expires_at) FROM app_agent_run_slots WHERE run_id IS NULL
      HAVING MAX(lease_expires_at) > ?`, key.runId, Date.now());
  }

  refresh(agentId: string) {
    const now = Date.now();
    this.sql.exec(`UPDATE app_agent_run_slots SET lease_expires_at = ?
      WHERE agent_id = ? AND run_id IS NOT NULL AND lease_expires_at > ?`, now + BOUND_LEASE_MS, agentId, now);
  }

  purge() {
    this.sql.exec("DELETE FROM app_agent_run_slots");
    this.sql.exec("DELETE FROM app_agent_early_run_ends");
  }
}
