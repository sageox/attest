// The test adds a sibling symlink pointing outside this root at runtime; this
// file shows in-root modules still resolve.
export const verbs = {
  ok: () => ({ ok: true }),
};
