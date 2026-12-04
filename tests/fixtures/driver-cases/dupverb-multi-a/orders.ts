// dupverb-multi-a and dupverb-multi-b export the same two verbs in opposite key
// order; the reported offender must not depend on that order.
export const verbs = {
  alpha: () => ({ ok: true }),
  beta: () => ({ ok: true }),
};
