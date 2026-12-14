/** Exact bytes across page, Bun and Node test runners. */
export const hexOf = (bytes: Uint8Array): string =>
    Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
export const fromHex = (digits: string): Uint8Array => {
    if (digits.length % 2 !== 0 || /[^0-9a-f]/i.test(digits))
        throw new Error("Invalid hex fixture");
    return Uint8Array.from(digits.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
};
export const sameBytes = (left: Uint8Array, right: Uint8Array): boolean =>
    left.length === right.length && left.every((byte, index) => byte === right[index]);
export const joinBytes = (chunks: readonly Uint8Array[]): Uint8Array => {
    const all = new Uint8Array(chunks.reduce((n, b) => n + b.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        all.set(chunk, offset);
        offset += chunk.length;
    }
    return all;
};
