# Toolring

[![CI](https://github.com/sudoHackIn/toolring/actions/workflows/ci.yml/badge.svg)](https://github.com/sudoHackIn/toolring/actions/workflows/ci.yml)

**One ring to scope them all.** Choose which CLI commands and Node.js handlers your agent can call over MCP, and which commands it can compose in Bash pipelines.

![toolring demo](docs/demo.gif)

```yaml
tools:
  - name: probe
    description: Probe a media file, return JSON metadata
    command: ffprobe
    args: ["-print_format", "json", "-show_format"]
    params:
      - name: input
        positional: true
        type: string
        required: true
```

```bash
npx @sudohackin/toolring-mcp serve ./ffmpeg.yaml
```

That's it — your agent now has a `ffmpeg_probe` tool it can call with a
typed, validated `input` parameter.

## Why

Agents are only as useful as the tools you give them. There are thousands of
battle-tested CLIs (`ffmpeg`, `kubectl`, `pdftk`, `imagemagick`, `git`) that
agents cannot reach, and wrapping each one by hand means writing a full MCP
server every time. **toolring makes the wrapper a config file instead of a
project.**

The YAML selects the tools clients can call through this MCP server.

The server sends the [agent instructions (RU)](AGENT-INSTRUCTIONS.ru.md) to MCP
clients during initialization, along with the active profile and external registry
paths when available. Clients with their own project-instructions mechanism can
also reference the copy shipped in the installed @sudohackin/toolring-mcp package.

Toolring builds on [config2mcp](https://github.com/linwanwanwa/config2mcp), distributed under the [MIT license](LICENSE).

## Migrating from config2mcp

Change the executable to `toolring` and update explicit management tool names from `config2mcp_*` to `toolring_*` in client settings and tool approval rules. Your profile's tool names and YAML syntax stay the same. Toolring reads `TOOLRING_CONFIG` and still recognizes `CONFIG2MCP_CONFIG` and the old default filenames. The bundled PostgreSQL profiles now reference `TOOLRING_POSTGRES_*` environment variables.

## Install

To build from source and link the CLI locally:

```bash
git clone https://github.com/sudoHackIn/toolring.git
cd toolring
pnpm install --frozen-lockfile
pnpm build
npm link
toolring --version
```

To run or install the published package from npm:

```bash
# Use directly (recommended)
npx @sudohackin/toolring-mcp serve ./my-tools.yaml

# Or install globally
npm install -g @sudohackin/toolring-mcp
```

Requires Node 18+.

Run `toolring --version` to print the installed version.

### Serve MCP over HTTP

Run Toolring with your existing profile and point an MCP client at
`http://127.0.0.1:8080/mcp`:

```sh
toolring serve ./my-tools.yaml --transport http
```

For a Pod or container, bind the listener to its network interface and route
your Service to the selected port:

```sh
toolring serve /config/tools.yaml --transport http --host 0.0.0.0 --port 8080
```

A second Toolring can connect with `mcp-servers.sources.url` set to the Service
URL, for example `http://sources:8080/mcp`. Each client has its own Streamable
HTTP session. POST carries MCP messages, GET supports server events, and DELETE
closes a session. Sessions with no open requests expire after 30 minutes.
Sessions live in the serving process, so route a client's requests to the same
replica. Reloading the profile updates all sessions in that process.

To let each request go to any replica, run:

```sh
toolring serve ./my-tools.yaml --transport http --stateless
```

Each POST uses a fresh transport. Initialization omits `Mcp-Session-Id`, and
GET and DELETE return `405 Method Not Allowed` with `Allow: POST`. Progress
is delivered in the tool call's POST response. After a profile reload, use
`tools/list` to fetch the current tools. Calls requiring interactive
confirmation fail before the protected operation runs.

By default the HTTP endpoint accepts clients over plain HTTP. To serve HTTPS,
pass the server certificate chain and its matching private key as PEM files.
Add `--tls-ca` to require a client certificate signed by a CA in the supplied
PEM bundle (mutual TLS). For an encrypted server key, add
`--tls-key-passphrase-file /run/secrets/server-key-password`. Toolring reads
the password from this UTF-8 file at startup and strips one trailing LF or CRLF.

```sh
toolring serve ./my-tools.yaml --transport http --port 8443 \
  --tls-cert ./server.crt --tls-key ./server.key --tls-ca ./client-ca.pem
```

This serves `https://127.0.0.1:8443/mcp`. Relative TLS paths resolve from the
working directory. CLI and service clients can connect without an `Origin`
header. Toolring validates a supplied origin against the listener's scheme,
address and port. The default transport for `toolring serve` is stdio.

### Project skills for agents

Run `toolring skills` to list the bundled skill names, one per line.

| Export command | When to use the skill |
|---|---|
| `toolring skill` | Call published MCP tools and compose Bash pipelines. |
| `toolring skill toolring-authoring` | Write YAML profiles and configure Bash and module call policies. |

For an agent that reads project skills from `.agents/skills`, install the
usage skill from the project root:

```sh
mkdir -p .agents/skills/toolring
toolring skill > .agents/skills/toolring/SKILL.md
```

After upgrading Toolring, repeat the export to refresh the project's copy.
You can give the agent the same instruction for installation and updates:

> Run `toolring skills`. For each name it lists, run `toolring skill <name>`
> and save its stdout verbatim to `.agents/skills/<name>/SKILL.md` in this
> project. Create the directory if needed and replace each file only after
> its export succeeds.

## Quick start

```bash
# 1. Describe your tool
cat > ./echo.yaml <<'EOF'
tools:
  - name: shout
    description: Print a message in upper case
    command: tr
    args: ["a-z", "A-Z"]
    params:
      - name: message
        positional: true
        type: string
        required: true
EOF

# 2. Check what the agent will see
npx @sudohackin/toolring-mcp inspect ./echo.yaml

# 3. Validate
npx @sudohackin/toolring-mcp validate ./echo.yaml
```

### Select a project policy

Save a profile as `toolring.yaml` to use it with `validate`, `inspect`, `call`,
`serve`, or a bare `toolring` launch. Toolring starts in the current directory
and uses the first `toolring.yaml` it finds on the way up to the Git worktree
root, inclusive. A nested profile replaces the parent profile in its subtree.
Outside a Git worktree, discovery checks only the current directory.

```bash
toolring validate
toolring call status service=api
toolring -f ./my-folder/policy.yaml validate
toolring -f ./my-folder/policy.yaml call status service=api
```

An explicit file (`-f <file>` or the existing positional path) takes precedence
over `TOOLRING_CONFIG`, then `CONFIG2MCP_CONFIG`, then discovery. A bare server
launch also checks the legacy filenames in the current directory before using
the bundled profile. An unreadable or invalid selected file reports an error.

### Reload tools while the server is running

After saving the YAML, call the built-in MCP tool `toolring_reload` with
no arguments. It reads the file that the current server instance started
with and updates the tool list, schemas, and handlers on the existing MCP
connection. The server reads the file at startup and on demand.

The server sends `notifications/tools/list_changed` after applying changes.
Clients can also request the updated list with `tools/list`. Calls in progress
finish with the configuration they started with.

If reload returns an error, fix the YAML and call the tool again. The last
valid configuration stays active. Changes to connection settings or the
module paths used by those connections require a restart.
`toolring_reload`, `toolring_catalog`, and `toolring_call` are reserved tool names.

### Call a tool from the terminal

Use `inspect` to find the published tool name (including its prefix) and its parameters.
Then run `call` with the same profile. From a built checkout:

```bash
node bin/toolring.js inspect examples/git.yaml
node bin/toolring.js call examples/git.yaml git_log repoPath=. count=3
node bin/toolring.js call examples/node.yaml status service=api details=true
```

Published tools accept `--name value`, `--name=value`, declared short aliases, and the existing `name=value` form. Quote values with spaces. Put the global `-f <profile>` before the tool name. After the name, `-f` is a tool flag. Use `--` before tool flags that overlap other global options. The CLI uses the
declared parameter types, accepts `true` and `false` for booleans, and applies
the tool's defaults to omitted optional parameters. You can also pass a single
JSON object with typed values:

```bash
node bin/toolring.js call examples/node.yaml status '{"service":"api","details":true}'
```

`call` runs one configured command, handler, module function, or sequence and exits.
It writes the result to stdout and diagnostics to stderr. A failed call exits
with a nonzero status. Use `--dry-run` to preview the call or `--registry <path>`
to load the same module registry used by `serve`.

When a Node.js handler returns an async iterable, `call` writes each chunk as
it arrives. For example, `toolring call jenkins_logs_tail | head -n 1` can
print the first line while the handler is still running. Strings are encoded
as UTF-8, byte arrays pass through unchanged, and the handler supplies its own
line endings. A slow reader throttles the producer. If a write detects a closed
pipe, Toolring aborts the handler's signal and ends the call successfully.

### One-prompt install (let your AI set it up)

Copy the block below, paste it to Claude / Cursor / DSH / any MCP-capable
agent, and it will set everything up for you — package, config, and client
registration. Just tell it which CLI tools you want to expose.

```text
Install the MCP server "toolring" for me. Steps:
1. Create a tools config file at ~/.toolring/tools.yaml that exposes these CLI tools: <list your commands here, e.g. ffmpeg for media conversion, git for repo status>
2. For each tool write: name (snake_case), a one-line description, the command, its args, and typed params (flag / positional / boolean with trueFlag).
3. Config format reference: https://github.com/sudoHackIn/toolring#config-reference — only commands declared in the YAML are reachable (allow-list), keep it read-only if unsure.
4. Validate with: npx -y @sudohackin/toolring-mcp validate ~/.toolring/tools.yaml
5. Register the server with your own MCP client config as:
   npx -y @sudohackin/toolring-mcp serve ~/.toolring/tools.yaml
6. Tell me which tools got registered and how to test one.
```

### Connect to Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "my-cli-tools": {
      "command": "npx",
      "args": ["-y", "@sudohackin/toolring-mcp", "serve", "/absolute/path/to/echo.yaml"]
    }
  }
}
```

Works the same with any MCP client (Claude Code, Cursor, Windsurf, ...).

## Node.js handlers

Use `handler` in place of `command` to publish a local `.mjs` module. See
[examples/node.yaml](examples/node.yaml) and its [status handler](examples/tools/status.mjs).
Run the example from a Toolring checkout:

```bash
pnpm install --frozen-lockfile
pnpm build
node dist/index.js serve examples/node.yaml
```

Call `status` from your MCP client with `{"service":"api","details":true}`.
The handler's first argument is an object with the declared, validated
parameters. Optional parameters use their YAML defaults when omitted. Extra
parameters are rejected. The returned string or JSON-serializable value is
sent as MCP text. Load errors and thrown errors return an MCP tool error.

Relative handler paths resolve from the YAML file's directory. Node loads the
module on the first valid call and caches it for the life of the server. Install
any npm dependencies where Node can resolve them from the handler module.
Handlers share the server's working directory and environment. Use the global
`console` or stderr for logs and reserve stdout for MCP traffic.
YAML `env` and the command execution options apply to spawned commands only.

### Stream tool output

Node.js operations can return an async iterable to stream bytes into a Bash pipeline such as `jenkins_logs_tail | grep ERROR`. Independent MCP servers and clients can implement the optional stdout v1 extension for direct calls. [Handler API and wire protocol](TOOL-STDOUT.md)

### Report progress

Node.js handlers and named module functions receive `reportProgress` in their
second argument. A function bound to a connection receives the client in
that same context. TypeScript modules can import `ToolContext`,
`ConnectionContext`, and `ToolProgress` as types from `@sudohackin/toolring-mcp/module`.
Use the usual YAML tool definition. In the module, call `await reportProgress(...)`
at the points you want the caller to see, such as after each batch of records.
An ordinary `await` just waits for the underlying operation.

```js
import { setTimeout as wait } from "node:timers/promises";

