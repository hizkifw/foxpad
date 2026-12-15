/**
 * Word and character counting for the editor status indicator.
 * Counts the document body (not the separate title field).
 */
import type { Node as PMNode } from "prosemirror-model";

export interface WordCount {
  words: number;
  characters: number;
}

/** Counts words (whitespace-separated) and characters (including spaces, excluding line breaks). */
export function countText(text: string): WordCount {
  const words = text.match(/\S+/g)?.length ?? 0;
  const characters = text.replace(/\r?\n/g, "").length;
  return { words, characters };
}

/** Plain text of the editor document with block/line separators preserved for word splitting. */
export function docPlainText(doc: PMNode): string {
  return doc.textBetween(0, doc.content.size, "\n", "\n");
}

export function countDoc(doc: PMNode): WordCount {
  return countText(docPlainText(doc));
}

export function formatWordCount({ words, characters }: WordCount): string {
  const w = `${words.toLocaleString()} ${words === 1 ? "word" : "words"}`;
  const c = `${characters.toLocaleString()} ${characters === 1 ? "character" : "characters"}`;
  return `${w} · ${c}`;
}
