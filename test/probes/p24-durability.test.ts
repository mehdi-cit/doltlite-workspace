import { describe, it, expect } from "../support/t.js";
import { openDb } from "../support/driver.js";
import { fixture, scalar } from "../support/kit.js";
import { observe } from "../support/observe.js";

// GUIDE 12 "Durability" rests on these defaults; a driver upgrade that changes one must be noticed.
describe("[P24] sync settings of a driver connection", () => {
  it("[P24] main, a branch and a read-only connection: synchronous FULL, journal_mode wal, fullfsync and checkpoint_fullfsync off", () => {
    const { file } = fixture();
    const connections = { main: openDb(file, "main"), branch: openDb(file, "ws-a"), readOnly: openDb(file, "main", { readOnly: true }) };
    try {
      const settings = Object.fromEntries(Object.entries(connections).map(([name, db]) => [name, {
        synchronous: Number(scalar(db, "PRAGMA synchronous")),
        journal_mode: scalar(db, "PRAGMA journal_mode"),
        fullfsync: Number(scalar(db, "PRAGMA fullfsync")),
        checkpoint_fullfsync: Number(scalar(db, "PRAGMA checkpoint_fullfsync"))
      }]));
      const expected = { synchronous: 2, journal_mode: "wal", fullfsync: 0, checkpoint_fullfsync: 0 };
      expect(settings).toEqual({ main: expected, branch: expected, readOnly: expected });
      observe("P24", settings);
    } finally { for (const db of Object.values(connections)) db.close(); }
  });
});
