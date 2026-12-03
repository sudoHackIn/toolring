# @sudohackin/toolring-mcp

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
