// tri-a, tri-b and tri-c all derive module id "orders"; tri-a and tri-b both
// export `shared`.
export const verbs = {
  shared: () => ({ ok: true }),
  aonly: () => ({ ok: true }),
};
