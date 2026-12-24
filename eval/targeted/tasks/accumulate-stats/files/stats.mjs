export class Stats {
  #sum = 0;
  #count = 0;
  #last = 0;
  #min = Infinity;
  #max = -Infinity;

  add(n) {
    this.#sum = n; // bug: should be +=
    this.#count++;
    this.#last = n;
    if (n < this.#min) this.#min = n;
    if (n > this.#max) this.#max = n;
  }

  mean() { return this.#sum / this.#count; }
  min()  { return this.#min; }
  max()  { return this.#max; }
  count(){ return this.#count; }

  reset() {
    this.#count = 0;
    this.#last = 0;
    // bug: does not reset #sum, #min, #max
  }
}
