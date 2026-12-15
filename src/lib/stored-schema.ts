import type { z } from "zod";

/** Records read back from disk (the server settings file, a stored TP/SL
 * rule) may hold keys a newer version wrote: after a rollback, or while the
 * engine and the panel run different versions for a moment. A strict schema
 * refused the whole record then: an older engine could not read its
 * settings at all, and a rule's TP/SL went "unavailable". Here a key the
 * schema does not know is left out of what is read, named once in the log,
 * and everything else is validated as strictly as before: a known field
 * with a bad value still fails the parse (never dropped). Request bodies
 * keep the strict schemas. */
export function parseStored<T extends z.ZodType>(
  schema: T,
  value: unknown,
  label: string,
): { result: z.ZodSafeParseResult<z.output<T>>; dropped: string[] } {
  let input = value;
  const dropped: string[] = [];
  let result = schema.safeParse(input);
  // A nested object's unknown keys can show only once its parent parses.
  for (let round = 0; !result.success && round < 4; round++) {
    const unknown = result.error.issues.filter(
      (issue) => issue.code === "unrecognized_keys",
    );
    if (!unknown.length) break;
    input = structuredClone(input);
    for (const issue of unknown) {
      const at = issue.path.reduce<unknown>(
        (node, key) =>
          node && typeof node === "object"
            ? (node as Record<PropertyKey, unknown>)[key]
            : undefined,
        input,
      );
      if (!at || typeof at !== "object") continue;
      for (const key of issue.keys) {
        delete (at as Record<string, unknown>)[key];
        dropped.push([...issue.path, key].join("."));
      }
    }
    result = schema.safeParse(input);
  }
  if (dropped.length) noteDropped(label, dropped);
  return { result, dropped };
}

/** Said once per record kind and set of keys: a monitor reads its rules
 * every few seconds. Names only, never values (they may be credentials). */
const said = new Set<string>();
function noteDropped(label: string, keys: string[]) {
  const line = `${label}: ${keys.join(", ")}`;
  if (said.has(line)) return;
  if (said.size > 200) said.clear();
  said.add(line);
  console.warn(
    `[config] ${label}: campo desconhecido nesta versão, ignorado na leitura (${keys.join(", ")}).`,
  );
}
