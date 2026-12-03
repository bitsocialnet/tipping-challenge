import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import tippingChallenge, { optionInputs, validateChallengeSettings } from "../src/tipping-challenge.js";
import {
  TIPPING_V1_FEE_RECIPIENT_OPTION,
  TIPPING_V1_MIN_CONFIRMATIONS_OPTION,
  TIPPING_V1_TOKENS_OPTION,
  type TipToken
} from "../src/contract.js";
import { buildSettings, makeLog } from "./helpers.js";

// Placeholder contracts, not real tokens.
const USDC = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0001");
const FEE_RECIPIENT = "0x1111111111111111111111111111111111111111";

const native: TipToken = { chainId: 1, type: "native" };
const usdcWithFee: TipToken = { chainId: 1, type: "erc20", address: USDC, fee: { percent: "2.5" } };

type ValidationCommunity = Parameters<typeof validateChallengeSettings>[0]["community"];
// The community as pkc-js passes it to the hook: the state the create or edit leaves it in.
const communityWith = (features?: Record<string, unknown>): ValidationCommunity =>
  ({ ...(features ? { features } : {}) }) as unknown as ValidationCommunity;

const validate = (params: Parameters<typeof buildSettings>[0], community = communityWith()) => () =>
  validateChallengeSettings({ challengeSettings: buildSettings(params), community, log: makeLog() });

describe("factory", () => {
  it("returns the challenge file without throwing, even for settings that would not validate", () => {
    const file = tippingChallenge({ challengeSettings: buildSettings({ tokens: "not json" }), log: makeLog() });
    expect(file.type).toBe("text/plain");
    expect(typeof file.getChallenge).toBe("function");
    expect(file.validateChallengeSettings).toBeTypeOf("function");
    expect(() => file.validateChallengeSettings!({
      community: {} as Parameters<NonNullable<typeof file.validateChallengeSettings>>[0]["community"],
      challengeIndex: 0,
      log: makeLog()
    })).toThrow();
    expect(file.optionInputs).toBe(optionInputs);
  });

  it("declares every option it reads, so core accepts them", () => {
    expect(optionInputs.map((input) => input.option)).toEqual([
      TIPPING_V1_TOKENS_OPTION,
      TIPPING_V1_FEE_RECIPIENT_OPTION,
      TIPPING_V1_MIN_CONFIRMATIONS_OPTION,
      "rpcUrls"
    ]);
    expect(optionInputs[0]?.required).toBe(true);
  });
});

