import { describe, expect, it } from "vitest";
import { schema } from "../src/client/editor/schema";
import { countDoc, countText, formatWordCount } from "../src/client/editor/word-count";

function docWith(...paragraphs: string[]) {
  return schema.nodes.doc.create(
    null,
    paragraphs.map((text) => schema.nodes.paragraph.create(null, text ? schema.text(text) : undefined)),
  );
}

describe("word count", () => {
  it("counts words and characters in plain text", () => {
    expect(countText("")).toEqual({ words: 0, characters: 0 });
    expect(countText("   \n\t ")).toEqual({ words: 0, characters: 5 });
    expect(countText("Hello world")).toEqual({ words: 2, characters: 11 });
    expect(countText("  one\n two\tthree  ")).toEqual({ words: 3, characters: 17 });
  });

  it("counts editor documents across paragraphs, lists, and headings", () => {
    expect(countDoc(docWith("Hello world", "", "Second paragraph"))).toEqual({
      words: 4,
      characters: 27,
    });
    const rich = schema.nodes.doc.create(null, [
      schema.nodes.heading.create({ level: 2 }, schema.text("A heading")),
      schema.nodes.blockquote.create(null, schema.nodes.paragraph.create(null, schema.text("Quoted words"))),
    ]);
    expect(countDoc(rich)).toEqual({ words: 4, characters: 21 });
  });

  it("formats singular and plural labels with thousands separators", () => {
    expect(formatWordCount({ words: 1, characters: 1 })).toBe("1 word · 1 character");
    expect(formatWordCount({ words: 2, characters: 11 })).toBe("2 words · 11 characters");
    expect(formatWordCount({ words: 1234, characters: 5678 })).toBe("1,234 words · 5,678 characters");
  });
});
