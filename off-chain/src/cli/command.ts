import { type Context } from "./context.js";

type OptionSpec = { type: "string" | "boolean"; multiple?: boolean };

export type Values = Record<string, string | boolean | string[] | undefined>;

/** One CLI command. */
export type Command = {
  name: string;
  /** Arguments after the name, e.g. `<tranche> <ada> [--owner <role|addr>]`. */
  usage: string;
  summary: string;
  /** Wallet role used unless `--as` names another. */
  role: string;
  options?: Record<string, OptionSpec>;
  run(ctx: Context, args: string[], values: Values): Promise<void>;
};

export const str = (v: Values[string]): string | undefined =>
  typeof v === "string" ? v : undefined;

export const list = (v: Values[string]): string[] =>
  Array.isArray(v) ? v : typeof v === "string" ? [v] : [];

export function arg(args: string[], i: number, name: string): string {
  const v = args[i];
  if (v === undefined) throw new Error(`Missing <${name}>`);
  return v;
}
