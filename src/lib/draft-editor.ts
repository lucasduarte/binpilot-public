/** The state of an "Ajustar"-style editor over settings that live somewhere
 * else (the engine's store, read by polling): what the editor opened on
 * (`base`), what the owner is typing (`draft`) and the freshest settings
 * known (`latest`). A pure reducer, so the rules are tested without a DOM:
 *
 * - closed: it follows the freshest settings, so opening always starts from
 *   them (never from the ones of an earlier render);
 * - open: the owner's draft is never overwritten; if the settings changed
 *   meanwhile (another tab, Telegram) `stale` says so, and `reloadEditor`
 *   takes the new ones on request;
 * - saving sends only what differs from `base` (`changedFields`), so a field
 *   the owner did not touch is never sent back with an old value. */
export type DraftEditor<T> = {
  editing: boolean;
  base: T;
  draft: T;
  latest: T;
  /** Open, and the settings changed since the editor opened. */
  stale: boolean;
};

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

export const closedEditor = <T>(fresh: T): DraftEditor<T> => ({
  editing: false,
  base: fresh,
  draft: fresh,
  latest: fresh,
  stale: false,
});

/** Ajustar clicked: opens on the freshest settings. */
export const openEditor = <T>(fresh: T): DraftEditor<T> => ({
  ...closedEditor(fresh),
  editing: true,
});

/** Ajustar clicked again, or Salvar: closes, and follows the settings again. */
export const closeEditor = <T>(state: DraftEditor<T>): DraftEditor<T> =>
  closedEditor(state.latest);

/** The settings as they are now (each render passes them). Returns the same
 * object when nothing changed. */
export function observeFresh<T>(
  state: DraftEditor<T>,
  fresh: T,
): DraftEditor<T> {
  if (same(fresh, state.latest)) return state;
  if (!state.editing) return closedEditor(fresh);
  return { ...state, latest: fresh, stale: !same(fresh, state.base) };
}

/** "Recarregar": the draft starts over from the freshest settings. */
export const reloadEditor = <T>(state: DraftEditor<T>): DraftEditor<T> => ({
  ...closedEditor(state.latest),
  editing: true,
});

export const editDraft = <T>(
  state: DraftEditor<T>,
  draft: T,
): DraftEditor<T> => ({ ...state, draft });

/** The fields of the draft that differ from the base. */
export function changedFields<T extends Record<string, unknown>>(
  draft: T,
  base: T,
  keys: readonly (keyof T)[],
): Partial<T> {
  const changed: Partial<T> = {};
  for (const key of keys)
    if (draft[key] !== base[key]) changed[key] = draft[key];
  return changed;
}

/** The fields the owner edited (draft differs from base) that ALSO changed
 * elsewhere since the editor opened (latest differs from base): saving
 * decides them in favour of the owner's value. Deep values compare by JSON. */
export function conflictingFields<T extends Record<string, unknown>>(
  state: DraftEditor<T>,
  keys: readonly (keyof T)[],
): (keyof T)[] {
  if (!state.editing || !state.stale) return [];
  return keys.filter(
    (key) =>
      !same(state.draft[key], state.base[key]) &&
      !same(state.latest[key], state.base[key]),
  );
}
