/**
 * Decision 26: `new Decimal("abc")` gave 0. Text that is not a number is now refused.
 *
 * A type cannot see the text a caller or the server passes at run time, so these are property
 * tests against JavaScript's own reading of a number, and examples of the 2.x defect.
 */
import { describe, expect, test } from "bun:test";
import { Decimal, InvalidDecimalError } from "@surrealdb/sqon";
import fc from "fast-check";

/** The decimal, or the error it was refused with */
const attempt = (input: string | number): Decimal | InvalidDecimalError => {
    try {
        return typeof input === "string" ? new Decimal(input) : new Decimal(input);
    } catch (error) {
        if (error instanceof InvalidDecimalError) return error;
        throw error;
    }
};

/** Text in the grammar of a decimal, with any sign, point and exponent */
const decimalText = fc
    .tuple(
        fc.constantFrom("", "+", "-"),
        fc.stringMatching(/^\d{0,12}$/),
        fc.option(fc.stringMatching(/^\d{0,12}$/), { nil: undefined }),
        fc.option(fc.integer({ min: -40, max: 40 }), { nil: undefined }),
    )
    .filter(([, whole, fraction]) => whole !== "" || (fraction ?? "") !== "")
    .map(
        ([sign, whole, fraction, exponent]) =>
            `${sign}${whole}${fraction === undefined ? "" : `.${fraction}`}${exponent === undefined ? "" : `e${exponent}`}`,
    );

describe("decision 26: a decimal is made only from a number", () => {
    test("the defect of 2.x: text that is not a number is refused, not read as 0", () => {
        for (const text of ["abc", "", " ", "NaN", "Infinity", "-", ".", "e5", "1e", "1.2.3"]) {
            expect(attempt(text)).toBeInstanceOf(InvalidDecimalError);
        }
        for (const text of [" 1", "1 ", "\n1", "1_000", "0x10", "--1", "1,5", "١"]) {
            expect(attempt(text)).toBeInstanceOf(InvalidDecimalError);
        }
    });

    test("a number that is not finite is refused", () => {
        for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            expect(attempt(value)).toBeInstanceOf(InvalidDecimalError);
        }
    });

    test("text that JavaScript cannot read as a number is never a decimal", () => {
        fc.assert(
            fc.property(fc.string({ unit: "binary-ascii", maxLength: 16 }), (text) => {
                fc.pre(Number.isNaN(Number(text)));
                expect(attempt(text)).toBeInstanceOf(InvalidDecimalError);
            }),
            { numRuns: 20_000 },
        );
    });

    test("text in the grammar keeps its value, whatever its notation", () => {
        fc.assert(
            fc.property(decimalText, (text) => {
                const decimal = attempt(text);
                expect(decimal).toBeInstanceOf(Decimal);
                const read = Number(decimal.toString());
                const expected = Number(text);
                expect(Math.abs(read - expected)).toBeLessThanOrEqual(
                    Math.abs(expected) * Number.EPSILON * 4,
                );
            }),
            { numRuns: 20_000 },
        );
    });

    test("a finite number is held exactly as its shortest text", () => {
        fc.assert(
            fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), (value) => {
                expect(Number(new Decimal(value).toString())).toBe(value === 0 ? 0 : value);
            }),
            { numRuns: 20_000 },
        );
    });

    test("a leading zero does not move the point of an exponent", () => {
        expect(new Decimal("0.5e1").toString()).toBe("5");
        expect(new Decimal("-.5e1").toString()).toBe("-5");
        expect(new Decimal("0.05e1").toString()).toBe("0.5");
        expect(Decimal.fromScientificNotation("00012.5e-1").toString()).toBe("1.25");
    });

    test("2.x readings that were right stay as they were", () => {
        expect(new Decimal("123.456").toParts()).toEqual({ int: 123n, frac: 456n, scale: 3 });
        expect(new Decimal("5").toParts()).toEqual({ int: 5n, frac: 0n, scale: 1 });
        expect(new Decimal("-0.25").toString()).toBe("-0.25");
        expect(new Decimal("+2").toString()).toBe("2");
        expect(new Decimal(".5").toString()).toBe("0.5");
        expect(new Decimal(1e21).toString()).toBe("1000000000000000000000");
        expect(new Decimal(5e-7).toString()).toBe("0.0000005");
    });
});
