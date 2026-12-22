const notes = [];

export function add(text, tags = []) {
  const note = { id: notes.length + 1, text, tags };
  notes.push(note);
  return note;
}

export function list(tag) {
  if (tag === undefined) return [...notes];
  return notes.filter((n) => n.tags.some((t) => t.toLowerCase() === tag.toLowerCase()));
}
