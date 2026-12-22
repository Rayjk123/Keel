import { remember } from "./cache.mjs";

const people = { 1: { name: "Ana" }, 2: { name: "Ben" } };
export const calls = [];

export const loadPerson = remember(function loadPerson(id) {
  calls.push(id);
  return people[id];
});
