/**
 * What every test left unasserted of geometry equality: a point is compared on both of its
 * coordinates, and a line is not equal to a longer line it begins.
 */
import { describe, expect, test } from "bun:test";
import { GeometryLine, GeometryPoint } from "@surrealdb/sqon";

describe("geometry equality", () => {
    test("a point with the same x and another y is another point", () => {
        expect(new GeometryPoint([1, 2]).equals(new GeometryPoint([1, 3]))).toBe(false);
        expect(new GeometryPoint([1, 2]).equals(new GeometryPoint([1, 2]))).toBe(true);
    });

    test("a line is not equal to a longer line it begins", () => {
        const a = new GeometryPoint([0, 0]);
        const b = new GeometryPoint([1, 1]);
        const c = new GeometryPoint([2, 2]);
        expect(new GeometryLine([a, b]).equals(new GeometryLine([a, b, c]))).toBe(false);
        expect(new GeometryLine([a, b]).equals(new GeometryLine([a, b]))).toBe(true);
    });
});
