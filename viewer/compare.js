// Align on agent steps, since summary calls and retries do not advance the loop.
// A matching action sequence is not evidence of identical model responses.
export function sameTask(a, b) {
  if (a.meta.task && b.meta.task) return a.meta.task === b.meta.task;
  return !!a.meta.task_id && a.meta.task_id === b.meta.task_id;
}

export function suggest(a, runs) {
  const others = runs.filter((r) => r.meta.run_id !== a.meta.run_id);
  const candidates = others.filter((r) => sameTask(a, r));
  return (
    candidates.find(
      (r) =>
        r.complete &&
        (r.meta.completionPolicy !== a.meta.completionPolicy ||
          r.usage.context_window !== a.usage.context_window ||
          Object.keys(a.meta.features ?? {}).some((key) => a.meta.features[key] !== r.meta.features?.[key])),
    ) ??
    candidates.find((r) => r.complete) ??
    candidates[0] ??
    others[0]
  );
}

export function align(a, b) {
  const steps = new Map();
  const includeArgs = a.meta.mode === "full" && b.meta.mode === "full";
  for (const [i, run] of [a, b].entries()) {
    for (const op of run.ops) {
      if (!op.step || op.kind === "Run") continue;
      if (!steps.has(op.step)) steps.set(op.step, [[], []]);
      steps.get(op.step)[i].push(op);
    }
  }
  function actions(ops) {
    return ops
      .filter(
        (o) =>
          o.name !== "context.measured" &&
          o.name !== "reasoning.replay" &&
          !(o.name === "context.trim" && !o.data.changed),
      )
      .map((o) => {
        const d = o.data;
        return [
          o.name,
          d.purpose,
          d.tool,
          includeArgs ? d.args : null,
          d.exit_code,
          d.finish,
          d.calls,
          d.changed,
          d.retry,
          !!o.error,
        ];
      });
  }
  return [...steps]
    .sort(([x], [y]) => x - y)
    .map(([step, sides]) => ({
      step,
      sides,
      differs:
        !sides[0].length ||
        !sides[1].length ||
        JSON.stringify(actions(sides[0])) !== JSON.stringify(actions(sides[1])),
    }));
}
