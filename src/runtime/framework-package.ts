// One literal for two opposite rules: the bundle generator rejects a runtime
// import of this specifier, while `isFrameworkRuntimeModule` treats it as
// runtime-provided (ADR-004 D10). Two literals could drift silently.
// Keep this module import-free so the generator can read it without pulling
// the built-in executors into its graph.
export const FRAMEWORK_PACKAGE = "@sageox/attest";
