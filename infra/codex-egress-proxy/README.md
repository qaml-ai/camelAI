# Codex subscription egress proxy

Provides a stable non-Cloudflare egress IP for ChatGPT/Codex subscription
inference. The main Worker sends Codex Responses traffic to authenticated
Caddy, which passes it to a private Bun inference relay. The relay reads and
reconstructs each request before opening the upstream connection from AWS;
this removes Cloudflare request framing and headers instead of transparently
forwarding them. Device authorization and OAuth token requests continue to call
`auth.openai.com` directly.

Production resources (AWS account `904534089871`, `us-west-2`):

- EC2: `camelai-codex-egress` (`t4g.nano`), termination protection enabled
- Elastic IP: `54.69.172.210`
- Security group: `camelai-codex-egress` (TCP/443 only; no SSH)
- IAM role/profile: `camelai-codex-egress` (SSM plus read-only access to its token)
- Secrets Manager: `camelai/codex-egress/proxy-token`
- DNS-only hostname: `codex-egress.camelai.dev`

The proxy accepts only `/backend-api/codex/*`, requires
`X-CamelAI-Proxy-Token`, strips that header before forwarding, and discards
access logs. The corresponding Worker secret is `OPENAI_CODEX_PROXY_TOKEN`.

## Operations

Use AWS Systems Manager Session Manager; do not open SSH. Useful checks:

```bash
aws ssm start-session --region us-west-2 --target <instance-id>
sudo systemctl status camelai-codex-egress
sudo systemctl status camelai-codex-inference-relay
sudo docker logs camelai-codex-egress
sudo docker logs camelai-codex-inference-relay
curl https://codex-egress.camelai.dev/healthz
```

Both containers share the private `camelai-codex-egress` Docker network. The
relay publishes no host port and accepts only the Codex Responses path and its
private health check. Caddy remains the only public listener and enforces the
proxy token.

The example Caddyfile and systemd units in this directory are the canonical
machine configuration; replace `PROXY_HOSTNAME` before installing them.

### Rotate the proxy token

Never print the token or enable request/header logging. Caddy reads the token
from `proxy.env`. Restarting the service alone does not fetch it from Secrets
Manager.

1. Store the new token in Secrets Manager at `camelai/codex-egress/proxy-token`.
2. Through SSM, replace only `PROXY_TOKEN` in
   `/opt/camelai-codex-egress/proxy.env` with the current Secrets Manager value.
   Preserve all other variables, mode `0600` and ownership `root:root`.
3. Through SSM, run `sudo systemctl restart camelai-codex-egress.service`.
4. Update `OPENAI_CODEX_PROXY_TOKEN` on both Workers, `chiridion-app` and
   `chiridion-app-staging`.
5. POST to `https://codex-egress.camelai.dev/backend-api/codex/responses`
   without a ChatGPT login. With the current token in `X-CamelAI-Proxy-Token`,
   expect `401 {"detail":"Unauthorized"}` from ChatGPT. With no token or the
   old token, expect `403 Forbidden` from Caddy.

An unexpected `403 Forbidden` on ChatGPT subscription runs usually means the
Worker and Caddy have different proxy tokens.