export default async function ({ service }, { reportProgress }) {
  await reportProgress({ progress: 0, total: 2, message: "Starting" });
  await wait(250);
  await reportProgress({ progress: 1, total: 2, message: "Check complete" });
  await wait(250);
  return `${service}: ready`;
}
```

Await each update and use increasing `progress` values across the whole tool
call, including across `steps`. `total` and `message` are optional.

The MCP client is the application that calls the tool on the agent's behalf.
It requests updates by including `_meta.progressToken` in its `tools/call`
request. Each `reportProgress` call then sends a standard `notifications/progress`
notification carrying that token, so the client can match updates to the right
call even when several tools run concurrently. If the client omits the token,
`reportProgress` resolves silently. In both cases, the handler's `return`
supplies the final tool result. [MCP progress](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress)

The client decides how to display updates and whether they extend its timeout.
For example, with a connected TypeScript MCP SDK client, `onprogress` requests
updates and `resetTimeoutOnProgress` restarts the 60-second timer each time
one arrives. [MCP timeouts](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#timeouts)

```ts
const result = await client.callTool(
  { name: "status", arguments: { service: "api" } },
  undefined,
  {
    onprogress: ({ progress, message }) => console.error(progress, message),
    timeout: 60_000,
    resetTimeoutOnProgress: true,
  },
);
```

## Reusable modules

[Как добавить, собрать и подключить корпоративный модуль (RU)](docs/modules.ru.md)

For an end-to-end package example, see [Author an internal npm module](#author-an-internal-npm-module).
For an installable TypeScript module with seven Postgres MCP Pro operations, see the
[PostgreSQL module](modules/postgres/README.md).
For direct Kubernetes API access using an existing kubeconfig, see
[Kubernetes connections](modules/k8s/README.md).

Declare each custom alias under `modules`, then select a named export with
`call: alias.function`. The source can be a relative file, an absolute file, or
an installed npm package.

```yaml
modules:
  services: ./tools/status.mjs
  reports: /opt/company/tools/reports.js
  postgres: "@sudohackin/toolring-postgres"

