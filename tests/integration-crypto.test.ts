import { describe, expect, it, vi } from "vitest";
import {
  IntegrationKeyUnavailableError,
  IntegrationKeyringConfigError,
  MalformedIntegrationCiphertextError,
  decryptCredentials,
  describeIntegrationKeyConfig,
  encryptCredentials,
  integrationCiphertextKid,
  prepareIntegrationKeys,
  resealCredentials,
  type IntegrationKeys,
} from "@/lib/integration-crypto";

function randomKey(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
}

const LEGACY = "legacy-secret-for-unit-tests";
const K1 = randomKey();
const K2 = randomKey();
const ring = (entries: Record<string, string>) => JSON.stringify(entries);

const legacyOnly: IntegrationKeys = { INTEGRATION_SECRET_KEY: LEGACY };
const ringNoPrimary: IntegrationKeys = { INTEGRATION_SECRET_KEY: LEGACY, INTEGRATION_KEYRING: ring({ k1: K1 }) };
const ringK1: IntegrationKeys = { ...ringNoPrimary, INTEGRATION_KEY_PRIMARY: "k1" };
const ringK2: IntegrationKeys = {
  INTEGRATION_SECRET_KEY: LEGACY,
  INTEGRATION_KEYRING: ring({ k1: K1, k2: K2 }),
  INTEGRATION_KEY_PRIMARY: "k2",
};

const creds = { access_token: "tok-123", refresh_token: "ref-456", nested: { n: 1 } };

