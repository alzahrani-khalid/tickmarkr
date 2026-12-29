export type Fields = Record<string, unknown>;

/** The part of TOML that Poetry, uv, PDM and Cargo write. Anything else throws, and so does a name that stands twice. */
export function readToml(source: string): Fields {
  let at = 0;
  const fail = (): never => { throw new Error(`not read as TOML at ${at}`); };
  const take = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    const found = pattern.exec(source)?.[0];
    if (found !== undefined) at = pattern.lastIndex;
    return found;
  };
  const space = (): void => { take(/(?:\s+|#[^\n]*)*/y); };
  const quoted = (): string | undefined => {
    const text = take(/"(?:[^"\\\n]|\\.)*"/y);
    if (text !== undefined) return JSON.parse(text) as string;
    return take(/'[^'\n]*'/y)?.slice(1, -1);
  };
  const table = (): Fields => Object.create(null) as Fields;
  const path = (): string[] => {
    const names = [take(/[\w-]+/y) ?? quoted() ?? fail()];
    while (take(/[ \t]*\.[ \t]*/y) !== undefined) names.push(take(/[\w-]+/y) ?? quoted() ?? fail());
    return names;
  };
  /** The table at the end of these names. The last one of a list of tables is the one that is open. */
  const down = (from: Fields, names: readonly string[]): Fields => names.reduce((one, name) => {
    const inner = one[name] ??= table(), open: unknown = Array.isArray(inner) ? inner.at(-1) : inner;
    return open !== null && typeof open === "object" && !Array.isArray(open) ? open as Fields : fail();
  }, from);
  const pair = (into: Fields): void => {
    const names = path(), last = names.at(-1)!, place = down(into, names.slice(0, -1));
    if (take(/[ \t]*=[ \t]*/y) === undefined || Object.hasOwn(place, last)) fail();
    place[last] = value();
  };
  const value = (): unknown => {
    const text = quoted();
    if (text !== undefined) return text;
    const word = take(/(?:true|false|[+-]?\d+(?:\.\d+)?)(?![\w.:+-])/y);
    if (word !== undefined) return JSON.parse(word.replace("+", "")) as unknown;
    const inner: unknown[] = [], fields = table(), open = take(/[[{]/y);
    if (open === undefined) fail();
    const end = open === "[" ? /\]/y : /\}/y;
    for (space(); take(end) === undefined; space()) {
      if (open === "[") inner.push(value()); else pair(fields);
      space();
      if (take(/,/y) === undefined) { if (take(end) === undefined) fail(); break; }
    }
    return open === "[" ? inner : fields;
  };
  const root = table(), begun = new WeakSet<Fields>();
  let here = root;
  for (space(); at < source.length; space()) {
    const list = take(/\[\[[ \t]*/y) !== undefined;
    if (list || take(/\[[ \t]*/y) !== undefined) {
      const names = path(), last = names.at(-1)!, place = down(root, names.slice(0, -1));
      if (take(list ? /[ \t]*\]\]/y : /[ \t]*\]/y) === undefined) fail();
      if (list) {
        const all = place[last] ??= [];
        if (!Array.isArray(all)) fail();
        (all as unknown[]).push(here = table());
      } else {
        here = Array.isArray(place[last]) ? fail() : down(place, [last]);
        if (begun.has(here)) fail();
        begun.add(here);
      }
    } else pair(here);
    if (take(/[ \t]*(?:#[^\n]*)?(?:\r?\n|$)/y) === undefined) fail();
  }
  return root;
}