tools:
  - name: service_status
    description: Read the status of a demo service
    call: services.status
    params:
      - { name: service, enum: [api, worker], required: true }

```

The module contract is a named JavaScript function export, such as
`export async function status({ service }) { /* … */ }`. Its first argument
contains the validated YAML parameters. It may return a string or a
JSON-serializable value, directly or through a promise. Module functions share
the handler execution behavior described above. Each `tools` entry supplies
its own MCP name, description, and params. The server publishes the functions
selected by those entries.

Relative paths resolve from the YAML file's directory. Use `./` for a file
in that directory. File sources support `.mjs`, `.js`, and `.cjs`. For a package,
install it in the profile project (for example, `pnpm add @sudohackin/toolring-postgres`)
or globally with `npm install -g @sudohackin/toolring-postgres`. Toolring looks
from the YAML directory first, then in the active npm installation's `npm root -g`.
Both locations use the package's ESM import entry point. If the project copy
exists but fails to load, Toolring reports its error.
The same aliases work in the CLI, MCP, and Bash pipelines.

For unbound tools,
`validate` and `inspect` check aliases and reference syntax. Their first live
call checks that the referenced export exists and is callable. For tools with
a connection, the schema and export are also checked during validation.

A named operation can use a connection provided by another module. For
example, `call: reports.check_db` with `connection: pg_read` loads
`check_db` from `reports` and passes the client for `pg_read` as
`ctx.connection`. If `connections.pg_read.module` is `postgresql`, that
module validates the settings and provides the client. Calls using the same
connection alias share the client. The operation must accept that client's type.

Profiles that used the former built-ins `text.normalizeWhitespace` or
`json.format` must now declare the corresponding aliases in `modules` and
supply those exports, or switch their pipelines to local tools.
[Local module example](examples/modules.yaml)

### Discover modules from an MCP client

Call `toolring_catalog` with `{}` to list the available aliases. This reads
the active registry and YAML module aliases without running their loaders.
Call it again with an alias such as `{"module":"postgres"}` to inspect its
named function exports. This can import the chosen module and run its top-level
initialization. Discovery does not invoke its operations or call `connect`.

Each entry gives the YAML `call`, its directly published MCP names
(`publishedAs`), and any tools using it in a sequence (`usedInSteps`). The
response also lists configured connection names. To document an operation before
publication, export an optional `operationMetadata` object from the module entry
point. Key it by the exact function export name and give each entry a
`description`, optionally with YAML-style `params` and an `example` argument
object. TypeScript packages can generate this export during their own build using
[TSDoc and the catalog generator](packages/catalog-gen/README.md).
The catalog returns those fields alongside the operation. See the
[typed module example](docs/modules.ru.md). Use `tools/list` for the input
schema published by the active profile.

### Connect upstream MCP servers

Add a named entry under `mcp-servers` for each upstream. Every tool it offers is
available under that alias. This profile connects to a Streamable HTTP endpoint
and allows a local `sort` stage:

```yaml
mcp-servers:
  sources:
    url: https://sources.example.org/mcp
allow-unpublished-tools: true
bash-policy:
  allowed-commands: [sort]
tools: []
```

Call `toolring_catalog` with `{"module":"sources"}` to read every page of the
upstream's current tool list. Each entry includes the exact qualified `call`
and upstream JSON `inputSchema`. For a server offering `run_bash`, these two
requests show a direct call and a remote search followed by local sorting:

```jsonl
{"name":"toolring_call","arguments":{"call":"sources.run_bash","args":{"script":"rg --files deps"}}}
{"name":"run_bash","arguments":{"script":"sources.run_bash --script 'rg --files deps' | sort"}}
```

The CLI accepts the same name, e.g. `toolring call sources.run_bash script='rg --files deps'`.
A direct MCP call preserves the upstream result, including `structuredContent`,
content blocks and `isError`. Pipelines consume the completed result using
Toolring's usual text, JSON and `--field` rules. The upstream executes its own
script under its own policy.

Use `tool-policy` rules such as `{call: sources.run_bash, action: allow}` or
`{call: sources.*, action: allow}` to control local access. With
`allow-unpublished-tools: false` the catalog remains available and operators
can publish selected operations using `tools[].call`. Only explicitly published
tools get individual entries in the local MCP tool list. If `enabled-modules`
is set, include each upstream alias you want to use.

For a stdio upstream, replace the URL entry with
`{command: toolring, args: [serve, ./sources.yaml]}`. The subprocess starts
in the profile directory and accepts an optional `env` map. Each alias opens
one client on first use and shares it across concurrent requests in that
Toolring server. Startup, profile validation and dry runs work offline.
Restart Toolring after changing the upstream settings.

### Call a module function directly with `toolring_call`

Starting in **0.2.0**, an operator can enable direct calls to named function
exports from the shared registry and local YAML modules.
The default is off. Set the top-level YAML boolean `allow-unpublished-tools: true`
to register `toolring_call` and `run_bash`, even when `tools: []`.

To try the Jenkins fixture from a built checkout, save this as
`examples/jenkins/discovery.yaml` and start
`node bin/toolring.js serve examples/jenkins/discovery.yaml` from your MCP client.

```yaml
allow-unpublished-tools: true
modules:
  jenkins: ./jenkins.mjs
tools: []
```

Call `toolring_catalog` with `{"module":"jenkins"}` to find the export, then
send these parameters to MCP `tools/call`:

```json
{"name":"toolring_call","arguments":{"call":"jenkins.getJobInfo","args":{"job":"mobile/app"}}}
```

| Argument | Value |
|---|---|
| `call` | Required. Exact `module.function` from the catalog. |
| `args` | JSON object passed to the function. Defaults to `{}`. |
| `connection` | For a bound function, a connection alias listed for that module in the active profile. |

The server awaits the function and returns its result in `content[0].text`.
Objects and arrays are rendered as JSON. A failed operation sets `isError: true`.
In the fixture, `property[0].parameterDefinitions` gives the branch default
(`main`), target choices (`android` or `ios`, default `android`), and the
boolean `runTests` (default `true`).

The [build profile](examples/jenkins/tools.yaml) uses these definitions for
`build_app`. To switch to it in the same session, copy its contents into the
active `discovery.yaml`, run `node bin/toolring.js validate examples/jenkins/discovery.yaml`,
then call `toolring_reload` with `{}`. The build profile omits the flag, so
`tools/list` now includes `build_app` and the server rejects further calls to
`toolring_call`. An explicit `false` has the same effect.

By default, direct calls can invoke any named function export with their own
arguments. To limit them, add a top-level `call-policy` to the server profile.
For example, with the PostgreSQL registry and connections from the
[guarded profile](modules/postgres/guarded.yaml):

```yaml
allow-unpublished-tools: true
call-policy:
  default: deny
  rules:
    - call: postgres.describeTable
      connection: pg_read
      action: allow
      allowed-args: [table]
      when: { table: orders }
    - call: postgres.execute_update
      connection: pg_update
      action: confirm
      allowed-args: [sql]
