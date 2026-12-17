import { applyLinewiseOperator } from "../../operators";
import type { ExCommandSpec } from "../types";
import { parseRegisterAndCount, rangeWithCount } from "./args";

export const yankCommand: ExCommandSpec = {
  name: "yank",
  aliases: ["y"],
  description: "Yank lines in the range into a register",
  run(ctx) {
    const { register, count } = parseRegisterAndCount(ctx.args);
    const range = rangeWithCount(ctx, count);
    const outcome = applyLinewiseOperator(ctx.view.state, "y", range.startIndex, range.endIndex);
    ctx.applyOutcome(outcome, {
      mirrorYank: true,
      ...(register !== undefined ? { registerTarget: register } : {}),
    });
    return { ok: true };
  },
};
