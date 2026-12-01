# Scan login operations

The scan door issues a normal camelAI session for one dedicated member of a disposable team and workspace. A credential expires after 15 minutes and redeems once. The client follows a `303` to `/` with camelAI's usual signed session cookie.

## Enable an engagement

Use `SCAN_HOST` for the public hostname in `WORKER_BASE_URL`. Scanner requests, follow-up navigation, and operator MCP calls all use this host.

1. Deploy the main app code to the intended Cloudflare Worker Custom Domain. Set a distinct random `SCAN_LOGIN_ADMIN_TOKEN` secret on that Worker to enable `/api/admin/scan-login/mcp` on the HTTPS host in `WORKER_BASE_URL`. The operator client reads this token from its environment and supports the deployment's existing Cloudflare Access credentials.
2. Create the dedicated account. Save the `account.id` from the result. Create provisions an org and one workspace, with the scan user as a member. Keep engagement data and connections in that workspace.

   ```sh
   bun scripts/scan-login-admin.ts "https://$SCAN_HOST" create "Engagement name"
   ```

3. Deploy a dedicated ingress Worker for this host. Attach the **Workers Route** `HOST/__scan/login*` in front of the app's existing Worker Custom Domain. Use a different Worker name per deployment. The wildcard matches URLs with a query string.

   For a separate handoff destination, set `SCAN_ORIGIN_HOST` to a second Worker Custom Domain on the **same app Worker deployment**. Keep this hostname outside the scan ingress route. Set `SCAN_LOGIN_ORIGIN` to that bare hostname on both Workers. The app still uses `WORKER_BASE_URL` for the session cookie and MCP. Omit `SCAN_LOGIN_ORIGIN` on both Workers only when you have verified that same-host fetches reach the app Worker for this deployment. A fetch that returns to the ingress is rejected as a Worker subrequest.

   Preserve existing Access policies on the public route and follow-up app requests. Apply equivalent protection to any separate origin hostname reachable by clients. For Worker-level Access, verify that the ingress has equivalent protection before using the route. If the scanner cannot satisfy the public host's policy, leave the door disabled there. [Workers Routes and Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#interaction-with-routes) · [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)

   ```sh
   bunx --no-install wrangler deploy -c workers/scan-login/wrangler.jsonc --name "$SCAN_EDGE_WORKER" \
     --route "$SCAN_HOST/__scan/login*" --var "SCAN_LOGIN_ORIGIN:$SCAN_ORIGIN_HOST"
   bunx --no-install wrangler secret put SCAN_LOGIN_SECRET -c workers/scan-login/wrangler.jsonc --name "$SCAN_EDGE_WORKER"
   ```

   This command sets the ingress variable. Set the matching app variable through the app's deployment configuration. For verified same-host setups, omit the `--var` flag.

4. Verify the ingress settings before minting a credential. Keep Workers invocation logs, traces, Logpush and tail consumers off for the ingress Worker. Check zone request logs, WAF and Access events, redirects, and any other capture that sees the original URL. For HTTP Request Logpush, select `ClientRequestPath` in place of `ClientRequestURI`, or exclude the scan route. Keep request and response body capture off for the scan admin MCP endpoint. Check alternate app ingress and preview aliases. Send a well-formed, unissued dummy token through the public hostname from the authorized egress IP. Confirm the handoff reaches the intended app Worker at `/__scan/login` with an empty query. Check the response headers and body, logs, and traces for the dummy value, including Access redirects and errors. Enable the app door only after these checks pass. Keep the client target URL private. [Cloudflare HTTP request log fields](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/zone/http_requests/)

5. Set the bindings below. Keep the existing `WORKER_BASE_URL` set to the intended HTTPS app host. Deployments using camelAI's Cloudflare Access or Pomerium identity-provider configuration keep the door disabled. The scan team must have enterprise SSO disabled.

   | Binding | Location | Value |
   | --- | --- | --- |
   | `SCAN_LOGIN_ADMIN_TOKEN` | App Worker secret | Separate credential for the scan admin MCP endpoint |
   | `SCAN_LOGIN_SECRET` | Ingress and app Worker secrets | Same value on both Workers, generated from at least 32 random bytes and unique to the deployment |
   | `SCAN_LOGIN_USER` | App Worker variable | Dedicated `account.id` from create |
   | `SCAN_LOGIN_IPS` | App Worker variable | Comma-separated exact egress IPv4 addresses, optionally suffixed with `/32` |
   | `SCAN_LOGIN_ORIGIN` | Ingress and app Worker variables | Optional matching bare hostname for the separate handoff destination, with no scheme, port, path, or query |

6. After enabling the door, redeem a disposable token through the public hostname from the authorized egress IP. Check for a `303` to `/`, the usual session cookie for the public hostname, and a follow-up request authenticated as the dedicated account. Check that a repeat redemption returns `403`.

The ingress rejects requests marked `CF-Worker` before signing. It reads Cloudflare's `CF-Connecting-IP` on the public request, strips the query, and forwards only the URL-derived host, the client IP, the keyed token hash, and an HMAC over the IP and hash. The app enforces the allowlist from the authenticated handoff. Cloudflare still sees the original client URL before Worker execution, so the logging check in step 4 is required. [Cloudflare request IP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip)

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

4. Clear `SCAN_LOGIN_USER`, `SCAN_LOGIN_IPS`, and `SCAN_LOGIN_SECRET` on the app. Remove the ingress route and secret after all issued URLs have expired and the client has removed its target. If you set `SCAN_LOGIN_ORIGIN`, clear it on both Workers and remove any Custom Domain created solely for the handoff. Unset `SCAN_LOGIN_ADMIN_TOKEN` when operator access is no longer needed.
