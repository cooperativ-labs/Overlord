# Railway production

[.railway/railway.ts](railway.ts) describes **Overlord / production**. The project
is `16825060-9441-490c-ab61-fc4e50ed9686` and the environment is
`156c6901-3134-4ecf-ba24-b10fe0d256f3`. The old `overlord-cloud` name was in
the authoring file. In production, the Racecar service and volume are already
absent, `postgres-volume` is 10,000 MB, and both `overlord-storage` and
`Postgres-PITR` are in Amsterdam. Existing backend variables use `preserve()`.
The state review on 2026-12-15 found no pending Railway configuration changes.

Contract impact: none. This configuration deploys the gateway and OAuth routes
defined in [ADR 0168](../contract/decisions/0168-hosted-mcp-gateway.md).

## Provision the gateway

Use Railway CLI 5.81.1, the version used to review the plan. Run these commands
from the committed release checkout. Authenticate with the production project
token (`RAILWAY_TOKEN`) or an authorized Railway CLI account. The application
release workflow runs uploads only. Infrastructure apply is a separate operation.

```bash
project=16825060-9441-490c-ab61-fc4e50ed9686
environment=156c6901-3134-4ecf-ba24-b10fe0d256f3
umask 077
mkdir -p .overlord/tmp
plan_dir="$(mktemp -d "$PWD/.overlord/tmp/mcp-railway-plan.XXXXXX")"
plan="$plan_dir/overlord-mcp.json"

OVERLORD_RAILWAY_BOOTSTRAP_MCP=1 railway config plan \
  --project "$project" --environment "$environment" --out "$plan" \
  > "$plan_dir/review.txt" && cat "$plan_dir/review.txt"
```

Before applying, confirm the command succeeded and the redacted review shows
**1 to add, 0 to change, 0 to destroy**, with only
`Create service overlord-mcp`. Confirm the live environment has no staged
changes. Keep the saved JSON private and share the redacted text for review.
Apply the exact reviewed artifact. If the Railway state or the committed
`.railway/` tree changes, regenerate and review the plan.

```bash
railway config apply --project "$project" --environment "$environment" --plan "$plan" --yes
```

Railway's IaC planner rejects first-time custom-domain registration. The
bootstrap flag omits the domain from the service creation plan. After creating
the service, register the declared domain on port 8080 and query its DNS status.

```bash
railway domain mcp.ovld.ai --port 8080 --service overlord-mcp \
  --project "$project" --environment "$environment"
railway domain status mcp.ovld.ai --service overlord-mcp \
  --project "$project" --environment "$environment"
railway config plan --project "$project" --environment "$environment"
```

The regular plan should now have zero changes. Confirm the domain target port
in Railway's domain status because IaC does not reconcile existing domain
ports. The Cloudflare operator can now add the exact CNAME and TXT records
issued by Railway for the `ovld.ai` zone. Set the CNAME to **DNS only** during
verification. [Railway domain setup](https://docs.railway.com/networking/domains/working-with-domains)

## Release and activate

Capture the current successful deployment IDs before uploading. Use the
[release procedure](../contract/releases/README.md) with its normal preflight.
The CI Railway job deploys both services from one checked-out SHA using its
production token. For the Railway step of a manual release, run both commands
from the same preflighted checkout.

```bash
sha="$(git rev-parse HEAD)"
yarn server:deploy -- --service overlord-backend --project "$project" \
  --environment "$environment" --ci --message "Release $sha"
yarn server:deploy -- --service overlord-mcp --project "$project" \
  --environment "$environment" --ci --message "Release $sha"

for service in overlord-backend overlord-mcp; do
  railway deployment list --project "$project" --environment "$environment" \
    --service "$service" --limit 5 --json
done
```

Verify both specific deployment IDs for the release reached `SUCCESS`.
Before activating the new issuer, verify TLS with
`curl --fail-with-body https://mcp.ovld.ai/health`. An unauthenticated
`POST https://mcp.ovld.ai/` should reach the backend through the gateway and
return 401 with the gateway's absolute resource metadata URL. A 502 indicates
the gateway could not reach its upstream.

| Service | Variable | Value or action |
| --- | --- | --- |
| `overlord-mcp` | `PORT` | `8080`, set by IaC and matched by the custom domain target |
| `overlord-mcp` | `OVERLORD_MCP_PUBLIC_URL` | `https://mcp.ovld.ai`, set by IaC |
| `overlord-mcp` | `OVERLORD_MCP_UPSTREAM_URL` | `http://${{overlord-backend.RAILWAY_PRIVATE_DOMAIN}}:8080`, set by IaC. Port 8080 is the live backend listener and the Dockerfile fallback |
| `overlord-backend` | `OVERLORD_MCP_ENABLED` | Confirm `true` |
| `overlord-backend` | `OVERLORD_WEBAPP_PUBLIC_URL` | Confirm `https://app.ovld.ai` for browser consent |
| `overlord-backend` | `OVERLORD_MCP_PUBLIC_URL` | Record the prior value or absence, then set `https://mcp.ovld.ai` only after the previous checks pass |

```bash
railway variable set OVERLORD_MCP_PUBLIC_URL=https://mcp.ovld.ai \
  --service overlord-backend --project "$project" --environment "$environment"
```

Verify the backend deployment triggered by the change reaches `SUCCESS`.
Check `/.well-known/oauth-protected-resource` and
`/.well-known/oauth-authorization-server` on `mcp.ovld.ai`. The resource,
issuer, registration, authorization, token and revocation URLs must point to
Railway on `mcp.ovld.ai`. Browser approval should reach
`https://app.ovld.ai/oauth/approve`. Verify OAuth registration, code exchange,
revocation and an authenticated read-only MCP tool on Railway. Check browser
sign-in and consent on the web deployment. The former web MCP, discovery and
OAuth protocol paths should return 410.

## Roll back the legacy route retirement

The retirement changes the release code and Vercel routing. Keep
`OVERLORD_MCP_PUBLIC_URL=https://mcp.ovld.ai` on both Railway services and keep
`OVERLORD_WEBAPP_PUBLIC_URL=https://app.ovld.ai` on the backend. The pre-retirement
release is commit `bffe8b61c72608c7b2921e03c01c7224109b560c`. If rollback is
necessary, restore the compatible Railway backend deployment
`c9ba2157-a635-4925-9504-2f4ac516a697`, then promote Vercel web deployment
`dpl_GZMQBNqK3XA2thBz21ogcU8or6J9` for the same commit. Verify the old app-origin challenge and
discovery and repeat the authenticated Railway smoke test. Roll back the
gateway only if needed, using `ed00c4e5-be9c-4bbe-9b40-c17c57327136`.

## Roll back gateway activation

Restore the captured backend `OVERLORD_MCP_PUBLIC_URL` value using
`railway variable set`. If it was absent, remove the setting:

```bash
railway variable delete OVERLORD_MCP_PUBLIC_URL \
  --service overlord-backend --project "$project" --environment "$environment"
```

Wait for the resulting backend deployment to succeed and verify discovery and
MCP at the restored resource. Restoring the legacy web connector also requires
the compatible web and backend releases above. If a binary rollback is needed, use Railway's
**Rollback** on the captured successful deployment for the affected service
and recheck the effective variables. During the first gateway rollout there
may be no previous gateway deployment. If the hostname must be withdrawn, the
Cloudflare operator restores the captured DNS state for the two added records
and the rollout operator removes the custom domain from `overlord-mcp`.
