export class Stats {
  #sum = 0;
  #count = 0;
  #min = Infinity;
  #max = -Infinity;

  add(n) {
    this.#sum += n;
    this.#count++;
    if (n < this.#min) this.#min = n;
    if (n > this.#max) this.#max = n;
  }

  mean() { return this.#sum / this.#count; }
  min()  { return this.#min; }
  max()  { return this.#max; }
  count(){ return this.#count; }

  reset() {
    this.#sum = 0;
    this.#count = 0;
    this.#min = Infinity;
    this.#max = -Infinity;
  }
}
