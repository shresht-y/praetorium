import type { ScreenId } from "../screens.ts";
import { ActivityScreen } from "./ActivityScreen.tsx";
import { AgentsScreen } from "./AgentsScreen.tsx";
import { GraphScreen } from "./GraphScreen.tsx";
import { NotesScreen } from "./NotesScreen.tsx";
import { Placeholder } from "./Placeholder.tsx";
import { SearchScreen } from "./SearchScreen.tsx";

/** A screen's contents: the ones built so far, else a placeholder naming the task that builds it. */
export function ScreenView({ id }: { id: ScreenId }) {
  if (id === "activity") return <ActivityScreen />;
  if (id === "agents") return <AgentsScreen />;
  if (id === "graph") return <GraphScreen />;
  if (id === "notes") return <NotesScreen />;
  if (id === "search") return <SearchScreen />;
  return <Placeholder id={id} />;
}
