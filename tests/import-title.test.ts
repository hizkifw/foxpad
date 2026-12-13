import { describe, expect, it } from "vitest";
import { splitTitleFromMarkdown } from "../src/client/io/markdown-io";

describe("splitTitleFromMarkdown", () => {
  it("moves a leading H1 into the title", () => {
    expect(splitTitleFromMarkdown("# Launch plan\n\nBody **text**.\n", "x.md")).toEqual({
      title: "Launch plan",
      body: "Body **text**.\n",
    });
  });
  it("handles CRLF, leading blank lines, closing hashes and inline markup", () => {
    expect(splitTitleFromMarkdown("\r\n#  The *big* idea ##\r\nNext line", "x.md")).toEqual({
      title: "The big idea",
      body: "Next line",
    });
  });
  it("keeps the body when the first block is not an H1", () => {
    const md = "## Section\n\ntext";
    expect(splitTitleFromMarkdown(md, "notes.md")).toEqual({ title: "Section", body: md });
    const p = "Just a paragraph";
    expect(splitTitleFromMarkdown(p, "notes.md").body).toBe(p);
  });
  it("doesn't treat #tags or a lone # as a heading", () => {
    expect(splitTitleFromMarkdown("#tag line\n", "n.md").body).toBe("#tag line\n");
    expect(splitTitleFromMarkdown("#\n\ntext", "n.md").body).toBe("#\n\ntext");
  });
  it("an H1-only file becomes an empty body", () => {
    expect(splitTitleFromMarkdown("# Only title", "n.md")).toEqual({ title: "Only title", body: "" });
  });
});
