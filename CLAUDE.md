# mcp-swarmpit

MCP server that wraps the Swarmpit REST API so MCP clients (Claude Code, opencode, etc.) can manage Docker Swarm clusters. Runs locally over stdio, holds the API token in its own process environment — tokens never enter the LLM conversation context.

## Architecture

```
src/
  index.ts           — entry: load config, startup health check, register tools, connect stdio
  config.ts          — SwarmpitConfig + redact mode loaded from env (SWARMPIT_URL/TOKEN/REDACT/REDACT_PATTERNS)
  client.ts          — SwarmpitClient: typed HTTP methods per API endpoint (native fetch)
  sanitize.ts        — redaction utilities for services, compose YAML; $env: resolver; [REDACTED] round-trip
  types.ts           — TypeScript types for Swarmpit API responses
  tools/
    register.ts      — wires all tool registrations through the multi-server scope
    multi-server.ts  — per-call server selection: AsyncLocalStorage + client Proxy
    helpers.ts       — toolResult/toolError, resolveEnvRef, resolveData ($env/$file), prepareServiceForUpdate
    services.ts      — list/get/create/update/redeploy/rollback/stop/scale/delete + env management
    stacks.ts        — list/get/create/update/redeploy/rollback/deactivate/delete + stack-file variants
    networks.ts      — list/get/create/delete + services-using
    nodes.ts         — list/get/get_tasks/edit/delete
    tasks.ts         — list/get
    volumes.ts       — list/get/create/delete + services-using
    secrets.ts       — list/get (redacted)/create ($env/$file)/delete + services-using
    configs.ts       — list/get (redacted)/create ($env/$file)/delete + services-using
    admin.ts         — list/get/create/edit/delete users
    dashboard.ts     — pin/unpin node or service
    timeseries.ts    — nodes/services cpu/memory/task metrics
    util.ts          — swarmpit_info
  test/              — node:test suites (run `npm test`)
swagger.json         — saved from a running Swarmpit instance for reference
```

Tools are each under ~50 lines, all follow the same pattern: zod input schema, try/catch, `toolResult` or `toolError`. Full API coverage (79/79 non-timeseries endpoints + all timeseries/dashboard/admin).

## Build & test

- Node >= 18, TypeScript, ES modules (`"type": "module"`)
- `npm run build` — compile to `dist/`
- `npm run dev` — watch mode
- `npm test` — runs `tsc` (`pretest`) then `node --test dist/test/*.test.js`

Tests use Node's built-in test runner. Pattern for integration tests (see `test/file-ref.test.ts`): hand-rolled mock server that captures handlers registered via `server.tool(...)`, plus a mock client that records calls. Invoke the handler directly, assert on captured arguments. Avoids the MCP transport layer entirely.

## Configuration

`config.ts` resolves one or more target instances, in this precedence order:

1. `SWARMPIT_CONFIG_FILE` — JSON `{ default?, servers: { name: { url, token | tokenFile } } }`
2. `SWARMPIT_SERVERS=a,b` — plus `SWARMPIT_<NAME>_URL` / `_TOKEN` / `_TOKEN_FILE` (name upper-cased, non-alnum → `_`)
3. `SWARMPIT_URL` + `SWARMPIT_TOKEN`/`SWARMPIT_TOKEN_FILE` — the legacy single-instance form, loaded as one server named `default`

| Env | Required | Notes |
|-----|----------|-------|
| one of the three forms above | Yes | URLs have trailing slashes stripped; `~/` expands in file paths |
| `SWARMPIT_DEFAULT_SERVER` | No | Only meaningful with several servers |
| `SWARMPIT_REDACT` | No | `all` (default), `sensitive`, `none`. Process-wide — **not** per server (see below) |
| `SWARMPIT_REDACT_PATTERNS` | No | Comma-separated extra regex patterns for sensitive mode |

`SwarmpitConfig.url`/`.token` are kept as conveniences pointing at the default server, so single-instance callers read unchanged. They are `undefined` when several servers are configured with no default.

Config validation runs at startup; fatal errors exit with a message. Immediately after, `checkConnection()` calls `listNodes()` **per server**, in parallel, and warns (not fails) — one unreachable instance must not take the process down.

## Multi-server dispatch

