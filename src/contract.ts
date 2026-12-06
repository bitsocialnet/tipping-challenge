// The tipping/v1 contract: everything a publishing client and a community node have to agree on.
// Nothing in this file touches the network or pkc-js. It is not exported from the package: a client
// follows the README, whose snippets restate these rules, so change the two together.

import { concatHex, isAddress, keccak256, stringToHex, type Hex } from "viem";

// The name of this contract, version included. The challenge writes it into every verified tip, so a
// client that finds a tip knows which rules it was verified under, whatever the community runs today.
export const TIPPING_V1_CONTRACT = "tipping/v1";

export const TIPPING_V1_TOKENS_OPTION = "tipping/v1/tokens";
export const TIPPING_V1_MIN_CONFIRMATIONS_OPTION = "tipping/v1/minConfirmations";

// A transaction has one confirmation as soon as it is in a block, so this is what a chain ID gets when the
// community names no number for it.
export const DEFAULT_MIN_CONFIRMATIONS = 1;

export const WALLET_DOMAIN_SEPARATOR = "bitsocial-author-wallet";
export const WALLET_SIGNATURE_TYPE = "eip191";

export const MAX_TOKENS = 64;

// A token entry names at most two fees, and a claim at most two fee transactions. A native fee is a
// transaction of its own, so each fee can add one to what a tipper sends.
export const MAX_FEES = 2;

// The parent binding: a fixed 65-byte ERC-8021 schema-2 suffix that every claimed transaction, tip or
// fee, must end with. Its CBOR map holds one metadata entry, m["bso-tip"], with the 32 raw bytes of
// keccak256(parentCid). See "The parent binding" in the README for the layout and a test vector.
export const PARENT_BINDING_KEY = "bso-tip";
export const PARENT_BINDING_SUFFIX_BYTES = 65;

// a1 61 6d: CBOR map with 1 entry, the key "m". a1 67: CBOR map with 1 entry, a 7-byte text key.
const PARENT_BINDING_HEAD: Hex = "0xa1616da167";
// 58 20: CBOR byte string of 32 bytes, written before the hash.
const PARENT_BINDING_HASH_HEADER: Hex = "0x5820";
// 00 2e: the CBOR data is 46 bytes long. 02: ERC-8021 schema ID. Then the 16-byte ERC-8021 marker.
const PARENT_BINDING_TAIL: Hex = `0x002e02${"8021".repeat(8)}`;

// The suffix a transaction must end with to back a tip on the comment `parentCid`. The string is hashed
// exactly as it appears in the reply's `parentCid`: it is never parsed or re-encoded.
export const getParentBindingSuffix = (parentCid: string): Hex =>
  concatHex([
    PARENT_BINDING_HEAD,
    stringToHex(PARENT_BINDING_KEY),
    PARENT_BINDING_HASH_HEADER,
    keccak256(stringToHex(parentCid)),
    PARENT_BINDING_TAIL
  ]);

// True when `input`, a transaction's calldata as 0x hex, ends with the suffix for `parentCid`. Nothing
// may follow the suffix. No CBOR is decoded: the suffix has one fixed shape, so the bytes are compared.
export const hasParentBinding = (input: string, parentCid: string): boolean =>
  input.toLowerCase().endsWith(getParentBindingSuffix(parentCid).slice(2));

export type TipTokenType = "native" | "erc20" | "erc721";

export interface TipFeePercent {
  percent: string;
}

export interface TipFeeFlat {
  amount: string;
  token?: string;
}

export type TipFee = TipFeePercent | TipFeeFlat;

export interface TipToken {
  // The numeric chain ID, e.g. 1 for Ethereum mainnet. Chains are never named by ticker in this contract:
  // a ticker is a label anyone can reuse, a chain ID is what a wallet and an RPC actually agree on.
  chainId: number;
  type: TipTokenType;
  address?: string;
  minAmount?: string;
  // From a fee's recipient, as a lowercase address, to what that recipient is owed. One or two members.
  // parseTipTokens brings the keys to lowercase, whatever form the owner wrote them in.
  fees?: Record<string, TipFee>;
}

export interface TipClaim {
  chainId: number;
  txHash: string;
  // From a fee's recipient, as a lowercase address, to the lowercase hash of the transaction that
  // carries that fee. The hash is txHash itself when the fee is in the tip's transaction.
  feeTxHashes?: Record<string, string>;
}

// One fee of a verified tip, as written into the tip record under its recipient.
export interface VerifiedTipFee {
  // The ERC-20 the fee was paid in. Absent for a fee in the native coin.
  token?: string;
  // What was paid, which can be more than what was owed.
  amount: string;
  txHash: string;
}

