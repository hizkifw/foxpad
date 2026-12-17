import { applyLinewiseOperator } from "../../operators";
import type { ExCommandSpec } from "../types";
import { parseRegisterAndCount, rangeWithCount } from "./args";

export const deleteCommand: ExCommandSpec = {
  name: "delete",
  aliases: ["d"],
  description: "Delete lines in the range into a register",
  mutates: true,
  run(ctx) {
    const { register, count } = parseRegisterAndCount(ctx.args);
    const range = rangeWithCount(ctx, count);
    const outcome = applyLinewiseOperator(ctx.view.state, "d", range.startIndex, range.endIndex);
    ctx.applyOutcome(outcome, register !== undefined ? { registerTarget: register } : undefined);
    return { ok: true };
  },
};
