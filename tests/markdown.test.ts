import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { parseMarkdown, serializeMarkdown } from "../src/client/editor/markdown";
import { schema } from "../src/client/editor/schema";
import { markdownIntoYDoc, titleFromMarkdown, yDocToMarkdown } from "../src/client/io/markdown-io";

const L = (...lines: string[]) => lines.join("\n") + "\n";
const fence = "```";
const rt = (md: string) => serializeMarkdown(parseMarkdown(md));

/** serialize(parse(md)) equals `expected` and is idempotent afterwards. */
function expectCanonical(md: string, expected: string = md) {
  const once = rt(md);
  expect(once).toBe(expected);
  expect(rt(once)).toBe(once);
}

describe("blocks", () => {
  test("headings", () => {
    expectCanonical(L("# One", "", "## Two", "", "### Three", "", "#### Four", "", "##### Five", "", "###### Six"));
    const doc = parseMarkdown("### Three\n");
    expect(doc.firstChild!.type.name).toBe("heading");
    expect(doc.firstChild!.attrs.level).toBe(3);
  });

  test("setext headings normalise to ATX", () => {
    expectCanonical(L("Title", "=====", "", "Sub", "---"), L("# Title", "", "## Sub"));
  });

  test("paragraphs and escaping", () => {
    expectCanonical(L("Hello world.", "", "Second paragraph."));
    expectCanonical(L("\\# not a heading", "", "1\\. not a list", "", "\\- not a bullet", "", "a \\*star\\* and \\_under\\_"));
    const doc = parseMarkdown("\\# not a heading\n");
    expect(doc.firstChild!.type.name).toBe("paragraph");
    expect(doc.firstChild!.textContent).toBe("# not a heading");
  });

  test("blockquote", () => {
    expectCanonical(L("> quoted **text**", ">", "> second para"));
    expectCanonical(L("> outer", ">", "> > inner"));
    const doc = parseMarkdown("> q\n");
    expect(doc.firstChild!.type.name).toBe("blockquote");
  });

  test("horizontal rule", () => {
    expectCanonical(L("above", "", "***", "", "below"), L("above", "", "---", "", "below"));
    expect(parseMarkdown("---\n").firstChild!.type.name).toBe("horizontal_rule");
  });

  test("hard breaks", () => {
    expectCanonical(L("line one\\", "line two"));
    expectCanonical(L("trailing spaces  ", "next"), L("trailing spaces\\", "next"));
    expectCanonical(L("- item\\", "  continued"));
    expectCanonical(L("- [ ] task\\", "  continued"));
    expectCanonical(L("> quote\\", "> continued"));
    expectCanonical(L("**bold\\", "still bold**"));
    const p = parseMarkdown("a\\\nb\n").firstChild!;
    expect(p.child(1).type.name).toBe("hard_break");
  });

  test("soft breaks become spaces", () => {
    expectCanonical(L("one", "two"), L("one two"));
  });
});

describe("inline marks", () => {
  test("emphasis, strong, strike, code, link", () => {
    expectCanonical(L("*em* **strong** ~~strike~~ `code` [link](https://example.com)"));
    expectCanonical(L("_em_ __strong__"), L("*em* **strong**"));
    expectCanonical(L('[titled](https://example.com "A title")'));
    expectCanonical(L("***both***"));
    expectCanonical(L("**bold with *nested em* inside**"));
    expectCanonical(L("<https://example.com>"));
  });

  test("marks are parsed into schema marks", () => {
    const p = parseMarkdown("~~s~~ `c` [l](https://x.test)\n").firstChild!;
    expect(p.child(0).marks.map((m) => m.type.name)).toEqual(["strike"]);
    expect(p.child(2).marks.map((m) => m.type.name)).toEqual(["code"]);
    const link = p.child(4).marks[0];
    expect(link.type.name).toBe("link");
    expect(link.attrs.href).toBe("https://x.test");
  });

  test("code spans with backticks", () => {
    expectCanonical(L("use `` a`b `` here"));
  });

  test("images are not supported and degrade to links", () => {
    const out = rt("![alt](https://x.test/a.png)\n");
    expect(out).toBe(L("\\![alt](https://x.test/a.png)"));
    expect(rt(out)).toBe(out);
  });

  test("raw html is treated as text", () => {
    const doc = parseMarkdown("<b>hi</b>\n");
    expect(doc.textContent).toBe("<b>hi</b>");
    expect(doc.firstChild!.firstChild!.marks).toHaveLength(0);
    const out = serializeMarkdown(doc);
    expect(rt(out)).toBe(out);
  });
});

