import { loadPerson } from "./people.mjs";

export function greet(id, messages) {
  return `Hello ${loadPerson(id).name}, you have ${messages} messages`;
}
