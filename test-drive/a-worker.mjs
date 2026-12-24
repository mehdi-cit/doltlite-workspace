// One process agent of A2 (modes "rule" and "counter") and A3 (modes "money" and "money-notx"). Prints one JSON line.
import { L, rng } from "./lib.mjs";
import fs from "node:fs";
import { newWs, patient } from "./a-lib.mjs";
const [file, mode, procS, roundsS, seedS] = process.argv.slice(2);
const proc = Number(procS), rounds = Number(roundsS), r = rng(Number(seedS) * 1000 + proc);
const log = [], stats = { conflicts: 0, refusedAgain: 0, ruleRefusals: 0, gaveUp: 0, errors: [] };
let clock = 0;
const stamp = () => { clock = Math.max(clock + 1, Date.now()); return clock * 10 + proc; };

async function poolRound(round) {
  const ws = newWs(); await patient(() => ws.attachInstance("d", file));
  const ids = new Set(); while (ids.size < 10) ids.add(1 + r.int(60));
  const intent = {};
  for (const id of ids) {
    const version = stamp(), val = `p${proc}r${round}`;
    await patient(() => ws.executeInstance("d", "UPDATE pool SET version=?, val=?, cnt=cnt+1, tok=? WHERE id=?", [version, val, `${val}:${id}`, id]));
    intent[id] = { version, val };
  }
  await patient(() => ws.saveWork(`p${proc} r${round}`));
  const counted = [...ids], dbg = [];
  // diagnosis only: A2_LOCK=1 makes merge + read + resolve one critical section across the processes
  if (process.env.A2_LOCK) for (;;) { try { fs.mkdirSync(file + ".lock"); break; } catch { await new Promise((r) => setTimeout(r, 5)); } }
  for (let attempt = 1; ; attempt++) {
    if (attempt > 60) { stats.gaveUp++; break; }
    let out;
    try { out = await ws.mergeBack(); }
    catch (e) {
      if (e?.retryable || e?.outcomes?.some((o) => o.error?.retryable)) continue;
      if (L.refusalOf(e) !== "conflicts") throw e;
      stats.conflicts++;
      const conflicts = await L.readConflicts(ws, await patient(() => ws.previewMerge({ includeRows: true, rowLimit: 1000 })));
      const mine = (c) => Number(c.sandbox.version) > Number(c.source.version);
      dbg.push({ conflicts: conflicts.map((c) => [c.key.id, c.base.cnt, c.sandbox.cnt, c.source.cnt, mine(c)]) });
      for (const c of conflicts) if (!mine(c)) delete intent[c.key.id];          // higher version wins
      try {
        if (mode === "rule") out = await patient(() => L.resolveConflicts(ws, conflicts, conflicts.map((c) => ({ conflictId: c.conflictId, take: mine(c) ? "sandbox" : "source" }))));
        else {
          // the loop of GUIDE 7.9 (as corrected after A-1: it passes the conflicts it decided on) with a custom value for the counter column
          await patient(() => ws.syncFromSource({ conflicts, resolutions: { d: { default: "source" } } }));
          for (const c of conflicts) {
            const cnt = Number(c.source.cnt) + Number(c.sandbox.cnt) - Number(c.base.cnt), w = mine(c) ? c.sandbox : c.source;
            await patient(() => ws.executeInstance("d", "UPDATE pool SET version=?, val=?, cnt=?, tok=? WHERE id=?", [Number(w.version), w.val, cnt, `p${proc}r${round}:${c.key.id}:resolved`, c.key.id]));
          }
          await patient(() => ws.saveWork(`p${proc} r${round} resolved`));
          out = await ws.mergeBack();
        }
      } catch (e2) {
        if (e2?.retryable || e2?.outcomes?.some((o) => o.error?.retryable) || L.refusalOf(e2) === "conflicts") { stats.refusedAgain++; continue; }
        throw e2;
      }
    }
    const hash = out?.find((o) => o.commitHash)?.commitHash;
    if (hash) log.push({ hash, intent, counted, proc, round, ...(process.env.A2_DBG ? { dbg } : {}) });
    else if (Object.keys(intent).length) stats.errors.push(`r${round}: no commit although ${Object.keys(intent).length} rows were meant to land: ${JSON.stringify(out)}`);
    break;
  }
  if (process.env.A2_LOCK) fs.rmdirSync(file + ".lock");
  await patient(() => ws.destroy({ discard: true }));
}

async function moneyRound(round) {
  for (let attempt = 1; attempt <= 80; attempt++) {
    const ws = newWs(); await patient(() => ws.attachInstance("d", file));
    try {
      const acc = await patient(() => ws.queryInstance("d", "SELECT id, balance FROM accounts"));
      const rich = acc.filter((a) => a.balance > 0), src = r.pick(rich);
      let dst = r.pick(acc); while (dst.id === src.id) dst = r.pick(acc);
      // few distinct amounts on purpose: identical new balances are likely
      const amount = Math.min(src.balance, r.pick([10, 20, 50])), id = `p${proc}-${round}-${attempt}`;
      const set = mode === "money" ? ", tx=?" : "";
      await patient(() => ws.executeBatch("d", [
        { sql: `UPDATE accounts SET balance=balance-?${set} WHERE id=?`, params: mode === "money" ? [amount, id, src.id] : [amount, src.id] },
        { sql: `UPDATE accounts SET balance=balance+?${set} WHERE id=?`, params: mode === "money" ? [amount, id, dst.id] : [amount, dst.id] },
        { sql: "INSERT INTO ledger VALUES(?,?,?,?)", params: [id, src.id, dst.id, amount] },
      ]));
      await patient(() => ws.saveWork(id));
      const out = await patient(() => ws.mergeBack({
        validate: async (v) => {
          const rows = await v.query("d", "SELECT sum(balance) s, min(balance) m FROM accounts");
          return rows[0].s !== 40000 || rows[0].m < 0 ? [`total ${rows[0].s} min ${rows[0].m}`] : [];
        },
      }));
      log.push({ hash: out[0].commitHash, id });
      return;
    } catch (e) {
      const kind = L.refusalOf(e);
      if (kind === "conflicts") stats.conflicts++;
      else if (kind === "rules") stats.ruleRefusals++;
      else if (!(e?.retryable || e?.outcomes?.some((o) => o.error?.retryable))) throw e;
    } finally { await patient(() => ws.destroy({ discard: true })); }
  }
  stats.gaveUp++;
}

for (let round = 1; round <= rounds; round++) {
  try { await (mode.startsWith("money") ? moneyRound(round) : poolRound(round)); }
  catch (e) { stats.errors.push(`r${round}: ${e?.constructor?.name} ${e?.message?.slice(0, 200)}`); }
}
console.log(JSON.stringify({ log, stats }));
