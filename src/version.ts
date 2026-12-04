// Leaf module with no imports: the runner stamps these, and src/index.ts
// re-exports the runner, so importing the barrel there would be a cycle.
// tests/publish-guard keeps both in step with package.json.

/** The npm package name this engine ships as; stamped as `RunReport.engine.name`. */
export const ENGINE_NAME = "@sageox/attest";

/** The package version that ran; stamped as `RunReport.engine.version`. */
export const ATTEST_VERSION = "0.1.0";
