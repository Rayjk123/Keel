export class SlidingAvg {
  #size;
  #buf = [];
  #sum = 0;

  constructor(size) { this.#size = size; }

  add(n) {
    this.#buf.push(n);
    this.#sum += n;
    if (this.#buf.length > this.#size) {
      this.#sum -= this.#buf.shift();
    }
  }

  avg() {
    return this.#buf.length ? this.#sum / this.#buf.length : 0;
  }
}
