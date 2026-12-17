// A verb with one path per device, plus two malformed ones: a typo'd device key
// and an empty object. Only the well-formed verb registers.
export const verbs = {
  remove: {
    desktop: () => ({ path: "menu" }),
    phone: () => ({ path: "sheet" }),
  },
  typo: { phon: () => ({}) } as unknown as () => void,
  empty: {} as unknown as () => void,
};
