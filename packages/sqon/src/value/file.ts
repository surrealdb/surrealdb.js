import { JsonCodec } from "../codec/json/codec.ts";
import { Colour, INSPECT, type InspectOptions, paint } from "../internal/inspect.ts";
import { FILE_REF_SYMBOL, hasSymbol, markSymbol } from "../utils/symbols.ts";
import { Value } from "./value.ts";

/**
 * A SurrealQL file reference value.
 */
export class FileRef extends Value {
    static override [Symbol.hasInstance](instance: unknown): boolean {
        return hasSymbol(instance, FILE_REF_SYMBOL);
    }

    private readonly _bucket: string;
    private readonly _key: string;

    constructor(bucket: string, key: string) {
        super();
        this._bucket = bucket;
        this._key = key.startsWith("/") ? key : `/${key}`;
        markSymbol(this, FILE_REF_SYMBOL);
    }

    get bucket(): string {
        return this._bucket;
    }

    get key(): string {
        return this._key;
    }

    equals(other: unknown): boolean {
        if (!(other instanceof FileRef)) return false;
        return this._bucket === other._bucket && this._key === other._key;
    }

    toJSON(): unknown {
        if (Value._useExperimentalToJson) {
            return JsonCodec.DEFAULT.encode(this);
        }
        return this.toString();
    }

    toString(): string {
        return `${fmtInner(this._bucket, true)}:${fmtInner(this._key, false)}`;
    }

    /** The form `util.inspect` gives this value, as 2.2.2 did: its text in `f"…"`. */
    [INSPECT](_depth: number, options: InspectOptions): string {
        return paint(`f"${this.toString()}"`, Colour.green, options);
    }
}

export function fmtInner(str: string, escapeSlash: boolean): string {
    let result = "";

    for (let i = 0; i < str.length; i++) {
        const char = str[i];
        const code = str.charCodeAt(i);

        if (
            (code >= 48 && code <= 57) || // numeric (0-9)
            (code >= 65 && code <= 90) || // upper alpha (A-Z)
            (code >= 97 && code <= 122) || // lower alpha (a-z)
            code === 95 || // underscore (_)
            code === 45 || // dash (-)
            code === 46 || // dot (.)
            (!escapeSlash && code === 47) // slash (/) - only if not escaping slashes
        ) {
            result += char;
        } else {
            result += `\\${char}`;
        }
    }

    return result;
}
