export class PriorityQueue {
  #items = [];

  push(item, priority) {
    this.#items.push({ item, priority });
    // bug: breaks ties by reverse alphabetical order instead of insertion order
    this.#items.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.item < b.item ? 1 : a.item > b.item ? -1 : 0;
    });
  }

  pop() {
    return this.#items.shift()?.item;
  }

  size() { return this.#items.length; }
}
