// One real verb and one non-function entry: the valid verb still registers and
// the invalid entry is reported.
export const verbs = {
  list: () => ({ listed: true }),
  create: undefined as unknown as () => void,
};
