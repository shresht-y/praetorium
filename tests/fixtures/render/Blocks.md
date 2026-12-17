---
type: reference
status: active
summary: Block IDs, tags, highlights, comments, task lists, footnotes, tables and code.
tags: [fixture]
---
# Blocks

## Tags
Inline tags: #alpha, #nested/tag and #with-dash. Not tags: #123, issue#4, a [[Links#Wikilinks]] heading.

## Highlights and comments
This is ==highlighted==, ~~struck~~ and %%hidden%% visible.

%%
A comment on lines of its own,

across a blank line.
%%

After the comment.

An HTML comment <!-- hidden as well --> in a line, and markers of a generated list:

<!-- generated:start -->
- Generated item
<!-- generated:end -->

<!-- An HTML comment
over two lines -->
After the HTML comments.

## Block IDs
A paragraph named by an ID on its own line.
^own-line

| Name | Link |
| ---- | ---- |
| one  | [[Target\|aliased in a table]] |
| two  | plain |

^the-table

## Tasks
- [ ] To do
- [x] Done
- [-] Cancelled
- Not a task

## Footnotes
A claim with a footnote.[^1]

[^1]: The footnote's text.

## Code
```python
def hello():
    return "[[not a link]] #not-a-tag"
```

```mermaid
graph LR; A --> B
```

    indented code

Line one
line two, after a single line break.