describe("lists", () => {
  test("nested bullet and ordered lists", () => {
    expectCanonical(L("- a", "  - b", "    1. c", "    2. d", "- e"));
    expectCanonical(L("* a", "+ b"), L("- a", "", "* b"));
    expectCanonical(L("3. three", "4. four"));
    const doc = parseMarkdown("3. x\n");
    expect(doc.firstChild!.type.name).toBe("ordered_list");
    expect(doc.firstChild!.attrs.order).toBe(3);
  });

  test("loose lists stay loose", () => {
    expectCanonical(L("- a", "", "- b", "", "  para in b"));
  });

  test("ordered lists with ten+ items align", () => {
    const items = Array.from({ length: 10 }, (_, i) => `${i + 1}. item ${i + 1}`);
    const out = rt(L(...items));
    expect(rt(out)).toBe(out);
    expect(out).toContain(" 9. item 9\n10. item 10\n");
  });

  test("adjacent sibling lists do not merge", () => {
    const doc = schema.node("doc", null, [
      schema.node("bullet_list", null, [schema.node("list_item", null, [schema.node("paragraph", null, [schema.text("a")])])]),
      schema.node("bullet_list", null, [schema.node("list_item", null, [schema.node("paragraph", null, [schema.text("b")])])]),
    ]);
    const out = serializeMarkdown(doc);
    const back = parseMarkdown(out);
    expect(back.childCount).toBe(2);
    expect(rt(out)).toBe(out);
  });
});

describe("task lists", () => {
  test("checked and unchecked", () => {
    expectCanonical(L("- [ ] todo", "- [x] done"));
    expectCanonical(L("* [X] upper"), L("- [x] upper"));
    const list = parseMarkdown("- [ ] todo\n- [x] done\n").firstChild!;
    expect(list.type.name).toBe("task_list");
    expect(list.child(0).type.name).toBe("task_item");
    expect(list.child(0).attrs.checked).toBe(false);
    expect(list.child(1).attrs.checked).toBe(true);
    expect(list.child(0).textContent).toBe("todo");
  });

  test("nested task lists and mixing with bullets", () => {
    expectCanonical(L("- [ ] parent", "  - [x] child", "  - [ ] child 2", "    - plain bullet", "- [x] **bold** task"));
    const outer = parseMarkdown(L("- [ ] parent", "  - [x] child")).firstChild!;
    expect(outer.child(0).child(1).type.name).toBe("task_list");
  });

  test("task item with marks right after the checkbox", () => {
    expectCanonical(L("- [ ] *em* start", "- [x] `code` start"));
  });

  test("mixed list: task and plain items coexist and round-trip", () => {
    expectCanonical(L("- [ ] task", "- plain", "- [x] done"));
    expectCanonical(L("- plain first", "- [ ] then a task"));
    const list = parseMarkdown(L("- [ ] task", "- plain")).firstChild!;
    expect(list.type.name).toBe("task_list");
    expect(list.child(0).type.name).toBe("task_item");
    expect(list.child(1).type.name).toBe("list_item");
    expect(list.child(1).textContent).toBe("plain");
    list.check();
    // a plain item whose text starts with brackets must not become a task
    const doc = schema.node("doc", null, [
      schema.node("task_list", null, [
        schema.node("task_item", { checked: true }, [schema.node("paragraph", null, [schema.text("t")])]),
        schema.node("list_item", null, [schema.node("paragraph", null, [schema.text("[ ] literal")])]),
      ]),
    ]);
    const out = serializeMarkdown(doc);
    expect(out).toBe(L("- [x] t", "- \\[ \\] literal"));
    expect(parseMarkdown(out).eq(doc)).toBe(true);
  });

  test("empty task item", () => {
    const out = rt(L("- [ ]", "- [x] b"));
    expect(rt(out)).toBe(out);
    expect(parseMarkdown(out).firstChild!.type.name).toBe("task_list");
  });
});

describe("code blocks", () => {
  test("fenced with language", () => {
    expectCanonical(L(fence + "ts", "const a: number = 1;", "", "  indented();", fence));
    const cb = parseMarkdown(L(fence + "python extra", "x", fence)).firstChild!;
    expect(cb.type.name).toBe("code_block");
    expect(cb.attrs.language).toBe("python");
    expect(cb.textContent).toBe("x");
  });

  test("backticks inside choose a longer fence", () => {
    const md = L("````md", fence + "js", "inner", fence, "````");
    expectCanonical(md);
    expect(parseMarkdown(md).firstChild!.textContent).toBe(L(fence + "js", "inner", fence).trimEnd());
  });

  test("indented code becomes fenced", () => {
    expectCanonical(L("    code here"), L(fence, "code here", fence));
  });

  test("markdown chars inside code are not escaped", () => {
    expectCanonical(L(fence, "*not em* # | [x]", fence));
  });

  test("empty code block", () => {
    const out = rt(L(fence, fence));
    expect(rt(out)).toBe(out);
    expect(parseMarkdown(out).firstChild!.type.name).toBe("code_block");
  });
});