```

In this example, a direct call to `postgres.describeTable` must supply exactly
`{"table":"orders"}` on `pg_read`. A different table, an extra argument, DDL,
general SQL and SQL files all receive a policy error. For an UPDATE, the MCP
client prompts with the connection and the complete SQL batch on every invocation.

- A rule names an exact `module.export` or all callable exports of one module with `module.*`, including future exports. Omitting `connection` matches all bindings, including an unbound call.
- An exact name takes precedence over `module.*` regardless of rule order. If any rules name that export, only those rules are considered. If none of them match the connection and arguments, the policy uses `default`.
- `allowed-args` lists the only argument names a matching call may supply. An empty list requires zero arguments. Omit the field to allow any keys.
- `when` requires each named argument to be present with the specified JSON value. Types, nested values and array order participate in equality. These arguments can be absent from every published tool schema.
- Matching rules take precedence in the order `deny`, `confirm`, `allow`. Unmatched calls use `default`. An empty policy defaults to `deny`. Use `call-policy: {default: confirm}` to prompt for every call through `toolring_call`.

The default scope is `toolring_call`. Both `default` and `rules` apply only
to the generic caller. You can publish the same operation as a named tool
with a narrower input schema, even when direct calls to it are denied.

With explicit `scope: all`, the server checks direct calls, published module
tools (including CLI calls) and every step in a sequence. Published tools apply schema defaults
first. A sequence prompts once with its ordered calls and shared arguments.
Approval applies only to that invocation. Declining, cancelling, using the
one-shot CLI or using an MCP client without form elicitation blocks execution
when confirmation is required. Dry runs skip the prompt and honor denials.

Use a server build that supports `call-policy`. Older builds can ignore unknown
YAML keys. The profile, registry, module code and MCP client are trusted.
Keep them under operator control when the agent has filesystem tools. The policy
covers named module dispatch. Shell commands and local handlers have their own
permissions.

### Optional shared registry

A separate npm package can supply modules for several profiles. Install the
registry package alongside `@sudohackin/toolring-mcp`, with the operation packages listed in
the registry package's `dependencies`. Include a file such as `registry.mjs`
in the registry package:

```js
export default {
  jenkins: () => import("@company/jenkins-tools"),
  postgres: () => import("@company/postgres-tools"),
};
```

Set `--registry` once in the MCP server's launch arguments:

```bash
npx @sudohackin/toolring-mcp serve ./profile.yaml --registry ./node_modules/@company/mcp-modules/registry.mjs
```

The profile can use `call: jenkins.buildStatus` directly in a tool entry with
its name, description, and params. The registry's default export maps
snake_case aliases to loader functions that resolve to modules with named
exports. Node resolves package imports from the registry's own location.
Aliases must be unique across the shared registry and
the profile's `modules` map.

`serve`, `call`, `validate`, and `inspect` accept `--registry`. A relative registry
path resolves from the current working directory. The registry file is trusted
JavaScript evaluated at startup. Put imports inside the registered loader
functions. The server loads modules when it needs to validate their connection
schemas or invoke their functions. `tools` selects which functions are published
through MCP.

Try the shared registry from a built checkout with
`node dist/index.js serve examples/preloaded.yaml --registry examples/registry.mjs`.

### Select modules for a profile

`enabled-modules` lists the registry, upstream MCP, and YAML module aliases available
to the profile. An omitted list enables all registered and YAML aliases for
compatibility. An empty list disables every module. The catalog, published tools,
connections, direct calls and Bash stages all use this selection.

```yaml
modules:
  services: ./examples/tools/status.mjs
enabled-modules: [services]
allow-unpublished-tools: true
call-policy:
  default: deny
  rules:
    - { call: services.status, action: allow }
    - { call: postgres.describeTable, action: allow }
tools: []
```

With this file saved as `toolring.yaml` in the repository root, run
`toolring call services.status service=api`. The result is `api: ready`. Running `toolring inspect` succeeds and prints a warning on stderr
for the dormant PostgreSQL rule. Enabling an unknown alias, or using a disabled
module in a published tool, sequence or connection, is a configuration error.

Direct CLI calls use the same `allow-unpublished-tools` switch and `call-policy`
as the MCP generic caller. Arguments written as `name=value` are strings. Pass
one quoted JSON object for typed values, and use `--connection <alias>` to select
a configured connection. To use the guarded PostgreSQL profile, install
`@sudohackin/toolring-postgres` in the project, copy its `guarded.yaml` to
`toolring.yaml`, and add the package under `modules`.

```yaml
modules:
  postgres: "@sudohackin/toolring-postgres"
```

```bash
toolring call postgres.describeTable --connection pg_read table=orders
```

When a profile sets `enabled-modules` or enables unpublished tools, `run_bash`
reserves stage names of the form `module.function` for direct module calls.
An unavailable module stops the pipeline before any stage executes. To run an
external executable with a name of that form, publish it under a tool name.

### Configure a connection

An operation package can export a `connection` definition containing `schema`
and `connect(settings)`. The schema implements synchronous `safeParse`, as
Zod schemas do. It receives the settings under the connection alias, with
the `module` selector removed. `connect` receives the validated settings,
including any defaults applied by the schema. For TypeScript modules, import
`ConnectionDefinition<Settings, Client>` and `ConnectionContext<Client>` as
types from `@sudohackin/toolring-mcp/module`.

```yaml
connections:
  jenkins_read:
    module: jenkins
    url: https://jenkins.company.example
    tokenEnv: JENKINS_READ_TOKEN

tools:
  - name: build_status
    description: Read the latest build status
    call: jenkins.buildStatus
    connection: jenkins_read
    params:
      - { name: job, enum: [billing, catalog], required: true }
```

Here the module's schema defines `url` and `tokenEnv`. The module can read the
named environment variable in `connect`. A bound function receives
`(params, { connection })`, where `connection` is the client returned by
`connect`. Only the declared `params` appear in the MCP input schema.

`validate`, `inspect`, and server startup load connection schemas and report
errors with paths such as `connections.jenkins_read.url`. Keep module imports
and schema validation free of service calls. The server creates a client on
the first live call that needs it and shares it across tools bound to the same
alias. If initialization fails, MCP reports the connection alias and a later
call can retry. Modules can write sanitized diagnostic details to stderr.

The [connection example](examples/connections.yaml) uses a [local fixture](examples/tools/demo-service.mjs).
Run it from a built checkout with
`TOOLRING_DEMO_TOKEN=demo node dist/index.js serve examples/connections.yaml`.

### Author an internal npm module

**1. Package the operations.** An operation module is an ordinary Node.js
package with an ES module entry point. Start with the runnable
[demo service module](examples/tools/demo-service.mjs) as `index.mjs`:

```json
{
  "name": "@company/service-tools",
  "version": "0.1.0",
  "exports": "./index.mjs",
  "files": ["index.mjs"],
  "dependencies": { "zod": "^3.25.0" }
}
```

The example exports `status({ service }, { connection })` and a `connection`
definition. Its Zod schema declares a URL and the name of an environment
variable. In your package, put the real client setup in `connect(settings)`
and use that client inside each named operation. Zod's `.strict()` reports
unrecognized settings. A module that only
exports standalone operations can use `operation(params)` by itself.

For a TypeScript package, use `ConnectionDefinition` to check the schema and
factory together. Ship the compiled ES module as the package's export.

```ts
import type { ConnectionContext, ConnectionDefinition } from "@sudohackin/toolring-mcp/module";
import type { z } from "zod";