`tools/multi-server.ts` keeps every resource registrar single-server. It wraps `server.tool()` so each schema gains `server: z.enum([...names]).optional()`, then per call resolves the target and stashes its `SwarmpitClient` in an `AsyncLocalStorage`; registrars get a `Proxy` that forwards each method to whatever client is active. Consequences worth knowing:

- **Single-server setups get no `server` param at all** — schemas are byte-identical to before, so no token cost and no behaviour change.
- **With several servers and no configured default, `server` is required.** Deliberate: a forgotten argument must never silently pick a cluster.
- **`redact` is captured by value at registration**, which is why it's process-wide. Per-server redact modes need the same lazy treatment as the client.
- Adding a tool needs nothing extra — register it on the scoped server like the others and it gets selection for free.

### Fan-out

Read tools additionally accept `server: "*"` or `server: ["a","b"]` and return `{ queried, failed?, results: { <name>: … } }`, running the handler once per target in parallel, each in its own `AsyncLocalStorage` scope. Per-server failures land under that server's key instead of failing the call.

`supportsFanOut()` gates this: a tool qualifies only if it starts with `list_`/`get_` (or is `service_logs`) **and** doesn't start with a mutating prefix. Writes always take a single enum. If you add a tool that mutates state under a `get_`-ish name, add its prefix to `MUTATING_PREFIXES` — the classifier is the only thing standing between a fan-out argument and a write against every cluster at once.

## Security model — secrets never in LLM context

Three layers keep user secrets out of the conversation:

1. **Response sanitization** (`sanitize.ts`)
   - `sanitizeService`: env var values replaced with `[REDACTED]`. `all` redacts all, `sensitive` matches name patterns (`pass`, `secret`, `token`, `key`, `auth`, `credential`, `private`, `dsn`, `connection.?string`) + user-provided `SWARMPIT_REDACT_PATTERNS`.
   - `sanitizeComposeYaml`: parsed YAML-node redaction, including aliases, merges, flow collections, multiline scalars, and quoted/lowercase/aliased keys. Identify environment blocks through service/template context, including nested and unused `x-` templates, never by an arbitrary label's name. Classify aliases before mutating their targets; keep map-value and `KEY=value` list placeholders distinct when they share an anchor. Clear scalar tags/formats when masking typed values. Refuse redaction that would also change a mapping key, including aliases inside complex keys. Sanitized output omits comments; invalid YAML fails closed through `compose-yaml.ts`.
   - Secrets/configs `data` field zeroed unless mode is `none`.

2. **`$env:` / `$file` references in tool inputs** (`helpers.ts::resolveEnvRef`, `resolveData`)
   - `update_service_env` accepts `{ $env: "MY_SECRET" }` per-var — resolved from `process.env` server-side.
   - `create_stack` / `update_stack` / `create_stack_file` accept YAML with `$env:VAR_NAME` tokens (string or `{ $file: /path }`) — `resolveComposeEnvRefs` replaces scalar values, preserving strings and escaping dollars for Docker. Missing/partial references and references used as mapping keys or environment-list names fail closed, including aliases. An optional per-call set collects resolved values and their Docker-escaped forms for preview redaction.
   - `create_secret` / `create_config` accept `{ $file: /path }` to read payload from disk (saves thousands of tokens on HTML pages, certs, large compose files).

3. **`[REDACTED]` round-trip on writes** (`sanitize.ts::restoreRedactedValues`, `helpers.ts::restoreRedactedVariables`)
   - `get_stack` returns compose with sensitive values as `[REDACTED]`.
   - `update_stack` restores `[REDACTED]` from `getStackCompose` (live service state) first, falling back to `getStackFile` (stored record) — the stack file goes stale the moment a var is changed via `update_service_env` or the UI. Divergence between the two is reported as a `warning` in the tool result.
   - Live-read failures abort; only a missing stored file (HTTP 404) is tolerated. Aliases/merges are expanded before restoration so shared anchors cannot roll back a service's live credential. Outside service environments, restore placeholders by YAML path only when every containing list matches the first available source in length and non-placeholder entries. Changed lists require explicit values or `$env` references, not fallback to a stale layout. Missing or ambiguous values must fail previews as well as writes. Redacted top-level `x-` templates are dropped after expansion, avoiding unused copies of obsolete credentials.
   - `update_service` restores `[REDACTED]` env vars from a fresh `getService` before writing, unconditionally (not gated on redact mode). Without this, a `get_service` → edit → `update_service` round-trip writes the literal string into the container.

   Any new write path that accepts caller-supplied env vars must do the same — redaction only holds if every write undoes it.

