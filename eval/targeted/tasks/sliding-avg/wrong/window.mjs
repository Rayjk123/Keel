export class SlidingAvg {
  #size;
  #buf = [];
  #sum = 0;

  constructor(size) { this.#size = size; }

  add(n) {
    this.#buf.push(n);
    this.#sum += n;
    if (this.#buf.length > this.#size) {
      this.#buf.shift(); // evicts from buf but doesn't subtract from sum
    }
  }

  avg() {
    return this.#buf.length ? this.#sum / this.#buf.length : 0;
  }
}
