import { raw, L, retry } from "./lib.mjs";
export const committer = { name: "t1", email: "t1@example.invalid" };
export const newWs = (o = {}) => new L.Workspace({ defaultSourceBranch: "main", committer, busyTimeoutMs: 20000, ...o });
/** Commits of main along first parents, oldest first. */
export function chain(file) {
  const parents = new Map();
  for (const r of raw(file, "SELECT commit_hash c, parent_hash p, parent_index i FROM dolt_commit_ancestors")) if (Number(r.i) === 0) parents.set(r.c, r.p);
  const out = []; let h = raw(file, "SELECT hash FROM dolt_branches WHERE name='main'")[0].hash;
  while (h) { out.push(h); h = parents.get(h); }
  return out.reverse();
}
export const atCommit = (file, table, hash) => raw(file, `SELECT * FROM dolt_at_${table}(?) ORDER BY id`, [hash]).map((r) => ({ ...r }));
export const patient = (fn) => retry(fn, { times: 200, wait: 60 }).then((r) => r.value);
