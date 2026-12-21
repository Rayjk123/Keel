const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const fmt = (n) => (n == null ? "—" : Number(n).toLocaleString("en-US"));
const duration = (n) =>
  n == null ? "—" : n >= 1000 ? (n / 1000).toFixed(2) + "s" : Math.round(n * 10) / 10 + "ms";
const words = (s) => String(s).replaceAll("_", " ").replaceAll(".", " ");
const color = {
  Model: "#247aaf",
  Tool: "#0f977a",
  Context: "#9163cb",
  Retry: "#d28126",
  Guard: "#786240",
  Run: "#81989c",
  Error: "#cf503e",
};
const dot = (c) => '<i class="dot" style="--c:' + c + '"></i>';
const status = (r) => (!r.complete ? "Partial" : r.termination === "model_finished" ? "Completed" : "Stopped");
const date = (r) =>
  new Date(r.meta.started).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
const text = (obj) => JSON.stringify(obj).toLowerCase();
const runs = JSON.parse($("seed").textContent);
let current,
  selected,
  tab = "Timeline",
  category = "All",
  query = "";
function operations(r) {
  const starts = new Map(),
    list = [];
  for (const e of r.events) {
    if (e.name.endsWith(".started")) {
      starts.set(e.span_id, e);
      continue;
    }
    const start = e.name.endsWith(".ended") && starts.get(e.span_id);
    if (start) starts.delete(e.span_id);
    list.push({ ...e, data: { ...start?.data, ...e.data }, at: start?.elapsed_ms ?? e.elapsed_ms });
  }
  for (const e of starts.values()) list.push({ ...e, at: e.elapsed_ms, open: true });
  return list
    .sort((a, b) => a.at - b.at)
    .map((e) => {
      const name = e.name.replace(/\.(started|ended)$/, "");
      const kind =
        name === "model"
          ? "Model"
          : name === "tool" || name.startsWith("capability.") || name.startsWith("coding.")
            ? "Tool"
            : name === "retry" || name.includes("cutoff")
              ? "Retry"
              : name === "run"
                ? "Run"
                : /^(progress|checkpoint|verification|guard)\./.test(name)
                  ? "Guard"
                  : "Context";
      const title =
        name === "tool"
          ? "Tool · " + e.data.tool
          : name === "model"
            ? e.data.purpose === "summary"
              ? "Summarize"
              : "Model request"
            : name === "run"
              ? "Agent run"
              : words(name);
      const error = e.data.error || !!e.data.exit_code;
      return {
        ...e,
        kind,
        title,
        error,
        search: text([
          e.name,
          title,
          kind,
          error ? "error" : "",
          e.span_id,
          ...Object.values(e.data).filter((v) => typeof v === "string"),
        ]),
      };
    });
}
function metadataMatch(r) {
  return text([
    r.meta.model,
    r.meta.experiment,
    r.meta.run_id,
    r.meta.trace_id,
    r.meta.task_id,
    r.meta.task,
    r.termination,
    r.classification,
    r.verification,
  ]).includes(query);
}
function matches(r) {
  const filter = $("status").value;
  if (
    filter &&
    !(
      filter === status(r) ||
      (filter === "Verified pass" && r.verification === "passed") ||
      (filter === "Verified fail" && r.verification === "failed") ||
      (filter === "Compacted" && r.usage.compactions) ||
      (filter === "Retried" &&
        r.events.some((e) => e.name === "retry.started" || e.name === "context.retry" || e.data.retry))
    )
  )
    return false;
  return !query || metadataMatch(r) || r.ops.some((e) => e.search.includes(query));
}
function render() {
  query = $("find").value.trim().toLowerCase();
  for (const r of runs) r.ops ??= operations(r);
  const comparing = location.hash === "#compare";
  document.body.classList.toggle("comparing", comparing);
  $("find").placeholder = comparing ? "Search both timelines…" : "Search runs, tools, events…";
  if (comparing) return compareView();
  const visible = runs.filter(matches);
  if (!visible.includes(current)) {
    current = visible[0];
    selected = null;
  }
  $("count").textContent = visible.length + " / " + runs.length;
  $("runs").innerHTML = visible
    .map(
      (r) =>
        '<button class="run ' +
        (r === current ? "active" : "") +
        '" data-run="' +
        runs.indexOf(r) +
        '"><b>' +
        dot(status(r) === "Completed" ? color.Tool : status(r) === "Partial" ? color.Retry : color.Error) +
        esc(r.meta.model) +
        '</b><span class="sub mono">' +
        esc(r.meta.task_id) +
        " · " +
        esc(r.meta.run_id.slice(0, 7)) +
        '</span><div class="row sub"><span>' +
        esc(date(r)) +
        "</span><span>" +
        duration(r.ms) +
        "</span></div></button>",
    )
    .join("");
  if (!current) {
    $("main").innerHTML =
      '<div class="panel empty">' +
      (runs.length
        ? "<h2>No matching runs</h2>Try another search or change the outcome filter."
        : '<h2>Explore a Keel run</h2>Import a directory containing traces, or record a task using your configured model.<code>TRACE=metrics node agent.ts "Your task"</code>Then import the traces folder here. Files stay in this browser.') +
      "</div>";
    return;
  }
  const r = current,
    m = r.meta,
    u = r.usage;
  const tools = r.ops.filter((e) => e.kind === "Tool");
  $("main").innerHTML =
    '<button class="compare-btn" data-compare>⇄ &nbsp; Compare runs</button><div class="eyebrow">' +
    esc(m.experiment || "Local run") +
    " &nbsp; / &nbsp; " +
    esc(m.run_id.slice(0, 8)) +
    "</div>" +
    '<div class="row"><h1>' +
    esc(m.model) +
    '</h1><div class="group"><span class="pill ' +
    status(r) +
    '">' +
    status(r) +
    '</span><span class="pill">Verification · ' +
    esc(r.verification) +
    "</span></div></div>" +
    '<div class="sub">Task ' +
    esc(m.task_id) +
    " &nbsp; · &nbsp; " +
    esc(date(r)) +
    " &nbsp; · &nbsp; " +
    esc(words(r.termination)) +
    (r.classification && r.classification !== "none" ? " · " + esc(words(r.classification)) : "") +
    "</div>" +
    (!r.complete
      ? '<div class="alert">Partial trace. Events or the final summary are missing. Excluded from aggregate reports.</div>'
      : "") +
    '<div class="stats">' +
    [
      ["Elapsed", duration(r.ms)],
      ["Requests", fmt(u.steps)],
      ["Tool calls", tools.length],
      ["Input tokens", fmt(u.input_tokens)],
      ["Output tokens", fmt(u.output_tokens)],
    ]
      .map(([k, v]) => '<div class="stat"><small>' + k + "</small><b>" + v + "</b></div>")
      .join("") +
    "</div>" +
    '<div class="tabs">' +
    ["Timeline", "Features", "Run details"]
      .map((t) => '<button data-tab="' + t + '" class="' + (t === tab ? "active" : "") + '">' + t + "</button>")
      .join("") +
    '</div><div id="body"></div>';
  if (tab === "Run details") $("body").innerHTML = '<div class="panel">' + fields({ ...m, ...u }) + "</div>";
  if (tab === "Features") {
    const count = (name) => r.events.filter((e) => e.name === name);
    const summaries = count("context.compact.ended");
    const stats = {
      native_tools:
        (m.controls?.tools?.exposure
          ? m.controls.tools.exposure + " · " + count("capability.blocked").length + " blocked · "
          : "") +
        tools.length +
        " tool calls · " +
        tools.filter((e) => e.error).length +
        " with errors or nonzero exit",
      streaming:
        count("model.ended").filter((e) => e.data.first_chunk_ms != null).length +
        " responses with stream data",
      reasoning_replay:
        fmt(count("reasoning.replay").reduce((n, e) => n + e.data.replayed_bytes, 0)) + " bytes replayed",
      cut_off_retry:
        count("cutoff.detected").filter((e) => e.data.retry).length +
        " retries requested from " +
        count("cutoff.detected").length +
        " cutoffs",
      loop_detection:
        count("progress.evaluated").filter((e) => e.data.cycle_length > 0).length + " repeated cycles",
      progress_detection:
        count("progress.evaluated").filter((e) => !e.data.new_observation).length + " repeated observations",
      execution_budgets:
        r.classification === "budget"
          ? words(r.termination)
          : Object.keys(m.limits ?? {}).length + " limit settings",
      completion_verification: r.verification,
      checkpoints: count("checkpoint.saved").filter((e) => !e.data.busy).length + " saved boundaries",
      cancellation: r.termination === "cancelled" ? "Interrupted" : "No cancellation",
      adaptive_retry: count("retry.started").filter((e) => e.data.adaptive).length + " adaptive waits",
      context_management:
        (m.controls?.context?.control
          ? m.controls.context.control +
            " · " +
            count("capability.invoked").filter(
              (e) => !e.data.error && ["restore", "drop", "replace"].includes(e.data.action),
            ).length +
            " model edits · "
          : "") +
        (u.trims ?? 0) +
        " trims · " +
        summaries.filter((e) => e.data.changed).length +
        " successful compactions of " +
        summaries.length +
        " attempts",
    };
    for (const [name, policy] of Object.entries(m.coding ?? {})) {
      const activity = count("coding.action").filter((e) => e.data.feature === name);
      stats[name] =
        policy.control +
        " · " +
        activity.length +
        " events · " +
        activity.filter((e) => e.data.error).length +
        " errors";
    }
    const charges = r.events.find((e) => e.name === "run.ended")?.data.resources ?? {};
    const resourceRows = Object.entries(charges)
      .map(
        ([k, v]) =>
          '<div class="feature"><b>' +
          esc(words(k)) +
          "</b><span>" +
          fmt(v.requests) +
          " requests</span><span>" +
          fmt(v.tools) +
          " tools · " +
          fmt(v.input + v.output) +
          " reported tokens" +
          (v.missing ? " (partial)" : "") +
          " · " +
          fmt(v.schemaBytes) +
          " schema B · " +
          fmt(v.promptBytes) +
          " prompt B · " +
          fmt(v.bytes) +
          " output B · " +
          duration(v.ms) +
          "</span></div>",
      )
      .join("");
    $("body").innerHTML =
      (resourceRows?'<div class="panel"><h2>Direct resource use</h2>'+resourceRows+'</div>':'')+
      '<div class="panel"><h2>Feature activity</h2>' +
      (m.completionPolicy ? '<div class="feature"><b>Completion policy</b><span>' + esc(m.completionPolicy) + '</span></div>' : "") +
      Object.entries(m.features ?? {})
        .map(
          ([k, v]) =>
            '<div class="feature"><b>' +
            esc(words(k)) +
            "</b><span>" +
            (v ? "On" : "Off") +
            "</span><span>" +
            esc(stats[k] ?? "Inactive") +
            "</span></div>",
        )
        .join("") +
      "</div>";
  }
  if (tab === "Timeline") timeline();
}
function fields(obj) {
  return Object.entries(obj)
    .filter(([, v]) => v != null)
    .map(
      ([k, v]) =>
        '<div class="field"><small>' +
        esc(words(k)) +
        "</small><pre>" +
        esc(typeof v === "object" ? JSON.stringify(v, null, 2) : v) +
        "</pre></div>",
    )
    .join("");
}
function chart(r) {
  const points = r.ops.filter((e) => e.name === "context.measured" && e.data.window > 0);
  if (!points.length) return "";
  const bars = points
    .map((e) => {
      const value = e.data.tokens_estimated,
        cap = e.data.window;
      const action = r.ops.findLast((o) => o.step === e.step && o.data.changed && o.data.after != null);
      const after = action?.data.after ?? value;
      const height = (n) => Math.min(100, Math.max(1, (n / cap) * 100));
      const label =
        "Step " +
        e.step +
        " · " +
        fmt(value) +
        (action ? " → " + fmt(after) : "") +
        " / " +
        fmt(cap) +
        " tokens";
      return (
        '<button data-point="' +
        r.ops.indexOf(action ?? e) +
        '" title="' +
        esc(label) +
        '" aria-label="' +
        esc(label) +
        '"><span style="height:' +
        height(value) +
        '%"></span><b style="height:' +
        height(after) +
        '%"></b></button>'
      );
    })
    .join("");
  return (
    '<div class="panel chart"><div><strong>Context by step</strong><div class="sub">Estimated · ' +
    fmt(points.at(-1).data.window) +
    ' token window</div><div class="legend"><span>' +
    dot("#218f7b") +
    "Used</span><span>" +
    dot("#c2a2ef") +
    'Freed</span></div></div><div class="bars">' +
    bars +
    "</div></div>"
  );
}
function timeline() {
  const r = current,
    all = r.ops;
  const globalMatch = query && metadataMatch(r);
  const visible = all.filter(
    (e) =>
      (category === "All" || category === e.kind || (category === "Error" && e.error)) &&
      (!query || globalMatch || e.search.includes(query)),
  );
  if (!visible.includes(selected)) selected = visible.find((e) => e.kind === "Model") ?? visible[0];
  const e = selected;
  const scale = (x) => Math.min(100, Math.max(0, (x / Math.max(r.ms, 1)) * 100));
  $("body").innerHTML =
    chart(r) +
    '<div class="split"><section class="panel"><div class="row toolbar"><div class="group">' +
    ["All", "Model", "Tool", "Context", "Retry", "Guard", "Error"]
      .map(
        (k) =>
          '<button class="chip ' +
          (category === k ? "active" : "") +
          '" data-kind="' +
          k +
          '">' +
          (k === "All" ? "" : dot(color[k])) +
          k +
          "</button>",
      )
      .join("") +
    "</div><small>" +
    visible.length +
    " operations</small></div>" +
    '<div class="event head"><span class="time">Start</span><strong>Operation</strong><span style="flex:1">Timeline</span><span class="number">Duration</span></div>' +
    (visible
      .map(
        (o) =>
          '<button class="event ' +
          (o === e ? "active" : "") +
          '" data-event="' +
          all.indexOf(o) +
          '"><span class="time">' +
          duration(o.at) +
          "</span><strong>" +
          dot(color[o.error ? "Error" : o.kind]) +
          esc(o.title) +
          '</strong><span class="track"><span class="bar" style="--c:' +
          color[o.error ? "Error" : o.kind] +
          ";left:" +
          Math.min(98, scale(o.at)) +
          "%;width:" +
          scale(o.duration_ms ?? 0) +
          '%"></span></span><span class="number">' +
          (o.open ? "open" : duration(o.duration_ms)) +
          "</span></button>",
      )
      .join("") || '<div class="empty">No events match this filter.</div>') +
    "</section>" +
    (e
      ? '<section class="panel detail"><h2>' +
        dot(color[e.kind]) +
        esc(e.title) +
        '</h2><div class="fields">' +
        fields({
          step: e.step,
          duration: duration(e.duration_ms),
          ...e.data,
          span_id: e.span_id,
          parent_span_id: e.parent_span_id,
        }) +
        "</div></section>"
      : "") +
    "</div>";
}
document.addEventListener("click", (ev) => {
  const d = ev.target.closest("button")?.dataset;
  if (!d) return;
  if (d.compare != null || d.back != null) {
    $("find").value = $("status").value = "";
    location.hash = d.compare != null ? "compare" : "timeline";
    return;
  }
  if (d.swap != null) {
    [current, other] = [other, current];
    render();
    return;
  }
  if (d.jump != null) {
    $("find").value = "";
    render();
    const target = $("step-" + d.jump);
    if (target) {
      target.open = true;
      target.scrollIntoView({ block: "center" });
    }
    return;
  }
  if (d.run != null) {
    current = runs[d.run];
    category = "All";
    selected = null;
    $("main").scrollTop = 0;
  } else if (d.point != null) {
    selected = current.ops[d.point];
    category = "Context";
    $("find").value = "";
    render();
    document.querySelector(".event.active")?.scrollIntoView({ block: "nearest" });
    return;
  } else if (d.tab) tab = d.tab;
  else if (d.kind) category = d.kind;
  else if (d.event != null) {
    selected = current.ops[d.event];
    timeline();
    return;
  } else return;
  render();
});
$("find").oninput = () => {
  category = "All";
  tab = "Timeline";
  selected = null;
  render();
};
$("status").onchange = render;
document.onkeydown = (e) => {
  if (e.key === "/" && e.target !== $("find")) {
    e.preventDefault();
    $("find").focus();
  }
};
$("open").onclick = () => $("files").click();
$("files").onchange = async function () {
  const files = new Map([...this.files].map((f) => [f.webkitRelativePath, f]));
  let imported = 0;
  for (const [path, file] of files) {
    if (!path.endsWith("/events.jsonl")) continue;
    const root = path.slice(0, -"events.jsonl".length);
    const json = async (name) => {
      try {
        return JSON.parse(await files.get(root + name)?.text());
      } catch {
        return null;
      }
    };
    try {
      const events = [];
      let corrupt = false;
      for (const line of (await file.text()).split("\n"))
        if (line.trim())
          try {
            const e = JSON.parse(line);
            if (e.sequence !== events.length + 1) corrupt = true;
            if (e.version === 1 && typeof e.name === "string" && e.data) events.push(e);
            else corrupt = true;
          } catch {
            corrupt = true;
          }
      const meta = (await json("manifest.json")) ?? events[0]?.data;
      if (typeof meta?.run_id !== "string") continue;
      const summary = await json("summary.json"),
        v = await json("verification.json");
      const end = events.find((e) => e.name === "run.ended");
      const r = {
        meta,
        events,
        usage: summary?.usage ?? end?.data.usage ?? {},
        classification: summary?.classification ?? end?.data.classification,
        termination: String(summary?.termination ?? end?.data.termination ?? "incomplete"),
        verification:
          v?.run_id === meta.run_id && ["passed", "failed"].includes(v.result) ? v.result : "unverified",
        complete:
          !corrupt && !!end && summary?.recording?.complete && summary.recording.written === events.length,
        ms: end?.duration_ms ?? events.at(-1)?.elapsed_ms ?? 0,
      };
      const index = runs.findIndex((old) => old.meta.run_id === meta.run_id);
      if (index !== -1) runs.splice(index, 1);
      runs.unshift(r);
      imported++;
    } catch {
      continue;
    }
  }
  this.value = "";
  if (!imported) return alert("No Keel trace folders found.");
  $("find").value = $("status").value = "";
  category = "All";
  current = other = null;
  render();
};

