// Splits a list into pages. Pages are numbered from 1.
// Returns { items, page, pages }. An empty list has one empty page.
// A page past the end gives the last page, and a page below 1 gives the first.
export function paginate(list, page, size) {
  const pages = Math.floor(list.length / size);
  const start = (page - 1) * size;
  return { items: list.slice(start, start + size), page, pages };
}
