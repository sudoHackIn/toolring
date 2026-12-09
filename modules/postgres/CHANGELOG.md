# @sudohackin/toolring-postgres

## 0.14.0

## 0.13.0

## 0.12.0

## 0.11.0

## 0.10.0

### Minor Changes

- 66d3431: Run psql-style query commands through the bound PostgreSQL module and apply the published SQL operation's policies.

### Patch Changes

- 41ae917: Declare modules directly in YAML using relative paths, absolute paths, or npm package names. Project packages take precedence over global npm installations. Select module aliases per profile with `enabled-modules`, inspect dormant policy rules, and invoke enabled module exports directly from `toolring call`. The guarded PostgreSQL profile explicitly enables its module.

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
