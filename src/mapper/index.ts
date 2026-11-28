// mapper: a generic, two-way mapper between rows and arbitrary TypeScript objects.
// It has no dependency on any database, SQL (apart from the optional toSql) or the rest of the library: rows in, objects out, and back.
export { defineMapping } from "./mapping.js";
export { compose } from "./compose.js";
export { diff } from "./diff.js";
export { merge } from "./merge.js";
export { order, dependenciesOf } from "./order.js";
export { toSql, quoteIdentifier } from "./sql.js";
export { converter, field, nullable, boolean01, isoDate, jsonText, enumOf, exactInteger, bytes } from "./convert.js";
export { emptyChangeSet, isEmpty, countChanges, rowsInserted, tableOf, serializeChangeSet, deserializeChangeSet } from "./changeset.js";
export { MapperError, ChangeSetConflictError, ValidationError } from "./errors.js";
export type { MapperErrorCode } from "./errors.js";
export type {
  Row, Key, TableRef, RowTarget, RowsBySource, Converter, FieldSpec, FieldDef, ReadContext, WriteContext, ParentRelation, LinkSide,
  LinkRelation, EntityDef, SourceDef, MappingDef, Mapping, Snapshot, ComposeResult, DiffOptions, TableChange, ChangeSet, Step,
  TableDependency, SqlStatement
} from "./types.js";
