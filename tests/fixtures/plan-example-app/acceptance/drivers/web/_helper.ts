// `_*.ts` is covered by the default excludes; otherwise its missing `verbs`
// export would be a no-verbs fault.
export function buildSelector(label: string): string {
  return `[aria-label="${label}"]`;
}
