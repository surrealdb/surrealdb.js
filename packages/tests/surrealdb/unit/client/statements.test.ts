/**
 * Property tests of the one reading of SurrealQL text the SDK makes (`statements.ts`, decision 11
 * as ruled): the leading keyword of each top-level statement, past comments, strings and blocks.
 * It is pure, so a property test covers it; what `transaction([...])` does with it is in
 * `transaction-batch.test.ts`. The cases of 2.2.2's `unit/utilities/scan-statements.test.ts` are
 * ported below, each as it was: the scan keeps 2.2.2's rules.
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { controlIn, leadingKeywords } from "../../../../sdk/src/statements.ts";

const control = fc.constantFrom("BEGIN", "COMMIT", "CANCEL");
/** A keyword in any case, with or without its long form. */
const written = fc.tuple(control, fc.boolean(), fc.boolean()).map(([keyword, lower, long]) => {
    const word = lower ? keyword.toLowerCase() : keyword;
    return { keyword, text: long ? `${word} TRANSACTION` : word };
});
/** What may come before a statement and is not one: whitespace and comments of every kind. */
const filler = fc
    .array(fc.constantFrom(" ", "\n", "\t", "-- note\n", "# note\n", "// note\n", "/* note */"), {
        maxLength: 5,
    })
    .map((parts) => parts.join(""));
/** A text that holds no `;`, quote, bracket or comment, so it hides nothing. */
const plain = fc.stringMatching(/^[A-Za-z0-9_ =,.]{0,20}$/);

describe("leadingKeywords", () => {
    test("a control keyword after any whitespace and comments is its statement's keyword", () => {
        fc.assert(
            fc.property(filler, written, (before, { keyword, text }) => {
                expect(leadingKeywords(`${before}${text}`)).toStrictEqual([keyword]);
                expect(controlIn(["RETURN 1", `${before}${text}`])).toStrictEqual({
                    reason: "transaction-control",
                    index: 1,
                    statement: keyword,
                });
            }),
        );
    });

    test("a control keyword in a string, a quoted name, a comment or a block is not a statement", () => {
        fc.assert(
            fc.property(
                written,
                plain,
                fc.constantFrom(
                    (k: string) => `'${k}'`,
                    (k: string) => `"${k}; x"`,
                    (k: string) => `\`${k}\``,
                    (k: string) => `⟨${k}⟩`,
                    (k: string) => `-- ${k}\n`,
                    (k: string) => `/* ${k}; */`,
                    (k: string) => `{ ${k}; }`,
                    (k: string) => `(${k})`,
                ),
                ({ text }, rest, hide) => {
                    expect(controlIn([`CREATE a ${hide(text)} ${rest}`])).toBeUndefined();
                },
            ),
        );
    });

    test("statements are split only at a top-level ;", () => {
        fc.assert(
            fc.property(
                fc.array(fc.constantFrom("CREATE", "SELECT", "RETURN", "UPDATE"), {
                    minLength: 1,
                    maxLength: 6,
                }),
                (words) => {
                    expect(
                        leadingKeywords(words.map((word) => `${word} { a; b }`).join(";\n")),
                    ).toStrictEqual(words);
                },
            ),
        );
    });

    test("an empty statement is not reported, and one that starts with no word is reported as empty", () => {
        expect(leadingKeywords(";;  ; (1 + 2); 'text'; RETURN 1")).toStrictEqual([
            "",
            "",
            "RETURN",
        ]);
    });
});

