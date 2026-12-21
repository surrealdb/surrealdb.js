/**
 * The `surrealdb/schema` entry: Effect Schema codecs for SurrealDB's values and names.
 *
 * This is the one entry that loads Effect's schema modules, so a program that never uses a schema
 * never loads them. It imports the core by the package's name, so each class and brand it decodes
 * into is the core's own. Import it whole, as a namespace, or name what you use:
 *
 * ```ts
 * import * as SurrealSchema from "@surrealdb/effect/schema";
 * const Tenant = Schema.Struct({ namespace: SurrealSchema.NamespaceFromString });
 * ```
 */
export * from "./brands.ts";
export * from "./none.ts";
export * from "./values.ts";
