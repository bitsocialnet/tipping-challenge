import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import tippingChallenge, { optionInputs, validateChallengeSettings } from "../src/tipping-challenge.js";
import {
  TIPPING_V1_MIN_CONFIRMATIONS_OPTION,
  TIPPING_V1_TOKENS_OPTION,
  type TipToken
} from "../src/contract.js";
import { buildSettings, makeLog } from "./helpers.js";

// Placeholder contracts, not real tokens.
const USDC = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0001");
const FEE_RECIPIENT = getAddress("0xcccccccccccccccccccccccccccccccccccc0001");

const native: TipToken = { chainId: 1, type: "native" };
const usdcWithFee: TipToken = { chainId: 1, type: "erc20", address: USDC, minAmount: "1000000", fees: { [FEE_RECIPIENT]: { percent: "2.5" } } };

type ValidationCommunity = Parameters<typeof validateChallengeSettings>[0]["community"];
// The community as pkc-js passes it to the hook: the state the create or edit leaves it in.
const communityWith = (features?: Record<string, unknown>): ValidationCommunity =>
  ({ ...(features ? { features } : {}) }) as unknown as ValidationCommunity;

const validate = (params: Parameters<typeof buildSettings>[0], community = communityWith()) => () =>
  validateChallengeSettings({ challengeSettings: buildSettings(params), community, challengeIndex: 0, log: makeLog() });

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

  it("accepts a list with fees, which names its recipients itself", () => {
    expect(validate({ tokens: [native, usdcWithFee] })).not.toThrow();
  });

  // pkc-js skips a challenge for an author matched by an exclude item, so their paid tip is never recorded.
  it("refuses exclude, whatever it matches", () => {
    const withExclude = (exclude: unknown) => () =>
      validateChallengeSettings({
        challengeSettings: { ...buildSettings({ tokens: [native] }), exclude } as Parameters<typeof validateChallengeSettings>[0]["challengeSettings"],
        community: communityWith(),
        challengeIndex: 0,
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

  // The checks that read the community's other challenges. pkc-js passes the community as the edit leaves
  // it, and the place of the challenge being validated in settings.challenges.
  describe("the community's other challenges", () => {
    const tipping = buildSettings({ tokens: [native] });
    const captcha = (exclude?: unknown): Record<string, unknown> => ({ name: "captcha-canvas-v3", ...(exclude !== undefined ? { exclude } : {}) });
    const validateAt = (challenges: unknown[], challengeIndex: number) => () =>
      validateChallengeSettings({
        challengeSettings: challenges[challengeIndex] as Parameters<typeof validateChallengeSettings>[0]["challengeSettings"],
        community: { settings: { challenges } } as unknown as ValidationCommunity,
        challengeIndex,
        log: makeLog()
      });

    it("accepts one tipping challenge next to other challenges, at any index", () => {
      expect(validateAt([tipping, captcha()], 0)).not.toThrow();
      expect(validateAt([captcha(), tipping, captcha()], 1)).not.toThrow();
      expect(validateAt([tipping], 0)).not.toThrow();
    });

    describe("an exclude that names the tipping challenge", () => {
      it("is refused, alone or next to other indexes, and the error names the challenge that has it", () => {
        expect(validateAt([tipping, captcha([{ challenges: [0] }])], 0)).toThrow(
          /settings\.challenges\[1\] has an exclude item whose challenges lists 0, the tipping challenge/
        );
        expect(validateAt([captcha(), tipping, captcha([{ roles: ["moderator"] }, { challenges: [0, 1] }])], 1)).toThrow(
          /settings\.challenges\[2\] has an exclude item whose challenges lists 1/
        );
      });

      it("is accepted when it names other indexes, or has no challenges", () => {
        expect(validateAt([tipping, captcha([{ challenges: [2] }]), captcha()], 0)).not.toThrow();
        expect(validateAt([tipping, captcha([{ roles: ["moderator"] }, { challenges: [] }])], 0)).not.toThrow();
        // The same item, read against the tipping challenge's new place after a reorder.
        expect(validateAt([captcha([{ challenges: [0] }]), tipping], 1)).not.toThrow();
        expect(validateAt([captcha([{ challenges: [1] }]), tipping], 1)).toThrow(/whose challenges lists 1/);
      });
    });

    describe("a second tipping challenge", () => {
      const second = buildSettings({ tokens: [usdcWithFee] });
      // Another implementation of tipping/v1: another name, the same option.
      const otherPackage = { name: "another-tipping-package", options: second.options, publicOptions: second.publicOptions };

      it("is refused whichever of the two is being validated, and the error names both indexes", () => {
        const message = /settings\.challenges\[0\] and settings\.challenges\[2\] are both tipping challenges/;
        expect(validateAt([tipping, captcha(), second], 0)).toThrow(message);
        expect(validateAt([tipping, captcha(), second], 2)).toThrow(message);
      });

      it("is recognised by the option that identifies the contract, not by the package's name", () => {
        expect(validateAt([tipping, otherPackage], 0)).toThrow(/are both tipping challenges/);
        // The option is in `options` even when the other entry does not publish it.
        expect(validateAt([tipping, { ...otherPackage, publicOptions: [] }], 0)).toThrow(/are both tipping challenges/);
        // This package's name with no token list is not a second tipping challenge here. Its own
        // validation refuses it for the missing option.
        expect(validateAt([tipping, { name: "@bitsocial/tipping-challenge", options: {} }], 0)).not.toThrow();
      });
    });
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

  it("rejects a mixed-case fee recipient whose checksum is wrong, and accepts it in lowercase", () => {
    const mistyped = "0xAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const withRecipient = (recipient: string): TipToken => ({ ...native, fees: { [recipient]: { amount: "1" } } });
    expect(validate({ tokens: [withRecipient(mistyped)] })).toThrow(/valid checksum/);
    expect(validate({ tokens: [withRecipient(mistyped.toLowerCase())] })).not.toThrow();
  });

  // A tip for which a fee comes to 0 is rejected, so the smallest tip the entry lets in must owe at least 1.
  describe("a percentage fee needs a minAmount", () => {
    const usdcWith = (minAmount: string | undefined, fees: TipToken["fees"]): TipToken => ({
      chainId: 1,
      type: "erc20",
      address: USDC,
      ...(minAmount !== undefined ? { minAmount } : {}),
      ...(fees ? { fees } : {})
    });

    it("refuses an entry with a percentage fee and no minAmount", () => {
      expect(validate({ tokens: [usdcWith(undefined, { [FEE_RECIPIENT]: { percent: "2.5" } })] })).toThrow(
        /tipping\/v1\/tokens\[0\]\.minAmount is required because the entry has a percentage fee/
      );
      expect(validate({ tokens: [native, { ...native, chainId: 8453, fees: { [FEE_RECIPIENT]: { percent: "1" } } }] })).toThrow(
        /tipping\/v1\/tokens\[1\]\.minAmount is required/
      );
    });

    it("refuses a minAmount on which a percentage fee comes to 0, and accepts the first one on which it is 1", () => {
      // 2.5% of 39 is 0.975, of 40 is 1.
      expect(validate({ tokens: [usdcWith("39", { [FEE_RECIPIENT]: { percent: "2.5" } })] })).toThrow(/comes to 0\. Raise minAmount/);
      expect(validate({ tokens: [usdcWith("40", { [FEE_RECIPIENT]: { percent: "2.5" } })] })).not.toThrow();
    });

    it("checks every percentage fee of the entry, and names the recipient whose fee comes to 0", () => {
      const fees = { [FEE_RECIPIENT]: { percent: "2.5" }, "0x0000000000000000000000000000000000000000": { percent: "1" } };
      // 1% of 99 is 0.99.
      expect(validate({ tokens: [usdcWith("99", fees)] })).toThrow(/fee to 0x0000000000000000000000000000000000000000 .* comes to 0/);
      expect(validate({ tokens: [usdcWith("100", fees)] })).not.toThrow();
    });

    it("asks for no minAmount when every fee is flat, or there is none", () => {
      expect(validate({ tokens: [usdcWith(undefined, { [FEE_RECIPIENT]: { amount: "500" } })] })).not.toThrow();
      expect(validate({ tokens: [usdcWith(undefined, undefined)] })).not.toThrow();
      const nft: TipToken = { chainId: 1, type: "erc721", address: "0x2222222222222222222222222222222222222222", fees: { [FEE_RECIPIENT]: { amount: "500" } } };
      expect(validate({ tokens: [nft] })).not.toThrow();
    });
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

  // pkc-js publishes an empty string, and a tipping/v1 client reads a present, invalid option as "no tips".
  it("rejects an empty option, public or not", () => {
    expect(validate({ tokens: [native], minConfirmations: "" })).toThrow(/minConfirmations is empty. Leave the option out/);
    expect(validate({ tokens: [native], minConfirmations: "", publicOptions: [TIPPING_V1_TOKENS_OPTION] })).toThrow(
      /minConfirmations is empty. Leave the option out/
    );
  });

  it("rejects a malformed option", () => {
    expect(validate({ tokens: [native], minConfirmations: "2" })).toThrow(/must be a JSON object/);
    expect(validate({ tokens: [native], minConfirmations: { "1": "2" } })).toThrow(/must be a positive integer/);
    expect(validate({ tokens: [native], minConfirmations: { "8453": 2 } })).toThrow(/chain ID 8453, which no token uses/);
  });
});
