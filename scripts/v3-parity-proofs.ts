/** Check the recorded parity controls. The input is data. It cannot select
 * files to read, mutate source, run commands or change the required rows. */
import type { Problem, Row } from "./v3-parity.ts";

const hash = /^[a-f0-9]{64}$/;
const positive = /^[1-9]\d*$/;
const engineSuite = "packages/tests/surrealdb/unit/engines/suite.ts";
const rawCodec = "node_modules/@surrealdb/cbor/dist/index.mjs";
const section = "v3/PARITY-PROOFS.tsv";
type FileRef = { readonly path: string; readonly digest: string };
type Obligation = { readonly row: Row; readonly paths: Set<string> };

const required = (rows: ReadonlyArray<Row>, proofPattern: RegExp) => {
    const result = new Map<string, Obligation>();
    for (const row of rows) {
        if (row.status !== "done") continue;
        const id = JSON.stringify([row.kind, row.name, row.variant]);
        for (const token of row.form.matchAll(/`([^`\s]+)`/g)) {
            const path = token[1] ?? "";
            if (!proofPattern.test(path)) continue;
            const key = id + (path.includes("typecheck/") ? " type" : " runtime");
            const group = result.get(key) ?? { row, paths: new Set<string>() };
            group.paths.add(path);
            result.set(key, group);
        }
    }
    return result;
};

// The ordinary proof checker already demands a unique match for a bare file name.
const cited = (paths: Set<string>, full: string) =>
    paths.has(full) ||
    paths.has(full.replace(/^packages\/tests\/surrealdb\//, "")) ||
    paths.has(full.slice(full.lastIndexOf("/") + 1));

const relative = (path: string) =>
    path === rawCodec ||
    (path.startsWith("packages/") &&
        path
            .split("/")
            .every((part) => /^[A-Za-z0-9_@.-]+$/.test(part) && part !== ".." && part !== "."));

/** A control has to fail in the proof the ledger cites. Three embedded
 * engine tests share an assertion declared in their common suite. */
const assertionIn = (proof: FileRef, at: FileRef) =>
    proof === at ||
    (at.path === engineSuite &&
        /^packages\/tests\/surrealdb\/unit\/engines\/(node|wasm)\.test\.ts$/.test(proof.path));

/** The default parity gate checks the coverage and the shape of each receipt.
 * Replaying a mutation remains a separate check, described in v3/PARITY-PROOFS.md. */
export function proofEvidence(
    rows: ReadonlyArray<Row>,
    text: string,
    proofPattern: RegExp,
    fingerprints: ReadonlyMap<string, string>,
): Problem[] {
    const pending = required(rows, proofPattern);
    const files = new Map<string, FileRef>();
    const used = new Set<string>();
    const problems: Problem[] = [];
    const [header, ...lines] = text.trimEnd().split(/\r?\n/);
    if (!/^parity-proofs\t1\t[0-9a-f]{40}$/.test(header ?? ""))
        return [{ line: 1, message: `${section}:1  expected format version and measured commit` }];
    for (const [i, line] of lines.entries()) {
        const fields = line.split("\t");
        const bad = (message: string) =>
            problems.push({ line: 1, message: `${section}:${i + 2}  ${message}` });
        if (fields[0] === "file") {
            const [, key = "", path = "", digest = ""] = fields;
            if (
                fields.length !== 4 ||
                !positive.test(key) ||
                files.has(key) ||
                !relative(path) ||
                !hash.test(digest)
            )
                bad("invalid or duplicate file record");
            else {
                if (fingerprints.get(path) !== digest)
                    bad(`changed or missing evidence file ${path}`);
                files.set(key, { path, digest });
            }
            continue;
        }
        const [
            ,
            id,
            side,
            stage,
            before = "",
            mutation = "",
            restored,
            file = "",
            site = "",
            witness = "",
        ] = fields;
        const key = `${id} ${side}`;
        const item = pending.get(key);
        if (fields[0] !== "proof" || fields.length !== 10 || !item) {
            bad(`unexpected or duplicate proof for ${key}`);
            continue;
        }
        const [where = "", row = "", column = ""] = site.split(":");
        const source = files.get(before);
        const proof = files.get(file);
        const at = files.get(where);
        if (
            !source ||
            !proof ||
            !at ||
            before !== restored ||
            !hash.test(mutation) ||
            source.digest === mutation ||
            !["original", "stronger", "citation"].includes(stage ?? "") ||
            !cited(item.paths, proof.path) ||
            !assertionIn(proof, at) ||
            site.split(":").length !== 3 ||
            !positive.test(row) ||
            !positive.test(column) ||
            witness.trim() === "" ||
            /^TS\d+$/.test(witness) !== (side === "type")
        ) {
            bad(`invalid file, mutation, restoration, citation or assertion for ${key}`);
            continue;
        }
        for (const name of [before, file, where]) used.add(name);
        pending.delete(key);
    }
    for (const [key, { row }] of pending)
        problems.push({ line: row.line, message: `missing parity proof for ${key}` });
    for (const key of files.keys()) {
        if (!used.has(key)) problems.push({ line: 1, message: `${section}  unused file ${key}` });
    }
    return problems;
}