// schema is your Zod schema. ServiceClient is the client your factory creates.
export const connection = {
  schema,
  connect: createServiceClient,
} satisfies ConnectionDefinition<z.infer<typeof schema>, ServiceClient>;

export function status({ service }: { service: string }, { connection }: ConnectionContext<ServiceClient>) {
  return connection.status(service);
}
```

**2. Install the package in the profile project.** Run `pnpm add @company/service-tools`
from the project that owns the YAML file.

**3. Write and validate a profile.** Declare the module alongside its connection
and published tool.

```yaml
modules:
  services: "@company/service-tools"

connections:
  demo_read:
    module: services
    url: https://status.company.example
    tokenEnv: TOOLRING_DEMO_TOKEN

tools:
  - name: service_status
    description: Read the status of a demo service
    call: services.status
    connection: demo_read
    params:
      - { name: service, enum: [api, worker], required: true }
```

```bash
toolring validate ./profile.yaml
toolring inspect ./profile.yaml
```

`validate` reports connection setting errors by YAML path. `inspect` shows
the published tools and their parameters. For a live test with the demo
module, set `TOOLRING_DEMO_TOKEN=demo`, run `serve` with the same profile,
and call `service_status` with `{"service":"api"}` over MCP.

### Run a sequence of module calls

A `steps` list publishes an ordered sequence as one MCP tool.

```yaml
tools:
  - name: refresh_status
    description: Refresh and read the demo service status
    params:
      - { name: service, enum: [api, worker], required: true }
    steps:
      - call: services.refresh
      - call: services.status
```

Each step takes a `call` and an optional `connection` for that module. The
server checks the tool's arguments once, passes the same input values to
each step, and awaits each call before starting the next. Only the last step's
result is sent to the agent. The server resolves all named exports before
running the first step. If a step throws or rejects, the tool error names the
step and the sequence stops. Completed steps retain their effects. `inspect`
and `--dry-run` show the configured order.

Try [the sequence example](examples/steps.yaml) from a built checkout with
`node dist/index.js serve examples/steps.yaml`.

### Pipe commands and tools with `run_bash`

The optional top-level `bash-policy` publishes the MCP tool `run_bash`.
Start the [local Jenkins fixture](examples/pipeline.yaml) with
`toolring serve examples/pipeline.yaml`. With Bash, printf and jq on the
server's PATH, send this MCP tool call:

```json
{"name":"run_bash","arguments":{"script":"printf '%s' '{\"name\":\"mobile/app\"}' | jq -r '.name' | jenkins_build --job @stdin"}}
```

The returned JSON is the fixture's build preview. The default shell is `bash`
from the server's PATH. To use another POSIX-compatible shell, set its executable
in the server profile, for example `bash-policy: {shell: /bin/sh, allowed-commands: [jq]}`.
Adjacent external processes stream through pipes. A failure in any stage fails the group.
A published tool name, including
its configured prefix, invokes its existing handler. A name from the management
interface cannot be invoked as a stage. The agent receives the last stage's result.

`grep` exit status 1 means no matches. Both an external `grep` stage and a
published tool that runs `grep` succeed with this status, including with
`stopOnError: true`. A pipeline forwards the actual stdout (usually empty,
or `0` for a single file with `grep -c`). An invalid pattern or unreadable file
still produces an error.

With `allow-unpublished-tools: true`, use the exact `module.function` name
from `toolring_catalog` as a stage. Both `bash-policy` (under that stage
name) and the direct `call-policy` apply. For example, a profile that allows
both Jenkins operations can run:

```bash
jenkins.getJobInfo --job mobile/app --field fullName | jenkins.buildJob --job @stdin
```

Named flags pass strings to the function. Use one quoted JSON object for
typed arguments, or pipe a JSON object into a stage with no argument flags.
Use `--connection ALIAS` for operations that need a configured connection.

```yaml
bash-policy:
  default: deny
  rules:
    - { command: jq, argv: [-r, .name], action: allow }
    - { command: jenkins_build, action: confirm }