let other;
window.addEventListener("hashchange", () => {
  selected = null;
  category = "All";
  tab = "Timeline";
  $("main").scrollTop = 0;
  render();
});

function chooseRun(r, label) {
  const options = runs.map((item, i) => {
    const m = item.meta;
    const name = [m.task_id, m.model, m.run_id.slice(0, 8)].join(" · ");
    return '<option value="' + i + '" ' + (item === r ? "selected" : "") + ">" + esc(name) + "</option>";
  });
  return `<section class="panel pick"><label><span class="eyebrow">Run ${label}</span>
    <select id="pick${label}" aria-label="Run ${label}">${options.join("")}</select></label>
    <div class="row"><span class="group"><span class="pill ${status(r)}">${status(r)}</span>
    <span class="pill">Verification · ${esc(r.verification)}</span></span>
    <small>${esc(words(r.termination))} · ${esc(date(r))}</small></div></section>`;
}

function compareMetrics(pair) {
  const items = [
    ["Elapsed", (r) => r.ms, duration],
    ["Requests", (r) => r.usage.steps],
    ["Tool calls", (r) => r.ops.filter((e) => e.kind === "Tool").length],
    ["Input tokens", (r) => r.usage.input_tokens],
    ["Output tokens", (r) => r.usage.output_tokens],
    ["Trims", (r) => r.usage.trims],
    ["Compactions", (r) => r.usage.compactions],
  ];
  return items
    .map(([label, get, format = fmt]) => {
      const [a, b] = pair.map(get);
      const delta = pair.every((r) => r.complete) && Number.isFinite(a) && Number.isFinite(b) ? b - a : null;
      const change =
        delta === null ? "—" : delta === 0 ? "0" : (delta > 0 ? "+" : "−") + format(Math.abs(delta));
      return `<div><small>${label}</small><div class="pair-value"><b>${format(a)}</b> → <b>${format(b)}</b></div><span class="mono">${change}</span></div>`;
    })
    .join("");
}

