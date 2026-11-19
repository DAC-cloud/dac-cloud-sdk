import {Attribution} from "ox/erc8021";
import {concat, type Hex} from "viem";

/**
 * DAC Cloud's Base Builder Code.
 *
 * Builder Codes attribute onchain activity on Base to the app that produced it
 * (https://docs.base.org/specifications/builder-codes/overview). The code travels as an
 * ERC-8021 data suffix at the very end of a transaction's calldata. Contracts ignore the
 * extra bytes, so it changes nothing about what a call does; it costs a few hundred gas.
 *
 * The SDK client and the transaction builder append it to every transaction by default.
 * See the `builderCodes` option to add your own code or to send none.
 */
export const DAC_CLOUD_BUILDER_CODE = "bc_5gl5e8w2";

/**
 * Builder codes to attribute transactions to: a list (in the order they are encoded),
 * or `false` for no attribution suffix at all.
 */
export type BuilderCodesOption = readonly string[] | false;

// Codes are joined with commas into one ASCII string whose byte length is stored in a
// single byte, so a code must be printable ASCII without a comma.
const BUILDER_CODE_PATTERN = /^[\x21-\x2b\x2d-\x7e]+$/;

/**
 * ERC-8021 data suffix (schema 0, canonical registry) for a set of builder codes:
 * `codes (ASCII, comma-separated) ∥ length (1 byte) ∥ schema id 0x00 ∥ 16-byte marker`.
 * Defaults to DAC Cloud's code. Returns undefined when there is nothing to append.
 */
export function builderCodeDataSuffix(codes: BuilderCodesOption = [DAC_CLOUD_BUILDER_CODE]): Hex | undefined {
  if (codes === false || codes.length === 0) {
    return undefined;
  }
  for (const code of codes) {
    if (!BUILDER_CODE_PATTERN.test(code)) {
      throw new Error(`Invalid builder code '${code}': expected printable ASCII without commas or spaces.`);
    }
  }
  if (codes.join(",").length > 255) {
    throw new Error("Builder codes are too long: the comma-separated list must fit in 255 bytes.");
  }
  return Attribution.toDataSuffix({codes});
}

/** Calldata with the attribution suffix at its end (unchanged when there is no suffix). */
export function appendDataSuffix(data: Hex, suffix: Hex | undefined): Hex {
  return suffix ? concat([data, suffix]) : data;
}

/**
 * Builder codes carried by a transaction's calldata (`tx.input`) or a user operation's
 * `callData`. Empty when the data does not end in an ERC-8021 suffix.
 */
export function readBuilderCodes(data: Hex): string[] {
  return [...(Attribution.fromData(data)?.codes ?? [])];
}
