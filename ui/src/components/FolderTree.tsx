// The Notes screen's folder tree (Task 3e): the vault's folders and notes, the open note highlighted and its folders
// opened; a click on a note opens it. Folders open and close with a click, or with Enter or Space on their button.
import { ChevronDown, ChevronRight, FileText, Folder } from "lucide-react";
import { useEffect, useRef } from "react";
import type { FolderNode, TreeNode } from "../notes/tree.ts";

interface FolderTreeProps {
  root: FolderNode;
  open: string | null; // the open note's path
  expanded: ReadonlySet<string>; // folder paths shown open
  onToggle: (folder: string) => void;
  onOpen: (path: string) => void;
}

export function FolderTree({
  root,
  open,
  expanded,
  onToggle,
  onOpen,
}: FolderTreeProps) {
  const tree = useRef<HTMLUListElement | null>(null);
  useEffect(() => {
    // the open note in view, as its folders open (a note opened from the graph may be deep in the tree)
    tree.current
      ?.querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [open]);
  return (
    <ul ref={tree} className="tree" aria-label="Vault folders">
      {root.children.map((node) => (
        <Branch
          key={node.path}
          node={node}
          depth={0}
          {...{ open, expanded, onToggle, onOpen }}
        />
      ))}
    </ul>
  );
}

function Branch({
  node,
  depth,
  open,
  expanded,
  onToggle,
  onOpen,
}: Omit<FolderTreeProps, "root"> & { node: TreeNode; depth: number }) {
  const indent = {
    paddingInlineStart: `calc(${String(depth)} * var(--space-4) + var(--space-2))`,
  };
  if (node.kind === "note") {
    const current = node.path === open;
    return (
      <li>
        <button
          type="button"
          className="tree-item tree-note"
          style={indent}
          aria-current={current ? "page" : undefined}
          title={node.path}
          onClick={() => {
            onOpen(node.path);
          }}
        >
          <FileText size={16} aria-hidden />
          <span className="tree-name">{node.name}</span>
        </button>
      </li>
    );
  }
  const shown = expanded.has(node.path);
  const Chevron = shown ? ChevronDown : ChevronRight;
  return (
    <li>
      <button
        type="button"
        className="tree-item tree-folder"
        style={indent}
        aria-expanded={shown}
        onClick={() => {
          onToggle(node.path);
        }}
      >
        <Chevron size={14} aria-hidden className="tree-chevron" />
        <Folder size={16} aria-hidden />
        <span className="tree-name">{node.name}</span>
      </button>
      {shown && (
        <ul aria-label={node.name}>
          {node.children.map((child) => (
            <Branch
              key={child.path}
              node={child}
              depth={depth + 1}
              {...{ open, expanded, onToggle, onOpen }}
            />
          ))}
        </ul>
      )}
    </li>
  );
}
