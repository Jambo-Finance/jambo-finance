# Image selection and release

The [CI workflow](../../.github/workflows/ci.yml) validates changes. Main releases
then read the VPS's **accepted current release**, compare its commit with the new
commit, build changed images, and test the exact new/reused pair together.
Failed or skipped earlier releases are included in that comparison. A previous
push is not evidence that its images reached the VPS.

`plan-images.mjs` owns the current image-input map:

| Changed input | Image to rebuild |
| --- | --- |
| `apps/web/**` | Web |
| Root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.dockerignore` | Web |
| `apps/nginx/**` | Nginx |
| Both sets | Both |
| Other files | Neither |

The map is deliberately conservative within each workspace, so even a web README
change currently rebuilds web. The Dockerfiles own the actual build instructions;
this map must be reviewed whenever their COPY inputs/build commands change. The
Nginx build context is `apps/nginx`, so a web dependency update cannot affect it.
Workflow, helper and Compose edits alone do not rebuild images or install protected
VPS configuration. That configuration has its own reviewed administrator update.

Normal main pushes with neither image changed skip image builds, registry writes
and deployment. Validation still runs. A smoke-harness-only change tests the
accepted pair without deploying it. Pull requests keep their existing full pair
build/test checks and receive no VPS secrets.

Nginx changes also run `test-nginx-logging.mjs` before publication. It exercises
access and error logs against a synthetic upstream, reusing the web image's Node
runtime without starting the app or pulling another fixture runtime. A change to
that harness tests accepted images without rebuilding or deploying them. Web-only
changes do not repeat this Nginx-only suite. See the
[logging policy and trade-off](../../apps/nginx/README.md).

Manual controls on main:

- **Deploy**: test and deploy the changed/reused pair. With no image changes, this
  can repair/reapply the accepted pair without rebuilding it. If only the request's
  commit differs, the helper retains the actual accepted release and its previous
  distinct rollback pair instead of rotating history to identical images.
- **Force publication**: build/test/publish both images, even without a VPS
  baseline. Select Deploy too if that full rebuild should reach the VPS.
- **SSH check**: takes precedence over the other choices; no builds or deployment.

The runner pulls unchanged images using their immutable registry digest. It never
retags them as newly built. Each image retains its original source-commit label;
the release records the commit at which the pair was accepted together. The VPS
helper checks platform, runtime user and source repository for both images. An
older source label is allowed only for the exact digest already accepted as the
current image of that same service. New digests must match the new release commit.
If accepted state changes during the build, an older reused image can be rejected;
rerun against the new accepted baseline rather than bypassing that check.

The `&vps_request` / `*vps_request` YAML anchor repeats the same restricted SSH
client for read-only baseline lookup and deployment. It uses the existing four
secrets, pinned host key and existing three-argument deployment command. It does
not grant an interactive shell. Missing/malformed baseline metadata stops selective
publication **before** any image build; it does not silently rebuild everything.

Install the compatible `infrastructure/deploy.sh` and `infrastructure/ssh/receive.sh`
on the VPS **before** enabling this workflow. The old full-build workflow remains
compatible with those new helpers. Source edits alone do not update installed
root-owned files. Recovery journaling, current/previous retention and health gates
remain owned by the deployment helper.

Run the small planner regression suite from the repository root:

```sh
node --test scripts/ci/plan-images.test.mjs
```

It uses disposable local Git repositories and no network, containers, database or
app build. `smoke-containers.sh` is the separate disposable Docker integration
check used for actual image pairs in CI.

## Adding workers and other services

A Next.js webhook Route Handler is web code and follows the web image. A separate
long-running worker needs its own consumed workspace/Dockerfile, image-input map,
registry image, Compose service, health/readiness checks and release/rollback
handling. Shared package/schema changes must rebuild every image that consumes
them. Update the map and its tests together with Docker COPY inputs; do not assume
the current two-image planner discovers new workspaces automatically.

The current SSH receiver intentionally accepts only web and Nginx. Extending it to
a worker requires a reviewed fixed service contract, immutable image selectors and
the same narrow metadata checks. This is an extensible deployment pattern, not
automatic multi-service orchestration or horizontal scaling. Worker concurrency,
job retries/idempotency, resource budgets and compatible database migrations are
separate application decisions. No worker, queue, package or permission is added
by this change.
