import { type CSSProperties, useState } from "react";
import type { AgentProfile } from "../api.ts";
import {
  badgeColor,
  fileUrl,
  initials,
  isLight,
  type MatchedBy,
  safeColor,
} from "../profiles.ts";

export type AvatarSize = "sm" | "md" | "lg";

interface AvatarProps {
  name: string; // the agent's own name
  profile: AgentProfile | null;
  by?: MatchedBy; // how the profile was found; "role" lends it to an agent of another name
  size?: AvatarSize;
  /** The agent's name is written next to the avatar: hide it from screen readers, so they don't read it twice
   * (audit 3b L6). The tooltip stays. */
  decorative?: boolean;
}

/** An agent as the concept art draws it: its profile's image in a ring of its color, else (no image, or one that
 * won't load) an initials badge in its color, or in one derived from its name.
 *
 * An agent whose profile was found by its role alone isn't that profile's agent: it gets its own initials on the
 * profile's color, in a dashed ring, "matched by role" (audit 3b L5). */
export function Avatar({
  name,
  profile,
  by = "name",
  size = "md",
  decorative = false,
}: AvatarProps) {
  const [broken, setBroken] = useState<string | null>(null); // the URL that failed to load: a new version is tried
  const color = safeColor(profile?.color);
  const lent = profile !== null && by === "role";
  const src =
    profile?.avatar && !lent
      ? fileUrl(profile.avatar, profile.avatar_version)
      : null;
  const about = lent ? `matched by role: ${profile.name}` : profile?.title;
  const label = about ? `${name}, ${about}` : name;
  const a11y = decorative
    ? { "aria-hidden": true }
    : { role: "img", "aria-label": label };
  if (src !== null && broken !== src) {
    const ring: CSSProperties = color === null ? {} : { borderColor: color };
    return (
      <span
        className={`avatar avatar-${size} avatar-image`}
        {...a11y}
        title={label}
        style={ring}
      >
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => {
            setBroken(src);
          }}
        />
      </span>
    );
  }
  const fill: CSSProperties =
    color === null
      ? { backgroundColor: badgeColor(name), color: "var(--color-on-accent)" }
      : {
          backgroundColor: color,
          color: isLight(color)
            ? "var(--color-on-accent)"
            : "var(--color-text)",
        };
  return (
    <span
      className={`avatar avatar-${size} avatar-badge${lent ? " avatar-by-role" : ""}`}
      {...a11y}
      title={label}
      style={fill}
    >
      <span aria-hidden="true">{initials(name)}</span>
    </span>
  );
}
