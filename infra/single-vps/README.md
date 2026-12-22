# Single-VPS Deployment

The VPS serves the Platform SPA and its remotes from nginx. The default browser
entry for controlled tests is `http://<vps-ip>:8080`. `PUBLIC_PORT` selects the
published port. Use HTTPS for real credentials and set `PUBLIC_GATEWAY_URL`
to the public origin used for [browser sign-in](../../docs/ADR/single-sign-on.md#原生客户端浏览器授权).
Nginx forwards API traffic to Gateway. Chat reaches the internal Runtime server,
which uses Sandbox for isolated execution. Tools owns search and durable media jobs.
Telemetry stores RUM in PostgreSQL and reads traces from ClickHouse via the
observability stack.

The [Compose manifest](docker-compose.prod.yml) owns service names, image tags,
ports and volumes. The [nginx configuration](nginx.conf) owns public routing.
The VPS pulls built images from the selected registry. For Kubernetes, use the
[production overlay guide](../k8s/overlays/prod/README.md).

## Files in this directory

| File                       | Purpose                                                                          |
| -------------------------- | -------------------------------------------------------------------------------- |
| `docker-compose.prod.yml`  | Full stack definition, including one-shot DB migration jobs                      |
| `nginx.conf`               | Web server config (baked into `web` image)                                       |
| `Dockerfile.web`           | Builds the nginx + frontend dist image                                           |
| `Dockerfile.db-init`       | Builds the one-shot schema migrator image                                        |
| `postgres-init.sh`         | Shell script run by `db-init` container (baked into image)                       |
| `secrets.sops.env.example` | Template for the operator secrets you hand-manage                                |
| `secrets.sops.env`         | SOPS-encrypted operator secrets (committed; you create it once)                  |
| `ai-gateway.secrets.sops.env.example` | Template for the AI Gateway encryption key                          |
| `ai-gateway.secrets.sops.env` | SOPS-encrypted AI Gateway-owned key (committed ciphertext)                  |
| `render-env.sh`            | Runs on the VPS: generates internal secrets + decrypts operator secrets → `.env` |
| `reset-application-data.sh` | Deletes every Compose datastore; the next deploy rebuilds migrations and seeds  |
| `bootstrap.sh`             | Install Docker + sops/age + generate age key on a fresh VPS (run once, on VPS)   |
| `deploy.sh`                | Push config + restart containers (run from laptop / CI)                          |

### Secrets model

See the [operations decision](../../docs/ADR/operations.md).

The VPS assembles its own compose `.env` from three disjoint sources — you only hand-manage the middle-column "operator" secrets:

| Bucket | Who sets it | Where it lives |
| --- | --- | --- |
| `IMAGE_REGISTRY` / `IMAGE_TAG` / `PUBLIC_PORT` / `PUBLIC_GATEWAY_URL` | CI / `deploy.sh` | passed in the environment |
| Database passwords + per-service `*_INTERNAL_API_TOKEN` credentials + `TOOL_APPROVAL_SECRET` + `STORAGE_SIGNING_KEY` | **auto-generated on the VPS** | `.env.secrets` (0600, VPS-only, never in git) |
| super-admin login, `EXA_API_KEY` / `TAVILY_API_KEY`, `ACCESS_TOKEN_SECRET`, `ADMIN_SECRET_KEY` | **you** | `secrets.sops.env` (SOPS-encrypted, committed) |
| Optional [Feishu inspection reports](../../docs/微服务/runtime.md) | **you** | Set `RUNTIME_I18N_APP_ID` and `RUNTIME_I18N_APP_SECRET` in `secrets.sops.env` (SOPS-encrypted, injected into the Runtime server only). |
| `AI_GATEWAY_SECRET_KEY`, seed-only `ARK_API_KEY` | **you** | `ai-gateway.secrets.sops.env` (SOPS-encrypted, committed) |

---

## First-time setup (≤ 1 hour, mostly waiting)

### 0. Prerequisites

- A VPS with public IP. Recommended: 4C4G 3M, any cloud (Aliyun / Tencent / 火山引擎 / Vultr / Hetzner). Cost: ¥38–¥99/year.
- SSH key set up on the VPS (paste your `~/.ssh/id_*.pub` into `~/.ssh/authorized_keys` during cloud-console setup, OR use the cloud console's built-in key uploader).
- GitHub repo with the build-images workflow run at least once (so images exist in GHCR).

### 1. Bootstrap the VPS (run on the VPS, as root)

```bash
ssh root@<vps-ip>
curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/main/infra/single-vps/bootstrap.sh | bash
```

This installs Docker + `sops` + `age`, opens the OS firewall for port 8080, and generates the VPS's age keypair. It prints the **age public key** at the end — copy it, you'll need it in step 3. Idempotent.

### 2. Open the port in the cloud security group

OS firewall ≠ cloud security group. Go to your cloud console:

- **Aliyun 轻量** → 防火墙 → 添加规则 → TCP 8080
- **腾讯云 Lighthouse** → 防火墙 → 添加规则 → TCP 8080
- **火山引擎 ECS** → 安全组 → 入方向 → TCP 8080
- **Vultr / Hetzner** → no security group by default; OS firewall is enough

### 3. Configure operator secrets (run on your laptop, ONE time)

The deploy script generates independent `KNOWLEDGE_MCP_GRANT_KEY` and `CANVAS_MCP_GRANT_KEY` entries in `.env.secrets`. Only the Chat and Canvas servers and Knowledge receive the first key. Only the Canvas server receives the second. Back up the Admin database before migration `v1.0.0.2`, which removes the retired plugin catalog and all workspace installations. Drain active sessions for the coordinated host and Runtime protocol change.

You only manage a handful of secrets. database passwords etc. are generated on the VPS automatically. Install `sops` + `age` locally (`brew install sops age`), then:

```bash
cd /path/to/monorepo

# a) Generate an OFFLINE recovery key (keep recovery.key somewhere safe — a
#    password manager / offsite backup — NOT in this repo). Lets you rebuild a
#    lost VPS and still decrypt ADMIN_SECRET_KEY etc.:
age-keygen -o recovery.key            # prints its public key; back up recovery.key

# b) Put BOTH public keys into .sops.yaml — the VPS key (printed by bootstrap.sh)
#    and the recovery key from step (a):
$EDITOR .sops.yaml                    # replace the two age1REPLACE... placeholders

# c) Create the encrypted operator secrets from the template:
cp infra/single-vps/secrets.sops.env.example /tmp/s.env
$EDITOR /tmp/s.env        # fill in SUPER_ADMIN_PASSWORD, EXA_API_KEY, TAVILY_API_KEY, etc.
sops --encrypt --input-type dotenv --output-type dotenv /tmp/s.env \
  > infra/single-vps/secrets.sops.env
shred -u /tmp/s.env

# d) Create AI Gateway's independently owned encryption-key ciphertext:
cp infra/single-vps/ai-gateway.secrets.sops.env.example /tmp/ai-gateway.env
$EDITOR /tmp/ai-gateway.env
sops --encrypt --input-type dotenv --output-type dotenv /tmp/ai-gateway.env \
  > infra/single-vps/ai-gateway.secrets.sops.env
shred -u /tmp/ai-gateway.env

# e) Commit the ciphertexts — recovery.key stays OUT of git:
git add .sops.yaml infra/single-vps/secrets.sops.env infra/single-vps/ai-gateway.secrets.sops.env
git commit -m "chore(single-vps): operator secrets"
```

Edit later with `sops infra/single-vps/secrets.sops.env` or
`sops infra/single-vps/ai-gateway.secrets.sops.env`, according to ownership.

> `IMAGE_REGISTRY` is not a secret — you pass it to `deploy.sh` (step 5) or CI derives it automatically.

### 4. Trigger CI to build the images (if not already)

```bash
just push origin main
# wait ~5 minutes — watch GitHub Actions → build-images go green
```

The registry contains one image per backend service declared in
[services.yaml](../../services.yaml), plus `web`, `db-init`, `sandbox-runtime`
and `sandbox-proxy`.

### 5. Deploy (run on your laptop)

The [service baselines](../../docs/开发规范/database-migrations.md) initialize
empty databases. On subsequent deploys, `db-init` verifies recorded steps and
applies pending steps. Any mismatch stops deployment. Tools runs the official
World setup before accepting jobs. Verify [Tools readiness](../../docs/ADR/durable-execution.md#部署与切换)
and the other service probes before opening traffic.

```bash
IMAGE_REGISTRY=ghcr.io/<owner>/<repo> ./infra/single-vps/deploy.sh root@<vps-ip>
```

Output ends with the URL to open in a browser.

Keep `RESET_DATA=false` on normal deployments. A complete reinstall requires
explicit authorization. Use the [reset workflow](#recreate-all-application-data-from-seeds)
for that operation. Storage uses the `storage` PostgreSQL database and role,
with `storage_data` mounted at `/data/assets`.

For an application rollback verified to accept the current schema, keep the migration image pinned to the release that owns that schema:

```bash
IMAGE_TAG=<compatible-previous-app-sha> DB_INIT_IMAGE_TAG=<current-schema-sha> \
IMAGE_REGISTRY=ghcr.io/<owner>/<repo> ./infra/single-vps/deploy.sh root@<vps-ip>
```

`DB_INIT_IMAGE_TAG` defaults to `IMAGE_TAG` on ordinary deployments. It separates business schema setup only; Workflow World version requirements remain independent. Upgrade verification, backups, recovery and data backfills follow the [database migration specification](../../docs/开发规范/database-migrations.md).

---

## Mirror images to a domestic registry

This deployment uses Aliyun. Set the following GitHub Actions variables and
secrets for an OCI registry accessible from the VPS.

| Type | Name | Value |
| --- | --- | --- |
| Variable | `MIRROR_HOST` | Registry hostname, without a URL scheme |
| Variable | `MIRROR_NAMESPACE` | Namespace containing the service repositories |
| Variable | `IMAGE_REGISTRY` | The same host and namespace joined with `/` |
| Secret | `MIRROR_USERNAME` | Registry account username |
| Secret | `MIRROR_PASSWORD` | Registry access credential |

Run `docker login <registry-host>` interactively as the VPS deployment user.
The [build workflow](../../.github/workflows/build-images.yml) publishes the
immutable release to GHCR. The [mirror workflow](../../.github/workflows/mirror-images.yml)
copies rebuilt images and retags unchanged digests in the target registry.

### Recover a failed cross-region mirror

Cross-region transfers to a domestic registry can fail on authentication resets,
HTTP/2 protocol errors, or interrupted blob copies. Inspect the failing job, then
use the repository command documented in
[`scripts/README.md`](../../scripts/README.md#registry-mirror-recovery) from a
machine whose Docker client is already logged in to the target registry:

```bash
just publish-images
```

This requires a clean worktree, verifies that the tag names current HEAD, compares
the immutable GHCR and domestic-registry digests, and updates `main` only after
every requested image matches exactly. The matching `build-images` run must finish
before this command. The project GHCR and Aliyun repository prefixes are fixed by
the command; Docker's credential store still owns authentication. Pass explicit
service names to resume a known subset. Never
place registry passwords in the command, repository, shell history, or CI logs.
If the mirror workflow failed, automatic deployment is skipped. After verifying
the full release and the matching `main` commit, dispatch
[the deployment workflow](../../.github/workflows/deploy-single-vps.yml)
with the immutable tag and `reset_data=false`. Verify `/healthz`, service
readiness and the pinned sandbox image after pruning.

---

## Updating after code changes

### Automatic deployment from main

Set these GitHub **Secrets** once (Settings → Secrets and variables → Actions):

| Secret        | Value                                                                            |
| ------------- | -------------------------------------------------------------------------------- |
| `VPS_HOST`    | `<vps-ip>`                                                                       |
| `VPS_USER`    | `root` (or whichever user)                                                       |
| `VPS_SSH_KEY` | Full private key (multi-line, starts with `-----BEGIN OPENSSH PRIVATE KEY-----`) |

> No `VPS_ENV_FILE` and no age key in CI: the encrypted `secrets.sops.env` rides along in the repo and is decrypted **on the VPS** (which owns the age private key). CI only needs SSH access.

And optionally these **Variables**:

| Variable             | Default                           |
| -------------------- | --------------------------------- |
| `PUBLIC_PORT`        | `8080`                            |
| `PUBLIC_GATEWAY_URL` | `http://<VPS_HOST>:<PUBLIC_PORT>` |
| `DEPLOY_DIR`         | `/opt/monorepo`                   |
| `IMAGE_REGISTRY`     | (auto-derived from repo)          |

For a release triggered by `just push origin main`, GitHub Actions runs the following jobs.

1. `build-images.yml` runs backend/frontend/tooling/contract gates, builds only affected images, retags unchanged digests, and verifies a complete immutable GHCR release.
2. `mirror-images.yml` copies only rebuilt images to the optional operator registry and retags unchanged images without uploading their layers.
3. `deploy-single-vps.yml` reads the exact commit and tag from the release artifact, then SSH's to the VPS and deploys only after publication succeeds.
4. Deployment waits for public health and the sandbox health check, then
   [cleans up superseded tags](prune-images.sh). It verifies that every current
   tag still resolves to the same image ID and probes sandbox readiness again.

The cleanup reads the exact image names from Compose and includes the on-demand
`sandbox-runtime` even when no sandbox container exists. It removes only unused
`sha-<eight hex digits>` tags of these application repositories. Current tags,
a separately pinned `db-init`, references from running or stopped containers,
other repositories and operator tags are preserved. Use the registry for rollback.
A shared image ID alone cannot guarantee that Docker keeps a particular tag.

### Deploy a verified release manually

Run the deployment workflow on the matching commit. Use the immutable image
tag from its successful build and keep the reset option disabled.

```bash
gh workflow run deploy-single-vps.yml --ref main -f "tag=sha-$(git rev-parse --short=8 HEAD)" -f reset_data=false
```

---

## Day-2 operations

### Canonical maintenance access

The current passwordless maintenance entry point is:

```bash
ssh ubuntu@124.222.245.5
cd /opt/monorepo
```

Use direct SSH for read-only diagnosis and explicitly authorized reset-only
operations that must leave the stack stopped. Normal releases still go through
the deployment workflow.

From the repository root, the canonical reset-only command is:

```bash
just reset vps
```

It targets `ubuntu@124.222.245.5:/opt/monorepo`, synchronizes the reset owner,
deletes every Compose volume and leaves the stack stopped for the next deploy.
It does not prune or delete Docker images, so cached release and sandbox images
remain available without another large transfer.
Override the target with `just reset vps user@host`, `VPS_REMOTE`, or
`VPS_DEPLOY_DIR`. The equivalent local reconstruction is `just reset dev`.

### Recreate all application data from seeds

Only after explicit user authorization, verify that local HEAD matches the
published release on main. Then run the deployment workflow with that tag.

```bash
gh workflow run deploy-single-vps.yml --ref main \
  -f "tag=sha-$(git rev-parse --short=8 HEAD)" \
  -f reset_data=true
```

This destroys every project datastore and volume, then rebuilds AI Gateway providers,
IAM login identity and all service schemas from the selected immutable release.
Observe the resulting deployment through health checks.

### Look at what's running

```bash
ssh ubuntu@<vps-ip>
cd /opt/monorepo
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs --tail=80 gateway
```

### Restart one service

```bash
docker compose -f docker-compose.prod.yml restart gateway
```

### Backup Postgres

```bash
docker exec monorepo-postgres sh -c 'exec pg_dumpall -U workflow' > backup-$(date +%F).sql
```

### Cold backup of persistent volumes

Stop writes and drain jobs first. The following commands assume the default
Docker data root, the `monorepo` Compose project and a private backup directory.
Use an account with read access to the volumes. Keep the VPS secrets in a
separate secure backup. The sandbox egress socket is recreated at startup.

```bash
umask 077
docker compose -f docker-compose.prod.yml stop
tar czf "/backup/monorepo-$(date +%Y%m%d-%H%M%S).tar.gz" -C /var/lib/docker/volumes \
    monorepo_postgres_data monorepo_redis_data monorepo_storage_data \
    monorepo_clickhouse_data monorepo_clickhouse_logs
docker compose -f docker-compose.prod.yml start
```

---

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `connection refused` from your laptop | Cloud security group port not open | Open `PUBLIC_PORT` in the cloud console |
| `502 Bad Gateway` from nginx | Backend pod still booting / crashed | `docker compose -f docker-compose.prod.yml logs gateway` |
| `db-init` stuck | Postgres still initializing | First boot can take 30–60 s; if longer, check `docker compose -f docker-compose.prod.yml logs postgres` |
| Backend containers CrashLoopBackoff | Postgres role password out of sync with `.env.secrets` | Re-run `deploy.sh` (or `bash render-env.sh && docker compose -f docker-compose.prod.yml up -d`) so `db-init` reconciles roles from the persisted `.env.secrets` |
| Authenticated API requests repeatedly return 401 | Expired session or inconsistent Gateway and IAM configuration | Check the Gateway and IAM logs for authentication errors. Verify both services use the same rendered secret reference in the [Compose manifest](docker-compose.prod.yml). |
| `render-env.sh` fails: age key not found | VPS not bootstrapped / key deleted | Re-run `bootstrap.sh` on the VPS; it regenerates `age.key` and reprints the public key (re-encrypt `secrets.sops.env` if the key changed) |
| `render-env.sh` fails: sops decrypt error | `.sops.yaml` public key ≠ the VPS's age key | Ensure `.sops.yaml` has the exact public key from `bootstrap.sh`, then `sops updatekeys infra/single-vps/secrets.sops.env` and redeploy |
| Pulling images is slow / fails | GHCR rate limit (free tier) | Sign in: `docker login ghcr.io -u <github-user>` (use a PAT with `read:packages`) |
| Out of memory under load | 4G RAM tight | Drop Postgres `shared_buffers`; lower telemetry SAMPLE_RATE_*; or upgrade to 4C8G |

---

## Migrating off

Restore the [cold backup](#cold-backup-of-persistent-volumes) and the matching
secrets on the destination. Use the same immutable release and verify service
readiness. For Kubernetes, follow the [production overlay guide](../k8s/overlays/prod/README.md).

## Sandbox 执行环境

新增的内部 sandbox 服务需要预配置 gVisor 与隔离出口；K8s 另需独立执行 namespace、Cilium 与节点 PID 上限。部署、配额和验证命令见 [Sandbox 运行规范](../../docs/微服务/sandbox.md)。缺失 runtime/网络策略时不会回退为宿主机执行。
