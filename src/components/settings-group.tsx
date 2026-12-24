"use client";
import { uiText } from "@/lib/i18n";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

/** An area of a settings group, with its own endpoint, validation and
 * messages. `save` throws what went wrong, in the area's words. `dirty`: the
 * owner changed something here. An unchanged area is never sent, so a group
 * save writes only what was edited and never echoes a credential back. */
export type SettingsSection = {
  label: string;
  dirty: () => boolean;
  save: () => Promise<void> | void;
};
export type SettingsSaveResult = {
  saved: string[];
  failed: { label: string; message: string }[];
};

/** One after the other, each on its own endpoint (the server writes one
 * settings file, and a password asked once serves the next). A failure does
 * not stop the rest: the areas are independent. */
export async function saveSections(
  sections: readonly SettingsSection[],
): Promise<SettingsSaveResult> {
  const result: SettingsSaveResult = { saved: [], failed: [] };
  for (const section of sections) {
    if (!section.dirty()) continue;
    try {
      await section.save();
      result.saved.push(section.label);
    } catch (cause) {
      result.failed.push({
        label: section.label,
        message:
          cause instanceof Error ? cause.message : "Não foi possível salvar.",
      });
    }
  }
  return result;
}

/** What a group's save says: what was saved and what was not, with why. */
export function settingsSaveText({ saved, failed }: SettingsSaveResult) {
  if (!saved.length && !failed.length) return "Nada mudou neste grupo.";
  return [
    saved.length ? `Salvo: ${saved.join(", ")}.` : "",
    ...failed.map(({ label, message }) => `Não salvo: ${label}. ${message}`),
  ]
    .filter(Boolean)
    .join(" ");
}

type Register = (id: string, section: RefObject<SettingsSection>) => () => void;
type Group = { register: Register; recheck: () => void };
const GroupContext = createContext<Group | null>(null);

/** Whether any area of a group has an edit not saved yet. An area that
 * cannot tell (its dirty() throws) counts as unchanged. */
export function groupDirty(sections: readonly SettingsSection[]) {
  return sections.some((section) => {
    try {
      return section.dirty();
    } catch {
      return false;
    }
  });
}

/** Joins an area to the group around it (none: nothing to join). After
 * each of its renders the group looks again for unsaved edits: an area's
 * state may live in it alone, where the group never re-renders. */
export function useSettingsSection(section: SettingsSection) {
  const group = useContext(GroupContext);
  const latest = useRef(section);
  latest.current = section;
  const id = useId();
  const register = group?.register;
  useEffect(() => register?.(id, latest), [register, id]);
  useEffect(() => group?.recheck());
}

/** The same, for an area whose state lives in a parent outside the group. */
export function SettingsSectionLink(section: SettingsSection) {
  useSettingsSection(section);
  return null;
}

/** A block of a settings tab, always open: a title, what it is set to now
 * (`status`) and its fields. `wide`: takes the whole row. */
export function SettingsCard({
  id,
  title,
  status,
  wide,
  className,
  actions,
  children,
}: {
  /** Where a link from another page lands. */
  id?: string;
  title: ReactNode;
  status?: ReactNode;
  wide?: boolean;
  className?: string;
  /** Small buttons on the right of the title. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      className={`settings-card${wide ? " wide" : ""}${className ? ` ${className}` : ""}`}
    >
      <header className="settings-card-head">
        <h3>{uiText(title)}</h3>
        {status !== undefined && (
          <span className="settings-card-status">{uiText(status)}</span>
        )}
        {actions && <div className="settings-card-actions">{actions}</div>}
      </header>
      {children}
    </section>
  );
}

export type SettingsTab = {
  id: string;
  label: string;
  /** An edit not saved yet in the tab. */
  dirty?: boolean;
  /** Something wrong there (a connection error). */
  alert?: boolean;
};

/** The tabs of Configurações: one group each, all mounted (an edit in a tab
 * survives a look at another), one shown. */
export function SettingsTabs({
  tabs,
  active,
  onSelect,
}: {
  tabs: readonly SettingsTab[];
  active: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div
      className="settings-tabs"
      role="tablist"
      aria-label={uiText("Configurações")}
    >
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          id={`settings-tab-${tab.id}`}
          aria-selected={tab.id === active}
          aria-controls={`settings-${tab.id}`}
          className={tab.id === active ? "active" : undefined}
          onClick={() => onSelect(tab.id)}
        >
          {uiText(tab.label)}
          {tab.alert ? (
            <b
              className="settings-tab-mark alert"
              aria-label={uiText("com erro")}
            />
          ) : tab.dirty ? (
            <b className="settings-tab-mark" aria-label={uiText("não salvo")} />
          ) : null}
        </button>
      ))}
    </div>
  );
}

/** One tab of Configurações: its cards and one save for the areas inside
 * it, in a bar at the bottom. Hidden (still mounted) when another tab is
 * shown. */
export function SettingsGroup({
  id,
  tab,
  hint,
  active,
  onDirtyChange,
  saveLabel,
  children,
}: {
  id: string;
  /** The tab's own id (the strip's button names the panel). */
  tab: string;
  hint: string;
  active: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  saveLabel: string;
  children: ReactNode;
}) {
  const sections = useRef(new Map<string, RefObject<SettingsSection>>());
  // The tab's mark and "não salvo" in the bar: an area has an edit to save.
  const [dirty, setDirty] = useState(false);
  const recheck = useCallback(() => {
    const now = groupDirty(
      [...sections.current.values()].map((section) => section.current),
    );
    setDirty((was) => (was === now ? was : now));
  }, []);
  const register = useCallback<Register>(
    (key, section) => {
      sections.current.set(key, section);
      recheck();
      return () => {
        sections.current.delete(key);
        recheck();
      };
    },
    [recheck],
  );
  const [group] = useState(() => ({ register, recheck }));
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SettingsSaveResult>();
  const tellDirty = useRef(onDirtyChange);
  tellDirty.current = onDirtyChange;
  useEffect(() => tellDirty.current?.(dirty), [dirty]);
  async function save() {
    setSaving(true);
    setResult(undefined);
    try {
      setResult(
        await saveSections(
          [...sections.current.values()].map((section) => section.current),
        ),
      );
    } finally {
      setSaving(false);
      recheck();
    }
  }
  return (
    <GroupContext.Provider value={group}>
      <section
        className="settings-block"
        id={id}
        role="tabpanel"
        aria-labelledby={`settings-tab-${tab}`}
        hidden={!active}
      >
        <div className="settings-cards">{children}</div>
        <div
          className={`settings-savebar${dirty || saving || result ? " is-live" : ""}`}
        >
          <span className="settings-savebar-text">
            {result ? (
              <span
                className={result.failed.length ? "field-error" : "muted"}
                role={result.failed.length ? "alert" : "status"}
              >
                {uiText(settingsSaveText(result))}
              </span>
            ) : dirty ? (
              <b className="settings-unsaved" role="status">
                {uiText("Alterações não salvas")}
              </b>
            ) : (
              <span className="muted">{uiText(hint)}</span>
            )}
          </span>
          <button
            type="button"
            className={dirty || saving ? "button primary" : "button"}
            aria-busy={saving}
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? uiText("Salvando…") : uiText(saveLabel)}
          </button>
        </div>
      </section>
    </GroupContext.Provider>
  );
}
