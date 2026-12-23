// A scenario's checks and notes, in the order they happen.
export const results = [];

export const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};

export const note = (name, detail) => {
  results.push({ name, note: true, detail });
  console.log(`NOTE ${name} (${detail})`);
};
