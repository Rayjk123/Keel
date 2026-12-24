export class PriorityQueue {
  #items = [];
  #seq = 0;

  push(item, priority) {
    this.#items.push({ item, priority, seq: this.#seq++ });
  }

  pop() {
    if (!this.#items.length) return undefined;
    let best = 0;
    for (let i = 1; i < this.#items.length; i++) {
      const a = this.#items[best];
      const b = this.#items[i];
      if (b.priority > a.priority || (b.priority === a.priority && b.seq < a.seq)) best = i;
    }
    return this.#items.splice(best, 1)[0].item;
  }

  size() { return this.#items.length; }
}
