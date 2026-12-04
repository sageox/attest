# Executor package fixtures

Package sources a test installs into a temporary project's `node_modules`
(`tests/helpers/executor-package-fixture.ts`). They live outside
`node_modules` here because the repo ignores that directory.

| Package | Role |
|---|---|
| `@fixture/attest-echo-executor` | The executor package. Imports `echo-dep` and `@sageox/attest` at runtime. |
| `echo-dep` | A `dependencies` edge: must be staged. |
| `echo-native` | An `optionalDependencies` edge: must never be staged. |