describe("tables", () => {
  test("basic table with header", () => {
    expectCanonical(L("| a | b |", "| --- | --- |", "| 1 | 2 |", "| 3 | 4 |"));
    const table = parseMarkdown(L("| a | b |", "| --- | --- |", "| 1 | 2 |")).firstChild!;
    expect(table.type.name).toBe("table");
    expect(table.child(0).child(0).type.name).toBe("table_header");
    expect(table.child(1).child(0).type.name).toBe("table_cell");
    expect(table.child(1).child(1).firstChild!.type.name).toBe("paragraph");
  });

  test("alignment is preserved, sloppy pipes normalised", () => {
    expectCanonical(L("a|b|c|d", ":-|-:|:-:|-", "1|2|3|4"), L("| a | b | c | d |", "| :--- | ---: | :---: | --- |", "| 1 | 2 | 3 | 4 |"));
    const table = parseMarkdown(L("| a | b |", "| :---: | --- |", "| 1 | 2 |")).firstChild!;
    expect(table.child(0).child(0).attrs.align).toBe("center");
    expect(table.child(1).child(0).attrs.align).toBe("center");
    expect(table.child(1).child(1).attrs.align).toBeNull();
  });

  test("pipe escaping and inline marks in cells", () => {
    const md = L("| expr | note |", "| --- | --- |", "| `a\\|b` | x \\| y **bold** *em* ~~s~~ [l](https://x.test) |");
    expectCanonical(md);
    const row = parseMarkdown(md).firstChild!.child(1);
    expect(row.child(0).textContent).toBe("a|b");
    expect(row.child(1).textContent).toBe("x | y bold em s l");
  });

  test("empty cells and short rows", () => {
    expectCanonical(L("| a | b | c |", "| --- | --- | --- |", "| 1 |", "|  | x |"), L("| a | b | c |", "| --- | --- | --- |", "| 1 |  |  |", "|  | x |  |"));
  });

  test("hard break in a cell degrades to a space", () => {
    const cell = (text: string, br = false) =>
      schema.node("table_cell", null, [
        schema.node("paragraph", null, br ? [schema.text(text), schema.node("hard_break"), schema.text("more")] : [schema.text(text)]),
      ]);
    const header = (text: string) => schema.node("table_header", null, [schema.node("paragraph", null, [schema.text(text)])]);
    const doc = schema.node("doc", null, [
      schema.node("table", null, [schema.node("table_row", null, [header("h")]), schema.node("table_row", null, [cell("x", true)])]),
    ]);
    expect(serializeMarkdown(doc)).toBe(L("| h |", "| --- |", "| x more |"));
  });

  test("backslash before pipe in text survives", () => {
    const doc = schema.node("doc", null, [
      schema.node("table", null, [
        schema.node("table_row", null, [schema.node("table_header", null, [schema.node("paragraph", null, [schema.text("h")])])]),
        schema.node("table_row", null, [schema.node("table_cell", null, [schema.node("paragraph", null, [schema.text("a\\|b")])])]),
      ]),
    ]);
    const out = serializeMarkdown(doc);
    expect(parseMarkdown(out).firstChild!.child(1).textContent).toBe("a\\|b");
    expect(rt(out)).toBe(out);
  });
});

/** doc with a single paragraph (or the given block) holding `text`; serialize -> parse must give it back. */
function expectTextSurvives(text: string, block: "paragraph" | "heading" = "paragraph") {
  const node = block === "heading" ? schema.node("heading", { level: 2 }, [schema.text(text)]) : schema.node("paragraph", null, [schema.text(text)]);
  const out = serializeMarkdown(schema.node("doc", null, [node]));
  const back = parseMarkdown(out);
  expect(back.childCount).toBe(1);
  expect(back.firstChild!.type.name).toBe(block);
  expect(back.firstChild!.textContent).toBe(text);
  expect(rt(out)).toBe(out);
  return out;
}

