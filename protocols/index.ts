// Only registered adapters can be selected. Config values are never import paths.
// A correction is a hint for a new model turn, never an executable action.
import { correction } from "./function-tags.ts";

const adapters = { "function-tags": correction };
export type Protocol = keyof typeof adapters;
export const protocols = Object.keys(adapters) as Protocol[];

export function correctionFor(protocol: Protocol, text: string): string | undefined {
  if (!Object.hasOwn(adapters, protocol)) throw Error("Unknown tool protocol");
  return adapters[protocol](text);
}
