const saved = new Map();

// Remembers what fn returned, so repeated calls with the same arguments are free.
export function remember(fn) {
  return (...args) => {
    const key = fn.name;
    if (!saved.has(key)) saved.set(key, fn(...args));
    return saved.get(key);
  };
}