// Ported from `packages/tests/surrealdb/unit/utilities/scan-statements.test.ts`, every case.
describe("leadingKeywords, the cases of 2.2.2's scanStatements", () => {
    test("reports nothing for an empty source", () => {
        expect(leadingKeywords("")).toStrictEqual([]);
        expect(leadingKeywords("  \n\t ")).toStrictEqual([]);
        expect(leadingKeywords(";;  ;")).toStrictEqual([]);
    });

    test("reports the first keyword of each statement, upper-cased", () => {
        expect(leadingKeywords("select * from person; Create person; RETURN 1")).toStrictEqual([
            "SELECT",
            "CREATE",
            "RETURN",
        ]);
    });

    test("does not require a trailing semicolon, and ignores empty statements", () => {
        expect(leadingKeywords("RETURN 1;;\n;\nRETURN 2;")).toStrictEqual(["RETURN", "RETURN"]);
    });

    test("reports a statement which does not start with a word as an empty string", () => {
        expect(leadingKeywords("(1 + 2); { a: 1 }; [1, 2]; $x; 'text'; 5; -5")).toStrictEqual([
            "",
            "",
            "",
            "",
            "",
            "",
            "",
        ]);
    });

    test("only reads the keyword at the start of a statement", () => {
        expect(leadingKeywords("CREATE person SET begin = 1 RETURN AFTER")).toStrictEqual([
            "CREATE",
        ]);
    });

    test("does not mistake a longer word for a keyword", () => {
        expect(leadingKeywords("BEGINNING; CANCELLED; COMMITTED")).toStrictEqual([
            "BEGINNING",
            "CANCELLED",
            "COMMITTED",
        ]);
    });

    test("reads transaction statements", () => {
        expect(
            leadingKeywords("begin transaction; CREATE a; COMMIT TRANSACTION; CANCEL;"),
        ).toStrictEqual(["BEGIN", "CREATE", "COMMIT", "CANCEL"]);
    });

    describe("strings and quoted identifiers", () => {
        test("ignores semicolons and keywords inside strings", () => {
            expect(
                leadingKeywords(`RETURN 'a; BEGIN; COMMIT;'; RETURN "x; CANCEL;"`),
            ).toStrictEqual(["RETURN", "RETURN"]);
        });

        test("honors escaped quotes", () => {
            expect(leadingKeywords(`RETURN 'it\\'s; BEGIN; fine'; SELECT 1`)).toStrictEqual([
                "RETURN",
                "SELECT",
            ]);
            expect(leadingKeywords(`RETURN "say \\"; BEGIN;\\""; SELECT 1`)).toStrictEqual([
                "RETURN",
                "SELECT",
            ]);
        });

        test("ignores semicolons inside backtick and angle bracket identifiers", () => {
            expect(leadingKeywords("SELECT `a;b` FROM x; SELECT ⟨c;d⟩ FROM y")).toStrictEqual([
                "SELECT",
                "SELECT",
            ]);
        });

        test("treats the rest of an unterminated string as part of it", () => {
            expect(leadingKeywords("RETURN 'oops; BEGIN;")).toStrictEqual(["RETURN"]);
        });

        test("reads prefixed strings", () => {
            expect(
                leadingKeywords(`RETURN r'person:1; BEGIN'; RETURN d'2024-01-01T00:00:00Z'`),
            ).toStrictEqual(["RETURN", "RETURN"]);
        });
    });

    describe("comments", () => {
        test("ignores line comments of every flavor", () => {
            expect(
                leadingKeywords("-- BEGIN;\nRETURN 1;\n# BEGIN;\nRETURN 2;\n// BEGIN;"),
            ).toStrictEqual(["RETURN", "RETURN"]);
        });

        test("ignores block comments", () => {
            expect(
                leadingKeywords("/* BEGIN; COMMIT; */ RETURN 1; /* ; */ RETURN 2"),
            ).toStrictEqual(["RETURN", "RETURN"]);
        });

        test("an unterminated block comment runs to the end", () => {
            expect(leadingKeywords("RETURN 1; /* BEGIN;")).toStrictEqual(["RETURN"]);
        });

        test("a line comment ends at the line break, so a semicolon on the next line counts", () => {
            expect(leadingKeywords("RETURN 1 -- note\n;\nBEGIN")).toStrictEqual([
                "RETURN",
                "BEGIN",
            ]);
            expect(leadingKeywords("RETURN 1 -- note;BEGIN")).toStrictEqual(["RETURN"]);
        });

        test("a comment can come first in a statement", () => {
            expect(leadingKeywords("-- first\n  /* second */ BEGIN")).toStrictEqual(["BEGIN"]);
        });
    });

    describe("blocks", () => {
        test("ignores semicolons inside braces", () => {
            expect(leadingKeywords("LET $a = { LET $b = 1; RETURN $b }; RETURN $a")).toStrictEqual([
                "LET",
                "RETURN",
            ]);
        });

        test("ignores statements inside nested blocks", () => {
            expect(
                leadingKeywords(
                    "IF $x { IF $y { BEGIN; COMMIT; } }; DEFINE FUNCTION fn::a() { 1; 2 }",
                ),
            ).toStrictEqual(["IF", "DEFINE"]);
        });

        test("ignores semicolons inside parentheses and brackets", () => {
            expect(leadingKeywords("RETURN (1; 2); RETURN [3; 4]; RETURN 5")).toStrictEqual([
                "RETURN",
                "RETURN",
                "RETURN",
            ]);
        });

        test("does not let stray closing brackets go negative", () => {
            expect(leadingKeywords("RETURN 1 }); BEGIN")).toStrictEqual(["RETURN", "BEGIN"]);
        });
    });
});

