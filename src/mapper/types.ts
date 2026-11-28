// Types of the generic mapper. Pure TypeScript: no I/O, no dependency, no import from outside src/mapper.

/** A database row: column name to value (number, bigint, string, null, Uint8Array). */
export type Row = Record<string, unknown>;
/** Values of the key columns that identify one row. */
export type Key = Record<string, unknown>;
/** A table in a named database. `db` is any name the application chooses (it is mapped to a real database by whoever applies the changes). */
export interface TableRef { db: string; table: string }
/** One row an object stands for: where it goes, how it is identified, and the columns the mapping writes. */
export interface RowTarget { target: TableRef; key: Key; row: Row }
/** The rows of every named source (a query result, a table dump, a JSON file...), by source name. */
export type RowsBySource = Record<string, readonly Row[]>;

/** Converts one column value to a property value and back. */
export interface Converter<A = unknown, B = unknown> {
  /** column value to property value */
  read(value: unknown): A;
  /** property value to column value */
  write(value: A): B;
}

/** A declarative field: the column, and an optional converter. */
export interface FieldSpec { column: string; converter?: Converter<any, any> }
export type FieldDef = string | FieldSpec;

/** What `fromRow` and `create` can use while rows are turned into objects. */
export interface ReadContext {
  readonly entity: string;
  readonly source: string;
  /** A row of another source by its key (a second query that adds data to an object). Keys of lookup-only sources are declared in `sources`. */
  lookup(source: string, key: Key): Row | undefined;
  /** An object of another entity that was composed earlier (one instance per key: the identity map). */
  ref<T = unknown>(entity: string, key: Key): T | undefined;
}

/** What `toRows`, `newKey` and `validate` can use while objects are turned into rows. */
export interface WriteContext {
  readonly entity: string;
  /** The parent object of the object being written, for child entities. */
  readonly parent: unknown;
  /** The key of that parent. */
  readonly parentKey: Key | undefined;
  /** A known row of a table (read earlier, or given as `existing`) whose columns equal `match`. */
  find(db: string, table: string, match: Row): Row | undefined;
  /** The next free integer for a column: one more than the largest value known or already handed out. */
  nextInt(db: string, table: string, column: string): number;
  /** The keys of all known rows of a table. */
  existingKeys(db: string, table: string): Key[];
}

/** A child entity: its rows belong to a parent entity's object. `foreignKey` maps a child column to a column of the parent's key. */
export interface ParentRelation { entity: string; foreignKey: Record<string, string> }
/** One end of a link (many-to-many) table: link column to a column of that entity's key. */
export interface LinkSide { entity: string; foreignKey: Record<string, string> }
/** A link table between two entities. `attach` wires a pair when rows are read; `pairs` lists a left object's partners when rows are written. */
export interface LinkRelation {
  left: LinkSide;
  right: LinkSide;
  attach(left: any, right: any): void;
  pairs(left: any): Iterable<any>;
}

/**
 * How one kind of object is read and written. Two styles, mixable per entity:
 * callbacks (`fromRow` / `toRows`) for any TypeScript construct, or the declarative shorthand (`fields` + `target`).
 */
export interface EntityDef<T = any, P = any> {
  /** The source whose rows build these objects. */
  source: string;
  /** Key columns of the source rows. */
  key: string[];

  // ---- read ------------------------------------------------------------------------------------------------
  /** Build an object from one row. Any class, value object or plain object. */
  fromRow?(row: Row, ctx: ReadContext): T;
  /** Declarative: property name to column (or `field(column, converter)`). */
  fields?: Record<string, FieldDef>;
  /** Declarative: build the object from the converted properties. Default: the properties object itself. */
  create?(props: Record<string, unknown>, ctx: ReadContext): T;

  // ---- write -----------------------------------------------------------------------------------------------
  /** The rows an object stands for. One object may write several tables. */
  toRows?(obj: T, ctx: WriteContext): RowTarget[];
  /** Declarative: the table the `fields` are written to. */
  target?: TableRef;
  /** Declarative: key columns of the target table (default: `key`). */
  targetKey?: string[];
  /** Tables this entity writes, in dependency order (needed for ordering when `toRows` is used; implied by `target`). */
  tables?: TableRef[];
  /** The key of an object, in terms of `key`. Default: taken from the first row `toRows` returns. */
  keyOf?(obj: T): Key;
  /** Called when an object's key is incomplete (a new object): return the missing key columns. */
  newKey?(obj: T, ctx: WriteContext): Key;
  /** Called with the key `newKey` returned, to store it in the object. */
  assignKey?(obj: T, key: Key): void;
  /** Throw (or call `fail`) to refuse an object. Runs before rows are produced. */
  validate?(obj: T, ctx: WriteContext): void;

