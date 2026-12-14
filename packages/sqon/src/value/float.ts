import { InvalidNumberError } from "../errors.ts";
import { hasSymbol, markSymbol } from "../utils/symbols.ts";
import { Value } from "./value.ts";

const FLOAT = Symbol.for("surrealdb.Float");

/**
 * A SurrealDB float even when its value is integral. Unlike F16 and F32 this does not
 * narrow the input or request a sized number. JSON.stringify retains only the number.
 */
export class Float extends Value {
    static override readonly [Symbol.hasInstance] = function (
        this: typeof Float,
        value: unknown,
    ): boolean {
        if (typeof value !== "object" || value === null || !hasSymbol(value, FLOAT)) return false;
        // An inherited brand does not make every Float a member of every subclass.
        if (this !== Float) {
            return #value in value && Function.prototype[Symbol.hasInstance].call(this, value);
        }
        if (#value in value) return true;
        // Another bundle has its own private field. A spread or Object.assign copies the
        // enumerable symbols but neither the value getter nor the class's methods.
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype === null || prototype === Object.prototype) return false;
        try {
            return (
                "value" in value &&
                typeof value.value === "number" &&
                "equals" in value &&
                typeof value.equals === "function" &&
                "toJSON" in value &&
                typeof value.toJSON === "function"
            );
        } catch {
            // A borrowed Float prototype has a getter but no private field.
            return false;
        }
    };

    readonly #value: number;

    constructor(value: number) {
        super();
        if (typeof value !== "number") throw new InvalidNumberError("A float needs a number");
        this.#value = value;
        markSymbol(this, FLOAT);
    }

    get value(): number {
        return this.#value;
    }

    equals(other: unknown): boolean {
        return other instanceof Float && Object.is(this.value, other.value);
    }

    override valueOf(): number {
        return this.value;
    }

    toJSON(): number {
        return this.value;
    }

    toString(): string {
        return Object.is(this.value, -0) ? "-0" : String(this.value);
    }
}

/** Text and plain JSON would otherwise discard the copied symbols or call a missing method. */
export function checkFloat(value: object): void {
    if (hasSymbol(value, FLOAT) && !(value instanceof Float)) {
        throw new InvalidNumberError("A copied Float marker has no float value");
    }
}

/** Fixed columns must use the same number as CBOR, even when a subclass overrides valueOf. */
export function floatValue(input: unknown): number {
    const value = input instanceof Float ? input.value : input;
    if (typeof value !== "number") throw new InvalidNumberError("A float needs a number");
    return value;
}

/** JS sets turn -0 into +0, so preserve its sign along with the other integral floats. */
export function readFloat(value: number, visit?: (value: unknown) => unknown): unknown {
    if (!Number.isInteger(value)) return value;
    const decoded = new Float(value);
    return visit ? visit(decoded) : decoded;
}
