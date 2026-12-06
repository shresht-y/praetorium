import type { ScreenId } from "../screens.ts";
import { ActivityScreen } from "./ActivityScreen.tsx";
import { Placeholder } from "./Placeholder.tsx";

/** A screen's contents: the ones built so far, else a placeholder naming the task that builds it. */
export function ScreenView({ id }: { id: ScreenId }) {
  return id === "activity" ? <ActivityScreen /> : <Placeholder id={id} />;
}
