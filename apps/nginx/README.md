# Nginx request logging

The container writes one structured JSON access record per HTTP request to stdout.
It records time, a Nginx-generated request ID, a fixed method/route category, status,
response bytes and request/upstream timings. Values are JSON-escaped strings;
upstream fields can be empty or contain `-` when unavailable, or multiple values
after retries.

The category map reads the URI but outputs only constants such as `auth`,
`invitation` or `static`. Unknown routes become `other`. Raw URLs, queries,
referrers, cookies, authorization headers, request bodies, response Location
headers and arbitrary client-supplied request IDs are not logged. A native reset
token can live in a URL path, and invitation tokens can be nested in callbackURL;
removing only a query string would leave those cases exposed.

Nginx's native HTTP error records can append the original request line, upstream
URL and referrer. `log_format` does not control those records. The `http` context
therefore sends native request errors to `/dev/null` at the `emerg` threshold.
The listener, default servers and application server inherit that setting, covering
errors before a request reaches its final location. Do not add a lower-scope error
log override or a second access logger without the same privacy tests.

The main `error_log stderr warn` remains for process/configuration diagnostics.
The deliberate cost is losing native per-request error prose. Status codes, timing
and upstream status remain available in structured access records, including 502s
and 504s. A generated request ID identifies a proxy log event; this does not add
application tracing or a response-header contract.

This policy governs this Nginx container. Application logs, CDN/provider telemetry,
browser history and mail services have their own boundaries. Real credentials
must never be used as test markers or copied into a troubleshooting transcript.

## Regression check

From the repository root, after building the web and Nginx images:

```sh
NODE_TEST_IMAGE=jambo-finance-web:ci \
  node scripts/ci/test-nginx-logging.mjs jambo-finance-nginx:ci
```

The test runs a synthetic upstream with Node's built-in modules, using the already
built web image as its Node runtime. It starts no application, database or real
email flow. Disposable TLS, containers and an isolated Docker network are removed
on exit. Both access stdout and error stderr are checked using synthetic markers,
including redirects, path/query tokens, referrers and forced failures. The private
test config shortens proxy timeouts; production timeout values are unchanged.

The workflow runs this check when Nginx or the logging harness changes, and during
its existing pull-request image checks. A logging-test-only change can test the
accepted image without rebuilding or deploying it. Image reuse is explained in
the [CI guide](../../scripts/ci/README.md).
