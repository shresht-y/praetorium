import { type ScreenId, screen } from "../screens.ts";

/** A screen whose contents a later task builds: its title, as in the art, and which task that is. */
export function Placeholder({ id }: { id: ScreenId }) {
  const { title, builtIn } = screen(id);
  return (
    <section className="screen" aria-labelledby={`screen-${id}`}>
      <h1 id={`screen-${id}`} className="screen-title">
        {title}
      </h1>
      <p className="screen-note">Built in {builtIn}.</p>
    </section>
  );
}
