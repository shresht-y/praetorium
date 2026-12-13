// The Notes screen's folder tree (Task 3e), built from the notes `/graph` lists: folders first, then notes, each in
// Obsidian's default order (by name, ignoring case, numbers in their numeric order). Only notes: attachments and
// empty folders aren't in `/graph` (owner decision 2026-12-10).
import type { GraphNote, VaultGraph } from "../api.ts";

export interface FolderNode {
  kind: "folder";
  name: string;
  path: string; // vault path of the folder, "" for the vault itself
  children: TreeNode[];
}

export interface NoteNode {
  kind: "note";
  name: string; // the title: the file name without .md
  path: string;
}

export type TreeNode = FolderNode | NoteNode;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function sortTree(folder: FolderNode): void {
  folder.children.sort((a, b) =>
    a.kind === b.kind ? collator.compare(a.name, b.name) || a.path.localeCompare(b.path) : a.kind === "folder" ? -1 : 1,
  );
  for (const child of folder.children) if (child.kind === "folder") sortTree(child);
}

/** The vault's notes as a tree of folders. */
export function buildTree(notes: Iterable<Pick<GraphNote, "path" | "title">>): FolderNode {
  const root: FolderNode = { kind: "folder", name: "", path: "", children: [] };
  const folders = new Map<string, FolderNode>([["", root]]);
  const folderAt = (path: string): FolderNode => {
    const known = folders.get(path);
    if (known !== undefined) return known;
    const cut = path.lastIndexOf("/");
    const parent = folderAt(cut === -1 ? "" : path.slice(0, cut));
    const made: FolderNode = { kind: "folder", name: path.slice(cut + 1), path, children: [] };
    parent.children.push(made);
    folders.set(path, made);
    return made;
  };
  for (const note of notes) {
    const cut = note.path.lastIndexOf("/");
    folderAt(cut === -1 ? "" : note.path.slice(0, cut)).children.push({
      kind: "note",
      name: note.title,
      path: note.path,
    });
  }
  sortTree(root);
  return root;
}

/** The notes of a `/graph` answer (not its unresolved targets). */
export function notesOf(graph: VaultGraph): GraphNote[] {
  return graph.nodes.filter((node): node is GraphNote => node.path !== null);
}

/** The folders a note is in, outermost first: `A/B/C.md` is in `A` and `A/B`. */
export function foldersOf(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** A note's title from its path: the file name without `.md`. */
export function titleOfPath(path: string): string {
  return (path.split("/").pop() ?? path).replace(/\.md$/i, "");
}
