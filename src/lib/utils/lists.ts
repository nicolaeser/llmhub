export function textList(values: readonly (string | null)[] | null | undefined): string[] {
  return (values ?? []).filter((value): value is string => value !== null);
}
