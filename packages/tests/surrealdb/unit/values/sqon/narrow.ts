/**
 * Checked narrowing for the ported 2.x tests of `@surrealdb/sqon`.
 *
 * A decoder returns `unknown`. The 2.x tests read what it returned through a type assertion,
 * which tells the compiler what the value is without checking it, so a test that decoded the
 * wrong class could still pass on a field the two classes share. Each helper here checks the
 * value at run time and fails the test when it is not what the test expects, and only then gives
 * the compiler the narrower type.
 */
import { expect } from "bun:test";

/** The value as an instance of the class, or the test fails */
export function instance<T>(value: unknown, of: abstract new (...args: never[]) => T): T {
    if (value instanceof of) return value;
    expect(value).toBeInstanceOf(of);
    throw new TypeError(`expected an instance of ${of.name}`);
}

/** True when the value is an object that is not an array */
function isFields(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value as an object of fields, or the test fails */
export function fields(value: unknown): Readonly<Record<string, unknown>> {
    if (isFields(value)) return value;
    throw new TypeError(`expected an object, got ${typeof value}`);
}

/** The field of an object, or the test fails when the value is not an object */
export function field(value: unknown, key: string): unknown {
    return fields(value)[key];
}

/** The value as an array, or the test fails */
export function items(value: unknown): ReadonlyArray<unknown> {
    if (Array.isArray(value)) return value;
    throw new TypeError(`expected an array, got ${typeof value}`);
}

/** The value as an array of objects of fields, or the test fails */
export function rowsOf(value: unknown): ReadonlyArray<Readonly<Record<string, unknown>>> {
    return items(value).map(fields);
}

/** The element at the index, or the test fails when there is none */
export function at<T>(list: ReadonlyArray<T>, index: number): T {
    if (!Number.isInteger(index) || !(index in list))
        throw new RangeError(`no element at ${index}`);
    return list[index];
}

/** The bytes of a value decoded as bytes: a `Uint8Array` or an `ArrayBuffer`, or the test fails */
export function bytesOf(value: unknown): Uint8Array {
    if (value instanceof Uint8Array) return value;
    return new Uint8Array(instance(value, ArrayBuffer));
}

/** A number, or the test fails */
export function numberOf(value: unknown): number {
    if (typeof value === "number") return value;
    throw new TypeError(`expected a number, got ${typeof value}`);
}

/** The value, or the test fails when it is `undefined` */
export function defined<T>(value: T | undefined): T {
    if (value === undefined) throw new TypeError("expected a value, got undefined");
    return value;
}
