# CI builds, cache and deployment

The [workflow](../../.github/workflows/ci.yml) has three jobs:

1. **Validate** installs locked dependencies, checks lint/types and validates Compose.
2. **Publish** builds web and Nginx, tests the finished pair and both Nginx log
   channels, then pushes the tested runtime images to private GHCR packages.
3. **Deploy** sends their immutable digests and source commit through restricted
   SSH to the existing VPS helper. Main pushes automatically run all three jobs.

Main images are built once, in Publish. Pull requests and manual branch checks
build/test their own pair in Validate, without registry credentials or VPS secrets.
The VPS-key job checks out no repository code and has no GitHub token permissions.
Main releases remain serialized so a newer push cannot interrupt a rollout.

## Standard Docker caching

Each main publication runs both Dockerfiles with `docker buildx build --load`.
BuildKit decides which layers it can reuse from these private registry tags:

| Image | Disposable build cache |
| --- | --- |
| Web | `ghcr.io/jambo-finance/web:buildcache` |
| Nginx | `ghcr.io/jambo-finance/nginx:buildcache` |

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
both suites pass does `docker push` publish both runtime tags. The workflow resolves
their SHA256 digests for deployment; it never deploys a mutable cache tag.

The first run populates the cache. Later runs still create current-commit image
metadata, test both images and may recreate both VPS containers. This simplifies
the release contract rather than promising zero-work releases. Cache data stays
in GHCR, not on your Mac or VPS; it is unnecessary for recovery and can be rebuilt.
No new provider, subscription, PAT or VPS service is added. Registry/package
storage and account billing remain subject to GitHub's terms and settings.

## Manual controls and protected deployment

- **Publish** builds/tests/publishes both images without deploying them.
- **Deploy** includes publication and then deploys both tested digests.
- **SSH check** overrides both choices and skips validation/build/publication.
- With no boxes selected, a manual run validates only.

The existing Compose files remain authoritative for runtime settings. The installed
helper already accepts two fresh current-commit images, so this workflow change
requires no VPS helper installation. Its compatible accepted-image checks and
read-only baseline diagnostics remain available, but CI no longer uses them to
select builds. Source edits to protected helpers/Compose still require their own
reviewed administrator installation; a release does not silently install them.

Restricted SSH, host-key pinning, image metadata checks, deployment locking,
health checks, recovery journal, rollback, current/previous release retention and
project-scoped cleanup remain unchanged. Runtime images and release snapshots
are recovery artifacts; the disposable build cache is not. A new VPS still needs
the existing administrator bootstrap and private configuration before deployment.

The [logging regression](../../apps/nginx/README.md) checks synthetic requests in
both access and error logs. `smoke-containers.sh` separately checks the finished
pair, routes, TLS and compression. Both use disposable containers/networks and run
before every main image publication and during pull-request packaging checks.

## Additional services

A Next.js webhook Route Handler belongs to the web build. A separate long-running
worker needs its own Dockerfile, image/cache, Compose service and health/recovery
contract. BuildKit can invalidate its layers from actual COPY inputs without a
new application-owned path-selection algorithm. Shared packages must be included
in every consuming image's build inputs.

The restricted receiver intentionally accepts only web and Nginx. Adding a worker
requires a reviewed fixed service contract; Docker caching does not provide job
retries, database migration compatibility or horizontal scaling by itself. No
worker, queue or permission is added by this simplification.

Reference: [Docker registry cache](https://docs.docker.com/build/cache/backends/registry/),
[GitHub Actions cache examples](https://docs.docker.com/build/ci/github-actions/cache/).
