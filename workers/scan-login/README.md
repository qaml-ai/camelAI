# Scan login operations

The scan door issues a normal camelAI session for one dedicated member of a disposable team and workspace. A credential expires after 15 minutes and redeems once. The client follows a `303` to `/` with camelAI's usual signed session cookie.

## Enable an engagement

1. Deploy the main app code to the intended Cloudflare Worker Custom Domain. Set a distinct random `SCAN_LOGIN_ADMIN_TOKEN` secret on that Worker to enable `/api/admin/scan-login/mcp` on the HTTPS host in `WORKER_BASE_URL`. The operator client reads this token from its environment and supports the deployment's existing Cloudflare Access credentials.
2. Create the dedicated account. Save the `account.id` from the result. Create provisions an org and one workspace, with the scan user as a member. Keep engagement data and connections in that workspace.

   ```sh
   bun scripts/scan-login-admin.ts "https://$SCAN_HOST" create "Engagement name"
   ```

3. Deploy a dedicated ingress Worker for this host. Attach the **Workers Route** `HOST/__scan/login*` in front of the app's existing Worker Custom Domain. Use a different Worker name per deployment. The wildcard matches URLs with a query string. Preserve any existing Access policies on the public route and follow-up app requests. For Worker-level Access, verify that the ingress has equivalent protection before using the route. If the scanner cannot satisfy the host's policy, leave the door disabled there. [Workers Routes and Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#interaction-with-routes) · [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)

   ```sh
   bunx --no-install wrangler deploy -c workers/scan-login/wrangler.jsonc --name "$SCAN_EDGE_WORKER" --route "$SCAN_HOST/__scan/login*"
   bunx --no-install wrangler secret put SCAN_LOGIN_SECRET -c workers/scan-login/wrangler.jsonc --name "$SCAN_EDGE_WORKER"
   ```

4. Verify the ingress settings before minting a credential. Keep Workers invocation logs, traces, Logpush and tail consumers off for the ingress Worker. Check zone request logs, WAF and Access events, redirects, and any other capture that sees the original URL. For HTTP Request Logpush, select `ClientRequestPath` in place of `ClientRequestURI`, or exclude the scan route. Keep request and response body capture off for the scan admin MCP endpoint. Check alternate app ingress and preview aliases and use only the configured hostname. Send a dummy token through the real hostname from the authorized egress IP. Check the response headers and body, logs, and traces for the dummy value, including Access redirects and errors. Enable the app door only after these checks pass. Keep the client target URL private. [Cloudflare HTTP request log fields](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/zone/http_requests/)

5. Set the bindings below. Keep the existing `WORKER_BASE_URL` set to the intended HTTPS app host. Deployments using camelAI's Cloudflare Access or Pomerium identity-provider configuration keep the door disabled. The scan team must have enterprise SSO disabled.

   | Binding | Location | Value |
   | --- | --- | --- |
   | `SCAN_LOGIN_ADMIN_TOKEN` | App Worker secret | Separate credential for the scan admin MCP endpoint |
   | `SCAN_LOGIN_SECRET` | Ingress and app Worker secrets | Same value on both Workers, generated from at least 32 random bytes and unique to the deployment |
   | `SCAN_LOGIN_USER` | App Worker variable | Dedicated `account.id` from create |
   | `SCAN_LOGIN_IPS` | App Worker variable | Comma-separated exact egress IPv4 addresses, optionally suffixed with `/32` |

The ingress reads Cloudflare's `CF-Connecting-IP` on the public request and rejects Worker subrequest identities. It strips the query and forwards only the URL-derived host, the client IP, the keyed token hash, and an HMAC over the IP and hash. The app enforces the allowlist from the authenticated handoff. Cloudflare still sees the original client URL before Worker execution, so the logging check in step 4 is required. [Cloudflare request IP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip)

## Mint and revoke

With `SCAN_LOGIN_ADMIN_TOKEN` available in the environment, run this command using a private directory and a new filename.

```sh
bun scripts/scan-login-admin.ts "https://$SCAN_HOST" mint /private/path/scan-token
```

The script writes a mode `0600` file and prints the 12-character hash prefix. Supply `https://HOST/__scan/login?t=TOKEN` to the client over its credential channel. Remove the local token file after the handoff. The mint tool returns the token once in MCP structured content. Use a client that keeps tool responses private.

```sh
bun scripts/scan-login-admin.ts "https://$SCAN_HOST" list
bun scripts/scan-login-admin.ts "https://$SCAN_HOST" revoke HASH_PREFIX
```

The User Durable Object holds the keyed hashes in `scan_login_tokens`. Successful redemption commits the token deletion and the session issuance audit row together. The audit records user ID, signed client IP, issuance time, and the 12-hex prefix. The ordinary signed session remains in the cookie.

## Rotate or remove

1. Disable the door by clearing the app's allowlist or unsetting its `SCAN_LOGIN_SECRET`. Keep the ingress route in place while outstanding target URLs are still in circulation.
2. For rotation, set the same fresh secret on both Workers, repeat the logging check, and enable the allowlist again. Revoke outstanding credentials by prefix while the account is active. Use a fresh admin bearer when rotating operator access.
3. After the engagement, remove the account to invalidate its signed sessions and pending tokens, remove its profile and membership, and archive its workspace and org. Clean up any test apps or other published resources using normal admin operations. Turning off token mint and redemption alone leaves existing sessions valid for their normal lifetime.

   ```sh
   bun scripts/scan-login-admin.ts "https://$SCAN_HOST" remove "Engagement name"
   ```

4. Clear `SCAN_LOGIN_USER`, `SCAN_LOGIN_IPS`, and `SCAN_LOGIN_SECRET` on the app. Remove the ingress route and secret after all issued URLs have expired and the client has removed its target. Unset `SCAN_LOGIN_ADMIN_TOKEN` when operator access is no longer needed.
