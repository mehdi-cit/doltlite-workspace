// node e-conc.mjs <from> <to> <rounds> <outFile>: E3. Calls of several workspaces issued at the same time must equal some serial order.
import fs from "node:fs";
import { L, rng } from "./lib.mjs";
import { clone, plan } from "./e-model.mjs";
import { genSetup, genOp, open, compare, close, compareSave, compareMerge, modelMerge, modelEdit, editCall, peer, Mismatch } from "./e-run.mjs";

const [from, to, rounds, out] = process.argv.slice(2);
const perms = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
const stats = { seeds: 0, batches: 0, calls: 0, retryable: 0, nonFirstOrder: 0, mergesOk: 0, mergesRefused: 0 }, failures = [];
const call = async (fn) => { try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: e, code: e?.code ?? e?.name, refusal: L.refusalOf(e), retryable: e?.retryable === true || !!e?.outcomes?.some((o) => o.error?.retryable) }; } };
const sabotage = process.env.SABOTAGE === "1";

function start(real, op) {
  const ws = real.ws[op.w].ws;
  if (op.op === "edit") return editCall(real, op.w, op.f, op.edits);
  if (op.op === "save") return call(() => ws.saveWork("s"));
  if (op.op === "preview") return call(() => ws.previewMerge());
  const opts = op.force ? { force: true } : {};
  return call(() => (op.op === "merge" ? ws.mergeBack(opts) : ws.syncFromSource(opts)));
}
/** Apply one call to the model and check its result. Throws a Mismatch when this order does not explain it. */
function explain(state, op, got) {
  if (got.retryable) return;
  if (op.op === "edit") { if (modelEdit(state, op.w, op.f, op.edits) !== got.ok) throw new Mismatch("outcome", "edit"); return; }
  if (op.op === "save") return compareSave(state, op.w, got);
  if (op.op === "preview") {
    const unsavedNow = modelMerge(clone(state), op.w, "back", {}).error === "UNSAVED_WORK";
    if (unsavedNow) { if (got.ok || got.code !== "UNSAVED_WORK") throw new Mismatch("outcome", "preview unsaved"); return; }
    if (!got.ok || got.value.clean !== plan(state, op.w, "back").every((p) => !p.left.length && !p.violations.length)) throw new Mismatch("preview", "preview clean " + (got.ok ? got.value.clean : got.error.message));
    return;
  }
  compareMerge(modelMerge(state, op.w, op.op === "merge" ? "back" : "sync", { force: op.force }), got, op.op);
}

for (let seed = Number(from); seed < Number(to); seed++) {
  const setup = genSetup(seed, { unique: seed % 4 === 0 }), r = rng(seed ^ 0x1234abcd);
  setup.nws = 3;
  let ctx, history = [];
  try {
    ctx = await open(setup); const { real } = ctx; let state = ctx.state;
    for (let n = 0; n < Number(rounds); n++) {
      // sequential preparation: some edits and peer commits, so that the concurrent calls have something to do
      for (let k = r.int(5); k > 0; k--) {
        const g = genOp(r, setup);
        if (g.op === "peer") { g.branch = "main"; peer(real, state, g); history.push(g); }
        else if (g.op === "edit") { const got = await editCall(real, g.w, g.f, g.edits); if (modelEdit(state, g.w, g.f, g.edits) !== got.ok) throw new Mismatch("outcome", "prep edit"); history.push(g); if (g.save) { compareSave(state, g.w, await call(() => real.ws[g.w].ws.saveWork("s"))); } }
      }
      const ws = [0, 1, 2].sort(() => r.next() - 0.5).slice(0, 2 + r.int(2));
      const batch = ws.map((w) => {
        const x = r.next();
        if (x < 0.15) { let g; do g = genOp(r, setup); while (g.op !== "edit"); return { ...g, w }; }
        if (x < 0.3) return { op: "save", w };
        if (x < 0.4) return { op: "preview", w };
        if (x < 0.55) return { op: "sync", w, force: r.chance(0.4) };
        return { op: "merge", w, force: r.chance(0.3) };
      });
      history.push({ concurrent: batch });
      // each call starts a random number of event-loop turns later, so that they overlap in different ways
      const delays = batch.map(() => r.int(12));
      const results = await Promise.all(batch.map(async (op, i) => { for (let k = 0; k < delays[i]; k++) await (k % 3 === 2 ? new Promise((ok) => setImmediate(ok)) : null); return start(real, op); }));
      stats.batches++; stats.calls += batch.length; stats.retryable += results.filter((x) => x.retryable).length;
      results.forEach((x, i) => { if (batch[i].op === "merge") stats[x.ok ? "mergesOk" : "mergesRefused"]++; });
      if (sabotage && n === 3) { const b = state.files[0].branches.main; state.files[0].commits[b].data[setup.tables[0]].clear(); }
      let found, why = [];
      for (const [i, order] of perms(batch.map((_, i) => i)).entries()) {
        const trial = clone(state);
        try { for (const k of order) explain(trial, batch[k], results[k]); await compare(setup, real, trial, {}); found = trial; if (i > 0) stats.nonFirstOrder++; break; }
        catch (e) { if (e.name === "CrissCross" || e.constructor.name === "CrissCross") throw e; why.push(`${order}: ${e.message.slice(0, 200)}`); }
      }
      if (!found) throw new Mismatch("serial", `no serial order explains ${JSON.stringify(batch).slice(0, 600)} results ${results.map((x) => (x.ok ? "ok" : x.code + " " + x.refusal + " " + x.error.message.slice(0, 150)))}\n${why.join("\n")}`);
      state = found;
    }
    await close(setup, real); stats.seeds++;
  } catch (e) {
    if (ctx) await close(setup, ctx.real, false);
    if (e.constructor.name === "CrissCross") stats.crissCross = (stats.crissCross ?? 0) + 1;
    else { failures.push({ seed, message: String(e.stack ?? e).slice(0, 2500), history }); console.log(`seed ${seed} ${String(e.message).slice(0, 700)}`); }
  }
  fs.writeFileSync(out, JSON.stringify({ stats, failures }, null, 1));
}
process.exit(0);