describe("integration-crypto", () => {
  it("round-trips the legacy format and keeps it unprefixed", async () => {
    const blob = await encryptCredentials(creds, legacyOnly);
    expect(blob.includes(".")).toBe(false);
    expect(integrationCiphertextKid(blob)).toBe("legacy");
    expect(await decryptCredentials(blob, legacyOnly)).toEqual(creds);
    // A bare string is still the legacy secret (tests/scripts).
    expect(await decryptCredentials(blob, LEGACY)).toEqual(creds);
  });

  it("round-trips the ik2 format under the primary kid", async () => {
    const blob = await encryptCredentials(creds, ringK1);
    expect(blob.startsWith("ik2.k1.")).toBe(true);
    expect(blob.split(".")).toHaveLength(4);
    expect(integrationCiphertextKid(blob)).toBe("k1");
    expect(await decryptCredentials(blob, ringK1)).toEqual(creds);
    // Readable without a primary: the ring alone decrypts.
    expect(await decryptCredentials(blob, ringNoPrimary)).toEqual(creds);
    // ...and without the legacy key (post-contract).
    expect(await decryptCredentials(blob, { INTEGRATION_KEYRING: ring({ k1: K1 }) })).toEqual(creds);
  });

  it("decrypts a legacy blob under a ring that also has new keys", async () => {
    const legacyBlob = await encryptCredentials(creds, legacyOnly);
    expect(await decryptCredentials(legacyBlob, ringK2)).toEqual(creds);
  });

  it("keeps writing legacy while INTEGRATION_KEY_PRIMARY is unset or empty", async () => {
    expect(integrationCiphertextKid(await encryptCredentials(creds, ringNoPrimary))).toBe("legacy");
    expect(
      integrationCiphertextKid(await encryptCredentials(creds, { ...ringNoPrimary, INTEGRATION_KEY_PRIMARY: "" })),
    ).toBe("legacy");
  });

  it("throws on encrypt when the primary is not in the ring (or there is no ring)", async () => {
    await expect(
      encryptCredentials(creds, { ...ringNoPrimary, INTEGRATION_KEY_PRIMARY: "nope" }),
    ).rejects.toBeInstanceOf(IntegrationKeyUnavailableError);
    await expect(
      encryptCredentials(creds, { INTEGRATION_SECRET_KEY: LEGACY, INTEGRATION_KEY_PRIMARY: "k1" }),
    ).rejects.toBeInstanceOf(IntegrationKeyUnavailableError);
  });

  it("throws IntegrationKeyUnavailableError naming the kid (never key material) for an unknown kid", async () => {
    const blob = await encryptCredentials(creds, ringK2);
    const error = await decryptCredentials(blob, ringK1).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(IntegrationKeyUnavailableError);
    expect((error as IntegrationKeyUnavailableError).kid).toBe("k2");
    expect(String((error as Error).message)).not.toContain(K1);
    expect(String((error as Error).message)).not.toContain(K2);
  });

  it("throws on a malformed ring without echoing key material", async () => {
    const blob = await encryptCredentials(creds, ringK1);
    for (const bad of [
      "not json",
      "[]",
      "{}",
      ring({ k1: "c2hvcnQ=" }),
      ring({ "bad.kid": K1 }),
      ring({ legacy: K1 }),
      // A JSON slip that puts the key where the kid belongs.
      ring({ [K1]: "k1" }),
    ]) {
      const error = await decryptCredentials(blob, { INTEGRATION_KEYRING: bad }).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(IntegrationKeyringConfigError);
      const message = String((error as Error).message);
      expect(message).not.toContain(K1);
      expect(message).not.toContain(K1.slice(0, 8));
      expect(message).not.toContain("c2hvcnQ");
      expect(message).not.toContain("bad.kid");
    }
    // A malformed ring also fails writes once a primary is set.
    await expect(
      encryptCredentials(creds, { INTEGRATION_KEYRING: "not json", INTEGRATION_KEY_PRIMARY: "k1" }),
    ).rejects.toBeInstanceOf(IntegrationKeyringConfigError);
  });

  it("reads legacy blobs as leniently as the old atob path (whitespace, missing padding)", async () => {
    const blob = await encryptCredentials(creds, legacyOnly);
    const unpadded = blob.replace(/=+$/, "");
    const wrapped = `${unpadded.slice(0, 10)}\n${unpadded.slice(10, 30)} \r\n${unpadded.slice(30)}\t`;
    expect(await decryptCredentials(wrapped, legacyOnly)).toEqual(creds);
    expect(await decryptCredentials(` ${blob} `, legacyOnly)).toEqual(creds);
    // ik2 stays strict.
    const v2 = await encryptCredentials(creds, ringK1);
    const parts = v2.split(".");
    parts[3] = `${parts[3]!.slice(0, 8)} ${parts[3]!.slice(8)}`;
    await expect(decryptCredentials(parts.join("."), ringK1)).rejects.toBeInstanceOf(MalformedIntegrationCiphertextError);
  });

  it("rejects malformed ciphertext loudly", async () => {
    for (const bad of ["", "ik2.k1.AAAA", "ik3.k1.AAAA.BBBB", "ik2.k1.!!!.BBBB", "ik2.k1..x", "a.b", "%%%%"]) {
      await expect(decryptCredentials(bad, ringK1)).rejects.toBeInstanceOf(MalformedIntegrationCiphertextError);
    }
  });

  it("fails authentication on a tampered tag (both formats)", async () => {
    const v2 = await encryptCredentials(creds, ringK1);
    const parts = v2.split(".");
    const ct = parts[3]!;
    parts[3] = `${ct.slice(0, -2)}${ct.endsWith("AA") ? "AB" : "AA"}`;
    await expect(decryptCredentials(parts.join("."), ringK1)).rejects.toThrow();

    const legacy = await encryptCredentials(creds, legacyOnly);
    const bytes = Uint8Array.from(atob(legacy), (c) => c.charCodeAt(0));
    bytes[bytes.length - 1] ^= 0x01;
    await expect(decryptCredentials(btoa(String.fromCharCode(...bytes)), legacyOnly)).rejects.toThrow();
  });

  it("binds the derived key to the kid (same ikm under another kid does not decrypt)", async () => {
    const blob = await encryptCredentials(creds, ringK1);
    const swapped = blob.replace(/^ik2\.k1\./, "ik2.k9.");
    await expect(decryptCredentials(swapped, { INTEGRATION_KEYRING: ring({ k9: K1 }) })).rejects.toThrow();
  });

  it("after the contract phase (no INTEGRATION_SECRET_KEY) an unprefixed blob throws", async () => {
    const legacyBlob = await encryptCredentials(creds, legacyOnly);
    const error = await decryptCredentials(legacyBlob, {
      INTEGRATION_KEYRING: ring({ k1: K1 }),
      INTEGRATION_KEY_PRIMARY: "k1",
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(IntegrationKeyUnavailableError);
    expect((error as IntegrationKeyUnavailableError).kid).toBe("legacy");
  });

  it("resealCredentials re-seals legacy and old kids, and returns null when already current or no primary", async () => {
    const legacyBlob = await encryptCredentials(creds, legacyOnly);
    const resealed = await resealCredentials(legacyBlob, ringK1);
    expect(resealed).not.toBeNull();
    expect(integrationCiphertextKid(resealed!)).toBe("k1");
    expect(await decryptCredentials(resealed!, ringK1)).toEqual(creds);

    expect(await resealCredentials(resealed!, ringK1)).toBeNull();
    expect(await resealCredentials(legacyBlob, ringNoPrimary)).toBeNull();

    // k1 -> k2 rotation.
    const rotated = await resealCredentials(resealed!, ringK2);
    expect(integrationCiphertextKid(rotated!)).toBe("k2");
    expect(await decryptCredentials(rotated!, ringK2)).toEqual(creds);
  });

  it("resealCredentials keeps the plaintext byte-identical (no JSON round trip)", async () => {
    // 2^63 loses precision through JSON.parse/stringify; the bytes must survive.
    const legacyKey = await crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: new TextEncoder().encode("chiridion-integrations-v1"),
        iterations: 100000,
        hash: "SHA-256",
      },
      await crypto.subtle.importKey("raw", new TextEncoder().encode(LEGACY), { name: "PBKDF2" }, false, ["deriveKey"]),
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    const raw = '{"big":9223372036854775807}';
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, legacyKey, new TextEncoder().encode(raw)));
    const legacyBlob = btoa(String.fromCharCode(...iv, ...ct));

    const resealed = (await resealCredentials(legacyBlob, ringK1))!;
    const [, , ivPart, ctPart] = resealed.split(".");
    const decode = (v: string) =>
      Uint8Array.from(atob(v.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (v.length % 4)) % 4)), (c) =>
        c.charCodeAt(0),
      );
    const prepared = prepareIntegrationKeys(ringK1);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: decode(ivPart!) },
      await prepared.key("k1"),
      decode(ctPart!),
    );
    expect(new TextDecoder().decode(plain)).toBe(raw);
  });

  it("emits integration_secret_legacy_decrypt (store label only) when env has OBSERVABILITY_EVENTS", async () => {
    const writeDataPoint = vi.fn();
    const env = { ...ringK1, OBSERVABILITY_EVENTS: { writeDataPoint } as unknown as AnalyticsEngineDataset };
    const legacyBlob = await encryptCredentials(creds, legacyOnly);
    await decryptCredentials(legacyBlob, env, { store: "integrations" });
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    const point = writeDataPoint.mock.calls[0]![0] as { blobs: string[] };
    expect(point.blobs[0]).toBe("integration_secret_legacy_decrypt");
    expect(point.blobs[3]).toBe("integrations");
    expect(point.blobs.join("|")).not.toContain(legacyBlob);
    expect(point.blobs.join("|")).not.toContain("tok-123");

    writeDataPoint.mockClear();
    await decryptCredentials(await encryptCredentials(creds, ringK1), env, { store: "integrations" });
    expect(writeDataPoint).not.toHaveBeenCalled();

    // Before the primary flip every read is legacy: no event (volume, not signal).
    await decryptCredentials(legacyBlob, { ...ringNoPrimary, OBSERVABILITY_EVENTS: env.OBSERVABILITY_EVENTS });
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("prepareIntegrationKeys derives each key once per batch", async () => {
    const deriveSpy = vi.spyOn(crypto.subtle, "deriveKey");
    try {
      const prepared = prepareIntegrationKeys(ringK1);
      const legacyBlob = await encryptCredentials(creds, legacyOnly);
      deriveSpy.mockClear();
      for (let i = 0; i < 5; i++) await decryptCredentials(legacyBlob, prepared);
      for (let i = 0; i < 5; i++) await encryptCredentials(creds, prepared);
      expect(deriveSpy).toHaveBeenCalledTimes(2); // one PBKDF2 (legacy) + one HKDF (k1)
    } finally {
      deriveSpy.mockRestore();
    }
  });

  it("describeIntegrationKeyConfig reports kids and problems, never key material", () => {
    const ok = describeIntegrationKeyConfig(ringK2);
    expect(ok).toMatchObject({ keyring_kids: ["k1", "k2"], primary: "k2", writes: "ik2", error: null });
    expect(JSON.stringify(ok)).not.toContain(K1);
    const missing = describeIntegrationKeyConfig({ ...ringNoPrimary, INTEGRATION_KEY_PRIMARY: "zz" });
    expect(missing.error).toContain("zz");
    const malformed = describeIntegrationKeyConfig({ INTEGRATION_KEYRING: "{" });
    expect(malformed.error).toContain("INTEGRATION_KEYRING");
    expect(describeIntegrationKeyConfig(legacyOnly)).toMatchObject({ writes: "legacy", keyring_configured: false });
  });
});
