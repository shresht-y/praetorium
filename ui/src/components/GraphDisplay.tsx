// The live graph's display settings (Task 3c, increment 6): filters, color groups and local-graph mode, in a panel
// over the graph. It only edits a `GraphView`; what the view means is in graph/view.ts.
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { useId } from "react";
import {
  type ColorGroup,
  DEFAULT_VIEW,
  type Facets,
  GROUP_COLORS,
  type GraphFilters,
  type GraphView,
  isDefault,
  type LocalMode,
  MAX_HOPS,
} from "../graph/view.ts";

export const GROUP_NAMES = [
  "Blue",
  "Pink",
  "Cyan",
  "Coral",
  "Lime",
  "Sand",
] as const;

/** A group's color, as CSS: its palette token. */
export function groupColor(color: number): string {
  return `var(--color-group-${String((color % GROUP_COLORS) + 1)})`;
}

interface Props {
  id: string;
  view: GraphView;
  facets: Facets;
  picked: string | null; // the picked note's title: local mode centres on it
  onChange: (view: GraphView) => void;
}

function toggled(list: readonly string[], value: string): string[] {
  return list.includes(value)
    ? list.filter((v) => v !== value)
    : [...list, value];
}

/** The values to offer: what the vault has, plus any the reader picked that it no longer has (so they can be unpicked). */
function offered(have: readonly string[], picked: readonly string[]): string[] {
  return [...new Set([...have, ...picked])].sort((a, b) => a.localeCompare(b));
}

function Chips({
  label,
  values,
  picked,
  onToggle,
}: {
  label: string;
  values: readonly string[];
  picked: readonly string[];
  onToggle: (value: string) => void;
}) {
  if (values.length === 0) return null;
  return (
    <div className="graph-display-chips" role="group" aria-label={label}>
      <span className="graph-display-label">{label}</span>
      {values.map((value) => (
        <button
          key={value}
          type="button"
          className="graph-chip"
          aria-pressed={picked.includes(value)}
          onClick={() => {
            onToggle(value);
          }}
        >
          {value}
        </button>
      ))}
    </div>
  );
}

function Check({
  label,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className="graph-display-check">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.checked);
        }}
      />
      {label}
    </label>
  );
}

