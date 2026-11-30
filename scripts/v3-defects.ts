/**
 * `bun run v3:defects`: the register of 2.2.2's defects, `v3/DEFECTS.md`, says only what is true
 * of its proofs.
 *
 * Each row of a table in the register has seven cells: the id, the defect, where it lives in
 * 2.2.2, the upstream issue, the decision that fixes it, the proof and the state. The check
 * fails on a row with another number of cells, an id that is not `D` and a number or that
 * repeats, a state other than `fixed`, `in progress` or `planned`, a row that names no decision,
 * a row marked `fixed` whose proof names no file, and a proof file that does not exist, whatever
 * the state of its row. A proof file is a path in backticks that holds a `/` and ends in `.ts`,
 * `.md` or `.yaml`, read from the repository's root. A test's name in double quotes belongs to
 * the proof file named last before it, and the check fails when that file does not hold the
 * name (F44): a proof names a test that exists, by its exact title.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const states = ["fixed", "in progress", "planned"] as const;
export type State = (typeof states)[number];

export interface Row {
    readonly line: number;
    readonly id: string;
    readonly decisions: string;
    readonly proof: string;
    readonly state: string;
}

export interface Problem {
    readonly line: number;
    readonly message: string;
}

const isState = (text: string): text is State => states.some((state) => state === text);

/** The cells of a table row, without the outer pipes. A pipe inside backticks is kept. */
const cellsOf = (line: string): ReadonlyArray<string> => {
    const cells: Array<string> = [];
    let current = "";
    let quoted = false;
    for (const char of line.trim().slice(1, -1)) {
        if (char === "`") quoted = !quoted;
        if (char === "|" && !quoted) {
            cells.push(current.trim());
            current = "";
        } else current += char;
    }
    cells.push(current.trim());
    return cells;
};

/** Every row of every table in the register, but the header rows and their rules. */
export const rowsIn = (text: string): { rows: Array<Row>; problems: Array<Problem> } => {
    const rows: Array<Row> = [];
    const problems: Array<Problem> = [];
    text.split("\n").forEach((raw, index) => {
        const line = index + 1;
        if (!raw.trimStart().startsWith("|")) return;
        const cells = cellsOf(raw);
        if (cells[0] === "Id" || cells.every((cell) => /^-+$/.test(cell))) return;
        if (cells.length !== 7) {
            problems.push({ line, message: `a row has ${cells.length} cells, not 7` });
            return;
        }
        const [id = "", , , , decisions = "", proof = "", state = ""] = cells;
        rows.push({ line, id, decisions, proof, state });
    });
    return { rows, problems };
};

/** The files a proof names: each path in backticks with a `/` and a known extension. */
export const proofFiles = (proof: string): ReadonlyArray<string> =>
    [...proof.matchAll(/`([^`\s]+\/[^`\s]+\.(?:ts|md|yaml))`/g)].flatMap((match) =>
        match[1] === undefined ? [] : [match[1]],
    );

/** Each test name a proof quotes, with the proof file named last before it. */
export const proofNames = (
    proof: string,
): ReadonlyArray<{ readonly file: string; readonly name: string }> => {
    const named: Array<{ readonly file: string; readonly name: string }> = [];
    let file: string | undefined;
    // A span in backticks is code or a path, never a name: a quote inside it is not one.
    for (const match of proof.matchAll(/`([^`]*)`|"([^"]+)"/g)) {
        const code = match[1];
        if (code !== undefined) {
            if (/^[^\s]+\/[^\s]+\.(?:ts|md|yaml)$/.test(code)) file = code;
        } else if (match[2] !== undefined && file !== undefined)
            named.push({ file, name: match[2] });
    }
    return named;
};

/**
 * What is wrong with the rows, given a test of whether a path exists and, to check the names a
 * proof quotes, a reader of a file's text.
 */
export const check = (
    rows: ReadonlyArray<Row>,
    exists: (path: string) => boolean,
    read?: (path: string) => string,
): Array<Problem> => {
    const problems: Array<Problem> = [];
    const seen = new Set<string>();
    for (const row of rows) {
        const at = (message: string) => problems.push({ line: row.line, message });
        if (!/^D[1-9][0-9]*$/.test(row.id)) at(`${row.id || "a row"} is not an id of the form D1`);
        else if (seen.has(row.id)) at(`${row.id} is used twice`);
        seen.add(row.id);
        if (!isState(row.state))
            at(`${row.id}: the state "${row.state}" is not one of ${states.join(", ")}`);
        if (!/\d/.test(row.decisions)) at(`${row.id}: no decision fixes it`);
        const files = proofFiles(row.proof);
        if (row.state === "fixed" && files.length === 0)
            at(`${row.id} is marked fixed and its proof names no file`);
        for (const file of files) {
            if (!exists(file)) at(`${row.id}: the proof ${file} does not exist`);
        }
        if (read === undefined) continue;
        for (const { file, name } of proofNames(row.proof)) {
            if (exists(file) && !read(file).includes(name))
                at(`${row.id}: the proof ${file} has no test "${name}"`);
        }
    }
    return problems;
};

if (import.meta.main) {
    const root = resolve(import.meta.dir, "..");
    const text = readFileSync(resolve(root, "v3/DEFECTS.md"), "utf8");
    const { rows, problems: shape } = rowsIn(text);
    const problems = [
        ...shape,
        ...check(
            rows,
            (path) => existsSync(resolve(root, path)),
            (path) => readFileSync(resolve(root, path), "utf8"),
        ),
    ];
    for (const problem of problems)
        console.error(`v3/DEFECTS.md:${problem.line}  ${problem.message}`);
    const count = (state: State) => rows.filter((row) => row.state === state).length;
    console.log(
        `v3:defects  ${rows.length} defects of 2.2.2: ${count("fixed")} fixed, ${count("in progress")} in progress, ${count("planned")} planned`,
    );
    if (problems.length > 0) {
        console.error(`v3:defects  ${problems.length} problem(s)`);
        process.exit(1);
    }
}
