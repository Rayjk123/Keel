// Confirms that every case is what it claims to be.
import { buildImage } from "../targeted/sandbox.ts";
import { caseNames, checkCase, loadCase, Projects } from "./cases.ts";

const names = process.argv.slice(2);
const cases = (names.length ? names : caseNames()).map((id) => loadCase(id));
const projects = new Projects();
const problems: string[] = [];
try {
  await buildImage();
  const queue = [...cases];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let c; (c = queue.shift()); ) problems.push(...(await checkCase(c, projects)));
    }),
  );
} finally {
  await projects.close();
}
console.log(
  problems.length
    ? problems.join("\n")
    : `${cases.length} cases: good changes pass, bad changes fail, and both pass the project's own tests`,
);
if (problems.length) process.exitCode = 1;