describe("escaping plain text (editor doc -> markdown -> doc)", () => {
  test("ordered-list markers with `)` and `.`", () => {
    expect(expectTextSurvives("1) not a list")).toBe(L("1\\) not a list"));
    expectTextSurvives("2. not a list");
    expectTextSurvives("1.");
    expectTextSurvives("+ plus");
    expectTextSurvives("+");
    expectTextSurvives("# hash");
  });

  test("leading whitespace never makes an indented code block", () => {
    const doc = schema.node("doc", null, [schema.node("paragraph", null, [schema.text("    four spaces"), schema.node("hard_break"), schema.text("\tand tab")])]);
    const out = serializeMarkdown(doc);
    expect(out).toBe(L("four spaces\\", "and tab"));
    expect(parseMarkdown(out).firstChild!.type.name).toBe("paragraph");
    expect(rt(out)).toBe(out);
  });

  test("block syntax after a hard break is escaped", () => {
    const para = (after: string) =>
      schema.node("doc", null, [schema.node("paragraph", null, [schema.text("a"), schema.node("hard_break"), schema.text(after)])]);
    for (const after of ["# h", "- b", "1. c", "> q", "===", "---"]) {
      const out = serializeMarkdown(para(after));
      const back = parseMarkdown(out);
      expect(back.childCount).toBe(1);
      expect(back.firstChild!.type.name).toBe("paragraph");
      expect(back.firstChild!.textContent).toBe("a" + after);
      expect(rt(out)).toBe(out);
    }
  });

  test("heading text ending in ` #` keeps the hashes", () => {
    expect(expectTextSurvives("Issue #", "heading")).toBe(L("## Issue \\#"));
    expectTextSurvives("C# vs F##", "heading");
    expectTextSurvives("tags # ##", "heading");
    expectTextSurvives("#", "heading");
    expectCanonical(L("## Issue \\#"));
  });

  test("hard break inside a heading degrades to a space", () => {
    const doc = schema.node("doc", null, [schema.node("heading", { level: 1 }, [schema.text("a"), schema.node("hard_break"), schema.text("b")])]);
    expect(serializeMarkdown(doc)).toBe(L("# a b"));
  });

  test("entity references, raw html and autolink-looking text stay literal", () => {
    expect(expectTextSurvives("Tom &amp; Jerry &copy; &#35; &#x41;")).toBe(L("Tom \\&amp; Jerry \\&copy; \\&#35; \\&#x41;"));
    expectTextSurvives("a & b && c &;");
    expect(expectTextSurvives("see <http://x.test> and <div>")).toBe(L("see \\<http://x.test> and \\<div>"));
    expectTextSurvives("<!-- c --> <?php ?> </p> <a@b.co>");
    expect(expectTextSurvives("1 < 2 > 0")).toBe(L("1 < 2 > 0"));
    expectTextSurvives("<div>", "heading");
  });

  test("literal entity text inside marks and table cells", () => {
    const doc = parseMarkdown(L("**\\&amp;**", "", "| \\<b> |", "| --- |", "| \\&lt; |"));
    expect(doc.firstChild!.textContent).toBe("&amp;");
    expect(doc.child(1).textContent).toBe("<b>&lt;");
    expect(rt(serializeMarkdown(doc))).toBe(serializeMarkdown(doc));
  });
});

describe("link destinations", () => {
  const linkDoc = (href: string, title: string | null = null, text = "t") =>
    schema.node("doc", null, [schema.node("paragraph", null, [schema.text(text, [schema.marks.link.create({ href, title })])])]);
  const hrefOf = (md: string) => {
    let href: string | null = null;
    parseMarkdown(md).descendants((n) => {
      const m = n.marks.find((mk) => mk.type.name === "link");
      if (m) href = m.attrs.href as string;
    });
    return href;
  };

  test("spaces, parens, angle brackets and backslashes survive", () => {
    const cases: [string, string][] = [
      ["https://x.test/a b", "https://x.test/a%20b"],
      ["https://x.test/a(b", "https://x.test/a(b"],
      ["https://x.test/a)b", "https://x.test/a)b"],
      ["https://x.test/(ok)", "https://x.test/(ok)"],
      ["https://x.test/<tag>", "https://x.test/%3Ctag%3E"],
      ["/path with <both> (and", "/path%20with%20%3Cboth%3E%20(and"],
      ["https://x.test/a\\b", "https://x.test/a%5Cb"],
      ["https://x.test/line\nbreak", "https://x.test/line%0Abreak"],
    ];
    for (const [href, normalized] of cases) {
      const out = serializeMarkdown(linkDoc(href));
      expect(hrefOf(out), out).toBe(normalized);
      expect(rt(out)).toBe(out);
      expect(serializeMarkdown(linkDoc(normalized))).toBe(out);
    }
    expect(serializeMarkdown(linkDoc("https://x.test/a b"))).toBe(L("[t](https://x.test/a%20b)"));
    expect(serializeMarkdown(linkDoc("https://x.test/a(b"))).toBe(L("[t](https://x.test/a\\(b)"));
    expect(serializeMarkdown(linkDoc("https://x.test/ü?q=1%202"))).toBe(L("[t](https://x.test/%C3%BC?q=1%202)"));
    expectCanonical(L("[x](<a b>) [y](a\\(b)"), L("[x](a%20b) [y](a\\(b)"));
  });

  test("titles with quotes and backslashes", () => {
    const out = serializeMarkdown(linkDoc("https://x.test", 'say "hi" \\o/'));
    expect(rt(out)).toBe(out);
    parseMarkdown(out).descendants((n) => {
      const m = n.marks.find((mk) => mk.type.name === "link");
      if (m) expect(m.attrs.title).toBe('say "hi" \\o/');
    });
  });

  test("autolinks only for valid autolink URLs", () => {
    expect(serializeMarkdown(linkDoc("https://x.test", null, "https://x.test"))).toBe(L("<https://x.test>"));
    const spaced = serializeMarkdown(linkDoc("https://x.test/a b", null, "https://x.test/a b"));
    expect(spaced).toBe(L("[https://x.test/a b](https://x.test/a%20b)"));
    expect(rt(spaced)).toBe(spaced);
  });
});

