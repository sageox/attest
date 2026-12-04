// Every entry is a non-function: the file declares verbs, so this is a defect,
// not the no-verbs case.
export const verbs = {
  list: undefined as unknown as () => void,
  create: 42 as unknown as () => void,
};
