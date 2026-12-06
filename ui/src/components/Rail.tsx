import { Layers } from "lucide-react";
import { SCREENS, type ScreenId } from "../screens.ts";

/** The left rail (desktop) or the bottom tab bar (phone): one button per screen, the current one marked. */
export function Rail({
  active,
  onSelect,
  variant,
}: {
  active: ScreenId;
  onSelect: (id: ScreenId) => void;
  variant: "rail" | "tabbar";
}) {
  return (
    <nav className={variant} aria-label="Screens">
      {variant === "rail" && <Layers className="rail-logo" size={28} aria-label="Praetorium" role="img" />}
      <ul>
        {SCREENS.map(({ id, title, short, icon: Icon, builtIn, available }) => {
          const label = available ? title : `${title} (${builtIn})`;
          return (
            <li key={id}>
              <button
                type="button"
                className="rail-item"
                aria-label={label}
                title={label}
                aria-current={id === active ? "page" : undefined}
                disabled={!available}
                onClick={() => {
                  onSelect(id);
                }}
              >
                <Icon size={22} aria-hidden="true" />
                {variant === "tabbar" && <span className="tabbar-label">{short}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