const BIG = L(
  "# Project plan",
  "",
  "Intro with **bold**, *italic*, ~~gone~~, `inline`, and a [link](https://foxpad.test/docs \"Docs\").\\",
  "Second line after a hard break.",
  "",
  "## Tasks",
  "",
  "- [x] Write the schema",
  "- [ ] Ship the editor",
  "  - [ ] Toolbar",
  "  - [x] Markdown IO",
  "",
  "## Notes",
  "",
  "> Remember:",
  ">",
  "> 1. Keep it **simple**",
  "> 2. Keep it *offline*",
  "",
  "1. First",
  "   - nested bullet",
  "   - another",
  "2. Second",
  "",
  fence + "bash",
  "npm test | tee out.log",
  fence,
  "",
  "| Feature | Status |",
  "| --- | --- |",
  "| Tables | **done** |",
  "| Pipes | a \\| b |",
  "| Code | `x \\|\\| y` |",
  "",
  "---",
  "",
  "That's all, folks.",
);

describe("mixed document", () => {
  test("big doc is canonical and stable", () => {
    expectCanonical(BIG);
  });

  test("node structure", () => {
    const doc = parseMarkdown(BIG);
    const types = [] as string[];
    doc.forEach((n) => types.push(n.type.name));
    expect(types).toEqual([
      "heading",
      "paragraph",
      "heading",
      "task_list",
      "heading",
      "blockquote",
      "ordered_list",
      "code_block",
      "table",
      "horizontal_rule",
      "paragraph",
    ]);
    doc.check();
  });

  test("empty input", () => {
    const doc = parseMarkdown("");
    expect(doc.childCount).toBe(1);
    expect(serializeMarkdown(doc)).toBe("");
  });

  test("CRLF input", () => {
    expect(rt("# a\r\n\r\n- b\r\n")).toBe(L("# a", "", "- b"));
  });
});

describe("Yjs round-trip", () => {
  test("markdownIntoYDoc -> yDocToMarkdown", () => {
    const ydoc = new Y.Doc();
    markdownIntoYDoc(BIG, ydoc);
    expect(yDocToMarkdown(ydoc)).toBe(rt(BIG));
  });

  test("replaces existing contents", () => {
    const ydoc = new Y.Doc();
    markdownIntoYDoc(BIG, ydoc);
    markdownIntoYDoc("# Fresh\n\n- [x] only this\n", ydoc);
    expect(yDocToMarkdown(ydoc)).toBe(L("# Fresh", "", "- [x] only this"));
  });

  test("survives update encoding to another doc", () => {
    const a = new Y.Doc();
    markdownIntoYDoc(BIG, a);
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(yDocToMarkdown(b)).toBe(rt(BIG));
  });

  test("empty doc", () => {
    expect(yDocToMarkdown(new Y.Doc())).toBe("");
  });
});

describe("titleFromMarkdown", () => {
  test("first heading or line", () => {
    expect(titleFromMarkdown("# Hello **world**\n\ntext")).toBe("Hello world");
    expect(titleFromMarkdown("\n\nJust a [line](https://x.test) here\n# later")).toBe("Just a line here");
    expect(titleFromMarkdown("- [ ] buy milk\n")).toBe("buy milk");
    expect(titleFromMarkdown("", "notes.md")).toBe("notes");
    expect(titleFromMarkdown("   \n")).toBe("Untitled");
  });
});
