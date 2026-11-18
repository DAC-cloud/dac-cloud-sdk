import {encodeAbiParameters, keccak256, stringToHex, type Address, type Hex} from "viem";

export function referralUidToSalt(referralUid: string): Hex {
  return keccak256(stringToHex(referralUid));
}

export function randomSalt(): Hex {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
}

export function resolveSalt(args: {salt?: Hex; referralUid?: string}): Hex {
  if (args.referralUid) return referralUidToSalt(args.referralUid);
  if (args.salt) return args.salt;
  return randomSalt();
}

/**
 * The CREATE2 salt `DACFactory` actually deploys a DAC cell with: the caller's salt
 * bound to the caller, `keccak256(abi.encode(deployer, salt))`. `deployer` is the
 * `msg.sender` of `deployDAC` / `deployExistingTokenDAC` (the ERC-6551 account when one
 * acts, the deal contract for a child DAC spawned by a DACDeal). Pass the result to
 * `DACDeployment.predictDACAddress` to predict an address; `DACDeployed.salt` still
 * carries the raw salt.
 */
export function deploymentSalt(deployer: Address, salt: Hex): Hex {
  return keccak256(encodeAbiParameters([{type: "address"}, {type: "bytes32"}], [deployer, salt]));
}
