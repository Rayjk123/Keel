export function flatten(obj, sep = ".", prefix = "") {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? prefix + sep + k : k;
    if (v !== null && typeof v === "object") { // bug: recurses into arrays
      Object.assign(out, flatten(v, sep, key));
    } else {
      out[key] = v;
    }
  }
  return out;
}
