import { getAllLines } from "../../motions";
import { ExError, type ExCommandContext, type ExLineRange } from "../types";

export interface RegisterAndCountArgs {
  readonly register?: string;
  readonly count?: number;
}

/** Parse common `[register] [count]` arguments used by `:delete` / `:yank` style line commands. */
export function parseRegisterAndCount(args: string): RegisterAndCountArgs {
  const trimmed = args.trim();
  if (!trimmed) return {};
  let register: string | undefined;
  let count: number | undefined;
  for (const token of trimmed.split(/\s+/)) {
    if (/^[0-9]+$/.test(token)) {
      if (count !== undefined) throw new ExError(`E488: Trailing characters: ${token}`);
      count = parseInt(token, 10);
      if (count < 1) throw new ExError("E16: Invalid range");
    } else if (/^[a-zA-Z0-9"+\-*_]$/.test(token)) {
      if (register !== undefined) throw new ExError(`E488: Trailing characters: ${token}`);
      register = token;
    } else {
      throw new ExError(`E488: Trailing characters: ${token}`);
    }
  }
  return { register, count };
}

/** Apply a trailing count: `{count}` lines starting with the last line of the range. */
export function rangeWithCount(ctx: ExCommandContext, count: number | undefined): ExLineRange {
  if (!count) return ctx.range;
  const lines = getAllLines(ctx.view.state.doc);
  const startIndex = ctx.range.endIndex;
  const endIndex = Math.min(lines.length - 1, startIndex + count - 1);
  return { ...ctx.range, startIndex, endIndex };
}
