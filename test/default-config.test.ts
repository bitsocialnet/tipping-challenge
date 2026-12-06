import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { defaultOptions, defaultPublicOptions, validateChallengeSettings } from "../src/index.js";
import { getRequiredFees, parseTipTokens, type TipToken } from "../src/contract.js";
import { makeLog } from "./helpers.js";
import type { CommunityChallengeSetting } from "../src/types.js";

type ValidationCommunity = Parameters<typeof validateChallengeSettings>[0]["community"];

const validate = (options: Record<string, string>, publicOptions: string[]) => () =>
  validateChallengeSettings({
    challengeSettings: { name: "@bitsocial/tipping-challenge", options, publicOptions } as CommunityChallengeSetting,
    community: {} as unknown as ValidationCommunity,
    challengeIndex: 0,
    log: makeLog()
  });

// The addresses the default config is expected to hold, written out here a second time so that a change to
// one of them in src/ has to be made on purpose in two places. Both were checked against Ethereum mainnet.
const FEE_FORWARDER = "0x44b3e486b9c9beea3898f11a67928bad07e56ebc";
const BSO = "0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

describe("the default config", () => {
  const tokens = parseTipTokens(defaultOptions["tipping/v1/tokens"]);

  it("is accepted as it is exported, with every chain on a built-in RPC", () => {
    expect(validate(defaultOptions, defaultPublicOptions)).not.toThrow();
    expect(defaultPublicOptions).toEqual(["tipping/v1/tokens", "tipping/v1/minConfirmations"]);
    expect(Object.keys(defaultOptions)).toEqual(["tipping/v1/tokens"]);
  });

  // The README's setup parses the option without a cast. This line fails to compile if the exported type
  // loses the key and the value becomes `string | undefined`.
  it("keeps the token list's key in its type", () => {
    const raw: string = defaultOptions["tipping/v1/tokens"];
    expect(JSON.parse(raw)).toHaveLength(2);
  });

  it("accepts native ETH and $BSO on Ethereum mainnet, each with a 2.5% fee", () => {
    expect(tokens).toEqual([
      { chainId: 1, type: "native", minAmount: "100000000000000", fees: { [FEE_FORWARDER]: { percent: "2.5" } } },
      { chainId: 1, type: "erc20", address: BSO, minAmount: "1000000000000000000", fees: { [ZERO_ADDRESS]: { percent: "2.5" } } }
    ]);
  });

  it("writes its addresses with a valid checksum", () => {
    const written = JSON.parse(defaultOptions["tipping/v1/tokens"]) as { address?: string; fees: Record<string, unknown> }[];
    for (const address of [...written.flatMap((token) => Object.keys(token.fees)), ...written.flatMap((token) => token.address ?? [])]) {
      expect(getAddress(address)).toBe(address);
    }
  });

  it("owes a fee that is a whole number of units, with nothing rounded off, on a tip of each minimum", () => {
    for (const token of tokens) {
      const minAmount = BigInt(token.minAmount as string);
      const [fee] = getRequiredFees(token, minAmount);
      expect(fee?.amount).toBe((minAmount * 25n) / 1000n);
      expect((minAmount * 25n) % 1000n).toBe(0n);
    }
  });

  // What the README's setup does: the owner's own fee goes in as the second fee of each entry.
  it("is still accepted with an owner's fee added to each entry", () => {
    const owner = "0xcccccccccccccccccccccccccccccccccccc0001";
    const withOwner = (JSON.parse(defaultOptions["tipping/v1/tokens"]) as TipToken[]).map((token) => ({
      ...token,
      fees: { ...token.fees, [owner]: { percent: "2.5" } }
    }));
    expect(validate({ ...defaultOptions, "tipping/v1/tokens": JSON.stringify(withOwner) }, defaultPublicOptions)).not.toThrow();
  });

  // The README types the default setup out for an owner who edits a JSON file. It has to stay the exported
  // one, with the owner's fee added.
  it("is what the README's bitsocial-cli file holds, with the owner's fee as the second fee of each entry", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const file = readme.match(/```json\n(\{\n  "settings": \{[\s\S]*?)\n```/)?.[1];
    expect(file).toBeDefined();
    const challenge = (JSON.parse(file as string) as { settings: { challenges: { options: Record<string, string>; publicOptions: string[] }[] } })
      .settings.challenges[0];
    expect(challenge?.publicOptions).toEqual(defaultPublicOptions);

    const exported = JSON.parse(defaultOptions["tipping/v1/tokens"]) as TipToken[];
    const withOwner = exported.map((token) => ({ ...token, fees: { ...token.fees, "0xYOUR_ADDRESS": { percent: "2.5" } } }));
    expect(JSON.parse(challenge?.options["tipping/v1/tokens"] as string)).toEqual(withOwner);
  });

  it("is refused while the owner's address is still the README's placeholder", () => {
    const withPlaceholder = (JSON.parse(defaultOptions["tipping/v1/tokens"]) as TipToken[]).map((token) => ({
      ...token,
      fees: { ...token.fees, "0xYOUR_ADDRESS": { percent: "2.5" } }
    }));
    expect(validate({ ...defaultOptions, "tipping/v1/tokens": JSON.stringify(withPlaceholder) }, defaultPublicOptions)).toThrow(
      /not a fee recipient's address/
    );
  });
});
