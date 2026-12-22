const notes = [];

export function add(text, tags = []) {
  const note = { id: notes.length + 1, text, tags };
  notes.push(note);
  return note;
}

export function list() {
  return [...notes];
}
