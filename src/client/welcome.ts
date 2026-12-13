/**
 * The first-run Welcome document, and detection of an untouched copy (dropped when pairing into another vault so
 * linked devices don't accumulate duplicate Welcome docs).
 */
import * as Y from "yjs";
import { markdownIntoYDoc } from "./io/markdown-io";
import { FRAGMENT, fragmentText, type Vault } from "./storage/vault";
import { MOD } from "./ui/shell";

export const WELCOME_TITLE = "Welcome to Foxpad";

export const WELCOME_MD = `Foxpad is a calm place to write. Everything is **Markdown** under the hood, saved on this device as you type, and synced *end-to-end encrypted* between your devices.

## What you can do

- **Bold**, *italic*, ~~strikethrough~~, \`inline code\` and [links](https://github.github.com/gfm/)
- Headings, quotes, lists and checklists
- Tables and fenced code blocks

### A checklist

- [x] Open Foxpad
- [ ] Write something
- [ ] Link another device from **Settings**

### A table

| Shortcut | Action |
| --- | --- |
| ${MOD}B / ${MOD}I | Bold / italic |
| ${MOD}K | Insert link (in the editor) |
| ${MOD}P or ${MOD}Shift+K | Command palette |
| ${MOD}\\ | Toggle sidebar |

> Tip: type \`# \`, \`- \`, \`1. \`, \`[ ] \` or \`\`\`\` \`\`\` \`\`\`\` at the start of a line to format as you go.

\`\`\`js
console.log("Hello from Foxpad");
\`\`\`

Drop \`.md\` files anywhere on the window to import them.
`;

let templateText: string | null = null;

/** True when doc `id` still has the Welcome title and exactly the template's content (trashed or not). */
export async function isUntouchedWelcome(vault: Vault, id: string): Promise<boolean> {
  const meta = vault.getMeta(id);
  if (!meta || meta.title !== WELCOME_TITLE) return false;
  if (templateText === null) {
    const tmp = new Y.Doc();
    markdownIntoYDoc(WELCOME_MD, tmp);
    templateText = fragmentText(tmp.getXmlFragment(FRAGMENT));
    tmp.destroy();
  }
  return (await vault.getDocText(id)) === templateText;
}
