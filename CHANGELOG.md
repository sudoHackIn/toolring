# @sudohackin/toolring-mcp

## 0.14.0

### Minor Changes

- Add the optional SSH package for streaming configured remote commands and pipelines, with opt-in caller-supplied shell scripts or argv per connection.
  Remove the built-in text and json modules. Profiles using their operations must declare a replacement module.

## 0.13.0

### Minor Changes

- 647b2ed: Add `--stateless` for independent MCP requests over Streamable HTTP. Expand `run_bash` with configurable shells, `allowed-commands`, policy-checked command substitution, semicolon sequences, request-local variables and working directories. External processes and published commands can stream through pipelines with resolved arguments. Published grep commands treat exit status 1 as a successful search with no matches.

## 0.12.0

### Minor Changes

- face54d: Serve MCP over HTTPS with `--tls-cert` and `--tls-key`. Add `--tls-ca` to require a trusted client certificate.
  Use `--tls-key-passphrase-file` for an encrypted server private key.

## 0.11.0

### Minor Changes

- 08fc2d1: Serve MCP over Streamable HTTP using `toolring serve --transport http`. Configure the listener with `--host` and `--port`. Concurrent sessions share the active Toolring profile.
- 08fc2d1: Connect Streamable HTTP and stdio MCP servers through named profile entries. Discover and call their tools through the existing unpublished caller, CLI, and Bash pipeline policies.

## 0.10.0

### Minor Changes

- 9890ee0: Plan command execution through module parsers, connection binding and custom validators.
  Support kubectl get through the external executable or a published Kubernetes operation.

  Discover module-owned commands, bind connections and apply a shared tool policy across entry points. Support name-only grants for external commands.

- 66d3431: Accept published tool flags and short parameter aliases in the CLI and Bash runner. Apply named module operation validators across direct, adapted and piped calls.
- 41ae917: Declare modules directly in YAML using relative paths, absolute paths, or npm package names. Project packages take precedence over global npm installations. Select module aliases per profile with `enabled-modules`, inspect dormant policy rules, and invoke enabled module exports directly from `toolring call`. The guarded PostgreSQL profile explicitly enables its module.
- 41ae917: Discover the nearest toolring.yaml within the current Git worktree and accept an explicit policy path with -f.
- 41ae917: Stream async iterable results from Node.js handlers directly to stdout in `toolring call`, including binary output and long-running shell pipelines.

## 0.9.2

### Patch Changes

- Install the CLI as `@sudohackin/toolring-mcp` alongside `@sudohackin/toolring-postgres`. The executable is still named `toolring`.

## 0.9.1

### Patch Changes

- Publish the PostgreSQL module alongside the CLI and verify both installed packages before release.

## 0.9.0

### Minor Changes

- 84acb08: Support PostgreSQL URLs or individual connection fields, including credentials from environment variables. Connection aliases can share a pool while enforcing their own schema, access mode and SQL settings. Schema-scoped DML accepts unqualified targets and validates explicit target schemas.

## 0.8.1

### Patch Changes

- 30f2a0e: Synchronize the CLI, catalog generator, and PostgreSQL module versions for Toolring releases.
