export class PriorityQueue {
  #items = [];

  push(item, priority) {
    // bug: unshift + stable sort = LIFO for ties (most recently pushed = first out)
    this.#items.unshift({ item, priority });
    this.#items.sort((a, b) => b.priority - a.priority);
  }

  pop() {
    return this.#items.shift()?.item;
  }

  size() { return this.#items.length; }
}
