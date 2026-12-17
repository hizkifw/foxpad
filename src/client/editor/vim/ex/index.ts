/**
 * Public entry points for the Ex command-line framework.
 */
import { deleteCommand, yankCommand } from "./commands";
import { ExCommandRegistry } from "./registry";
import type { ExCommandSpec } from "./types";

export { ExError } from "./types";
export type {
  ExAddress,
  ExApplyOutcomeOptions,
  ExCommandContext,
  ExCommandSpec,
  ExLineRange,
  ExParsedLine,
  ExRange,
  ExRangeContext,
  ExResult,
  VimCommandLineState,
} from "./types";
export {
  backspaceBuffer,
  createCommandLine,
  deleteBuffer,
  deleteToStartBuffer,
  deleteWordBackwardBuffer,
  insertBufferText,
  moveBufferCursor,
  moveBufferCursorToEnd,
  moveBufferCursorToStart,
  replaceBuffer,
  type CommandLineBuffer,
} from "./commandline";
export { parseExLine, parseExRange } from "./parser";
export { resolveExRange } from "./range";
export { ExCommandRegistry } from "./registry";

/** Build a registry with Foxpad's built-in Ex commands plus optional host extensions. */
export function createExRegistry(extraCommands: readonly ExCommandSpec[] = []): ExCommandRegistry {
  const registry = new ExCommandRegistry();
  registry.register(deleteCommand);
  registry.register(yankCommand);
  for (const command of extraCommands) registry.register(command);
  return registry;
}
