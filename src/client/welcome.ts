/**
 * The first-run Welcome document, and detection of an untouched copy (dropped when pairing into another vault so
 * linked devices don't accumulate duplicate Welcome docs).
 */
import * as Y from "yjs";
import { FRAGMENT, fragmentText, type Vault } from "./storage/vault";
import { MOD, SHIFT } from "./ui/shell";

export const WELCOME_TITLE = "Welcome to Foxpad";

export const WELCOME_MD = `Write in **Markdown** without the clutter. Everything saves locally as you type and works offline. Link another device in **Settings** to sync *end-to-end encrypted*.

- **Bold**, *italic*, ~~strikethrough~~, \`code\`, and [links](https://github.github.com/gfm/)
- Headings, quotes, lists, checklists, tables, and code blocks
- Drop \`.md\` files anywhere on the window to import

## Getting started

- [x] Open Foxpad
- [ ] Create a document
- [ ] Link another device in **Settings**

## Shortcuts

| Shortcut | Action |
| --- | --- |
| ${MOD}B / ${MOD}I | Bold / italic |
| ${MOD}K | Insert link |
| ${MOD}${SHIFT}P or ${MOD}${SHIFT}K | Command palette |
| ${MOD}P | Print / Save PDF |
| ${MOD}\\ | Toggle sidebar |

> Type \`# \`, \`- \`, \`1. \`, \`[ ] \`, or \`\`\`\` \`\`\` \`\`\`\` at the start of a line to format as you go.

\`\`\`js
console.log("Hello, Foxpad");
\`\`\`
`;

let templateText: string | null = null;

/** True when doc `id` still has the Welcome title and exactly the template's content (trashed or not). */
export async function isUntouchedWelcome(vault: Vault, id: string): Promise<boolean> {
  const meta = vault.getMeta(id);
  if (!meta || meta.title !== WELCOME_TITLE) return false;
  if (templateText === null) {
    const { markdownIntoYDoc } = await import("./io/markdown-io");
    const tmp = new Y.Doc();
    markdownIntoYDoc(WELCOME_MD, tmp);
    templateText = fragmentText(tmp.getXmlFragment(FRAGMENT));
    tmp.destroy();
  }
  return (await vault.getDocText(id)) === templateText;
}
