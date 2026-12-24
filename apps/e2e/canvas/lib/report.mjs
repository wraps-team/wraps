// Judges one scenario's result file against its committed list of check names.

const tally = (names) => {
  const counts = new Map();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  return counts;
};

/** Every entry of `names` that `have` doesn't cover, counting repeats. */
const beyond = (names, have) => {
  const left = tally(have);
  return names.filter((n) => {
    if (!left.get(n)) return true;
    left.set(n, left.get(n) - 1);
    return false;
  });
};

/**
 * `list` is the scenario's committed `{ checks, skip, known }`; `skip` and `known` are `{ engine: { name: reason } }`.
 * `partial` is a run narrowed by --only or --from, which can't be expected to hold every name.
 */
export function judge({ list, engine, result, partial }) {
  const judged = result.results.filter((r) => !r.note);
  const names = judged.map((r) => r.name);
  const skip = list.skip?.[engine] ?? {};
  const absent = partial ? [] : beyond(list.checks, names);
  const verdict = {
    passed: judged.filter((r) => r.ok).length,
    failed: judged.filter((r) => !r.ok),
    notes: result.results.filter((r) => r.note),
    known: list.known?.[engine] ?? {},
    missing: absent.filter((n) => !(n in skip)),
    skipped: absent
      .filter((n) => n in skip)
      .map((n) => ({ name: n, reason: skip[n] })),
    unlisted: beyond(names, list.checks),
    casesRun: result.casesRun,
    restarts:
      Object.values(result.restarts).reduce((sum, n) => sum + n, 0) +
      (result.reloads?.length ?? 0),
    restartFailures: [],
  };
  if (result.discarded.length) {
    verdict.restartFailures.push("a restart threw away a failed check");
  }
  // Only Playwright's Firefox loses the canvas frame, so anywhere else a restart is a finding.
  if (verdict.restarts && engine !== "firefox") {
    verdict.restartFailures.push(
      `a case was restarted, which fails a ${engine} run`
    );
  }
  verdict.ok =
    !(
      verdict.failed.length ||
      verdict.missing.length ||
      verdict.restartFailures.length
    ) && verdict.casesRun > 0;
  return verdict;
}

export function describe({ scenario, engine, head, result, verdict }) {
  const lines = [
    `== ${scenario} in ${engine} ${result.version}, head ${head}: ${verdict.passed} passed, ${verdict.failed.length} failed, ${verdict.notes.length} notes`,
  ];
  for (const r of verdict.failed) {
    const reason = verdict.known[r.name];
    lines.push(
      `FAIL${reason ? " (known)" : ""} ${r.name}${r.detail ? ` (${r.detail})` : ""}${reason ? ` -- ${reason}` : ""}`
    );
  }
  for (const n of verdict.notes) lines.push(`NOTE ${n.name} (${n.detail})`);
  const restarted = Object.entries(result.restarts);
  lines.push(
    `restarts: ${restarted.length ? restarted.map(([c, n]) => `${c} x${n}`).join(", ") : "none"}`
  );
  for (const label of result.reloads ?? [])
    lines.push(`reloaded for a lost frame: ${label}`);
  for (const d of result.discarded)
    lines.push(
      `DISCARDED by a restart of ${d.case} (try ${d.try}): FAIL ${d.name} (${d.detail})`
    );
  for (const reason of verdict.restartFailures) lines.push(`not ok: ${reason}`);
  for (const s of verdict.skipped)
    lines.push(`skipped in ${engine}: ${s.name} -- ${s.reason}`);
  for (const n of verdict.missing) lines.push(`MISSING expected check: ${n}`);
  for (const n of verdict.unlisted) lines.push(`not on the list: ${n}`);
  if (!verdict.casesRun) lines.push("NO CASE RAN");
  return lines.join("\n");
}
