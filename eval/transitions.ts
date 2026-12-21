export function transitions(rows: readonly { draft: boolean | null; passed: boolean }[]) {
  let rescues = 0;
  let regressions = 0;
  let neutral = 0;
  let ungradedDrafts = 0;

  for (const row of rows) {
    if (row.draft === null) {
      ungradedDrafts++;
    } else if (row.draft === false && row.passed === true) {
      rescues++;
    } else if (row.draft === true && row.passed === false) {
      regressions++;
    } else if (row.draft === row.passed) {
      neutral++;
    }
  }

  return { rescues, regressions, neutral, ungradedDrafts };
}