describe("leadingKeywords, regex literals as SurrealQL lexes them", () => {
    test("a bracket inside a regex is not nesting, so the statements after it are seen", () => {
        expect(leadingKeywords("LET $r = /[(]/; COMMIT")).toStrictEqual(["LET", "COMMIT"]);
        expect(leadingKeywords("UPSERT a SET n = 1; LET $r = /[(]/; RETURN 14")).toStrictEqual([
            "UPSERT",
            "LET",
            "RETURN",
        ]);
        expect(leadingKeywords("RETURN /{/; CANCEL")).toStrictEqual(["RETURN", "CANCEL"]);
        expect(leadingKeywords("SELECT * FROM a WHERE name = /\\[/; BEGIN")).toStrictEqual([
            "SELECT",
            "BEGIN",
        ]);
    });

    test("a ; and a keyword inside a regex are not a statement", () => {
        expect(leadingKeywords("RETURN 'x' = /a;COMMIT/")).toStrictEqual(["RETURN"]);
        expect(leadingKeywords("RETURN /a\\/;COMMIT/")).toStrictEqual(["RETURN"]);
        // After THROW a / starts a regex too: 3.3.4 and 2.3.7 answer two statements for this
        expect(leadingKeywords("THROW /a;RETURN 2/; RETURN 3")).toStrictEqual(["THROW", "RETURN"]);
    });

    // SurrealDB 3.3.4 answers two statements for each of these, so after the operator a / starts
    // a regex that holds the ;
    for (const operator of [
        "ALLINSIDE",
        "AND",
        "ANYINSIDE",
        "CONTAINS",
        "CONTAINSALL",
        "CONTAINSANY",
        "CONTAINSNONE",
        "CONTAINSNOT",
        "IN",
        "INSIDE",
        "INTERSECTS",
        "IS",
        "NONEINSIDE",
        "NOTINSIDE",
        "OR",
        "OUTSIDE",
    ]) {
        test(`after ${operator} a / starts a regex`, () => {
            expect(leadingKeywords(`RETURN 'a' ${operator} /a;RETURN 2/; RETURN 3`)).toStrictEqual([
                "RETURN",
                "RETURN",
            ]);
        });
    }

    // Where a value goes, each of the operator words is a name: SurrealDB 3.3.4 answers three
    // statements for each of these, so the / after the word divides
    for (const name of [
        "ALLINSIDE",
        "AND",
        "ANYINSIDE",
        "ASSERT",
        "CONTAINS",
        "CONTAINSALL",
        "CONTAINSANY",
        "CONTAINSNONE",
        "CONTAINSNOT",
        "ELSE",
        "IN",
        "INSIDE",
        "INTERSECTS",
        "IS",
        "LIMIT",
        "NONEINSIDE",
        "NOT",
        "NOTINSIDE",
        "OR",
        "OUTSIDE",
        "START",
        "THEN",
        "WHEN",
        "WHERE",
    ]) {
        test(`${name} where a value goes is a name, and a / after it divides`, () => {
            expect(leadingKeywords(`RETURN ${name} / 2; RETURN 5; RETURN 1 / 1`)).toStrictEqual([
                "RETURN",
                "RETURN",
                "RETURN",
            ]);
        });
    }

    test("an operator of two words is still an operator: a / after NOT IN starts a regex", () => {
        expect(leadingKeywords("RETURN 'a' NOT IN /a;RETURN 2/; RETURN 3")).toStrictEqual([
            "RETURN",
            "RETURN",
        ]);
    });

    test("a / after a value divides, and does not start a regex", () => {
        expect(leadingKeywords("RETURN 4 / 2; COMMIT; RETURN 1 / 2")).toStrictEqual([
            "RETURN",
            "COMMIT",
            "RETURN",
        ]);
        expect(leadingKeywords("RETURN value / 2; COMMIT; RETURN /x/")).toStrictEqual([
            "RETURN",
            "COMMIT",
            "RETURN",
        ]);
        expect(leadingKeywords("RETURN (1) / 2; COMMIT; RETURN $a / 2")).toStrictEqual([
            "RETURN",
            "COMMIT",
            "RETURN",
        ]);
    });

    test("a regex ends at the first unescaped /, a character class included, as on the server", () => {
        expect(leadingKeywords("RETURN /[/]; COMMIT")).toStrictEqual(["RETURN", "COMMIT"]);
    });

    test("a // after a value is still a comment", () => {
        expect(leadingKeywords("RETURN 1 // COMMIT\n; CANCEL")).toStrictEqual(["RETURN", "CANCEL"]);
    });
});
