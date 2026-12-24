// Small helpers of section C.
import v8 from "node:v8";
import vm from "node:vm";
import fs from "node:fs";
import crypto from "node:crypto";
v8.setFlagsFromString("--expose-gc");
export const gc = vm.runInNewContext("gc");
export const ms = async (times, name, fn) => { const t = performance.now(); const r = await fn(); times[name] = Math.round((performance.now() - t) * 10) / 10; return r; };
export const mb = (b) => Math.round(b / 104857.6) / 10;
export const size = (f) => mb(fs.statSync(f).size);
export const sha = (v) => crypto.createHash("sha256").update(v).digest("hex").slice(0, 16);
export const peakMb = () => Math.round(process.resourceUsage().maxRSS / 102.4) / 10;
export const out = (o) => console.log("RESULT " + JSON.stringify(o));
