# CI builds, cache and deployment

The owner operates private VPS checks. Coding agents use public HTTPS routes and
owner-supplied Actions summaries/sanitized results; they must not connect directly
to the VPS, use its keys or run SSH polling. The existing GitHub Actions deployment
is approved automation, not permission for agent server access. See the root
[owner-controlled access policy](../../AGENTS.md#owner-controlled-vps-access).

The [workflow](../../.github/workflows/ci.yml) has three jobs:

1. **Validate** installs locked dependencies, checks lint/types and validates Compose.
2. **Publish** builds web, Nginx and the mail worker. It tests web and Nginx
   together, both Nginx log channels, and the worker with its matching web
   image and disposable PostgreSQL. Then it pushes the tested images to private GHCR.
3. **Deploy** sends their immutable digests and source commit through restricted
   SSH to the existing VPS helper. Main pushes automatically run all three jobs.

Main images are built once, in Publish. Pull requests and manual branch checks
build and test all three in Validate, without registry credentials or VPS secrets.
The VPS-key job checks out no repository code and has no GitHub token permissions.
Main releases remain serialized so a newer push cannot interrupt a rollout.

## Standard Docker caching

Each main publication runs the three Dockerfiles with `docker buildx build --load`.
BuildKit decides which layers it can reuse from these private registry tags:

| Image | Disposable build cache |
| --- | --- |
| Web | `ghcr.io/jambo-finance/web:buildcache` |
| Nginx | `ghcr.io/jambo-finance/nginx:buildcache` |
| Mail worker | `ghcr.io/jambo-finance/worker:buildcache` |

`--cache-from` imports earlier build results. `--cache-to` saves them for the next
GitHub runner; a runner's own disk does not persist between runs. `mode=max` keeps
intermediate multi-stage layers, including pnpm installation and Brotli compilation.
The official pinned Buildx action starts a temporary `docker-container` builder;
this does not install anything on the VPS or change its Docker configuration.

The Dockerfiles own cache invalidation through their COPY inputs and build steps:

- A web source edit can reuse dependency layers but still runs the Next.js build.
- An unchanged Nginx build can reuse its compiler layers. An `nginx.conf` edit
  happens after module compilation and can reuse those earlier layers too.
- Dependency, base-image and build-command changes invalidate affected layers.

There is no custom changed-file map, full-history comparison or pre-build VPS
baseline request. A cold/missing cache builds normally. `ignore-error=true` makes
cache export failures nonfatal; it does not forgive build, test, runtime-image
publication or deployment failures. Check the build log's `CACHED` steps and
cache-import/export warnings before drawing timing conclusions. Caching is no
guarantee of a particular duration, and warm caches do not refresh pinned base
images or rerun cached OS-package installation; dependency maintenance remains
an explicit responsibility.

Cache manifests are separate from runtime release tags. They contain intermediate
source and dependencies, so the package-privacy check runs before any cache write.
Only trusted main publication receives the temporary GitHub package-write token.
Existing Docker contexts continue excluding private env/key files. Do not put
credentials in Dockerfile ARG/COPY instructions or make these packages public.

Cache export happens during the build, before tests; it is disposable build
material, never a deployable release. `--load` puts the finished runtime images
on the runner so the existing integration tests can exercise them. Only after
the smoke suites pass does `docker push` publish the runtime tags. The workflow resolves
their SHA256 digests for deployment; it never deploys a mutable cache tag.

The first run populates the cache. Later runs still create current-commit image
metadata, test all three images and may recreate the VPS containers. This simplifies
the release contract rather than promising zero-work releases. Cache data stays
in GHCR, not on your Mac or VPS; it is unnecessary for recovery and can be rebuilt.
The worker is a separate container on the existing VPS. Registry/package storage
and account billing remain subject to GitHub's terms and settings.

## Manual controls and protected deployment

- **Publish** builds, tests and publishes the three images.
- **Deploy** includes publication and deploys the three tested digests.
- **SSH check** overrides both choices and skips validation/build/publication.
- With no boxes selected, a manual run validates only.

The Compose files own runtime configuration. Before the first worker release,
the owner installs the reviewed worker-capable host helper and provisions the
private worker package. A push does not replace the protected host files.
Accepted-image compatibility and read-only baseline diagnostics remain available.

Restricted SSH, host-key pinning, image metadata checks, deployment locking,
health checks, recovery journal, rollback, current/previous release retention and
project-scoped cleanup cover the three-image release. Runtime images and snapshots
are recovery artifacts; the disposable build cache is not. A new VPS still needs
the existing administrator bootstrap and private configuration before deployment.

## Owner-controlled application settings

`infrastructure/web.env.example` lists names and safe public defaults only. The
owner privately populates `/etc/jambo-finance/runtime/web.env`, root0600 under a
root0700 directory, using the **existing development database and compatible Auth
secret**. Do not edit the tracked example to hold real values. Use raw `KEY=value`
lines: no `export`, no shell quoting/interpolation, and no multiline values. Literal
dollars/quotes remain part of the value. AWS credentials/provider permissions remain
an explicit owner prerequisite; Mac `aws login` is not a VPS machine identity.

`web.env` identifies the Compose service receiving these settings. It is not a
special Next.js filename. Next's `.env.production` convention is also valid, but
this flow explicitly loads a host-side file through Compose into `process.env`,
which Next reads before its dotenv files. No private dotenv file is copied into
the image. Renaming it would require matching changes to Compose, the helper,
fixtures and owner instructions; the filename itself provides no protection.
`NODE_ENV=production` selects the optimized runtime, independently of the owner's
selected development Neon data target.

General/Case mail also requires the explicit outbound `PUBLIC_APP_ORIGIN` and two
independently generated canonical base64 32-byte keys: `MAIL_DELIVERY_KEY` and
`GENERAL_SUPPORT_PROOF_KEY`. The deployed website checker requires the selected
`https://jambofinance.com` outbound origin. This does not change local/ngrok Auth
origins or cookie scope. Producers sharing proof rows need compatible proof keys;
producers and the worker sharing mail ciphertext need a compatible delivery key
and outbound origin. The worker receives neither the proof key nor Auth secret.

The checker rejects malformed keys and obvious key reuse, without printing them.
It cannot prove independent generation or decrypt existing queued records. Keep
the existing Auth secret; deployments must never generate replacement keys.
Rotation needs a separately reviewed pending-proof/mail drain or invalidation plan.
Historical rollback snapshots remain valid with their own old images/checkers;
the helper's allowlist permits these new names without requiring them in old
snapshots. Restoring settings cannot undo delivered mail or make ciphertext
encrypted by a different key readable.

For each candidate release, the helper validates file protection and the exact
allowed keys before Docker sees it. This rejects unsafe startup overrides such as
`NODE_OPTIONS`. It copies a private `web.env` snapshot next to that release's saved
Compose files. Compose2.30+ reads that relative snapshot using `format: raw` and
injects the process environment; Node need not read a root-only mounted file.
The external VPS disables EC2 metadata credential lookup. No new credential
provider, role or privilege is provisioned by these changes.

The consumed `apps/web/scripts/check-runtime.mjs` is copied beside standalone
`server.js`. Next's documented `serverExternalPackages` includes the existing
PostgreSQL/SES packages so that the checker can resolve its runtime dependencies.
No new package is installed. Its `config` mode checks setting shape; `readiness`
also verifies TLS and a bounded read-only database identity/role check, then resolves
the AWS credential provider without a send or SES service API. Output contains
fixed labels/booleans, never input values or raw provider errors. The helper removes
the temporary checker container even after a timeout. Failure prevents replacement
of either running service.

After startup, private-setting releases also require the running config check and
public EN/SW registration/sign-in plus anonymous session API admission. Public
health remains inexpensive liveness, without a recurring Neon query. Passing these
gates does not prove branch selection/shared-key compatibility, every database
grant, email sending permission/inbox delivery, passkey ceremonies or key renewal;
the owner retains those explicit acceptance checks.

Environment-only changes are distinct releases. Recovery restores the saved image,
Compose and matching private settings rather than today's mutable candidate file.
Existing env-free accepted releases remain valid public-only rollback baselines.
The helper requires an accepted baseline and refuses first adoption; new-host
bootstrap is a separate administrator operation. The naming-only
`--rehearse-rollback` requires identical settings and is not a generic rollback
command. Current/previous secret snapshots require protected off-host backups;
rollback cannot restore an expired/revoked credential or undo data writes/mail.

CI runs `node --test scripts/ci/check-runtime.test.mjs` using synthetic settings and
injected clients. Quiet Compose validation uses `--no-env-resolution`, keeping real
runtime settings out of CI builds/caches. No real DB, provider or account is used.

The [logging regression](../../apps/nginx/README.md) checks synthetic requests in
both access and error logs. `smoke-containers.sh` separately checks the finished
image's runtime checker and PostgreSQL/SES imports in a read-only container with
networking disabled, then checks the pair, routes, TLS and compression. The import
check supplies no private settings and neither connects to a database nor sends
email. Both suites use disposable containers/networks and run
before every main image publication and during pull-request packaging checks.

## Mail worker deployment

The worker gets its own protected `worker.env` with `jambo_mail_worker`, verified
TLS and permitted SES settings. It shares the mail delivery key and outbound
origin with web. The web alone gets Auth, proof and wake-relay keys. A named Docker
volume shares the worker-owned socket with web through a read-only mount. The
health probe requests status from the socket without querying Neon.

The restricted receiver accepts an optional digest from the exact worker package.
New worker releases require web and worker images from the same revision. The
helper checks their private settings, snapshots Compose and both env files, starts
one worker before replacing web, and verifies that web can reach its socket. A
failed rollout restores the saved pair and settings. Recovery to a release without
a worker stops and removes the candidate sender while preserving durable jobs.

Run the container check from a clean release checkout with the built images
and local Docker available. It uses synthetic PostgreSQL on a private Docker
network and checks that web can wake the worker, the worker returns to zero
database sessions, and a different UID is denied by the socket permissions.

```bash
bash scripts/ci/smoke-mail-worker.sh WORKER_IMAGE WEB_IMAGE
```

Reference: [Docker registry cache](https://docs.docker.com/build/cache/backends/registry/),
[GitHub Actions cache examples](https://docs.docker.com/build/ci/github-actions/cache/).
