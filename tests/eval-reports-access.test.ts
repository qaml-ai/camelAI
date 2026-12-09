import { afterEach, describe, expect, it, vi } from "vitest";
import { JWKS_RETRY_DELAYS_MS, verifyAccess } from "../workers/eval-reports/src/access";
import { createAccessJwt, jsonResponse } from "./helpers/access-jwt";

const teamDomain = "https://team.cloudflareaccess.com";
const certsUrl = `${teamDomain}/cdn-cgi/access/certs`;
const config = { teamDomain, aud: "eval-reports-aud" };

async function accessToken() {
  return createAccessJwt({
    aud: config.aud,
    email: "reviewer@example.com",
    exp: Math.floor(Date.now() / 1000) + 60,
    iss: teamDomain,
    sub: "reviewer",
  });
}

function request(token: string) {
  return new Request("https://evals.example.com/api/runs", {
    headers: { "Cf-Access-Jwt-Assertion": token },
  });
}

describe("eval reports Access verification", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("fetches the certs with no-store on every verification and never uses the Cache API", async () => {
    const real = await accessToken();
    // An app sharing the zone planted its own key, with the same kid, under the certs URL.
    const attacker = await accessToken();
    const match = vi.fn(async () => jsonResponse({ keys: [attacker.publicJwk] }));
    const put = vi.fn();
    vi.stubGlobal("caches", { default: { match, put } });
    const fetchMock = vi.fn(async () => jsonResponse({ keys: [real.publicJwk] }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(verifyAccess(request(attacker.token), config)).resolves.toBeNull();
    await expect(verifyAccess(request(real.token), config)).resolves.toEqual({
      email: "reviewer@example.com",
      commonName: undefined,
      subject: "reviewer",
    });

    expect(fetchMock.mock.calls).toEqual([
      [certsUrl, { cache: "no-store" }],
      [certsUrl, { cache: "no-store" }],
    ]);
    expect(match).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    ["a 503", () => Promise.resolve(new Response("unavailable", { status: 503 }))],
    ["a network error", () => Promise.reject(new TypeError("Network connection lost"))],
  ])("retries the certs after %s and admits a valid token", async (_label, failOnce) => {
    const real = await accessToken();
    const fetchMock = vi.fn(async () => jsonResponse({ keys: [real.publicJwk] }));
    fetchMock.mockImplementationOnce(failOnce).mockImplementationOnce(failOnce);
    vi.stubGlobal("fetch", fetchMock);

    await expect(verifyAccess(request(real.token), config)).resolves.toMatchObject({ subject: "reviewer" });
    expect(fetchMock).toHaveBeenCalledTimes(JWKS_RETRY_DELAYS_MS.length + 1);
  });

  it("rejects the token once every retry has failed", async () => {
    const real = await accessToken();
    const fetchMock = vi.fn(async () => new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(verifyAccess(request(real.token), config)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(JWKS_RETRY_DELAYS_MS.length + 1);
  });

  it("does not retry a 4xx from the certs endpoint", async () => {
    const real = await accessToken();
    const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(verifyAccess(request(real.token), config)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
