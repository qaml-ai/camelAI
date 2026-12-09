/**
 * Cloudflare Access JWT validation for the eval reports service. Access fronts the
 * evals hostname and stamps each allowed request with a signed JWT in
 * Cf-Access-Jwt-Assertion; we re-validate it at the worker so the API cannot be
 * reached with a bare workers.dev URL or a misconfigured route.
 *
 * Self-contained RS256 verifier modeled on workers/main/src/helpers/proxy-auth-core.ts;
 * kept local so this worker has no dependency on the main worker's auth stack.
 *
 * The JWKS is fetched on every verification and never kept in `caches.default`:
 * deployed apps on *.apps.camelai.dev share this zone and may be able to write that
 * cache, and this worker has no secret to sign entries with. The viewer's traffic is
 * light enough for one certs fetch per request.
 */

interface Jwk extends JsonWebKey {
	kid?: string;
}

export interface AccessConfig {
	/** Team domain, e.g. "https://qaml.cloudflareaccess.com". Also the JWT issuer. */
	teamDomain: string;
	/** Access application AUD tag. */
	aud: string;
}

export interface AccessIdentity {
	email?: string;
	/** Service-token client id (Access sets `common_name` for service-token auth). */
	commonName?: string;
	subject?: string;
}

function base64urlDecode(value: string): Uint8Array<ArrayBuffer> {
	const padded = value.replace(/-/g, "+").replace(/_/g, "/");
	const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
	return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function decodeJwtPart<T>(part: string): T {
	return JSON.parse(new TextDecoder().decode(base64urlDecode(part))) as T;
}

/**
 * Waits before each retry of a failed certs fetch. With no cache in front of the
 * certs, a blip on Access's side would otherwise turn a valid caller (say, the
 * second upload of a report) into a 403.
 */
export const JWKS_RETRY_DELAYS_MS = [100, 300];

async function loadJwks(jwksUrl: string): Promise<{ keys?: Jwk[] }> {
	for (let attempt = 0; ; attempt += 1) {
		let response: Response | undefined;
		let networkError: unknown;
		try {
			// no-store: never read the keys through this zone's HTTP cache either.
			response = await fetch(jwksUrl, { cache: "no-store" });
		} catch (error) {
			networkError = error;
		}
		if (response?.ok) return (await response.json()) as { keys?: Jwk[] };

		const failure = response
			? new Error(`Access certs fetch failed (${response.status})`)
			: networkError instanceof Error
				? networkError
				: new Error(String(networkError));
		// A network error or 5xx may clear on retry; a 4xx will not.
		const delay = response && response.status < 500 ? undefined : JWKS_RETRY_DELAYS_MS[attempt];
		if (delay === undefined) throw failure;
		await new Promise((resolve) => setTimeout(resolve, delay));
	}
}

/**
 * Validate the Access JWT on a request. Returns the caller identity, or null when
 * the token is missing or invalid (caller should respond 403).
 */
export async function verifyAccess(
	request: Request,
	config: AccessConfig,
): Promise<AccessIdentity | null> {
	const token = request.headers.get("cf-access-jwt-assertion");
	if (!token) return null;
	try {
		const payload = await verifyAccessJwt(token, config);
		return {
			email: typeof payload.email === "string" ? payload.email : undefined,
			commonName:
				typeof payload.common_name === "string" ? payload.common_name : undefined,
			subject: typeof payload.sub === "string" ? payload.sub : undefined,
		};
	} catch (error) {
		console.warn("Access JWT validation failed:", error);
		return null;
	}
}

async function verifyAccessJwt(
	token: string,
	config: AccessConfig,
): Promise<Record<string, unknown>> {
	const issuer = config.teamDomain.replace(/\/+$/, "");
	if (!issuer || !config.aud) {
		throw new Error("CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD are not configured");
	}
	const [encodedHeader, encodedPayload, encodedSignature] = token.split(".");
	if (!encodedHeader || !encodedPayload || !encodedSignature) {
		throw new Error("Malformed Access JWT");
	}
	const header = decodeJwtPart<{ alg?: string; kid?: string }>(encodedHeader);
	if (header.alg !== "RS256" || typeof header.kid !== "string") {
		throw new Error("Unsupported Access JWT");
	}

	const jwksUrl = `${issuer}/cdn-cgi/access/certs`;
	const jwks = await loadJwks(jwksUrl);
	const jwk = jwks.keys?.find((key) => key.kid === header.kid);
	if (!jwk) throw new Error("Access signing key was not found");

	const key = await crypto.subtle.importKey(
		"jwk",
		jwk,
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["verify"],
	);
	const valid = await crypto.subtle.verify(
		"RSASSA-PKCS1-v1_5",
		key,
		base64urlDecode(encodedSignature),
		new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
	);
	if (!valid) throw new Error("Access JWT signature is invalid");

	const payload = decodeJwtPart<Record<string, unknown>>(encodedPayload);
	const now = Math.floor(Date.now() / 1000);
	if (payload.iss !== issuer) throw new Error("Access JWT issuer is invalid");
	if (typeof payload.exp !== "number" || payload.exp <= now) {
		throw new Error("Access JWT is expired");
	}
	if (typeof payload.nbf === "number" && payload.nbf > now) {
		throw new Error("Access JWT is not active yet");
	}
	const audiences = Array.isArray(payload.aud)
		? payload.aud
		: typeof payload.aud === "string"
			? [payload.aud]
			: [];
	if (!audiences.includes(config.aud)) {
		throw new Error("Access JWT audience is invalid");
	}
	return payload;
}