```

Use `bash-policy.rules[].when` to test only the options or subcommand you care about. Combine `subcommand` and `option` predicates with `not`, `anyOf`, and `allOf`. An option lists its aliases and accepts either `equals` or `oneOf`. A malformed or ambiguous invocation is denied. See the [complete profile](examples/bash-when.yaml) and [condition reference](docs/bash-policy.ru.md#условия-when-для-внешних-команд).

External command argument slots can also use `{ startsWith: "prefix" }` (a nonempty literal prefix of one argument), `{ oneOf: [...] }` or `{ jsonPatch: { paths: [...] } }` to check a full JSON Patch argument. Use `match.positionals` and `match.flags` to allow a CLI invocation independently of flag order. Each flag lists its accepted names and value, for example `{ names: [-n, --namespace], required: true, value: mobile }`. Unknown and duplicate flags fail the match.

For CLIs with a subcommand, target and named `key=value` arguments, use `match.subcommand`, `match.target` and `match.assignments`. In this form, command-wide option guards apply to every operation and their aliases are recognized alongside the operation's own flags. See the [deployment image profile](examples/deployment-image.yaml).

The [scoped writes profile](examples/scoped-writes.yaml) restricts kubectl fields, PostgreSQL DML targets and Jenkins jobs. The [policy guide (RU)](docs/bash-policy.ru.md) covers the working configuration and proposed extensions.

An `argv` rule matches the command name and its **entire** argument vector
after unquoting. For tool stages the runner normalizes named flags to
`--name=value` in both the call and rule, preserving their order. Output
selectors are excluded from matching. Omitting both `argv` and `match` matches all arguments. `argv: []` matches
zero arguments. Matching decisions have precedence `deny`, `confirm`,
`allow`. An unmatched invocation uses `bash-policy.command-defaults[command]` when present, then the global `default` (initially `deny`). For example, combine `default: allow` and `command-defaults: { kubectl: deny }` with explicit `kubectl` allow rules. Setting `default: allow` grants execution of arbitrary executables
on the server's PATH. An allowed external program runs with the server's OS
permissions and interprets its own flags, stdin and any child commands.
These rules do not sandbox programs or inspect Kubernetes manifests.

The runner checks every stage before starting the pipeline. A command-wide
`deny` rule vetoes the entire `run_bash` request, including when a more
specific `allow` rule matches the same command and arguments. Put `default: deny`
in the policy to allow a command only for the argument vectors listed in its
`allow` rules.

Supply known variables in the optional `vars` object of the MCP request. For
example, the Jenkins profile accepts the following:

```json
{"name":"run_bash","arguments":{"script":"jenkins_info --job \"$JOB\" --field fullName","vars":{"JOB":"mobile/app"}}}
```

The runner resolves `$JOB` or `${JOB}` in argument positions before checking
the whole pipeline. It passes those same argv values to the executor. A
different job fails the example profile's exact-argv rule. Names must be
literal commands. The optional `vars` object supplies initial local variables.
Double quotes preserve a single argument, including an empty string or
spaces. Single quotes and an escaped dollar sign preserve the literal dollar.

Each `run_bash` call has its own working directory and local variables. Use a
standalone assignment such as `JOB=$(lookup_job); build_job --name "$JOB"`.
The substitution runs once. Later references reuse its value. Local assignments
can supply arguments to tools and processes. The child process environment
continues to come from the server profile.

To let a caller change directories, allow `cd` in the profile alongside the
external commands it may run. For example:

```sh
cd "$PROJECT"; REV=$(git rev-parse HEAD); printf '%s: %s\n' "$PWD" "$REV"
```

The configured shell runs its own `cd`. After success, Toolring reads its
logical and physical directories and starts subsequent external processes
there. A failed `cd` preserves the previous directory. A substitution inherits
the current directory and variables and has its own scope for changes. State
changes in a stage joined by `|` are local to that stage. A separate child
such as `bash -c 'cd /tmp'` also has its own directory. Published tools keep
their configured execution context; pass `"$PWD"` as an argument to one that
accepts a directory.

Use `"$(...)"` inside an argument to capture the output of a permitted pipeline.
For example, `jenkins_build --job "$(jenkins_info --job mobile/app --field fullName)"`
passes the selected job name as one argument. The nested pipeline starts with empty
stdin. Toolring removes trailing LF characters, preserves embedded newlines and
spaces, and passes the result literally. An unquoted substitution requires one
nonempty value without whitespace or glob characters. Command names, tool option
names, output selectors and module connection selectors must be known before execution.

Nested stages share the profile's policies, the request's cancellation signal and
the 32-stage limit. A dry run shows them alongside the receiving stage. During
execution, Toolring checks the resolved arguments and requests any required
approval before invoking the receiver. An inner failure stops that invocation.
Captured output, resolved arguments and any upstream input buffered while crossing
a substitution boundary are each limited to 256 KiB.

Use a standalone, unquoted `@stdin` to take one argument from the previous
stage, for example `jq -r '.namespace' | kubectl get pods -n @stdin`.
The runner waits for the producer to succeed and accepts one nonempty UTF-8
line, with an optional final LF or CRLF. Spaces and shell punctuation stay in
that argument. Repeating the marker reuses the same line, up to 256 KiB of
resolved arguments per marked stage. Quote `'@stdin'`
to pass the literal text. A process using the marker receives empty stdin.
Other adjacent process stages continue to stream through ordinary pipes.

For a marked stage, the runner checks the command and known arguments before
starting the pipeline, then checks the exact resolved arguments before starting
that stage. A `confirm` decision shows the resolved invocation for approval.

Published tools also enforce their input schema, `command-policy` and applicable
`call-policy`. A value derived from stdin is validated when it arrives.
Earlier completed stages retain their effects if validation or execution
later fails. Pass `dryRun: true` alongside `script` in a `run_bash` call to preview each stage, its policy decision and the reason. The preview returns `structuredContent.stages` without executing or asking for approval. A downstream stage needing stdin is marked `pending` until an actual run supplies the value. Starting the server with `--dry-run` forces previews even if the caller passes `dryRun: false`.

#### Published tool input and output

The following pipeline uses the same Jenkins fixture. It reads a job, passes
its full name into the build tool and returns just the branch from the preview.

```bash
jenkins_info --job mobile/app --field fullName | jenkins_build --job @stdin --branch main --runTests --field /parameters/branch
```

| Input or output | Contract |
|---|---|
| Named arguments | Use `--job mobile/app` or `--job=mobile/app`. The published schema determines the type. A bare boolean flag means true. Use `--runTests=false` for false. Quote values containing spaces. |
| JSON arguments | A single quoted JSON object supplies all explicit arguments, including a parameter literally named `field`. Output flags may accompany it. |
| Tool stdin | Use `--name @stdin` to bind a line to a typed flag. Without a marker the tool consumes a JSON argument object, or one line for the configured string parameter if the profile supplies a `bash-policy.stdin` binding. Supplying the bound parameter twice or receiving multiple lines fails. Each stage invokes the tool once. |
| Tool stdout | The runner serializes `structuredContent` as JSON when present. Otherwise it forwards the single text block verbatim. Ambiguous or non-text content fails the pipeline. |
| Last stage | An external process returns stdout. A published tool returns its original MCP result unless an output selector requests a projected value. Tool errors stop the pipeline before the next stage. |

`--field` reads from structured output or from a text block containing JSON.
A top-level key (`--field fullName`) or slash path (`--field /items/0/name`)
selects one value. A string is passed as raw text. Numbers, booleans, null,
arrays and objects are emitted as JSON. In slash paths, `~1` denotes a
literal slash and `~0` denotes a literal tilde in a key.

To produce a JSON argument object, give each selection a distinct alias:

```bash
jenkins_info --job mobile/app --field job=/fullName --field branch=/property/0/parameterDefinitions/0/defaultParameterValue/value
```

The result is `{"job":"mobile/app","branch":"main"}`. It can feed a tool
configured to consume a JSON object. A missing path is an error, including
when the next tool would otherwise accept an empty value. External commands
receive their own flags verbatim.

Use `;` to run pipelines in sequence, for example
`printf '%s\n' first; printf '%s\n' second`. Each pipeline starts with empty
stdin. Toolring concatenates their output in execution order, up to 256 KiB.
By default, an external pipeline's nonzero exit status allows the next pipeline
to run, and the final pipeline determines success. Pass `stopOnError: true`
alongside `script` to stop at the first failed external pipeline, including
inside `$(...)`. Policy denials, declined approvals,
MCP tool errors, cancellation and runner limits stop the sequence.
The entire list goes through preflight before execution, including lists inside
`$(...)`. Quote or escape a semicolon to pass it as part of an argument.

Supported syntax includes literal words, single and double quotes, backslash
escapes and up to 32 stages across the request. Redirects, `&&`, `||`,
command-prefixed environment assignments (`X=value command`) and backtick substitutions are unsupported.
The runner supplies each validated word as a separate shell argument.
Each group of external processes has a 30-second timeout and a combined
256 KiB limit on captured stdout and stderr. In `cat log | grep "$(pattern)" | wc -l`,
Toolring resolves and checks the pattern before starting the processes. The log
streams through both pipes. Published commands with plain stdout and Node.js
tools that yield chunks can also stream bytes into external commands.
Arguments from `@stdin`, JSON input, field selection and command results with
`jsonOutput` or `includeStderr` require a buffered value.

### Module commands and external commands

In a pipeline profile, Toolring discovers the `commandAdapters` exported by enabled
modules. A Kubernetes connection makes `kubectl` available to `run_bash` and
`toolring call`. Use the same command in either place:

```sh
# run_bash
kubectl get pod api -n mobile -o json | jq .metadata.name