function config(pair) {
  const keys = new Set(pair.flatMap((r) => Object.keys(r.meta.features ?? {})));
  const settings = [
    ["Provider", (r) => r.meta.provider],
    ["Model", (r) => r.meta.model],
    ["Context window", (r) => r.usage.context_window],
    ["Loop repeats", (r) => r.meta.loop_repeats],
    ["Stale steps", (r) => r.meta.stale_steps],
    ["Limits", (r) => JSON.stringify(r.meta.limits)],
    ["Step limit", (r) => r.meta.max_steps],
    ["Capture", (r) => r.meta.mode],
    ["Source", (r) => r.meta.source_sha256],
    ["Completion policy", (r) => r.meta.completionPolicy],
    ["Recovery", (r)=> JSON.stringify(r.meta.recovery)],
    ["Activation", (r)=> JSON.stringify(r.meta.activation)],
    ["Context policy", (r)=>JSON.stringify(r.meta.controls?.context)],
    ["Coding policies", (r)=>JSON.stringify(r.meta.coding)],
    ...Array.from(keys, (key) => [words(key), (r) => r.meta.features?.[key]]),
  ];
  const value = (v) => (v === true ? "On" : v === false ? "Off" : (v ?? "Unknown"));
  return settings
    .map(([key, get]) => {
      const [a, b] = pair.map(get);
      return `<div class="setting ${a !== b ? "different" : ""}"><span>${esc(key)}</span><span>${esc(value(a))}</span><span>${esc(value(b))}</span></div>`;
    })
    .join("");
}