describe("validateChallengeSettings", () => {
  it("accepts a fee-free list", () => {
    expect(validate({ tokens: [native] })).not.toThrow();
  });

  it("accepts a list with a fee and a published fee recipient", () => {
    expect(validate({ tokens: [native, usdcWithFee], feeRecipient: FEE_RECIPIENT })).not.toThrow();
  });

  // pkc-js skips a challenge for an author matched by an exclude item, so their paid tip is never recorded.
  it("refuses exclude, whatever it matches", () => {
    const withExclude = (exclude: unknown) => () =>
      validateChallengeSettings({
        challengeSettings: { ...buildSettings({ tokens: [native] }), exclude } as Parameters<typeof validateChallengeSettings>[0]["challengeSettings"],
        community: communityWith(),
        log: makeLog()
      });
    expect(withExclude([{ roles: ["moderator"] }])).toThrow(/exclude cannot be set on the tipping challenge/);
    expect(withExclude([{ publicationType: { vote: true } }])).toThrow(/exclude cannot be set/);
    expect(withExclude([])).toThrow(/exclude cannot be set/);
  });

  // Such a community serves comments without author.wallets, so no client could display the tip.
  it("refuses a community that replaces author identities, in every mode", () => {
    for (const pseudonymityMode of ["per-post", "per-reply", "per-author"]) {
      expect(validate({ tokens: [native] }, communityWith({ pseudonymityMode }))).toThrow(
        /cannot be used while features\.pseudonymityMode is set/
      );
    }
    expect(validate({ tokens: [native] }, communityWith({ pseudonymityMode: undefined }))).not.toThrow();
    expect(validate({ tokens: [native] }, communityWith({ noUpvotes: true }))).not.toThrow();
  });

  it("requires the token list to be published", () => {
    expect(validate({ tokens: [native], publicOptions: [] })).toThrow(/tipping\/v1\/tokens must be listed in publicOptions/);
  });

  it("refuses to publish rpcUrls", () => {
    expect(
      validate({ tokens: [native], rpcUrls: "https://rpc.example", publicOptions: [TIPPING_V1_TOKENS_OPTION, "rpcUrls"] })
    ).toThrow(/rpcUrls cannot be listed in publicOptions/);
  });

  it("rejects a malformed token list", () => {
    expect(validate({ tokens: "[" })).toThrow(/not valid JSON/);
    expect(validate({ tokens: "" })).toThrow(/not valid JSON/);
  });

  it("requires a fee recipient when a token has a fee", () => {
    expect(validate({ tokens: [usdcWithFee] })).toThrow(/tipping\/v1\/feeRecipient is required/);
  });

  it("requires the fee recipient to be published when a token has a fee", () => {
    expect(
      validate({ tokens: [usdcWithFee], feeRecipient: FEE_RECIPIENT, publicOptions: [TIPPING_V1_TOKENS_OPTION] })
    ).toThrow(/tipping\/v1\/feeRecipient must be listed in publicOptions/);
  });

  it("rejects a fee recipient that is not an address", () => {
    expect(validate({ tokens: [usdcWithFee], feeRecipient: "community.eth" })).toThrow(/must be a 0x address/);
  });

  it("rejects a mixed-case fee recipient whose checksum is wrong, and accepts it in lowercase", () => {
    const mistyped = "0xAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    expect(validate({ tokens: [usdcWithFee], feeRecipient: mistyped })).toThrow(/valid checksum/);
    expect(validate({ tokens: [usdcWithFee], feeRecipient: mistyped.toLowerCase() })).not.toThrow();
  });

  it("rejects a fee recipient when no token has a fee", () => {
    expect(validate({ tokens: [native], feeRecipient: FEE_RECIPIENT })).toThrow(/no token has a fee/);
  });

  it("rejects an rpcUrls entry that is not an http or WebSocket URL", () => {
    expect(validate({ tokens: [native], rpcUrls: "not a url" })).toThrow(/not a valid URL/);
    expect(validate({ tokens: [native], rpcUrls: "ftp://rpc.example" })).toThrow(/must use http:, https:, ws: or wss:/);
  });

  it("accepts WebSocket rpcUrls, alone or mixed with http", () => {
    expect(validate({ tokens: [native], rpcUrls: "ws://rpc.example" })).not.toThrow();
    expect(validate({ tokens: [native], rpcUrls: "wss://a.example, https://b.example" })).not.toThrow();
    expect(validate({ tokens: [native], rpcUrls: JSON.stringify({ "1": "wss://a.example" }) })).not.toThrow();
  });

  it("accepts a comma-separated rpcUrls list for one chain", () => {
    expect(validate({ tokens: [native], rpcUrls: "https://a.example, https://b.example" })).not.toThrow();
  });

  it("rejects a plain rpcUrls list when the tokens span several chains", () => {
    expect(
      validate({ tokens: [native, { chainId: 8453, type: "native" }], rpcUrls: "https://a.example" })
    ).toThrow(/tokens span 2 chain IDs \(1, 8453\)/);
  });

  it("accepts rpcUrls as a JSON object keyed by chain ID", () => {
    expect(
      validate({
        tokens: [native, { chainId: 8453, type: "native" }],
        rpcUrls: JSON.stringify({ "1": "https://a.example,https://b.example", "8453": "https://c.example" })
      })
    ).not.toThrow();
  });

  it("rejects malformed rpcUrls JSON and a chain ID no token uses", () => {
    expect(validate({ tokens: [native], rpcUrls: "{" })).toThrow(/not valid JSON/);
    // JSON.parse quotes a snippet of its input, which would put part of an RPC URL in the error.
    expect(validate({ tokens: [native], rpcUrls: '{"1": https://rpc.example/SECRETKEY}' })).toThrow(
      /^option rpcUrls looks like a JSON object but is not valid JSON$/
    );
    expect(validate({ tokens: [native], rpcUrls: JSON.stringify({ "1": ["https://a.example"] }) })).toThrow(/must be a string/);
    expect(validate({ tokens: [native], rpcUrls: JSON.stringify({ "8453": "https://c.example" }) })).toThrow(/which no token uses/);
  });

  it("requires rpcUrls for a chain with no built-in RPC", () => {
    const custom: TipToken = { chainId: 999_999, type: "native" };
    expect(validate({ tokens: [custom] })).toThrow(/rpcUrls is required for chain ID 999999/);
    expect(validate({ tokens: [custom], rpcUrls: "https://rpc.mychain.example" })).not.toThrow();
    expect(validate({ tokens: [custom], rpcUrls: JSON.stringify({ "999999": "https://rpc.mychain.example" }) })).not.toThrow();
    // an object that covers another chain leaves this one without an RPC
    expect(
      validate({ tokens: [custom, native], rpcUrls: JSON.stringify({ "1": "https://a.example" }) })
    ).toThrow(/rpcUrls is required for chain ID 999999/);
  });

  it("rejects an rpcUrls key that is not a chain ID", () => {
    for (const key of ["eth", "0", "01", "1.5", "-1", "constructor"]) {
      expect(validate({ tokens: [native], rpcUrls: JSON.stringify({ [key]: "https://a.example" }) })).toThrow(
        /is not a chain ID/
      );
    }
  });
});

describe("pkc-js compatibility", () => {
  it("is a challenge file factory pkc-js accepts", async () => {
    const { validateChallengeFileFactory } = await import("@pkcprotocol/pkc-js/challenges");
    expect(() => validateChallengeFileFactory(tippingChallenge, { name: "@bitsocial/tipping-challenge", log: makeLog() })).not.toThrow();
  });
});

describe("validateChallengeSettings, minimum confirmations", () => {
  it("accepts a number per chain ID the tokens use", () => {
    expect(validate({ tokens: [native], minConfirmations: { "1": 2 } })).not.toThrow();
  });

  it("rejects the option when it is not public: clients read it to know how long to wait", () => {
    expect(validate({ tokens: [native], minConfirmations: { "1": 2 }, publicOptions: [TIPPING_V1_TOKENS_OPTION] })).toThrow(
      /minConfirmations must be listed in publicOptions/
    );
  });

  it("rejects a malformed option", () => {
    expect(validate({ tokens: [native], minConfirmations: "2" })).toThrow(/must be a JSON object/);
    expect(validate({ tokens: [native], minConfirmations: { "1": "2" } })).toThrow(/must be a positive integer/);
    expect(validate({ tokens: [native], minConfirmations: { "8453": 2 } })).toThrow(/chain ID 8453, which no token uses/);
  });
});
