// Small pure string and search helpers.

export const lines = (...parts: (string | false | null | undefined)[]): string =>
  parts.filter((p): p is string => typeof p === 'string').join('\n');

export const fuzzyFilterByText = <T>(
  items: readonly T[],
  query: string,
  toText: (item: T) => string,
): T[] => {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...items];
  return items.filter((item) => {
    const haystack = toText(item).toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
};