export function GraphDisplay({ id, view, facets, picked, onChange }: Props) {
  const help = useId();
  const { filters, groups, local } = view;
  const setFilters = (change: Partial<GraphFilters>) => {
    onChange({ ...view, filters: { ...filters, ...change } });
  };
  const setLocal = (change: Partial<LocalMode>) => {
    onChange({ ...view, local: { ...local, ...change } });
  };
  const setGroups = (next: ColorGroup[]) => {
    onChange({ ...view, groups: next });
  };
  const setGroup = (at: number, change: Partial<ColorGroup>) => {
    setGroups(groups.map((g, i) => (i === at ? { ...g, ...change } : g)));
  };
  const move = (at: number, by: number) => {
    const next = [...groups];
    const [g] = next.splice(at, 1);
    if (g !== undefined) next.splice(at + by, 0, g);
    setGroups(next);
  };

  return (
    <section id={id} className="graph-display" aria-label="Display">
      <fieldset>
        <legend>Filters</legend>
        <Chips
          label="Type"
          values={offered(facets.types, filters.types)}
          picked={filters.types}
          onToggle={(v) => {
            setFilters({ types: toggled(filters.types, v) });
          }}
        />
        <Chips
          label="Status"
          values={offered(facets.statuses, filters.statuses)}
          picked={filters.statuses}
          onToggle={(v) => {
            setFilters({ statuses: toggled(filters.statuses, v) });
          }}
        />
        <label className="graph-display-field">
          <span className="graph-display-label">Folder</span>
          <select
            value={filters.folder}
            onChange={(event) => {
              setFilters({ folder: event.target.value });
            }}
          >
            <option value="">Any folder</option>
            {offered(
              facets.folders,
              filters.folder === "" ? [] : [filters.folder],
            ).map((folder) => (
              <option key={folder} value={folder}>
                {folder}
              </option>
            ))}
          </select>
        </label>
        <label className="graph-display-field">
          <span className="graph-display-label">Tag</span>
          <select
            value={filters.tag}
            onChange={(event) => {
              setFilters({ tag: event.target.value });
            }}
          >
            <option value="">Any tag</option>
            {offered(facets.tags, filters.tag === "" ? [] : [filters.tag]).map(
              (tag) => (
                <option key={tag} value={tag}>
                  #{tag}
                </option>
              ),
            )}
          </select>
        </label>
        <Check
          label="Links to notes not written yet"
          checked={filters.unresolved}
          onChange={(on) => {
            setFilters({ unresolved: on });
          }}
        />
        <Check
          label="Notes with no links"
          checked={filters.orphans}
          onChange={(on) => {
            setFilters({ orphans: on });
          }}
        />
      </fieldset>

      <fieldset>
        <legend>Color groups</legend>
        <p id={help} className="graph-display-help">
          <code>type:</code>, <code>status:</code>, <code>folder:</code>,{" "}
          <code>tag:</code>, <code>path:</code> or words in the title;{" "}
          <code>-</code> leaves out. The first group that matches colors a note.
        </p>
        <ol className="graph-groups" aria-label="Color groups">
          {groups.map((group, at) => {
            const n = String(at + 1);
            return (
              <li key={at} className="graph-group">
                <span
                  className="graph-group-swatch"
                  style={{ background: groupColor(group.color) }}
                  aria-hidden
                />
                <select
                  aria-label={`Group ${n} color`}
                  value={group.color}
                  onChange={(event) => {
                    setGroup(at, { color: Number(event.target.value) });
                  }}
                >
                  {GROUP_NAMES.map((name, i) => (
                    <option key={name} value={i}>
                      {name}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  aria-label={`Group ${n} query`}
                  aria-describedby={help}
                  placeholder="tag:git"
                  spellCheck={false}
                  value={group.query}
                  onChange={(event) => {
                    setGroup(at, { query: event.target.value });
                  }}
                />
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Move group ${n} up`}
                  title="Move up"
                  disabled={at === 0}
                  onClick={() => {
                    move(at, -1);
                  }}
                >
                  <ArrowUp aria-hidden size={16} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Move group ${n} down`}
                  title="Move down"
                  disabled={at === groups.length - 1}
                  onClick={() => {
                    move(at, 1);
                  }}
                >
                  <ArrowDown aria-hidden size={16} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Remove group ${n}`}
                  title="Remove"
                  onClick={() => {
                    setGroups(groups.filter((_, i) => i !== at));
                  }}
                >
                  <X aria-hidden size={16} />
                </button>
              </li>
            );
          })}
        </ol>
        <button
          type="button"
          className="graph-display-add"
          onClick={() => {
            setGroups([
              ...groups,
              { query: "", color: groups.length % GROUP_COLORS },
            ]);
          }}
        >
          <Plus aria-hidden size={16} /> Add group
        </button>
      </fieldset>

      <fieldset>
        <legend>Local graph</legend>
        <Check
          label="Only around the picked note"
          checked={local.on}
          onChange={(on) => {
            setLocal({ on });
          }}
        />
        {local.on && (
          <p className="graph-display-help">
            {picked === null
              ? "Pick a note to centre it."
              : `Around ${picked}.`}
          </p>
        )}
        <label className="graph-display-field">
          <span className="graph-display-label">Hops</span>
          <select
            value={local.hops}
            onChange={(event) => {
              setLocal({ hops: Number(event.target.value) });
            }}
          >
            {Array.from({ length: MAX_HOPS }, (_, i) => (
              <option key={i} value={i + 1}>
                {i + 1}
              </option>
            ))}
          </select>
        </label>
        {/* at least one way stays on: the last one can't be turned off (audit L8) */}
        <Check
          label="Links out"
          checked={local.outgoing}
          disabled={local.outgoing && !local.incoming}
          onChange={(on) => {
            setLocal({ outgoing: on });
          }}
        />
        <Check
          label="Links in"
          checked={local.incoming}
          disabled={local.incoming && !local.outgoing}
          onChange={(on) => {
            setLocal({ incoming: on });
          }}
        />
        <Check
          label="Links between neighbours"
          checked={local.neighborLinks}
          onChange={(on) => {
            setLocal({ neighborLinks: on });
          }}
        />
      </fieldset>

      <button
        type="button"
        className="graph-display-reset"
        disabled={isDefault(view)}
        onClick={() => {
          onChange(DEFAULT_VIEW);
        }}
      >
        Reset
      </button>
    </section>
  );
}
