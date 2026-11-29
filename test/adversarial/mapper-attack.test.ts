// Adversarial probes of the mapper (plan section 8, X1-X6). Tests named "FIXED …" assert the safe behaviour of a fixed issue, "DOCUMENTED …" pin documented behaviour, "held: …" pin attacks that never worked (docs/ISSUES-FOUND.md).
import { describe, it, expect } from "../support/t.js";
import {
  compose, defineMapping, deserializeChangeSet, diff, emptyChangeSet, field, isoDate, merge, nullable, order, serializeChangeSet, toSql,
  MapperError, ChangeSetConflictError, type ChangeSet
} from "../../src/mapper/index.js";

const T = { db: "d", table: "items" };

function itemsMapping(extra: Record<string, unknown> = {}) {
  return defineMapping({
    entities: {
      item: {
        source: "items", key: ["id"],
        fields: { id: "id", name: "name", price: "price" },
        target: T,
        newKey: (_o: unknown, ctx) => ({ id: ctx.nextInt("d", "items", "id") }),
        assignKey: (o: { id?: number }, k) => { o.id = Number(k.id); },
        ...extra
      }
    }
  });
}

function thrown(fn: () => unknown): unknown {
  try { fn(); } catch (e) { return e; }
  throw new Error("expected a throw");
}

describe("mapper: X1 graphs and identity", () => {
  it("the same object in a root list twice produces one row (identical rows coalesce)", () => {
    const m = itemsMapping();
    const o = { id: undefined as number | undefined, name: "a", price: 1 };
    const cs = diff(m, undefined, { item: [o, o] });
    // first visit assigns the key, the second sees it: one insert
    expect(cs.tables[0]?.inserts).toEqual([{ id: 1, name: "a", price: 1 }]);
  });

  it("a new object without assignKey reachable twice is inserted twice under two ids (documented: assignKey stores the key)", () => {
    const m = defineMapping({ entities: { item: { source: "items", key: ["id"], fields: { id: "id", name: "name" }, target: T, newKey: (_o: unknown, ctx) => ({ id: ctx.nextInt("d", "items", "id") }) } } });
    const o = { id: undefined, name: "a" };
    const cs = diff(m, undefined, { item: [o, o] });
    expect(cs.tables[0]?.inserts.length).toBe(2);
  });
});

describe("mapper: X2 keys", () => {
  it("FIXED X-3: a NaN key counts as unset, like undefined and null: the object gets a fresh key instead of id NaN", () => {
    const m = itemsMapping();
    const obj = { id: Number("not a number"), name: "x", price: 1 };
    const cs = diff(m, undefined, { item: [obj] });
    const id = cs.tables[0]?.inserts[0]?.id;
    expect(typeof id === "number" && Number.isInteger(id)).toBe(true);
    expect(obj.id).toBe(id); // assignKey gave the object its new key
  });

  it("changing a key in place becomes delete + insert (documented)", () => {
    const m = itemsMapping();
    const c = compose<{ item: { id: number; name: string; price: number }[] }>(m, { items: [{ id: 1, name: "a", price: 1 }] });
    (c.roots.item[0] as { id: number }).id = 2;
    const cs = diff(m, c.snapshot, c.roots);
    expect(cs.tables[0]?.inserts.length).toBe(1);
    expect(cs.tables[0]?.deletes).toEqual([{ id: 1 }]);
  });

  it("FIXED X-5: an unsafe-integer key held as a bigint in one place and as an exact number in another is the same row", () => {
    const m = itemsMapping();
    const big = 2n ** 60n;
    const c = compose<{ item: { id: unknown; name: string; price: number }[] }>(m, { items: [{ id: big, name: "a", price: 1 }] });
    (c.roots.item[0] as { id: unknown }).id = Number(big); // e.g. after a JSON round trip: exact as a double
    const cs = diff(m, c.snapshot, c.roots);
    expect(cs.tables[0]?.inserts ?? []).toEqual([]);
    expect(cs.tables[0]?.deletes ?? []).toEqual([]);
  });

  it("setting a property to undefined clears nothing (the column is left out), while null writes NULL", () => {
    const m = itemsMapping();
    const c = compose<{ item: { id: number; name: string | null | undefined; price: number }[] }>(m, { items: [{ id: 1, name: "a", price: 1 }, { id: 2, name: "b", price: 1 }] });
    (c.roots.item[0] as { name: unknown }).name = undefined;
    (c.roots.item[1] as { name: unknown }).name = null;
    const cs = diff(m, c.snapshot, c.roots);
    expect(cs.tables[0]?.updates).toEqual([{ key: { id: 2 }, set: { name: null } }]);
  });
});

