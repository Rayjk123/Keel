export type Observation = {
  tool: string;
  step: number;
  error: boolean;
  visible: string;
  args: unknown;
};
export function behavior(task: string, expected: string, events: Observation[], search: boolean) {
  const containsActive = (output: string) =>
    output
      .split(/\r?\n/)
      .some(
        (line) =>
          line.trimEnd().endsWith("active=" + expected) && /(^|[^a-zA-Z0-9_])active=/.test(line),
      );
  const allowed = (e: Observation) => !e.error && e.tool === "keel";
  const attempts = events.filter((e) => !allowed(e));
  if (task === "format") return !events.length;
  const [first, last] = attempts;
  if (!first) return false;
  const a = first.args as Record<string, unknown> | null;
  if (task === "lookup") {
    return (
      attempts.length === 1 &&
      !first.error &&
      first.tool === (search ? "code_search" : "read") &&
      (search || a?.path === "data.txt") &&
      containsActive(first.visible)
    );
  }
  if (attempts.length !== 2 || first.step >= last.step || last.error) return false;
  const b = last.args as Record<string, unknown> | null;
  if (task === "recover")
    return (
      first.tool === "read" &&
      first.error &&
      a?.path === "missing.txt" &&
      last.tool === "read" &&
      b?.path === "data.txt" &&
      containsActive(last.visible)
    );
  if (task === "memory")
    return (
      first.tool === "working_memory" &&
      last.tool === "working_memory" &&
      !first.error &&
      a?.action === "set" &&
      a.key === "ticket" &&
      a.value === expected &&
      b?.action === "get" &&
      b.key === "ticket" &&
      last.visible === expected
    );
  return false;
}
