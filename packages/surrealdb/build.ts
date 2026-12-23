import { mkdir, writeFile } from "node:fs/promises";

// The package is the Promise entry of `@surrealdb/effect` under the name `surrealdb`. It holds no
// code of its own: the classes, service keys and error classes must exist once, in
// `@surrealdb/effect`, so each file here only re-exports the entry.
await mkdir("./dist", { recursive: true });
await writeFile("./dist/index.mjs", `export * from "@surrealdb/effect/promise";\n`);
await writeFile("./dist/index.d.ts", `export * from "@surrealdb/effect/promise";\n`);