describe("mapper: validate", () => {
  it("FIXED X-1: validate runs in diff, not in compose, so stored rows that break a rule can be loaded and repaired", () => {
    const m = itemsMapping({ validate: (o: { price: number }) => { if (!(o.price >= 0)) throw new Error("bad price"); } });
    const c = compose<{ item: { id: number; name: string; price: number }[] }>(m, { items: [{ id: 1, name: "a", price: -5 }] });
    expect(c.roots.item[0]?.price).toBe(-5);
    expect((thrown(() => diff(m, c.snapshot, c.roots)) as Error).message).toBe("bad price"); // still refused when written
    (c.roots.item[0] as { price: number }).price = 5;
    expect(diff(m, c.snapshot, c.roots).tables[0]?.updates).toEqual([{ key: { id: 1 }, set: { price: 5 } }]);
  });
});

describe("mapper: values in diff and merge", () => {
  it("FIXED X-4: a bigint compared with a fractional number is simply different, in diff and in merge", () => {
    const m = itemsMapping();
    const c = compose<{ item: { id: number; name: string; price: unknown }[] }>(m, { items: [{ id: 1, name: "a", price: 2n ** 60n }] });
    (c.roots.item[0] as { price: unknown }).price = 1.5;
    expect(diff(m, c.snapshot, c.roots).tables[0]?.updates).toEqual([{ key: { id: 1 }, set: { price: 1.5 } }]);
    const a: ChangeSet = { version: 1, tables: [{ db: "d", table: "items", keyColumns: ["id"], inserts: [], updates: [{ key: { id: 1 }, set: { price: 5n } }], deletes: [] }] };
    const b: ChangeSet = { version: 1, tables: [{ db: "d", table: "items", keyColumns: ["id"], inserts: [], updates: [{ key: { id: 1 }, set: { price: 1.5 } }], deletes: [] }] };
    expect(thrown(() => merge([a, b]))).toBeInstanceOf(ChangeSetConflictError);
  });

  it("FIXED X-6: merge accepts composite keys that list the same columns in a different order", () => {
    const a: ChangeSet = { version: 1, tables: [{ db: "d", table: "t", keyColumns: ["a", "b"], inserts: [{ a: 1, b: 1, v: 1 }], updates: [], deletes: [] }] };
    const b: ChangeSet = { version: 1, tables: [{ db: "d", table: "t", keyColumns: ["b", "a"], inserts: [{ a: 2, b: 2, v: 1 }], updates: [], deletes: [] }] };
    expect(merge([a, b]).tables[0]?.inserts.length).toBe(2);
  });

  it("a NaN non-key column value shows as changed on every diff (NaN !== NaN)", () => {
    const m = defineMapping({ entities: { item: { source: "items", key: ["id"], fields: { id: "id", price: field("price", { read: () => NaN, write: (v: number) => v }) }, target: T } } });
    const c = compose(m, { items: [{ id: 1, price: 3 }] });
    const cs = diff(m, c.snapshot, c.roots);
    expect(cs.tables[0]?.updates.length).toBe(1); // an unedited object produces an update
  });
});

describe("mapper: X4 converters", () => {
  it("FIXED X-2: isoDate reads SQLite's zone-less datetime text as UTC, like SQLite, so it round-trips on any machine", () => {
    expect(isoDate.read("2024-01-01 10:00:00").toISOString()).toBe("2024-01-01T10:00:00.000Z");
    expect(isoDate.read("2024-01-01T10:00").toISOString()).toBe("2024-01-01T10:00:00.000Z");
    expect(isoDate.read("2024-01-01 10:00:00.250").toISOString()).toBe("2024-01-01T10:00:00.250Z");
    expect(isoDate.read("2024-01-01").toISOString()).toBe("2024-01-01T00:00:00.000Z");
    expect(isoDate.read("2024-01-01T10:00:00+02:00").toISOString()).toBe("2024-01-01T08:00:00.000Z"); // an explicit zone is kept
  });

  it("isoDate accepts nonsense that new Date() accepts (documented: 'reads anything new Date() accepts')", () => {
    expect(isoDate.read("1").getFullYear()).toBe(2001);
    expect(isoDate.read(0).getFullYear()).toBe(2000);
  });

  it("a converter that throws on write surfaces its own error from diff (the mapper never wraps)", () => {
    const boom = { read: (v: unknown) => v, write: () => { throw new Error("boom"); } };
    const m = defineMapping({ entities: { item: { source: "items", key: ["id"], fields: { id: "id", name: field("name", boom) }, target: T } } });
    expect(() => compose(m, { items: [{ id: 1, name: "a" }] })).toThrow("boom");
  });

  it("nullable(isoDate) passes NULL and throws on garbage", () => {
    expect(nullable(isoDate).read(null)).toBeNull();
    expect((thrown(() => isoDate.read("garbage")) as MapperError).code).toBe("INVALID_VALUE");
  });
});

