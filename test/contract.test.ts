import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  getKeyAddressFromPublicKey,
  getParentBindingSuffix,
  getRequiredFees,
  getWalletMessageToSign,
  hasParentBinding,
  PARENT_BINDING_SUFFIX_BYTES,
  parseMinConfirmations,
  parseTipClaim,
  parseTipTokens,
  type TipToken
} from "../src/contract.js";
import { verifyWalletProof } from "../src/wallet-proof.js";
import { makeAuthor, signWallet, WALLET_TIMESTAMP } from "./helpers.js";

// Placeholder contracts, not real tokens.
const USDC = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0001");
const NFT = "0x2222222222222222222222222222222222222222";
// A fee's recipient, written with its checksum, and the lowercase form it is keyed by once parsed.
const OWNER = getAddress("0xcccccccccccccccccccccccccccccccccccc0001");
const OWNER_KEY = OWNER.toLowerCase();
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const fees = (fee: unknown, recipient: string = OWNER): Record<string, unknown> => ({ [recipient]: fee });

const tokens = (list: unknown): string => JSON.stringify(list);

describe("getKeyAddressFromPublicKey", () => {
  // Expected values produced by pkc-js getPKCAddressFromPublicKey for the same keys.
  it.each([
    ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", "12D3KooW9pNAk8aiBuGVQtWRdbkLmo5qVL3e2h5UxbN2Nz9ttwiw"],
    ["AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=", "12D3KooW9tJMax94Lrqw7Y5Qw36viGQAS2gTEPQ5Wg1vTk7xPfQs"],
    ["//////////////////////////////////////////8=", "12D3KooWT3gYEvLJyx1FyyHqrmvdy1tMjpgxmu9aSeKMEuafQtyC"]
  ])("derives the same key address as pkc-js for %s", (publicKey, expected) => {
    expect(getKeyAddressFromPublicKey(publicKey)).toBe(expected);
  });

  it("rejects a key that is not 32 bytes", () => {
    expect(() => getKeyAddressFromPublicKey("AAAA")).toThrow(/32 bytes/);
  });
});

describe("getWalletMessageToSign", () => {
  it("is the exact BSIP-22 string, with the wallet address in lowercase", () => {
    expect(getWalletMessageToSign("12D3KooWabc", "0x5050A4F4b3f9338C3472dcC01A87C76A144b3c9c", 1700000000)).toBe(
      '{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"12D3KooWabc","walletAddress":"0x5050a4f4b3f9338c3472dcc01a87c76a144b3c9c","timestamp":1700000000}'
    );
  });
});