# terminal (the surrounding shell runs jq)
toolring call kubectl get pod api -n mobile -o json | jq .metadata.name
```

The [Kubernetes profile](examples/kubectl-read.yaml) publishes `k8s.get_pod` and
`k8s.list_pods`. It selects the only Kubernetes connection automatically. With
several connections, set `command-connections: {kubectl: mobile}`. The adapter
checks explicit context, namespace and kubeconfig against that connection.
Unsupported syntax, a conflicting selector, or an unpublished destination stops
the call. For a local dry run, use:

```sh
node bin/toolring.js -f examples/kubectl-read.yaml --registry modules/k8s/registry.mjs --dry-run call kubectl get pod api -o json
```

The optional `--` after the command name forwards the remaining arguments
verbatim, including flags that Toolring also recognizes. Place Toolring flags
such as `--dry-run` before the command name in that form.

Set `bash-policy: {allowed-commands: [jq]}` to allow `jq` with any arguments.
The list also applies inside `$()`. Existing profiles may use the alias `external-commands`.
An empty list enables pipelines consisting only of module commands and published
tools (and direct calls if explicitly enabled). Each external stage is checked by
executable name. Listing a module-owned command here still runs its adapter.
The list governs raw external invocations through Toolring. Commands run directly
in a system shell use that shell's credentials and permissions.

A module exports a `commandAdapters` object keyed by executable name. Each
`ModuleCommandAdapter<Parsed, Bound>` implements `parse({command, argv})`,
`bind(parsed, settings)` and `operation(bound)`. The last method returns
`{call, args}` with a local operation name. Toolring finds its unique published
schema on the bound connection, applies defaults and authorizes the operation.
The operation's handler implements the service call.

### Tool policy and short flags

Use `tool-policy.validators` for every admitted module operation, including
direct calls to unpublished exports. Add `validators` to a rule to check
only calls matching its operation, connection and arguments. A published
`call` or `steps` tool can also declare `validators` directly. These run
for each operation reached through that tool, including adapter dispatch.
A direct module call uses the global and matching rule checks. Use
`tool-policy.operations` for additional checks keyed by operation across routes.
A declarative denial skips validators. A validator denial stops execution,
and a confirmation requirement survives subsequent approvals. A repeated
reference runs once per operation. Each validator receives
`{call, connection, args}`. The same policy applies to named MCP tools, CLI
calls, sequences, and module commands in a pipeline. The default is deny
when a tool policy is supplied. Direct calls to unpublished exports additionally
require `allow-unpublished-tools: true`.

```yaml
tool-policy:
  default: deny
  rules:
    - call: jenkins.logs
      connection: ci
      action: allow
      validators: ["./ci-policy.mjs#reviewFollow"]

tools:
  - name: jenkins_logs
    description: Read a build log
    call: jenkins.logs
    connection: ci
    params:
      - { name: build, required: true }
      - { name: follow, type: boolean, default: false, aliases: [-f] }
```

In `ci-policy.mjs`, next to the profile, export the policy function directly:

```js
export function reviewFollow({ connection, args }) {
  return connection === "ci" && args.follow
    ? { action: "confirm", reason: "Follow the live CI log" }
    : { action: "allow" };
}
```

For this profile, `toolring call jenkins_logs --build my-build -f` in the terminal and
`jenkins_logs --build my-build -f` in an allowed Bash stage resolve to the MCP arguments
`{"build":"my-build","follow":true}`. Each invocation evaluates the operation policy
once before execution. A pipeline checks static calls before starting any stage and
checks calls using `@stdin` when the input arrives. A dry run evaluates available arguments
without prompting. The one-shot CLI stops if the decision requires confirmation.

Node scripts can use the same one-shot dispatcher as the CLI. Pass the profile
path when it contains relative module paths:

```js
import { readFile } from "node:fs/promises";
import { parseConfig, callConfiguredTool } from "@sudohackin/toolring-mcp/client";