describe("mapper: X3 SQL generation", () => {
  it("identifiers with quotes, spaces, keywords and unicode are quoted; values are only parameters", () => {
    const steps = order({ version: 1, tables: [{ db: "d", table: 'we"ird; DROP TABLE x; --', keyColumns: ["sel ect"], inserts: [{ "sel ect": 1, 'c"ol': "'); DROP TABLE x; --", "ünï": 2 }], updates: [], deletes: [] }] }, []);
    const [s] = toSql(steps);
    expect(s?.sql).toBe('INSERT INTO "we""ird; DROP TABLE x; --" ("sel ect", "c""ol", "ünï") VALUES (?, ?, ?)');
    expect(s?.params[1]).toBe("'); DROP TABLE x; --");
  });

  it("an identifier with a NUL is refused", () => {
    expect((thrown(() => toSql([{ op: "delete", db: "d", table: "t\0x", key: { id: 1 } }])) as MapperError).code).toBe("INVALID_VALUE");
  });
});

describe("mapper: X5 hostile serialized change sets", () => {
  it("__proto__ keys do not pollute Object.prototype (a __proto__ column holding an object is refused outright)", () => {
    const json = JSON.parse('{"version":1,"tables":[{"db":"d","table":"t","keyColumns":["id"],"inserts":[{"id":1,"__proto__":{"polluted":true}}],"updates":[],"deletes":[]}]}');
    expect((thrown(() => deserializeChangeSet(json)) as MapperError).code).toBe("INVALID_VALUE");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("FIXED X-7: malformed shapes and values are refused with MapperError INVALID_VALUE", () => {
    const bads: unknown[] = [
      { version: 1, tables: [{}] },
      { version: 1, tables: [{ db: "d", table: "t", keyColumns: ["id"], inserts: [{ id: { $bigint: "12abc" } }], updates: [], deletes: [] }] },
      { version: 1, tables: [{ db: "d", table: "t", keyColumns: "id", inserts: [], updates: [], deletes: [] }] },
      { version: 1, tables: [{ db: 1, table: null, keyColumns: ["id"], inserts: [], updates: [], deletes: [] }] },
      { version: 1, tables: [{ db: "d", table: "t", keyColumns: ["id"], inserts: [{ id: 1, v: { nested: true } }], updates: [], deletes: [] }] },
      { version: 1, tables: [{ db: "d", table: "t", keyColumns: ["id"], inserts: [{ id: 1, w: { $date: "nonsense" } }], updates: [], deletes: [] }] },
      { version: 1, tables: [{ db: "d", table: "t", keyColumns: ["id"], inserts: [], updates: [{ key: { id: 1 } }], deletes: [] }] }
    ];
    for (const j of bads) {
      const e = thrown(() => deserializeChangeSet(j));
      expect(e, JSON.stringify(j)).toBeInstanceOf(MapperError);
      expect((e as MapperError).code).toBe("INVALID_VALUE");
    }
  });

  it("round trip of bigint, bytes and dates is exact", () => {
    const cs: ChangeSet = { version: 1, tables: [{ db: "d", table: "t", keyColumns: ["id"], inserts: [{ id: 2n ** 63n - 1n, b: new Uint8Array([0, 255]), d: new Date(0) }], updates: [], deletes: [] }] };
    const back = deserializeChangeSet(JSON.parse(JSON.stringify(serializeChangeSet(cs))));
    expect(back).toEqual(cs);
  });
});

describe("mapper: X6 merge contradictions", () => {
  const t = (p: Partial<ChangeSet["tables"][number]>): ChangeSet => ({ version: 1, tables: [{ db: "d", table: "t", keyColumns: ["id"], inserts: [], updates: [], deletes: [], ...p }] });
  it("every contradiction is a ChangeSetConflictError with db, table, key", () => {
    const cases: [ChangeSet, ChangeSet][] = [
      [t({ inserts: [{ id: 1, v: 1 }] }), t({ inserts: [{ id: 1, v: 2 }] })],
      [t({ inserts: [{ id: 1, v: 1 }] }), t({ updates: [{ key: { id: 1 }, set: { v: 2 } }] })],
      [t({ deletes: [{ id: 1 }] }), t({ updates: [{ key: { id: 1 }, set: { v: 2 } }] })],
      [t({ updates: [{ key: { id: 1 }, set: { v: 1 } }] }), t({ updates: [{ key: { id: 1 }, set: { v: 2 } }] })],
      [t({ deletes: [{ id: 1 }] }), t({ inserts: [{ id: 1, v: 1 }] })]
    ];
    for (const [a, b] of cases) {
      const e = thrown(() => merge([a, b])) as ChangeSetConflictError;
      expect(e).toBeInstanceOf(ChangeSetConflictError);
      expect([e.db, e.table, e.key]).toEqual(["d", "t", { id: 1 }]);
    }
    expect(merge([t({ inserts: [{ id: 1, v: 1 }] }), t({ inserts: [{ id: 1, v: 1 }] })]).tables[0]?.inserts.length).toBe(1);
    expect(merge([emptyChangeSet()]).tables).toEqual([]);
  });

  it("an integer key given as 1 and as 1n is the same row in merge", () => {
    const e = thrown(() => merge([t({ deletes: [{ id: 1 }] }), t({ updates: [{ key: { id: 1n }, set: { v: 2 } }] })]));
    expect(e).toBeInstanceOf(ChangeSetConflictError);
  });
});