function stepCell(ops) {
  if (!ops.length) return '<div class="lane sub">No recorded step</div>';
  const actions = ops.filter(
    (e) =>
      e.name !== "context.measured" &&
      e.name !== "reasoning.replay" &&
      !(e.name === "context.trim" && !e.data.changed),
  );
  const tokens = ops.find((e) => e.name === "context.measured")?.data.tokens_estimated;
  const elapsed = Math.max(...ops.map((e) => e.at + (e.duration_ms ?? 0))) - ops[0].at;
  const changes = actions.findLast((e) => e.data.changed && e.data.after != null);
  const tags = actions
    .map((e) => "<span>" + dot(color[e.error ? "Error" : e.kind]) + esc(e.title) + "</span>")
    .join("");
  return `<div class="lane"><div class="legend">${tags}</div><small>${duration(elapsed)} · ${fmt(tokens)}${changes ? " → " + fmt(changes.data.after) : ""} estimated tokens</small></div>`;
}

function stepData(ops) {
  return (
    "<div>" +
    ops
      .map(
        (
          e,
        ) => `<details><summary>${dot(color[e.error ? "Error" : e.kind])}${esc(e.title)} · ${duration(e.duration_ms)}</summary>
    ${fields({ start: duration(e.at), ...e.data })}</details>`,
      )
      .join("") +
    "</div>"
  );
}