const configPath = "./toolring.yaml";
const profile = parseConfig(await readFile(configPath, "utf8"));
const result = await callConfiguredTool(profile, "jenkins_logs", ["--build", "my-build"], { configPath });
if (result.isError) throw new Error(JSON.stringify(result.content));
```

Existing profiles can keep their explicit `command-policies` adapters, backend
choices, Bash argument rules, `call-policy` scope and `operation-policies`.
When migrating, move operation rules and validators into `tool-policy`, replace
explicit command parsers with module-owned adapters, and use `allowed-commands`
for the raw executables the profile permits.

## Config reference

| Field | Type | Default | Description |
|---|---|---|---|
| `mcp-servers` | map | — | Map aliases to Streamable HTTP (`url`) or stdio (`command`, optional `args` and `env`) servers. |
| `allow-unpublished-tools` | boolean | `false` | Enable direct module exports and upstream MCP tools in the CLI, `toolring_call`, and `run_bash` |
| `tool-policy` | object | omitted | Shared module operation rules and optional custom validators. |
| `command-connections` | map | inferred | Select a connection by native command name. |
| `call-policy` | object | omitted | Rules and default action for named module calls. An omitted policy permits calls reachable through the profile. |
| `operation-policies` | object | omitted | Validators keyed by named module operation. |
| `bash-policy` | object | omitted | Publish `run_bash` with pipeline stage rules and optional tool stdin bindings. |
| `prefix` | string | — | Tool name prefix, e.g. `ffmpeg` → `ffmpeg_probe` |
| `env` | map | — | Extra env vars for every spawned command |
| `modules` | map | — | Map snake_case aliases to JavaScript file paths or installed npm package names |
| `enabled-modules` | array | all available aliases | Select the registered, upstream MCP, and YAML-declared modules this profile can use |
| `connections` | map | — | Named settings validated by the selected module's schema |
| `tools` | array | *required* | The tools to expose |

### Tool fields

Choose exactly one of `command`, `handler`, `call`, and `steps` per tool.

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | *required* | snake_case tool name |
| `description` | string | *required* | What the tool does — the agent reads this |
| `command` | string | — | Executable to run (resolved from PATH) |
| `handler` | string | — | Local `.mjs` file with a default function export |
| `call` | string | — | Named function export in a local or registered module, in `alias.function` form |
| `connection` | string | — | For `call` tools, name of a configured connection whose client is passed to the function |
| `steps` | array | — | Ordered list of module calls, each with `call` and optional `connection` |
| `args` | array | `[]` | Command-only. Literal argv tokens before any params |
| `params` | array | `[]` | Typed parameters (below) |
| `cwd` | string | — | Command-only. Working directory |
| `timeoutMs` | number | `30000` | Command-only. Kill the process after this long (max 600000) |
| `jsonOutput` | boolean | `false` | Command-only. Parse stdout as JSON into structured content |
| `includeStderr` | boolean | `false` | Command-only. Also return stderr on success |

### Param fields

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | *required* | lowerCamelCase parameter name |
| `description` | string | auto | Agent-facing description |
| `type` | `string\|number\|boolean` | `string` | Value type. Node tools also accept `"string[]"` for a nonempty array of strings. |
| `required` | boolean | `false` | Agent must provide it |
| `aliases` | array of strings | — | Published tool input flags such as `["-f"]`. Each short flag identifies one parameter in the tool. |
| `flag` | string | — | Command-only. CLI flag, e.g. `-i` or `--format` |
| `equalsForm` | boolean | `false` | Command-only. Emit `--flag=value` instead of `--flag value` |
| `trueFlag` | string | — | Command-only. Token emitted when a boolean is true |
| `positional` | boolean | `false` | Command-only. Pass value as positional arg (in declaration order) |
| `placement` | `global\|local` | `local` | Command-only. `global` puts the flag right after the executable (e.g. `git -C <path> log`) |
| `enum` | array of strings | — | Allowed values for a `string` parameter |
| `default` | `string\|number\|boolean` | — | Used when the agent omits an optional param. For `"string[]"`, supply a nonempty array of strings. |

For `call`, `handler`, and `steps` tools, the server rejects extra input fields. A
parameter default must match its type and any enum. The module's own schema
defines the shape of `connections` settings and can include nested objects
and arrays.

## Docker

```bash
docker build -t toolring .
# mount your own config over the bundled safe default
docker run -i --rm -v $PWD/tools.yaml:/config/tools.yaml:ro toolring
```

## Trying it safely

Want to see exactly what an agent could run before granting anything?

```bash
toolring serve ./ffmpeg.yaml --dry-run
```

Each call shows the exact argv for a command, the resolved path for a Node.js
handler, or the configured `alias.function` references in order. `--dry-run`,
`validate`, and `inspect` read the registry and any configured connection
schemas. They leave connection clients unopened. Unbound operation modules
are loaded on their first live call.

## Security model

For command tools:

- **Local execution.** The runner spawns the configured executable directly.
  Each argument is a separate argv token. The executable determines how it
  interprets those arguments, including any remote shell processing by SSH.
- **Configured invocations.** The YAML selects the commands and how the
  declared parameters become argv tokens.
- **Bounded by design.** Every command has a timeout (default 30 s) and
  captured output is capped at 256 KiB to protect the agent's context window.
- **Failures are data, not exceptions.** Non-zero exits and timeouts are
  returned to the agent as readable results, so it can react.

You are still responsible for *which* commands you expose: an agent with
access to `rm` can remove files. Expose read-only subcommands (see
[examples/git.yaml](examples/git.yaml) for a deliberately read-only git set).

Node.js handlers, local modules, and their dependencies are trusted operator
code. Keep the YAML and code outside agent-writable locations. The function
enforces which resources and actions its inputs can select. It runs with the
full permissions of the process running the tool through MCP or the CLI.

### Project-scoped SSH commands

The optional `@sudohackin/toolring-ssh` package runs named commands from a
connection profile and streams their stdout. A connection with `allowArbitraryCommands: true`
also accepts a remote shell script or an executable and its arguments at call time. Use `toolring call` for a shell pipe,
`run_bash` for a Toolring pipeline, or declare a multi-stage pipeline on the
remote host. [SSH setup and examples](modules/ssh/README.md)


Keep the tool definitions in the project's YAML profile and start the project's
MCP server with that file. For example, `toolring serve examples/billing-ssh.yaml`
publishes `billing_restart_api` with zero parameters. Its SSH destination and
the full remote command `systemctl --user restart billing-api.service` are
fixed in YAML. The unit name selects the project service within the remote
user's systemd manager. The companion tool `billing_service_state` accepts a
unit from a two-value enum, so the same profile can grant read access to both
units while granting restart access only to the API.

Both tools invoke OpenSSH with the same project-specific control socket under
the local user's private `~/.ssh` directory. OpenSSH reuses the established
connection and keeps it for five minutes after the last channel closes.
Replace the example destination and units, use a distinct socket prefix for
each project, and provision the verified host key and noninteractive SSH
authentication for the account running the MCP server.
[OpenSSH connection sharing](https://man.openbsd.org/ssh_config#ControlMaster)

OpenSSH passes the remote command through the remote user's shell. Keep
command words and flags fixed, and use exact enums of shell-safe literals for
selectable arguments, as in the unit selector below.
[Billing project profile](examples/billing-ssh.yaml)

## Examples

- [examples/billing-ssh.yaml](examples/billing-ssh.yaml) — project-scoped SSH commands for systemd user services
- [examples/ffmpeg.yaml](examples/ffmpeg.yaml) — media probing & conversion
- [examples/git.yaml](examples/git.yaml) — a read-only git window

```bash
npx @sudohackin/toolring-mcp inspect examples/ffmpeg.yaml
```

## Development

Use the pnpm version pinned in `package.json`. The workspace contains the CLI at
the root and independently packable operation packages under `modules/*`.

```bash
pnpm install --frozen-lockfile
pnpm build      # compile the CLI and its module contract, then the operation packages
pnpm test       # core unit tests
node scripts/e2e.mjs   # full MCP protocol test over stdio
```

CI runs the unit suite on a 3-OS × 4-Node matrix and the E2E protocol test
on all three OSes.

### Publishing the CLI and service modules

Run **Actions → Release → Run workflow** on `main` to build and test all four release packages.
Download the `npm-packages` artifact for the four tested tarballs.

For a change to any workspace package, run `pnpm changeset`, choose the
release type and commit the generated Markdown file with the change.
Run `pnpm version:packages` to apply pending changesets. The CLI, catalog
generator, and the PostgreSQL, Kubernetes and SSH modules share one version. The command also updates
the MCP bundle manifest and writes each package's changelog.

Commit the version changes on `main` and push the matching tag (for example,
`git tag v0.9.2 && git push origin v0.9.2`). The tag workflow publishes
`@sudohackin/toolring-mcp`, `@sudohackin/toolring-postgres`,
`@sudohackin/toolring-k8s`, and `@sudohackin/toolring-ssh` to npm using OIDC and
attaches the four tested tarballs to the GitHub Release. Configure the npm trusted
publisher for each package with repository `sudoHackIn/toolring` and workflow
`release.yml`. If one publish job fails, rerun failed jobs to retry that package. Stable versions receive the `latest` dist-tag and prereleases
receive `next`.

## License

MIT
