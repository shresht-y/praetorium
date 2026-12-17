// markdown-it-footnote's own types (@types/markdown-it-footnote) are written for markdown-it's CommonJS build:
// a markdown-it plugin, used as one.
declare module "markdown-it-footnote" {
  import type MarkdownIt from "markdown-it";

  const footnote: (md: MarkdownIt) => void;
  export default footnote;
}