function compareView() {
  current ??= runs[0];
  const head =
    '<div class="row"><h1>Compare runs</h1><button class="compare-btn" data-back>← Trace explorer</button></div>';
  if (!current || !other || !runs.includes(other) || current.meta.run_id === other.meta.run_id)
    other = current && suggest(current, runs);
  if (!other) {
    $("main").innerHTML =
      head + '<div class="panel empty">Import at least two distinct runs to compare them.</div>';
    return;
  }
  const pair = [current, other],
    rows = align(...pair);
  const first = rows.find((row) => row.differs);
  const warning = [
    !sameTask(...pair) && "Task identifiers or prompts differ. Treat this as an exploratory comparison.",
    pair.some((r) => !r.complete) &&
      "At least one trace is partial. Deltas are hidden and missing steps may reflect lost events.",
  ]
    .filter(Boolean)
    .join(" ");
  const visible = rows.filter(
    (row) => !query || row.sides.some((ops) => ops.some((o) => o.search.includes(query))),
  );
  const body = visible
    .map(
      (row) => `<details id="step-${Number(row.step)}" class="step-pair ${row.differs ? "different" : ""}">
    <summary><span class="step-num">${esc(row.step)}</span>${row.sides.map(stepCell).join("")}</summary>
    <div class="op-pair">${row.sides.map(stepData).join("")}</div></details>`,
    )
    .join("");
  const message = first
    ? `<button class="jump" data-jump="${Number(first.step)}">First action difference · Step ${esc(first.step)} ↓</button>`
    : "No recorded action differences";
  $("main").innerHTML =
    head +
    `
    <div class="picks">${chooseRun(current, "A")}<button class="swap" data-swap aria-label="Swap runs">⇄</button>${chooseRun(other, "B")}</div>
    ${warning ? '<div class="alert">' + warning + "</div>" : ""}
    <div class="panel comparison"><div class="row"><h2>Run metrics</h2><small>A → B &nbsp; · &nbsp; Change below each pair</small></div>
    <div class="metrics">${compareMetrics(pair)}</div>
    <details class="config"><summary>Configuration &nbsp; · &nbsp; Context window ${fmt(current.usage.context_window)} → ${fmt(other.usage.context_window)}</summary>
    <div class="setting"><b>Setting</b><b>Run A</b><b>Run B</b></div>${config(pair)}</details></div>
    <section class="panel"><div class="row compact"><h2>Steps side by side</h2>${message}</div>
    <p class="sub hint">Aligned by step number. Highlighted rows differ in actions, recorded arguments or errors. Expand a row to inspect both sides.</p>
    <div class="lane-labels"><small>Step</small><b>Run A</b><b>Run B</b></div>
    ${body || '<div class="empty">No matching steps.</div>'}</section>`;
  for (const side of ["A", "B"])
    $("pick" + side).onchange = (ev) => {
      const next = runs[Number(ev.target.value)];
      if (side === "A") {
        if (next === other) other = current;
        current = next;
      } else {
        if (next === current) current = other;
        other = next;
      }
      render();
    };
}
render();