4. **`dry_run` previews** (`helpers.ts::previewServiceChanges`, `compose-diff.ts::diffCompose`)
   - `update_service` / `update_stack` compute the full payload (restoration, `$env:`, null normalisation) and report the delta without writing.
   - Services report var *names* by bucket (added/changed/removed). Stacks use the semantic diff, which emits an env value only when the redact mode would have shown it anyway (`none`, or `sensitive` + non-matching name) and otherwise emits the bare name. Pass locally resolved `$env` values as `sensitiveValues` to `diffCompose`; these stay hidden outside environment blocks too, unless mode is `none`. Keep this provenance per call, never in global state or tool results. If you extend a preview, keep that property — it is the one place where a "safe" read-only operation could hand back everything redaction hid.

## Stack file vs. service image

`redeploy_service(id, tag)` moves only the service; Swarmpit leaves the stored stack file on the old image, so the next `redeploy_stack` / `update_stack` silently rolls it back. `redeploy_service` reports that as a `warning`. `set_stack_image` (`stack-image.ts`) is the fix: it splices the new tag into that one `image:` scalar of the raw stored file (every other byte unchanged; aliases, `${}` interpolation and block scalars are refused) and pushes it with `updateStack`.

It deliberately isn't done implicitly inside `redeploy_service`: a stack edit runs `docker stack deploy` on the whole file, which also reverts any other drift — `scale_service` replicas, other services redeployed by tag. `stackDrift` checks replicas and other services' images against live state and refuses unless `force`. Env drift (`update_service_env`) is not checked; `dry_run`'s semantic diff shows it by name. The raw file is never returned.

Missing stack files come back as **400 `Stackfile not found`**, not 404 — `storedStackFile` treats both as "no file".

## Semantic compose diff

`compose-diff.ts` parses both documents and compares them structurally: services added/removed/changed, per-service field deltas, ordered arrays by position, set-like fields such as ports by membership, and env normalised across map/list forms.

It exists because the line-based diff it replaced was a set difference, which silently missed changes when a line appeared in both documents at different multiplicity (`restart: always` in several services), reported `image: a` → `image: b` as unrelated add/remove, and couldn't attribute a line to its service. There is a test that reproduces exactly that miss.

Never normalize away `$$`: generated live composes escape runtime dollars so they survive redeployment, whereas an authored `$VAR` is interpolated by Docker. The preview compares deployable syntax; it cannot evaluate the remote environment.

4. **`SWARMPIT_TOKEN_FILE` to keep the token out of MCP client configs** (`config.ts::loadToken`)
   - If `SWARMPIT_TOKEN_FILE` is set, token is read from the referenced path at startup. Takes precedence over `SWARMPIT_TOKEN`.
   - Matters because Claude Code and similar clients can accidentally dump `.mcp.json` (with inlined `SWARMPIT_TOKEN`) to conversation via their `Read` tool. Users are directed to add a `permissions.deny` rule on `.mcp.json` and use `SWARMPIT_TOKEN_FILE` — see README "Token handling".

If you add a new tool that takes user-provided data, use `resolveData` (supports plain string, `$env`, `$file`) instead of accepting raw strings for any non-trivial payload.

## Swarmpit API quirks (learned the hard way)

Real Swarmpit behaviour diverges from its own Swagger spec in several places. Keep these in mind if you extend the client:

- **`POST /api/secrets` and `/api/configs` want base64** — the Swagger types `data: string` but the server rejects raw strings with `invalid JSON: illegal base64 data at input byte 0`. `client.ts` encodes on the way in. Not yet filed upstream.

- **`GET /api/services/{id}/logs` requires `since`** as a Go duration string (`30s`, `5m`, `1h`), NOT a unix timestamp or ISO 8601. Default in the client is `5m`. Filed [swarmpit#730](https://github.com/swarmpit/swarmpit/issues/730) for the lack of documentation (closed).

- **Nested `{ spec: { compose } }`** — `getStackFile`, `getStackCompose`, `getServiceCompose` all wrap the compose string under `spec.compose`, but the swagger types it as flat `{ compose: string }`. The client normalises to `{ compose }`. Don't trust the swagger. (I initially filed [swarmpit#729](https://github.com/swarmpit/swarmpit/issues/729) thinking the endpoint was broken — it wasn't, just poorly documented.)

