require("@nomicfoundation/hardhat-toolbox");

const { INFURA_API_KEY, SEPOLIA_PRIVATE_KEY, PRIVATE_KEY, ETHERSCAN_API_KEY } = require("./config");

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version:"0.8.26",
    settings: {
      evmVersion: "cancun",
      optimizer: {
        enabled: true,
        runs: 200,
      },
       viaIR: true,
  }
},
  networks: {
    // The indexer e2e harness can run against a second node (E2E_RPC_URL), leaving the usual one alone
    localhost: { url: process.env.E2E_RPC_URL || "http://127.0.0.1:8545" },
    hardhat: {
      mining: {
        auto: true,
        interval: 2000
      },
      // Lets the local UI harness start the chain behind wall-clock time (see scripts/indexer-e2e/ui.sh)
      ...(process.env.HARDHAT_INITIAL_DATE ? { initialDate: process.env.HARDHAT_INITIAL_DATE } : {})
    },
    ganache: {
      url: "http://127.0.0.1:7545",
      chainId: 1337,
      accounts: process.env.GANACHE_MNEMONIC ? { mnemonic: process.env.GANACHE_MNEMONIC } : [],  // local Ganache only
    },
    sepolia: {
      // SEPOLIA_RPC for a deploy: publicnode load-balances, and a lagging node can report a stale nonce
      url: process.env.SEPOLIA_RPC || (INFURA_API_KEY && INFURA_API_KEY !== "dummy" ? `https://sepolia.infura.io/v3/${INFURA_API_KEY}` : "https://ethereum-sepolia-rpc.publicnode.com"),
      chainId: 11155111,
      accounts: [`0x${SEPOLIA_PRIVATE_KEY}`],
    },
    et: {
      url: `https://node.ghostnet.etherlink.com`,
      chainId: 128123,
      accounts: [`0x${PRIVATE_KEY}`],
      timeout: 180000,
    },
    ets: {
      url: `https://node.shadownet.etherlink.com`,
      chainId: 127823,
      accounts: [`0x${PRIVATE_KEY}`],
      timeout: 180000,
    },
    etm: {
      url: `https://node.mainnet.etherlink.com`,
      chainId: 42793,
      accounts: [`0x${PRIVATE_KEY}`],
    },
    baseSepolia: {
      url: `https://sepolia.base.org`,
      chainId: 84532,
      accounts: [`0x${SEPOLIA_PRIVATE_KEY}`],
    },
  },
  // Explorer verification (scripts/lib/verify.js). Etherscan's V2 API takes one key for every chain it
  // serves (Ethereum and Base, mainnet and testnets); Blockscout and Sourcify need none.
  etherscan: {
    apiKey: ETHERSCAN_API_KEY || "",
  },
  blockscout: {
    enabled: true,
    // Ethereum and Sepolia are built in
    customChains: [
      { network: "base", chainId: 8453,
        urls: { apiURL: "https://base.blockscout.com/api", browserURL: "https://base.blockscout.com" } },
      { network: "baseSepolia", chainId: 84532,
        urls: { apiURL: "https://base-sepolia.blockscout.com/api", browserURL: "https://base-sepolia.blockscout.com" } },
      { network: "ets", chainId: 127823,
        urls: { apiURL: "https://shadownet.explorer.etherlink.com/api", browserURL: "https://shadownet.explorer.etherlink.com" } },
      { network: "etm", chainId: 42793,
        urls: { apiURL: "https://explorer.etherlink.com/api", browserURL: "https://explorer.etherlink.com" } },
    ],
  },
  sourcify: {
    enabled: true,
  },
};
