/** How many letters to add, drop, change or swap with the next one, to get from one word to the other. */
function distance(a: string, b: string): number {
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? rows[i - 2]![j - 2]! + 1 : Infinity;
      row.push(Math.min(rows[i - 1]![j]! + 1, row[j - 1]! + 1, rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1), swapped));
    }
    rows.push(row);
  }
  return rows[a.length]![b.length]!;
}

/** ` — did you mean …?` with the words closest to a mistyped one, or nothing: at most two letters may be off, and most of the word is right. */
export function didYouMean(typed: string, known: readonly string[]): string | undefined {
  const close = known.map((word) => ({ word, off: distance(typed.toLowerCase(), word) })).filter(({ word, off }) => off <= Math.min(2, Math.floor(word.length / 3)));
  const best = Math.min(...close.map(({ off }) => off));
  const words = close.filter(({ off }) => off === best).map(({ word }) => word);
  return words.length && words.length <= 3 ? ` — did you mean ${words.join(" or ")}?` : undefined;
}
