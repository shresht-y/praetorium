---
type: reference
status: active
summary: Every kind of link the reading view resolves.
aliases: [link cases]
related: "[[Target]]"
---
# Links

## Wikilinks
- A note: [[Target]]
- With an alias: [[Target|the target]]
- A heading: [[Target#Second heading]]
- A heading path: [[Target#Second heading#Deeper]]
- A block: [[Target#^the-block]]
- A heading here: [[#Markdown links]]
- By path: [[Folder/Target]]
- A shared name, found next to this note first: [[Same name]]
- The other one, by its folder: [[Other/Same name]]
- Not written yet: [[Someday note]]
- Case doesn't matter: [[target]]

## Markdown links
- Relative: [the target](Folder/Target.md)
- With a heading: [second](Folder/Target.md#Second%20heading)
- Spaces encoded: [same](Same%20name.md)
- A heading here: [wikilinks](#Wikilinks)
- To the web: [example](https://example.com/page)
- A bare address: https://example.com/bare
- Nowhere: [missing](Missing.md)

## Not links
- In code: `[[Target]]` and `#not-a-tag`
- Escaped: \[[Target]]

```text
[[Target]] in a code block
```
