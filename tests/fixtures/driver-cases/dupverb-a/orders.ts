// dupverb-a and dupverb-b both export `list` from `orders.ts`: a duplicate verb
// address, not only a module-id collision.
export const verbs = {
  list: () => ({ ok: true }),
};
