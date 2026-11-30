import type { User } from "../../../../src/types";
import type { ScanLoginAccount } from "../scan-login-account";
import { createSession } from "../session-issuance";

export const SCAN_LOGIN_TTL_SECONDS = 15 * 60;

export function initializeScanLoginStorage(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS scan_login_tokens (
      token_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scan_login_audit (
      id INTEGER PRIMARY KEY,
      user_id TEXT NOT NULL,
      ip TEXT NOT NULL,
      token_hash_prefix TEXT NOT NULL,
      session_created_at INTEGER NOT NULL
    );
  `);
}

export function storeScanLoginToken(sql: SqlStorage, hash: string): void {
  const now = Date.now();
  sql.exec("DELETE FROM scan_login_tokens WHERE expires_at <= ?", now);
  sql.exec(
    "INSERT INTO scan_login_tokens (token_hash, expires_at) VALUES (?, ?)",
    hash,
    now + SCAN_LOGIN_TTL_SECONDS * 1_000,
  );
}

export function revokeStoredScanLoginToken(sql: SqlStorage, hashPrefix: string): boolean {
  return sql.exec(
    `DELETE FROM scan_login_tokens
     WHERE token_hash = (
       SELECT min(token_hash) FROM scan_login_tokens
       WHERE substr(token_hash, 1, 12) = ? AND expires_at > ?
       HAVING count(*) = 1
     )
     RETURNING 1`,
    hashPrefix,
    Date.now(),
  ).toArray().length === 1;
}

export async function redeemStoredScanLoginToken(
  storage: DurableObjectStorage,
  account: ScanLoginAccount,
  eligibleProfile: () => User | null,
  tokenHash: string,
  ip: string,
  signingSecret: string,
): Promise<string | null> {
  return storage.transaction(async () => {
    const profile = eligibleProfile();
    if (!profile) return null;
    const claimed = storage.sql.exec(
      "DELETE FROM scan_login_tokens WHERE token_hash = ? AND expires_at > ? RETURNING 1",
      tokenHash,
      Date.now(),
    ).toArray();
    if (claimed.length === 0) return null;

    const { signedToken, sessionData } = await createSession(
      { TOKEN_SIGNING_SECRET: signingSecret },
      account.id,
      account.orgId,
      account.workspaceId,
      profile,
    );
    // The standard session is stateless. This row is its durable issuance record
    // and audit event. The transaction commits before the signed cookie leaves the DO.
    storage.sql.exec(
      `INSERT INTO scan_login_audit (user_id, ip, token_hash_prefix, session_created_at)
       VALUES (?, ?, ?, ?)`,
      account.id,
      ip,
      tokenHash.slice(0, 12),
      sessionData.created_at,
    );
    return signedToken;
  });
}
