import { MapperError } from "./errors.js";
import type { EntityDef, Mapping, MappingDef } from "./types.js";

const bad = (message: string, entity?: string): never => {
  throw new MapperError("INVALID_MAPPING", message, entity);
};

/**
 * Validate a mapping definition and derive what compose, diff and order need. Entities are processed in declaration order,
 * so parents, link ends and references must be declared before the entities that use them.
 */
export function defineMapping(def: MappingDef): Mapping {
  if (typeof def !== "object" || def === null || typeof def.entities !== "object" || def.entities === null) bad("A mapping needs an `entities` object.");
  const names = Object.keys(def.entities);
  if (names.length === 0) bad("A mapping needs at least one entity.");
  const declared = new Set<string>();
  const childrenOf: Record<string, string[]> = {};
  const rootNames: string[] = [];
  const linkNames: string[] = [];

  for (const name of names) {
    const e = def.entities[name] as EntityDef;
    if (typeof e.source !== "string" || e.source.length === 0) bad(`Entity "${name}" needs a source name.`, name);
    if (!Array.isArray(e.key) || e.key.length === 0 || e.key.some((c) => typeof c !== "string")) bad(`Entity "${name}" needs key columns.`, name);
    childrenOf[name] = [];

    if (e.link !== undefined) {
      if (e.parent !== undefined || e.reference === true) bad(`Link entity "${name}" cannot also have a parent or be a reference.`, name);
      if (e.target === undefined) bad(`Link entity "${name}" needs a target table.`, name);
      for (const side of ["left", "right"] as const) {
        const s = e.link[side];
        if (!declared.has(s.entity)) bad(`Link "${name}": ${side} entity "${s.entity}" must be declared before it.`, name);
        const target = def.entities[s.entity] as EntityDef;
        if (target.link !== undefined || target.reference === true) bad(`Link "${name}": ${side} entity "${s.entity}" must be an owned entity, not a link or a reference.`, name);
        checkCovers(name, s.foreignKey, target.key, `${side} side`);
      }
      if (typeof e.link.attach !== "function" || typeof e.link.pairs !== "function") bad(`Link "${name}" needs attach and pairs callbacks.`, name);
      linkNames.push(name);
    } else {
      if (e.fromRow === undefined && e.fields === undefined) bad(`Entity "${name}" needs fromRow or fields to be read.`, name);
      if (e.reference !== true && e.toRows === undefined && (e.fields === undefined || e.target === undefined)) {
        bad(`Entity "${name}" needs toRows, or fields and target, to be written. Mark it reference: true if it is read-only.`, name);
      }
      if (e.reference === true && e.parent !== undefined) bad(`Reference entity "${name}" cannot have a parent.`, name);
      if (e.parent !== undefined) {
        if (!declared.has(e.parent.entity)) bad(`Entity "${name}": parent "${e.parent.entity}" must be declared before it.`, name);
        const parent = def.entities[e.parent.entity] as EntityDef;
        if (parent.link !== undefined || parent.reference === true) bad(`Entity "${name}": parent "${e.parent.entity}" must be an owned entity.`, name);
        checkCovers(name, e.parent.foreignKey, parent.key, "foreignKey");
        if (typeof e.attach !== "function") bad(`Child entity "${name}" needs an attach callback.`, name);
        if (typeof e.children !== "function") bad(`Child entity "${name}" needs a children callback.`, name);
        (childrenOf[e.parent.entity] as string[]).push(name);
      } else if (e.reference !== true) {
        rootNames.push(name);
      }
    }
    declared.add(name);
  }

  const sources = { ...(def.sources ?? {}) };
  for (const [s, v] of Object.entries(sources)) if (!Array.isArray(v.key) || v.key.length === 0) bad(`Source "${s}" needs key columns.`);
  return Object.freeze({ entities: def.entities, sources, names, rootNames, childrenOf, linkNames }) as Mapping;
}

/** The foreign key must name every key column of the referenced entity, and nothing else. */
function checkCovers(entity: string, foreignKey: Record<string, string>, key: readonly string[], what: string): void {
  const cols = Object.values(foreignKey ?? {});
  if (cols.length === 0 || cols.length !== key.length || !key.every((k) => cols.includes(k))) {
    bad(`Entity "${entity}": ${what} must map exactly the key columns (${key.join(", ")}) of the entity it points to.`, entity);
  }
}
