/**
 * Pure editing operations for a single-line command-line buffer (`:` / search prompts).
 * Kept independent of ProseMirror and the plugin so it is trivial to unit test and reuse.
 */

export interface CommandLineBuffer {
  readonly text: string;
  readonly cursor: number;
}

function clampCursor(text: string, cursor: number): number {
  return Math.max(0, Math.min(text.length, cursor));
}

function charSizeBefore(text: string, cursor: number): number {
  if (cursor >= 2) {
    const low = text.charCodeAt(cursor - 1);
    const high = text.charCodeAt(cursor - 2);
    if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) return 2;
  }
  return cursor > 0 ? 1 : 0;
}

function charSizeAfter(text: string, cursor: number): number {
  if (cursor + 1 < text.length) {
    const high = text.charCodeAt(cursor);
    const low = text.charCodeAt(cursor + 1);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) return 2;
  }
  return cursor < text.length ? 1 : 0;
}

export function createCommandLine(initial = "", cursor = initial.length): CommandLineBuffer {
  return { text: initial, cursor: clampCursor(initial, cursor) };
}

export function insertBufferText(buffer: CommandLineBuffer, text: string): CommandLineBuffer {
  if (!text) return buffer;
  const cursor = clampCursor(buffer.text, buffer.cursor);
  return {
    text: buffer.text.slice(0, cursor) + text + buffer.text.slice(cursor),
    cursor: cursor + text.length,
  };
}

export function backspaceBuffer(buffer: CommandLineBuffer): CommandLineBuffer {
  if (buffer.cursor <= 0) return buffer;
  const size = charSizeBefore(buffer.text, buffer.cursor);
  if (size === 0) return buffer;
  const start = buffer.cursor - size;
  return {
    text: buffer.text.slice(0, start) + buffer.text.slice(buffer.cursor),
    cursor: start,
  };
}

export function deleteBuffer(buffer: CommandLineBuffer): CommandLineBuffer {
  if (buffer.cursor >= buffer.text.length) return buffer;
  const size = charSizeAfter(buffer.text, buffer.cursor);
  if (size === 0) return buffer;
  return {
    text: buffer.text.slice(0, buffer.cursor) + buffer.text.slice(buffer.cursor + size),
    cursor: buffer.cursor,
  };
}

export function deleteWordBackwardBuffer(buffer: CommandLineBuffer): CommandLineBuffer {
  const cursor = clampCursor(buffer.text, buffer.cursor);
  if (cursor === 0) return buffer;
  const before = buffer.text.slice(0, cursor);
  let end = before.length;
  while (end > 0 && /\s/.test(before[end - 1])) end--;
  while (end > 0 && !/\s/.test(before[end - 1])) end--;
  return {
    text: buffer.text.slice(0, end) + buffer.text.slice(cursor),
    cursor: end,
  };
}

export function deleteToStartBuffer(buffer: CommandLineBuffer): CommandLineBuffer {
  const cursor = clampCursor(buffer.text, buffer.cursor);
  if (cursor === 0) return buffer;
  return { text: buffer.text.slice(cursor), cursor: 0 };
}

export function moveBufferCursor(buffer: CommandLineBuffer, delta: number): CommandLineBuffer {
  const cursor = clampCursor(buffer.text, buffer.cursor + delta);
  return cursor === buffer.cursor ? buffer : { ...buffer, cursor };
}

export function moveBufferCursorToStart(buffer: CommandLineBuffer): CommandLineBuffer {
  return buffer.cursor === 0 ? buffer : { ...buffer, cursor: 0 };
}

export function moveBufferCursorToEnd(buffer: CommandLineBuffer): CommandLineBuffer {
  return buffer.cursor === buffer.text.length ? buffer : { ...buffer, cursor: buffer.text.length };
}

/** Replace the buffer with a history entry and place the caret at the end. */
export function replaceBuffer(buffer: CommandLineBuffer, text: string): CommandLineBuffer {
  return { text, cursor: text.length };
}
