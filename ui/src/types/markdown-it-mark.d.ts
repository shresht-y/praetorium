// markdown-it-mark ships no types: a markdown-it plugin, used as one.
declare module "markdown-it-mark" {
  import type MarkdownIt from "markdown-it";

  const mark: (md: MarkdownIt) => void;
  export default mark;
}
