// The two token contracts the end-to-end tests tip with, compiled here with solc so no bytecode blob is
// checked in. They are test tokens: anyone can mint. Both use Solidity's standard ABI decoder, so they
// show that an ordinary token accepts a transfer whose calldata is followed by the parent binding.
//
// The ERC-20 burns the way $BSO does: a transfer to the zero address reverts, and burn(uint256) emits a
// Transfer from the holder to the zero address. Its transferMany moves the token to several receivers in
// one transaction, which stands in for the batch a client builds to carry a tip and its fees together.

import { createRequire } from "node:module";
import type { Hex } from "viem";

const SOURCE = `
// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.0;

contract TestErc20 {
    mapping(address => uint256) public balanceOf;
    event Transfer(address indexed from, address indexed to, uint256 value);

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(to, amount);
        return true;
    }

    function transferMany(address[] calldata to, uint256[] calldata amounts) external {
        for (uint256 i = 0; i < to.length; i++) _transfer(to[i], amounts[i]);
    }

    function burn(uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        emit Transfer(msg.sender, address(0), amount);
    }

    function _transfer(address to, uint256 amount) private {
        require(to != address(0), "transfer to the zero address");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
    }
}

contract TestErc721 {
    mapping(uint256 => address) public ownerOf;
    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);

    function mint(uint256 id) external {
        require(ownerOf[id] == address(0), "minted");
        ownerOf[id] = msg.sender;
        emit Transfer(address(0), msg.sender, id);
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from && msg.sender == from, "not the owner");
        ownerOf[id] = to;
        emit Transfer(from, to, id);
    }
}
`;

interface Compiled {
  abi: readonly unknown[];
  bytecode: Hex;
}

interface SolcOutput {
  errors?: { severity: string; formattedMessage: string }[];
  contracts?: Record<string, Record<string, { abi: readonly unknown[]; evm: { bytecode: { object: string } } }>>;
}

export const compileTestTokens = (): { erc20: Compiled; erc721: Compiled } => {
  // solc is CommonJS and ships no types.
  const solc = createRequire(import.meta.url)("solc") as { compile(input: string): string };
  const output = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: "Solidity",
        sources: { "tokens.sol": { content: SOURCE } },
        settings: { evmVersion: "paris", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } }
      })
    )
  ) as SolcOutput;

  const errors = (output.errors ?? []).filter((error) => error.severity === "error");
  if (errors.length > 0) throw new Error(errors.map((error) => error.formattedMessage).join("\n"));

  const pick = (name: string): Compiled => {
    const contract = output.contracts?.["tokens.sol"]?.[name];
    if (!contract) throw new Error(`solc did not produce ${name}`);
    return { abi: contract.abi, bytecode: `0x${contract.evm.bytecode.object}` };
  };
  return { erc20: pick("TestErc20"), erc721: pick("TestErc721") };
};
