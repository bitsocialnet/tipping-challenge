# AGENTS Notes

[BSIP-24](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md) is the `tipping/v1` spec. `README.md` describes how this package applies it, and the code follows the README: change the README and the code together. Where the README and BSIP-24 disagree, BSIP-24 is right.

The rules for clients live in BSIP-24 only. The README's "For UI client developers" section links to them and holds code snippets and what is specific to this package and pkc-js. Do not restate a client rule there: link to its section of BSIP-24.

Reference source files:

- `@pkcprotocol/pkc-js/src/challenges.ts` and `docs/protocol/challenge-authoring.md` for the challenge API.
- `src/contract.ts` holds everything a client and a community node must agree on. It has no pkc-js import.
- `src/index.ts` exports the challenge (the factory as the default export, and its parts by name) and the default settings of `src/default-config.ts` (`defaultOptions`, `defaultPublicOptions`), which a community node uses to set the challenge up. Nothing from `src/contract.ts` or `src/wallet-proof.ts` is exported. UI clients copy the README's code snippets instead of importing from this package.
- `src/default-config.ts` holds real mainnet addresses. Change one only after checking it against the chain, and keep the README's default setup (the table under "The default setup" and the JSON file under "With bitsocial-cli") in step with it.

Workflow:

- Before every commit, run `npm run typecheck`, `npm test` and `npm run test:e2e` and make sure all three pass.
- When asked to commit and push, push a branch and open a pull request against `master` so it can be reviewed. Never push straight to the default branch. Do not put Claude session links in commits, PRs or issues.
- Keep the README's code snippets up to date with the code they restate: the wallet proof snippets with `src/wallet-proof.ts` and `getWalletMessageToSign`, the parent binding snippet with `getParentBindingSuffix`, the fee snippet with `getRequiredFees`, the wallet rule snippet with the tip-to-a-fee-recipient check in `getChallenge`, the claim snippet with `parseTipClaim`. When one changes, change the other in the same commit.
- Tests must not use the network or real funds. The fake chain in `test/helpers.ts` serves a real viem client.
- `test/e2e/` runs the challenge inside a real pkc-js community (local kubo node) against a local anvil chain, both started by `test/e2e/global-setup.ts` from npm packages. Its client helpers are copies of the README's snippets, not imports from `src/`: when a snippet changes, change the copy. A change to anything the challenge calls on pkc-js (`_dbHandler`, `_createStorageLRU`, `_inFlightPublicationExchanges`) or to what a client sends or reads needs a test there, since the unit tests fake both.
- Do not use real token addresses in tests or examples unless they are verified against the chain.
- Publishing to npm happens only through `.github/workflows/release.yml` (release-it on conventional commits, then OIDC trusted publishing). Never run `npm publish` by hand or bump the version or `CHANGELOG.md` yourself. Commit messages must be conventional commits (`feat:`, `fix:`, `feat!:` ...); commitlint enforces this through husky. `ci.yml` must keep the name `CI`, since the release workflow keys off it.
