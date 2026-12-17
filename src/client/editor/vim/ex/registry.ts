/**
 * Registry for Ex commands. Commands are looked up by exact name/alias, then by unique prefix
 * (Vim-style abbreviations such as `:d` -> `:delete`).
 */
import { ExError, type ExCommandContext, type ExCommandSpec, type ExResult } from "./types";

export type ExResolveResult =
  | { readonly ok: true; readonly command: ExCommandSpec }
  | { readonly ok: false; readonly error: string };

export class ExCommandRegistry {
  private readonly commands = new Map<string, ExCommandSpec>();
  private readonly names: string[] = [];

  register(spec: ExCommandSpec): this {
    const keys = [spec.name, ...(spec.aliases ?? [])];
    for (const key of keys) {
      if (!key) throw new Error("Ex command names must be non-empty");
      if (this.commands.has(key)) throw new Error(`Duplicate Ex command: ${key}`);
      this.commands.set(key, spec);
      this.names.push(key);
    }
    return this;
  }

  resolve(name: string): ExResolveResult {
    const exact = this.commands.get(name);
    if (exact) return { ok: true, command: exact };

    const matched = new Set<ExCommandSpec>();
    for (const key of this.names) {
      if (key.startsWith(name)) {
        const command = this.commands.get(key);
        if (command) matched.add(command);
      }
    }
    if (matched.size === 1) return { ok: true, command: [...matched][0] };
    if (matched.size > 1) return { ok: false, error: `E464: Ambiguous use of ${name}` };
    return { ok: false, error: `E492: Not an editor command: ${name}` };
  }

  execute(name: string, ctx: ExCommandContext): ExResult {
    const resolved = this.resolve(name);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    if (resolved.command.mutates && !ctx.view.editable) {
      return { ok: false, error: "E45: 'readonly' option is set" };
    }
    try {
      return resolved.command.run(ctx);
    } catch (err) {
      if (err instanceof ExError) return { ok: false, error: err.message };
      throw err;
    }
  }

  list(): readonly ExCommandSpec[] {
    return [...new Set(this.commands.values())];
  }
}