- **Service edit used to reject its own GET response** — [swarmpit#724](https://github.com/swarmpit/swarmpit/issues/724) (now fixed): `POST /api/services/{id}` complained about `imageDigest` being empty (`"nginx:alpine@"`). `prepareServiceForUpdate()` in `helpers.ts` strips nulls, strips read-only fields (`id`, `createdAt`, `updatedAt`, `state`, `status`), and trims `repository` to `{ name, tag }`. Keep this logic — even if the server bug is fixed, the read-only fields and nulls still cause issues.

- **The backend's `clojure.spec` rejects nested nulls its own GET emits** — top-level null-stripping isn't enough. `deployment.maxReplicas: null` (needs a number), `mounts[].volumeOptions: null` on bind mounts (needs a map or absence), and `mounts[].volumeOptions.driver.options: null` on named volumes (needs a collection) all 400. `prepareServiceForUpdate()` normalises all three; every write path must run through it.

- **`POST /api/stacks/{name}` edit wants `name` in the body** — not just the path param. `updateStack()` adds it automatically.

- **Timeseries endpoints (`/api/nodes/ts`, `/api/services/ts/cpu|memory`, `/api/tasks/{name}/ts`) return huge payloads** — often >100KB, as parallel arrays (`{ time: [...], cpu: [...] }`), sometimes wrapped under a metric key (`{ cpu: { service, time, cpu } }`). `timeseries.ts::reduceTimeseries` walks the payload shape-agnostically and buckets every series it finds; stats are computed from the full series *before* downsampling, so `stats.max` is the true peak. Defaults to 12 points — the tools are safe to call directly now.

- **`clojure.spec` 400s can echo secrets** — `client.ts::formatSpecError` only returns whitelisted field names and known predicate descriptions. Never return rejected values, raw predicates, response bodies, status text, or JSON parser excerpts.

- **User edits only support role/email** — `edit_user` refuses passwords and unknown fields, fetches the full record locally, and forwards only required metadata plus supported changes. Do not advertise password rotation through this endpoint; the backend silently ignores it.

## Adding a new tool

1. Add a typed method to `SwarmpitClient` (`client.ts`) — use `this.request<T>(method, path, body?)`.
2. Add a registration function in a resource file under `tools/` (follow the shape of existing ones).
3. Wire it in `tools/register.ts` alongside the others.
4. If it accepts user data that could be large or sensitive, accept `string | { $env } | { $file }` and call `resolveData` first.
5. If it returns data that could contain secrets, pass it through the appropriate sanitizer. Respect the `redact` mode.
6. If it's destructive (`DELETE`, data loss), require `confirm: z.boolean()` and return a `toolError` if not set.
7. Add tests: unit test for any new sanitizer logic, integration test using the mock-server pattern if it touches `$file`/`$env`/redaction.

## Publishing / distribution

Not on npm (yet) — users install via `npx github:swarmpit/mcp` in their MCP client's config. Works because `package.json` has a `bin` entry pointing at `dist/index.js` and npm installs fetch+build on first run. If we publish to npm later, just flip the `mcp-swarmpit` name for `@swarmpit/mcp` and add `publishConfig.access: public`.

## Useful commands

```bash
# Hit the live Swarmpit API directly (bypassing the MCP) to debug:
curl -s -H "Authorization: Bearer $SWARMPIT_TOKEN" "$SWARMPIT_URL/api/services" | jq .

# Re-fetch the swagger from a running Swarmpit (helps when API diverges from local copy):
curl -s $SWARMPIT_URL/api/swagger.json > swagger.json

# List all endpoints from swagger:
jq -r '.paths | to_entries[] | .key as $p | .value | keys[] | "\(. | ascii_upcase)\t\($p)"' swagger.json | sort
```

## Style / conventions

- Keep commit messages lowercase and succinct (`fix X`, `support $file refs for stack compose`) — no AI/Claude/Anthropic references, no Co-Authored-By.
- Only push on explicit user request.
- No code comments for the "what" — names should carry it. Comments only when the "why" is non-obvious (e.g. the base64 encoding workaround, nested `spec.compose` normalisation).
