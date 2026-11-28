export type MapperErrorCode =
  | "INVALID_MAPPING"
  | "MISSING_SOURCE"
  | "MISSING_KEY"
  | "ORPHAN_ROW"
  | "DUPLICATE_ROW"
  | "DANGLING_REFERENCE"
  | "VALIDATION_FAILED"
  | "INVALID_VALUE"
  | "CHANGESET_CONFLICT"
  | "DEPENDENCY_CYCLE";

/** Every error the mapper throws. Check `code`, not the message. */
export class MapperError extends Error {
  readonly code: MapperErrorCode;
  readonly entity: string | undefined;

  constructor(code: MapperErrorCode, message: string, entity?: string) {
    super(message);
    this.name = "MapperError";
    this.code = code;
    this.entity = entity;
  }
}

/** Two change sets disagree about the same row or column. */
export class ChangeSetConflictError extends MapperError {
  /** The database name of the table (as in the change set's `db`). */
  readonly db: string;
  readonly table: string;
  readonly key: Record<string, unknown>;

  constructor(message: string, table: string, key: Record<string, unknown>, db = "") {
    super("CHANGESET_CONFLICT", message);
    this.name = "ChangeSetConflictError";
    this.db = db;
    this.table = table;
    this.key = key;
  }
}

/** A `validate` callback refused an object. */
export class ValidationError extends MapperError {
  readonly key: Record<string, unknown> | undefined;

  constructor(message: string, entity: string, key?: Record<string, unknown>) {
    super("VALIDATION_FAILED", message, entity);
    this.name = "ValidationError";
    this.key = key;
  }
}