// What the challenge writes into the tip reply's comment update.
export interface VerifiedTip {
  // The contract the tip was verified under. A later version writes another string here.
  contract: typeof TIPPING_V1_CONTRACT;
  chainId: number;
  txHash: string;
  type: TipTokenType;
  token?: string;
  from: string;
  to: string;
  amount?: string;
  tokenId?: string;
  // Keyed by the fee's recipient, as a lowercase address. One member per fee of the token entry.
  fees?: Record<string, VerifiedTipFee>;
}

const TOKEN_TYPES: readonly TipTokenType[] = ["native", "erc20", "erc721"];
const TOKEN_KEYS = ["chainId", "type", "address", "minAmount", "fees"];
const CLAIM_KEYS = ["chainId", "txHash", "feeTxHashes"];

const ADDRESS_REGEXP = /^0x[0-9a-fA-F]{40}$/;
const TX_HASH_REGEXP = /^0x[0-9a-fA-F]{64}$/;
const UNSIGNED_INTEGER_REGEXP = /^(0|[1-9]\d*)$/;
// At most four decimal places, so a percentage is an exact integer once scaled by 10^4.
const PERCENT_REGEXP = /^\d+(\.\d{1,4})?$/;
const PERCENT_SCALE = 10_000n;

// A chain ID is a JSON number, a positive integer. "1" (a string) is not one.
export const isChainId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const CHAIN_ID_HINT = "a positive integer such as 1 for Ethereum mainnet, written as a number, not a string";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A literal address only. An ENS name here would need an RPC to resolve and would change meaning when
// the name is repointed.
export const isLiteralAddress = (value: unknown): value is string =>
  typeof value === "string" && ADDRESS_REGEXP.test(value);

// An address an owner typed into the settings. Mixed case must carry a valid EIP-55 checksum, so one wrong
// character in a token or fee address is caught at edit time instead of sending fees nowhere. All
// lowercase is accepted as pasted from a block explorer. The keys of a claim's feeTxHashes follow the
// same rule.
export const isConfigAddress = (value: unknown): value is string => isLiteralAddress(value) && isAddress(value);

const CONFIG_ADDRESS_HINT = "a 0x address, all lowercase or with a valid checksum";

export const isTxHash = (value: unknown): value is string =>
  typeof value === "string" && TX_HASH_REGEXP.test(value);

const parsePositiveInteger = (value: unknown, where: string): bigint => {
  if (typeof value !== "string" || !UNSIGNED_INTEGER_REGEXP.test(value)) {
    throw new Error(
      `${where} must be a string holding an unsigned integer in the token's smallest unit, got ${JSON.stringify(value)}`
    );
  }
  const parsed = BigInt(value);
  if (parsed === 0n) {
    throw new Error(`${where} must be greater than 0`);
  }
  return parsed;
};

// Returns the percentage scaled by 10^4, so "2.5" is 25000n.
const parsePercent = (value: unknown, where: string): bigint => {
  if (typeof value !== "string" || !PERCENT_REGEXP.test(value)) {
    throw new Error(
      `${where} must be a string holding a percentage with at most 4 decimal places (e.g. "2.5"), got ${JSON.stringify(value)}`
    );
  }
  const [whole = "0", fraction = ""] = value.split(".");
  const scaled = BigInt(whole) * PERCENT_SCALE + BigInt(fraction.padEnd(4, "0"));
  if (scaled === 0n) {
    throw new Error(`${where} must be greater than 0. Leave the fee out to charge nothing`);
  }
  if (scaled > 100n * PERCENT_SCALE) {
    throw new Error(`${where} must not exceed 100`);
  }
  return scaled;
};