  // ---- relations -------------------------------------------------------------------------------------------
  /** This entity's rows hang under a parent entity's objects. */
  parent?: ParentRelation;
  /** Put a child into its parent (any container). */
  attach?(parent: P, child: T): void;
  /** The children of a parent, from whatever container holds them. */
  children?(parent: P): Iterable<T>;
  /** Read for lookups by other entities (one instance per key) but never written. */
  reference?: boolean;
  /** What to do with a row whose parent (or link partner) was not read: `error` (default) or `skip`. Skip is right when a subset hides the parent. */
  orphans?: "error" | "skip";
  /** A link (many-to-many) table. */
  link?: LinkRelation;
}

export interface SourceDef { key: string[] }

export interface MappingDef {
  entities: Record<string, EntityDef>;
  /** Lookup-only sources (rows used through `ctx.lookup` that no entity reads), with their key columns. */
  sources?: Record<string, SourceDef>;
}

/** A validated mapping. Create it with `defineMapping`. */
export interface Mapping {
  readonly entities: Readonly<Record<string, EntityDef>>;
  readonly sources: Readonly<Record<string, SourceDef>>;
  /** Entity names in declaration order. */
  readonly names: readonly string[];
  /** Entities that are collections of their own: no parent, not a link, not a reference. `compose` returns their objects. */
  readonly rootNames: readonly string[];
  /** For each entity, its child entities. */
  readonly childrenOf: Readonly<Record<string, readonly string[]>>;
  /** Link entities, in declaration order. */
  readonly linkNames: readonly string[];
}

/** What was read, as the rows the objects stood for at that moment. `diff` compares the edited objects with it. */
export interface Snapshot { readonly rows: ReadonlyMap<string, RowTarget> }

export interface ComposeResult<T extends Record<string, unknown[]> = Record<string, unknown[]>> {
  /** The objects of every root entity, by entity name. */
  roots: T;
  snapshot: Snapshot;
  /**
   * The object built for a row of any entity (root, child or reference), by its key: the same instance the identity map handed
   * out. Reaches references that no object points at (an item no order line uses yet). `undefined` if no such row was read.
   */
  lookup<V = unknown>(entity: string, key: Key): V | undefined;
  /** Every object built for an entity, in row order (references and children included). */
  objectsOf<V = unknown>(entity: string): V[];
}

export interface DiffOptions {
  /**
   * Rows that already exist in the database, for objects that were not read through `compose` (an import). An object whose
   * row is known becomes an update, an unknown one an insert, and `find` / `nextInt` / `existingKeys` work on them.
   * Ignored when a snapshot is given.
   */
  existing?: readonly RowTarget[];
  /**
   * Rows that exist but were not read (for example hidden by a subset). They are visible to `find`, `nextInt` and `existingKeys`,
   * so a new id never collides with them, but they are never updated or deleted.
   */
  known?: readonly RowTarget[];
  /**
   * `read` (default): rows are deleted only when the application removed their object after reading it (needs a snapshot).
   * `complete`: the objects are the whole set, so every existing row (from `existing`) without an object is deleted.
   */
  scope?: "read" | "complete";
}

/** The changes to one table. Plain data: arrays, rows and keys only. */
export interface TableChange {
  db: string;
  table: string;
  keyColumns: string[];
  inserts: Row[];
  /** `set` holds only the columns whose value changed. */
  updates: { key: Key; set: Row }[];
  deletes: Key[];
}

export interface ChangeSet { version: 1; tables: TableChange[] }

/** One operation, ready to be applied in the given order. */
export type Step =
  | { op: "insert"; db: string; table: string; row: Row }
  | { op: "update"; db: string; table: string; key: Key; set: Row }
  | { op: "delete"; db: string; table: string; key: Key };

/** `table` must be applied after `after` (inserts and updates), and before it for deletes. */
export interface TableDependency { table: TableRef; after: TableRef }

export interface SqlStatement { db: string; table: string; sql: string; params: unknown[] }