describe("parseTipTokens", () => {
  it("accepts the documented example", () => {
    const parsed = parseTipTokens(
      tokens([
        { chainId: 1, type: "native", minAmount: "1000000000000000", fees: fees({ percent: "2.5" }) },
        {
          chainId: 1,
          type: "erc20",
          address: USDC,
          minAmount: "1000000",
          fees: { [OWNER]: { percent: "2.5" }, [ZERO_ADDRESS]: { percent: "2.5" } }
        },
        { chainId: 1, type: "erc20", address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0002", fees: fees({ amount: "500000000000000000" }) },
        { chainId: 1, type: "erc721", address: NFT, fees: fees({ amount: "1000000", token: USDC }) },
        { chainId: 1, type: "erc721", address: "0x3333333333333333333333333333333333333333", fees: fees({ amount: "100000000000000" }) },
        { chainId: 8453, type: "native" }
      ])
    );
    expect(parsed).toHaveLength(6);
    // The recipients are keyed in lowercase, in the order they were written.
    expect(parsed[1]?.fees).toEqual({ [OWNER_KEY]: { percent: "2.5" }, [ZERO_ADDRESS]: { percent: "2.5" } });
    expect(Object.keys(parsed[1]?.fees ?? {})).toEqual([OWNER_KEY, ZERO_ADDRESS]);
    expect(parsed[3]).toEqual({ chainId: 1, type: "erc721", address: NFT, fees: { [OWNER_KEY]: { amount: "1000000", token: USDC } } });
    // A flat fee on an NFT with no token is paid in the native coin.
    expect(parsed[4]?.fees).toEqual({ [OWNER_KEY]: { amount: "100000000000000" } });
  });

  it("accepts a fee recipient in lowercase or with its checksum", () => {
    for (const recipient of [OWNER, OWNER_KEY]) {
      expect(parseTipTokens(tokens([{ chainId: 1, type: "native", fees: fees({ amount: "1" }, recipient) }]))[0]?.fees).toEqual({
        [OWNER_KEY]: { amount: "1" }
      });
    }
  });

  it.each<[string, string | undefined, RegExp]>([
    ["missing option", undefined, /is required/],
    ["invalid JSON", "[", /not valid JSON/],
    ["not an array", "{}", /must be a JSON array/],
    ["empty list", "[]", /at least one token/],
    ["entry not an object", tokens(["eth"]), /\[0\] must be an object/],
    ["unknown key", tokens([{ chainId: 1, type: "native", feee: {} }]), /unknown key "feee"/],
    ["missing chainId", tokens([{ type: "native" }]), /chainId must be a positive integer/],
    ["chainTicker in place of chainId", tokens([{ chainTicker: "eth", type: "native" }]), /uses chainTicker.*numeric chainId only/],
    ["chainTicker next to chainId", tokens([{ chainId: 1, chainTicker: "eth", type: "native" }]), /uses chainTicker/],
    ["chainId as a string", tokens([{ chainId: "1", type: "native" }]), /chainId must be a positive integer.*got "1"/],
    ["chainId zero", tokens([{ chainId: 0, type: "native" }]), /chainId must be a positive integer/],
    ["chainId negative", tokens([{ chainId: -1, type: "native" }]), /chainId must be a positive integer/],
    ["chainId fractional", tokens([{ chainId: 1.5, type: "native" }]), /chainId must be a positive integer/],
    // 2^53: one above the largest integer every JSON parser reads the same way.
    ["chainId above 2^53 - 1", '[{"chainId":9007199254740992,"type":"native"}]', /chainId must be a positive integer/],
    ["unknown type", tokens([{ chainId: 1, type: "erc1155", address: NFT }]), /type must be one of/],
    ["native with address", tokens([{ chainId: 1, type: "native", address: USDC }]), /left out for the native coin/],
    ["erc20 without address", tokens([{ chainId: 1, type: "erc20" }]), /0x address/],
    ["erc20 with a name as address", tokens([{ chainId: 1, type: "erc20", address: "usdc.eth" }]), /0x address/],
    [
      "erc20 with a mistyped mixed-case address",
      tokens([{ chainId: 1, type: "erc20", address: USDC.slice(0, -1) + (USDC.endsWith("1") ? "2" : "1") }]),
      /valid checksum/
    ],
    [
      "flat erc721 fee with a mistyped mixed-case token",
      tokens([{ chainId: 1, type: "erc721", address: NFT, fees: fees({ amount: "1", token: "0xAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }) }]),
      /valid checksum/
    ],
    ["minAmount as number", tokens([{ chainId: 1, type: "native", minAmount: 5 }]), /minAmount must be a string/],
    ["minAmount zero", tokens([{ chainId: 1, type: "native", minAmount: "0" }]), /greater than 0/],
    ["minAmount decimal", tokens([{ chainId: 1, type: "native", minAmount: "1.5" }]), /unsigned integer/],
    ["minAmount on erc721", tokens([{ chainId: 1, type: "erc721", address: NFT, minAmount: "1" }]), /not possible for an erc721/],
    ["the fee member of the earlier format", tokens([{ chainId: 1, type: "native", fee: { percent: "2" } }]), /unknown key "fee"/],
    ["fees not an object", tokens([{ chainId: 1, type: "native", fees: "2" }]), /fees must be an object/],
    ["fees as an array", tokens([{ chainId: 1, type: "native", fees: [{ percent: "2" }] }]), /fees must be an object/],
    ["fees with no member", tokens([{ chainId: 1, type: "native", fees: {} }]), /has no member/],
    [
      "three fees",
      tokens([
        {
          chainId: 1,
          type: "native",
          fees: { [OWNER]: { amount: "1" }, [ZERO_ADDRESS]: { amount: "1" }, "0x000000000000000000000000000000000000dead": { amount: "1" } }
        }
      ]),
      /has 3 fees, the maximum is 2/
    ],
    ["a fee recipient that is a name", tokens([{ chainId: 1, type: "native", fees: fees({ amount: "1" }, "owner.eth") }]), /not a fee recipient's address/],
    [
      "a mixed-case fee recipient whose checksum is wrong",
      tokens([{ chainId: 1, type: "native", fees: fees({ amount: "1" }, "0xAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") }]),
      /valid checksum/
    ],
    [
      "one fee recipient twice, in two letter cases",
      `[{"chainId":1,"type":"native","fees":{"${OWNER}":{"amount":"1"},"${OWNER_KEY}":{"amount":"2"}}}]`,
      /names the recipient .* twice/
    ],
    ["a fee that is not an object", tokens([{ chainId: 1, type: "native", fees: fees("2") }]), /must be an object/],
    ["fee with both kinds", tokens([{ chainId: 1, type: "native", fees: fees({ percent: "1", amount: "1" }) }]), /exactly one of/],
    ["fee with neither kind", tokens([{ chainId: 1, type: "native", fees: fees({}) }]), /exactly one of/],
    ["fee with unknown key", tokens([{ chainId: 1, type: "native", fees: fees({ bps: "1" }) }]), /unknown key "bps"/],
    ["percent zero", tokens([{ chainId: 1, type: "native", fees: fees({ percent: "0" }) }]), /greater than 0/],
    ["percent above 100", tokens([{ chainId: 1, type: "native", fees: fees({ percent: "100.0001" }) }]), /must not exceed 100/],
    ["percent with too many decimals", tokens([{ chainId: 1, type: "native", fees: fees({ percent: "1.00001" }) }]), /at most 4 decimal places/],
    ["percent on erc721", tokens([{ chainId: 1, type: "erc721", address: NFT, fees: fees({ percent: "1" }) }]), /cannot be split/],
    ["percent with token", tokens([{ chainId: 1, type: "erc20", address: USDC, fees: fees({ percent: "1", token: USDC }) }]), /only for a flat erc721 fee/],
    ["flat native fee with token", tokens([{ chainId: 1, type: "native", fees: fees({ amount: "1", token: USDC }) }]), /only for an erc721 token/],
    ["flat erc20 fee with token", tokens([{ chainId: 1, type: "erc20", address: USDC, fees: fees({ amount: "1", token: USDC }) }]), /only for an erc721 token/],
    ["flat fee zero", tokens([{ chainId: 1, type: "native", fees: fees({ amount: "0" }) }]), /greater than 0/],
    [
      "duplicate token, different casing",
      tokens([
        { chainId: 1, type: "erc20", address: USDC },
        { chainId: 1, type: "erc20", address: USDC.toLowerCase() }
      ]),
      /same token as entry 0/
    ],
    [
      "two native entries on one chain",
      tokens([
        { chainId: 1, type: "native" },
        { chainId: 1, type: "native", minAmount: "1" }
      ]),
      /same token as entry 0/
    ]
  ])("rejects %s", (_name, raw, message) => {
    expect(() => parseTipTokens(raw)).toThrow(message);
  });

  it("accepts the largest chain ID, 2^53 - 1", () => {
    expect(parseTipTokens('[{"chainId":9007199254740991,"type":"native"}]')[0]?.chainId).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseTipClaim({ chainId: Number.MAX_SAFE_INTEGER, txHash: `0x${"ab".repeat(32)}` }).chainId).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("rejects more than the maximum number of entries", () => {
    const many = Array.from({ length: 65 }, (_, i) => ({
      chainId: 1,
      type: "erc20",
      address: `0x${(i + 1).toString(16).padStart(40, "0")}`
    }));
    expect(() => parseTipTokens(tokens(many))).toThrow(/maximum is 64/);
  });

  it("allows the same contract on two chain IDs", () => {
    expect(
      parseTipTokens(
        tokens([
          { chainId: 1, type: "erc20", address: USDC },
          { chainId: 8453, type: "erc20", address: USDC }
        ])
      )
    ).toHaveLength(2);
  });
});

describe("parseMinConfirmations", () => {
  const tokens = parseTipTokens(JSON.stringify([{ chainId: 1, type: "native" }, { chainId: 137, type: "native" }]));

  it("names no chain ID when the option is absent or empty", () => {
    expect(parseMinConfirmations(undefined, tokens).size).toBe(0);
    expect(parseMinConfirmations("", tokens).size).toBe(0);
  });

  it("reads a number of confirmations per chain ID", () => {
    expect([...parseMinConfirmations('{"1":2,"137":64}', tokens)]).toEqual([
      [1, 2],
      [137, 64]
    ]);
    expect([...parseMinConfirmations('{"137":1}', tokens)]).toEqual([[137, 1]]);
  });

  it("rejects anything that is not a JSON object of chain ID to number", () => {
    expect(() => parseMinConfirmations("not json", tokens)).toThrow(/not valid JSON/);
    expect(() => parseMinConfirmations("2", tokens)).toThrow(/must be a JSON object/);
    expect(() => parseMinConfirmations("[2]", tokens)).toThrow(/must be a JSON object/);
    expect(() => parseMinConfirmations("{}", tokens)).toThrow(/names no chain ID/);
  });

  it("rejects a key that is not a chain ID, or one no token uses", () => {
    expect(() => parseMinConfirmations('{"eth":2}', tokens)).toThrow(/not a chain ID/);
    expect(() => parseMinConfirmations('{"01":2}', tokens)).toThrow(/not a chain ID/);
    expect(() => parseMinConfirmations('{"8453":2}', tokens)).toThrow(/chain ID 8453, which no token uses/);
  });

  it("rejects a number of confirmations that is not a positive integer written as a number", () => {
    for (const value of ['"2"', "0", "-1", "1.5", "null", "true", "1e400"]) {
      expect(() => parseMinConfirmations(`{"1":${value}}`, tokens), value).toThrow(/must be a positive integer/);
    }
  });
});

describe("getRequiredFees", () => {
  const erc20 = (tokenFees?: TipToken["fees"]): TipToken => ({ chainId: 1, type: "erc20", address: USDC, ...(tokenFees ? { fees: tokenFees } : {}) });
  const one = (fee: NonNullable<TipToken["fees"]>[string]): TipToken => erc20({ [OWNER_KEY]: fee });

  it("owes nothing without fees", () => {
    expect(getRequiredFees(erc20(), 1000n)).toEqual([]);
  });

  it("computes a percentage in the tipped token", () => {
    expect(getRequiredFees(one({ percent: "2.5" }), 1_000_000n)).toEqual([{ recipient: OWNER_KEY, amount: 25_000n, feeToken: USDC }]);
  });

  it("rounds a percentage down", () => {
    expect(getRequiredFees(one({ percent: "2.5" }), 199n)).toEqual([{ recipient: OWNER_KEY, amount: 4n, feeToken: USDC }]);
  });

  // The fee is still returned: a tip owes every fee of its entry, and the challenge rejects a tip for
  // which one comes to 0.
  it("returns a fee of 0 when the percentage rounds down to zero", () => {
    expect(getRequiredFees(one({ percent: "1" }), 99n)).toEqual([{ recipient: OWNER_KEY, amount: 0n, feeToken: USDC }]);
    expect(getRequiredFees(one({ percent: "2.5" }), 39n)[0]?.amount).toBe(0n);
    expect(getRequiredFees(one({ percent: "2.5" }), 40n)[0]?.amount).toBe(1n);
  });

  it("handles the smallest percentage and 100", () => {
    expect(getRequiredFees(one({ percent: "0.0001" }), 1_000_000n)[0]?.amount).toBe(1n);
    expect(getRequiredFees(one({ percent: "100" }), 7n)[0]?.amount).toBe(7n);
  });

  it("computes each of two fees from the tip alone, in the order the entry lists them", () => {
    const token = erc20({ [OWNER_KEY]: { percent: "2.5" }, [ZERO_ADDRESS]: { percent: "1" } });
    expect(getRequiredFees(token, 1_000_000n)).toEqual([
      { recipient: OWNER_KEY, amount: 25_000n, feeToken: USDC },
      { recipient: ZERO_ADDRESS, amount: 10_000n, feeToken: USDC }
    ]);
  });

  it("pays a native fee in the native coin", () => {
    expect(getRequiredFees({ chainId: 1, type: "native", fees: { [OWNER_KEY]: { percent: "2" } } }, 1000n)).toEqual([
      { recipient: OWNER_KEY, amount: 20n, feeToken: undefined }
    ]);
  });

  it("charges a flat fee in the tipped token", () => {
    expect(getRequiredFees(one({ amount: "500" }), 1n)).toEqual([{ recipient: OWNER_KEY, amount: 500n, feeToken: USDC }]);
  });

  it("charges an erc721 flat fee in the named token, or in the native coin when none is named", () => {
    const nft = (fee: NonNullable<TipToken["fees"]>[string]): TipToken => ({ chainId: 1, type: "erc721", address: NFT, fees: { [OWNER_KEY]: fee } });
    expect(getRequiredFees(nft({ amount: "1000000", token: USDC }), 0n)).toEqual([{ recipient: OWNER_KEY, amount: 1_000_000n, feeToken: USDC }]);
    expect(getRequiredFees(nft({ amount: "500" }), 0n)).toEqual([{ recipient: OWNER_KEY, amount: 500n, feeToken: undefined }]);
  });
});

describe("parseTipClaim", () => {
  const hash = `0x${"ab".repeat(32)}`;
  const otherHash = `0x${"cd".repeat(32)}`;
  const upper = (value: string): string => `0x${value.slice(2).toUpperCase()}`;

  it("accepts a claim with no feeTxHashes", () => {
    expect(parseTipClaim({ chainId: 1, txHash: hash })).toEqual({ chainId: 1, txHash: hash });
  });

  it("brings the hashes and the fee recipients to lowercase", () => {
    expect(parseTipClaim({ chainId: 1, txHash: upper(hash), feeTxHashes: { [OWNER]: upper(otherHash) } })).toEqual({
      chainId: 1,
      txHash: hash,
      feeTxHashes: { [OWNER_KEY]: otherHash }
    });
  });

  it("accepts txHash as a fee's transaction, the same transaction for two recipients, and an empty object", () => {
    expect(parseTipClaim({ chainId: 1, txHash: hash, feeTxHashes: { [OWNER]: hash } }).feeTxHashes).toEqual({ [OWNER_KEY]: hash });
    expect(parseTipClaim({ chainId: 1, txHash: hash, feeTxHashes: { [OWNER]: otherHash, [ZERO_ADDRESS]: otherHash } }).feeTxHashes).toEqual({
      [OWNER_KEY]: otherHash,
      [ZERO_ADDRESS]: otherHash
    });
    expect(parseTipClaim({ chainId: 1, txHash: hash, feeTxHashes: {} }).feeTxHashes).toEqual({});
  });

  it.each<[string, unknown, RegExp]>([
    ["a string", "0xabc", /must be an object/],
    ["an array", [], /must be an object/],
    ["a missing chainId", { txHash: hash }, /tip.chainId must be a positive integer/],
    ["a chainTicker in place of a chainId", { chainTicker: "eth", txHash: hash }, /uses chainTicker/],
    ["a chainId as a string", { chainId: "1", txHash: hash }, /tip.chainId must be a positive integer/],
    ["a chainId of zero", { chainId: 0, txHash: hash }, /tip.chainId must be a positive integer/],
    ["a chainId above 2^53 - 1", { chainId: 2 ** 53, txHash: hash }, /tip.chainId must be a positive integer/],
    ["a short hash", { chainId: 1, txHash: "0xabc" }, /tip.txHash/],
    ["the feeTxHash member of the earlier format", { chainId: 1, txHash: hash, feeTxHash: hash }, /unknown key "feeTxHash"/],
    ["feeTxHashes as an array", { chainId: 1, txHash: hash, feeTxHashes: [hash] }, /feeTxHashes must be an object/],
    ["feeTxHashes as null", { chainId: 1, txHash: hash, feeTxHashes: null }, /feeTxHashes must be an object/],
    ["a fee hash that is null", { chainId: 1, txHash: hash, feeTxHashes: { [OWNER]: null } }, /must be a transaction hash/],
    ["a bad fee hash", { chainId: 1, txHash: hash, feeTxHashes: { [OWNER]: "nope" } }, /must be a transaction hash/],
    ["a fee recipient that is not an address", { chainId: 1, txHash: hash, feeTxHashes: { owner: hash } }, /not an address/],
    [
      "a mixed-case fee recipient whose checksum is wrong",
      { chainId: 1, txHash: hash, feeTxHashes: { "0xAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": hash } },
      /valid checksum/
    ],
    [
      "one fee recipient twice, in two letter cases",
      { chainId: 1, txHash: hash, feeTxHashes: { [OWNER]: hash, [OWNER_KEY]: hash } },
      /names the recipient .* twice/
    ],
    [
      "three fee transactions",
      { chainId: 1, txHash: hash, feeTxHashes: { [OWNER]: hash, [ZERO_ADDRESS]: hash, "0x000000000000000000000000000000000000dead": hash } },
      /has 3 members, the maximum is 2/
    ],
    ["fields that imitate the verified result", { chainId: 1, txHash: hash, amount: "1000000" }, /unknown key "amount"/]
  ])("rejects %s", (_name, value, message) => {
    expect(() => parseTipClaim(value)).toThrow(message);
  });
});

describe("verifyWalletProof", () => {
  const author = makeAuthor(1);
  const other = makeAuthor(2);
  const valid = { outcome: "valid", address: author.wallet.address };
  const invalid = (error: string | RegExp) => ({
    outcome: "invalid",
    error: typeof error === "string" ? error : expect.stringMatching(error)
  });

  it("accepts a proof over the author's key address and the wallet's own address", async () => {
    const result = await verifyWalletProof({ wallet: await signWallet(author), authorKeyAddress: author.keyAddress });
    expect(result).toEqual(valid);
  });

  it("accepts the entry with its address in lowercase", async () => {
    const wallet = await signWallet(author, { address: author.wallet.address.toLowerCase() });
    expect(await verifyWalletProof({ wallet, authorKeyAddress: author.keyAddress })).toEqual(valid);
  });

  it("rejects a missing wallet", async () => {
    expect(await verifyWalletProof({ wallet: undefined, authorKeyAddress: author.keyAddress })).toEqual(
      invalid("has no wallet for this chain")
    );
  });

  it("rejects a wallet entry copied from another author", async () => {
    const result = await verifyWalletProof({ wallet: await signWallet(other), authorKeyAddress: author.keyAddress });
    expect(result).toEqual(invalid(/does not prove/));
  });

  const lower = author.wallet.address.toLowerCase();
  it.each([
    ["the old pkc-author-wallet string", (key: string) => `{"domainSeparator":"pkc-author-wallet","authorAddress":"${key}","timestamp":${WALLET_TIMESTAMP}}`],
    ["the old plebbit-author-wallet string", (key: string) => `{"domainSeparator":"plebbit-author-wallet","authorAddress":"${key}","timestamp":${WALLET_TIMESTAMP}}`],
    ["the draft string that does not name the wallet address", (key: string) => `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${key}","timestamp":${WALLET_TIMESTAMP}}`],
    ["the wallet address in mixed case", (key: string) => `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${key}","walletAddress":"${author.wallet.address}","timestamp":${WALLET_TIMESTAMP}}`],
    ["the right separator with the old authorAddress field", (key: string) => `{"domainSeparator":"bitsocial-author-wallet","authorAddress":"${key}","walletAddress":"${lower}","timestamp":${WALLET_TIMESTAMP}}`],
    ["a name instead of the key", () => `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"author.bso","walletAddress":"${lower}","timestamp":${WALLET_TIMESTAMP}}`]
  ])("rejects a proof signed over %s", async (_name, message) => {
    const wallet = await signWallet(author, { message: message(author.keyAddress) });
    expect(await verifyWalletProof({ wallet, authorKeyAddress: author.keyAddress })).toEqual(invalid(/does not prove/));
  });

  it("reports a signature type other than eip191 as unknown, not invalid", async () => {
    const wallet = await signWallet(author, { type: "eip712" });
    expect(await verifyWalletProof({ wallet, authorKeyAddress: author.keyAddress })).toEqual({
      outcome: "unknown",
      error: expect.stringMatching(/signature type "eip712" is unknown/)
    });
  });

  it("rejects a name in place of an address", async () => {
    const wallet = await signWallet(author, { address: "author.eth" });
    expect(await verifyWalletProof({ wallet, authorKeyAddress: author.keyAddress })).toEqual(invalid(/literal 0x address/));
  });

  it("accepts a timestamp up to 300 seconds ahead of the clock, and rejects one second more", async () => {
    const wallet = await signWallet(author, { timestamp: 2_000 });
    expect(await verifyWalletProof({ wallet, authorKeyAddress: author.keyAddress, nowSeconds: 1_699 })).toEqual(
      invalid("wallet timestamp is more than 300 seconds in the future")
    );
    expect(await verifyWalletProof({ wallet, authorKeyAddress: author.keyAddress, nowSeconds: 1_700 })).toEqual(valid);
    expect(await verifyWalletProof({ wallet, authorKeyAddress: author.keyAddress, nowSeconds: 2_000 })).toEqual(valid);
  });

  it("rejects a non-integer timestamp", async () => {
    const wallet = { ...(await signWallet(author)), timestamp: "1700000000" };
    expect(await verifyWalletProof({ wallet, authorKeyAddress: author.keyAddress })).toEqual(
      invalid("wallet timestamp must be an integer")
    );
  });

  it("rejects an eip191 signature that is not 65 bytes of hex", async () => {
    const good = (await signWallet(author)).signature.signature;
    for (const signature of ["0x1234", good.slice(0, -2), `${good}00`, good.slice(2), `0x${"zz".repeat(65)}`]) {
      const wallet = { ...(await signWallet(author)), signature: { signature, type: "eip191" } };
      expect(await verifyWalletProof({ wallet, authorKeyAddress: author.keyAddress })).toEqual(invalid(/must be 65 bytes/));
    }
  });

  it("rejects a signature that is not a string, whatever the type", async () => {
    for (const type of ["eip191", "erc1271"]) {
      const wallet = { ...(await signWallet(author)), signature: { signature: 5, type } };
      expect(await verifyWalletProof({ wallet, authorKeyAddress: author.keyAddress })).toEqual(
        invalid(/string signature and a string type/)
      );
    }
  });
});

// The test vectors of BSIP-22 (Author Wallet Proofs), copied unchanged from
// https://github.com/bitsocialnet/BSIPs/blob/b29e043674e4ce9d6dfb7ab11edff2a314f845e1/assets/bsip-22/wallet-proof-vectors.json
describe("verifyWalletProof, BSIP-22 test vectors", () => {
  interface VectorCase {
    name: string;
    entry: Record<string, unknown>;
    authorKey?: "other";
    verifierTime: number;
    outcome: "valid" | "invalid" | "unknown";
  }
  const vectors = JSON.parse(
    readFileSync(new URL("./fixtures/bsip-22-wallet-proof-vectors.json", import.meta.url), "utf8")
  ) as {
    authorKey: { publicKeyBase64Unpadded: string; address: string };
    otherKey: { publicKeyBase64Unpadded: string; address: string };
    walletPrivateKeyHex: string;
    walletAddress: string;
    timestamp: number;
    proofMessage: string;
    validSignature: string;
    cases: VectorCase[];
  };

  it("has every case of the BSIP", () => {
    expect(vectors.cases).toHaveLength(26);
  });

  it("derives the vectors' key addresses from their signature.publicKey", () => {
    expect(getKeyAddressFromPublicKey(vectors.authorKey.publicKeyBase64Unpadded)).toBe(vectors.authorKey.address);
    expect(getKeyAddressFromPublicKey(vectors.otherKey.publicKeyBase64Unpadded)).toBe(vectors.otherKey.address);
  });

  it("builds the vector's proof message from the mixed-case address", () => {
    expect(getWalletMessageToSign(vectors.authorKey.address, vectors.walletAddress, vectors.timestamp)).toBe(
      vectors.proofMessage
    );
  });

  it("reproduces the vector's signature when the vector's wallet signs that message", async () => {
    const wallet = privateKeyToAccount(`0x${vectors.walletPrivateKeyHex}`);
    expect(wallet.address).toBe(vectors.walletAddress);
    expect(await wallet.signMessage({ message: vectors.proofMessage })).toBe(vectors.validSignature);
  });

  it.each(vectors.cases.map((vectorCase) => [vectorCase.name, vectorCase] as const))("%s", async (_name, vectorCase) => {
    const result = await verifyWalletProof({
      wallet: vectorCase.entry,
      authorKeyAddress: vectorCase.authorKey === "other" ? vectors.otherKey.address : vectors.authorKey.address,
      nowSeconds: vectorCase.verifierTime
    });
    expect(result.outcome).toBe(vectorCase.outcome);
    if (result.outcome === "valid") expect(getAddress(result.address)).toBe(vectors.walletAddress);
  });
});

describe("the parent binding", () => {
  // The test vector in the README.
  const parentCid = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
  const suffix =
    "0xa1616da16762736f2d74697058209e70d347eb27e5edfa2b03409b020ecdaba0997a7a4806a5c441694ea6bf9b5d002e0280218021802180218021802180218021";

  it("builds the suffix of the README's test vector", () => {
    expect(getParentBindingSuffix(parentCid)).toBe(suffix);
    expect((suffix.length - 2) / 2).toBe(PARENT_BINDING_SUFFIX_BYTES);
  });

  it("hashes the string as written", () => {
    expect(getParentBindingSuffix(parentCid.toLowerCase())).not.toBe(suffix);
    expect(getParentBindingSuffix(` ${parentCid}`)).not.toBe(suffix);
  });

  it("finds the suffix only at the very end of the input", () => {
    expect(hasParentBinding(suffix, parentCid)).toBe(true);
    expect(hasParentBinding(`0xa9059cbb${suffix.slice(2)}`, parentCid)).toBe(true);
    expect(hasParentBinding(`${suffix}00`, parentCid)).toBe(false);
    expect(hasParentBinding(`0x${suffix.slice(4)}`, parentCid)).toBe(false);
    expect(hasParentBinding("0x", parentCid)).toBe(false);
    expect(hasParentBinding(suffix, "QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMnR")).toBe(false);
  });
});