const parseFee = (fee: unknown, type: TipTokenType, where: string): TipFee => {
  if (!isPlainObject(fee)) {
    throw new Error(`${where} must be an object: {"percent": "2.5"} or {"amount": "1000"}`);
  }
  for (const key of Object.keys(fee)) {
    if (key !== "percent" && key !== "amount" && key !== "token") {
      throw new Error(`${where} has an unknown key "${key}"`);
    }
  }

  const hasPercent = fee["percent"] !== undefined;
  const hasAmount = fee["amount"] !== undefined;
  if (hasPercent === hasAmount) {
    throw new Error(`${where} must have exactly one of "percent" or "amount"`);
  }

  if (hasPercent) {
    if (type === "erc721") {
      throw new Error(`${where}.percent is not possible for an erc721 token: an NFT cannot be split. Use a flat "amount"`);
    }
    if (fee["token"] !== undefined) {
      throw new Error(`${where}.token is only for a flat erc721 fee: a percentage is paid in the tipped token`);
    }
    parsePercent(fee["percent"], `${where}.percent`);
    return { percent: fee["percent"] as string };
  }

  parsePositiveInteger(fee["amount"], `${where}.amount`);

  if (type === "erc721") {
    // Without token the fee is paid in the chain's native coin.
    if (fee["token"] === undefined) return { amount: fee["amount"] as string };
    if (!isConfigAddress(fee["token"])) {
      throw new Error(
        `${where}.token must be the address of the ERC-20 the fee is paid in (${CONFIG_ADDRESS_HINT}). Leave it out for a fee in the native coin`
      );
    }
    return { amount: fee["amount"] as string, token: fee["token"] };
  }

  if (fee["token"] !== undefined) {
    throw new Error(`${where}.token is only for an erc721 token: a ${type} fee is paid in the tipped token`);
  }
  return { amount: fee["amount"] as string };
};

// Parses the `fees` member of a token entry: an object from a fee's recipient to what it is owed. Returns
// it keyed by the recipients in lowercase, in the order they were written.
const parseFees = (fees: unknown, type: TipTokenType, where: string): Record<string, TipFee> => {
  if (!isPlainObject(fees)) {
    throw new Error(`${where} must be an object from a fee recipient's address to its fee, e.g. {"0x…": {"percent": "2.5"}}`);
  }
  const recipients = Object.keys(fees);
  if (recipients.length === 0) {
    throw new Error(`${where} has no member. Leave fees out to charge nothing`);
  }
  if (recipients.length > MAX_FEES) {
    throw new Error(`${where} has ${recipients.length} fees, the maximum is ${MAX_FEES}`);
  }

  const parsed: Record<string, TipFee> = {};
  for (const recipient of recipients) {
    if (!isConfigAddress(recipient)) {
      throw new Error(`${where} has the key "${recipient}", which is not a fee recipient's address: ${CONFIG_ADDRESS_HINT}`);
    }
    const key = recipient.toLowerCase();
    if (parsed[key] !== undefined) {
      throw new Error(`${where} names the recipient ${key} twice, in two letter cases: list each recipient once`);
    }
    parsed[key] = parseFee(fees[recipient], type, `${where}["${recipient}"]`);
  }
  return parsed;
};

export const tokenKey = (token: Pick<TipToken, "chainId" | "type" | "address">): string =>
  `${token.chainId}\n${token.type === "native" ? "native" : (token.address ?? "").toLowerCase()}`;

// Parses and fully validates the tipping/v1/tokens option. Throws an Error written for a community owner.
// The challenge uses this both when settings are saved and on every request, so a list accepted at edit
// time can never be read differently later.
export const parseTipTokens = (raw: string | undefined): TipToken[] => {
  const option = TIPPING_V1_TOKENS_OPTION;
  if (raw === undefined) {
    throw new Error(`${option} is required`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${option} is not valid JSON: ${(e as Error).message}`);
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`${option} must be a JSON array of token entries`);
  }
  if (parsed.length === 0) {
    throw new Error(`${option} must list at least one token`);
  }
  if (parsed.length > MAX_TOKENS) {
    throw new Error(`${option} has ${parsed.length} entries, the maximum is ${MAX_TOKENS}`);
  }

  const seen = new Map<string, number>();

  return parsed.map((entry, index): TipToken => {
    const where = `${option}[${index}]`;
    if (!isPlainObject(entry)) {
      throw new Error(`${where} must be an object`);
    }
    if (entry["chainTicker"] !== undefined) {
      throw new Error(
        `${where} uses chainTicker. tipping/v1 identifies a chain by its numeric chainId only (${CHAIN_ID_HINT})`
      );
    }
    for (const key of Object.keys(entry)) {
      if (!TOKEN_KEYS.includes(key)) {
        throw new Error(`${where} has an unknown key "${key}". Known keys: ${TOKEN_KEYS.join(", ")}`);
      }
    }

    const { chainId, type, address, minAmount, fees } = entry;

    if (!isChainId(chainId)) {
      throw new Error(`${where}.chainId must be ${CHAIN_ID_HINT}, got ${JSON.stringify(chainId)}`);
    }
    if (typeof type !== "string" || !(TOKEN_TYPES as readonly string[]).includes(type)) {
      throw new Error(`${where}.type must be one of ${TOKEN_TYPES.join(", ")}, got ${JSON.stringify(type)}`);
    }
    const tokenType = type as TipTokenType;

    const token: TipToken = { chainId, type: tokenType };

    if (tokenType === "native") {
      if (address !== undefined) {
        throw new Error(`${where}.address must be left out for the native coin`);
      }
    } else {
      if (!isConfigAddress(address)) {
        throw new Error(
          `${where}.address must be the token contract's address (${CONFIG_ADDRESS_HINT}), got ${JSON.stringify(address)}`
        );
      }
      token.address = address;
    }

    if (minAmount !== undefined) {
      if (tokenType === "erc721") {
        throw new Error(`${where}.minAmount is not possible for an erc721 token: a tip is always one NFT`);
      }
      parsePositiveInteger(minAmount, `${where}.minAmount`);
      token.minAmount = minAmount as string;
    }

    if (fees !== undefined) {
      token.fees = parseFees(fees, tokenType, `${where}.fees`);

    }

    const key = tokenKey(token);
    const firstIndex = seen.get(key);
    if (firstIndex !== undefined) {
      throw new Error(`${where} is the same token as entry ${firstIndex}: list each token once`);
    }
    seen.set(key, index);

    return token;
  });
};

const CHAIN_ID_KEY_REGEXP = /^[1-9]\d*$/;

// Parses and fully validates the tipping/v1/minConfirmations option: a JSON object mapping a chain ID
// (as a string key, since JSON keys are strings) to the number of confirmations a claimed transaction
// needs on that chain. Returns only the chain IDs the option names. Throws an Error written for a
// community owner. An absent or empty option names none.
export const parseMinConfirmations = (raw: string | undefined, tokens: readonly TipToken[]): Map<number, number> => {
  const option = TIPPING_V1_MIN_CONFIRMATIONS_OPTION;
  const byChainId = new Map<number, number>();
  if (raw === undefined || raw === "") return byChainId;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${option} is not valid JSON: ${(e as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${option} must be a JSON object mapping a chain ID to a number of confirmations, e.g. {"1":2}`);
  }
  if (Object.keys(parsed).length === 0) {
    throw new Error(`${option} names no chain ID. Leave the option out to require ${DEFAULT_MIN_CONFIRMATIONS} confirmation`);
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (!CHAIN_ID_KEY_REGEXP.test(key) || !Number.isSafeInteger(Number(key))) {
      throw new Error(`${option} has the key "${key}", which is not a chain ID. Keys are chain IDs such as "1"`);
    }
    const chainId = Number(key);
    if (!tokens.some((token) => token.chainId === chainId)) {
      throw new Error(`${option} names chain ID ${chainId}, which no token uses`);
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new Error(
        `${option}["${key}"] must be a positive integer, written as a number, not a string, got ${JSON.stringify(value)}`
      );
    }
    byChainId.set(chainId, value);
  }
  return byChainId;
};

// floor(amount × percent / 100), in integers. `percent` is a string such as "2.5".
const getPercentageOf = (amount: bigint, percent: string): bigint =>
  (amount * parsePercent(percent, "percent")) / (100n * PERCENT_SCALE);

export interface RequiredFee {
  // The fee's recipient, as a lowercase address.
  recipient: string;
  // What the tip owes this recipient. A percentage rounds down, so this can be 0, and a tip for which a
  // fee comes to 0 is rejected.
  amount: bigint;
  // The ERC-20 the fee is paid in. undefined means the chain's native coin.
  feeToken: string | undefined;
}

// The fees a tip of `amount` owes under `token`'s entry, one per recipient, in the order the entry lists
// them. Each is computed from the tip alone: no fee is a share of another. A tip owes every one of them.
export const getRequiredFees = (token: TipToken, amount: bigint): RequiredFee[] =>
  Object.entries(token.fees ?? {}).map(([recipient, fee]) => {
    if ("percent" in fee) {
      return { recipient, amount: getPercentageOf(amount, fee.percent), feeToken: token.address };
    }
    return {
      recipient,
      amount: BigInt(fee.amount),
      // A flat fee on an NFT is paid in the named ERC-20, or in the native coin when none is named.
      feeToken: token.type === "erc721" ? fee.token : token.address
    };
  });

// Parses the challenge answer a client sends as its tip claim: the JSON text of
// `{ chainId, txHash, feeTxHashes? }`. Challenge answers are strings, so the object travels serialised.
export const parseTipClaimAnswer = (answer: string): TipClaim => {
  let value: unknown;
  try {
    value = JSON.parse(answer);
  } catch {
    throw new Error("the tip claim must be JSON text: { chainId, txHash, feeTxHashes? }");
  }
  return parseTipClaim(value);
};

// Validates a tip claim object. Throws an Error written for the author.
// Unknown keys are refused: the challenge writes its verified result under the same name in the comment
// update, and a claim must not be able to carry fields that look like that result.
export const parseTipClaim = (value: unknown): TipClaim => {
  if (!isPlainObject(value)) {
    throw new Error("tip must be an object: { chainId, txHash, feeTxHashes? }");
  }
  if (value["chainTicker"] !== undefined) {
    throw new Error(`tip uses chainTicker. A tip claim names its chain by numeric chainId only (${CHAIN_ID_HINT})`);
  }
  for (const key of Object.keys(value)) {
    if (!CLAIM_KEYS.includes(key)) {
      throw new Error(`tip has an unknown key "${key}". A tip claim only carries ${CLAIM_KEYS.join(", ")}`);
    }
  }
  const { chainId, txHash, feeTxHashes } = value;
  if (!isChainId(chainId)) {
    throw new Error(`tip.chainId must be ${CHAIN_ID_HINT}`);
  }
  if (!isTxHash(txHash)) {
    throw new Error("tip.txHash must be a transaction hash: 0x followed by 64 hex characters");
  }

  // Hashes and recipients are brought to lowercase here, so the same transaction or address written in
  // two letter cases is one everywhere after this.
  const claim: TipClaim = { chainId, txHash: txHash.toLowerCase() };
  if (feeTxHashes === undefined) return claim;

  if (!isPlainObject(feeTxHashes)) {
    throw new Error(
      "tip.feeTxHashes must be an object from a fee recipient's address to the hash of the transaction that carries its fee"
    );
  }
  const recipients = Object.keys(feeTxHashes);
  if (recipients.length > MAX_FEES) {
    throw new Error(`tip.feeTxHashes has ${recipients.length} members, the maximum is ${MAX_FEES}`);
  }
  claim.feeTxHashes = {};
  for (const recipient of recipients) {
    if (!isConfigAddress(recipient)) {
      throw new Error(`tip.feeTxHashes has the key "${recipient}", which is not an address: ${CONFIG_ADDRESS_HINT}`);
    }
    const key = recipient.toLowerCase();
    if (claim.feeTxHashes[key] !== undefined) {
      throw new Error(`tip.feeTxHashes names the recipient ${key} twice, in two letter cases`);
    }
    const hash = feeTxHashes[recipient];
    if (!isTxHash(hash)) {
      throw new Error(`tip.feeTxHashes["${recipient}"] must be a transaction hash: 0x followed by 64 hex characters`);
    }
    claim.feeTxHashes[key] = hash.toLowerCase();
  }
  return claim;
};

// The exact string an author's wallet signs (EIP-191) to prove it belongs to that author: the BSIP-22
// proof message. Built by hand: the field order and the absence of whitespace are part of the format.
// The wallet's own address is in the message, in lowercase, so a signature cannot be made up first and
// its address recovered from it afterwards. Lowercased here so a checksummed address gives the same bytes.
export const getWalletMessageToSign = (authorPublicKey: string, walletAddress: string, timestamp: number): string =>
  `{"domainSeparator":"${WALLET_DOMAIN_SEPARATOR}","authorPublicKey":"${authorPublicKey}","walletAddress":"${walletAddress.toLowerCase()}","timestamp":${timestamp}}`;

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

const base58Encode = (bytes: Uint8Array): string => {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);

  let encoded = "";
  while (value > 0n) {
    encoded = BASE58_ALPHABET[Number(value % 58n)] + encoded;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    encoded = "1" + encoded;
  }
  return encoded;
};

// identity multihash (0x00, length 0x24) of the libp2p protobuf for an ed25519 public key
// (0x08 0x01 = key type ed25519, 0x12 0x20 = 32 bytes of key data).
const ED25519_PEER_ID_PREFIX = [0x00, 0x24, 0x08, 0x01, 0x12, 0x20];

// The key address ("12D3KooW...") of an author's signing key: the libp2p PeerId of the ed25519 public
// key found in `signature.publicKey`. This is the identity a wallet proof is bound to. It is never
// `author.address`, which is `author.name || keyAddress` and follows a name when the name is repointed.
export const getKeyAddressFromPublicKey = (publicKeyBase64: string): string => {
  if (typeof publicKeyBase64 !== "string") {
    throw new Error("public key must be a base64 string");
  }
  const publicKey = Uint8Array.from(Buffer.from(publicKeyBase64, "base64"));
  if (publicKey.length !== 32) {
    throw new Error(`public key must be 32 bytes of ed25519 key, got ${publicKey.length} bytes`);
  }
  return base58Encode(Uint8Array.from([...ED25519_PEER_ID_PREFIX, ...publicKey]));
};
