require("@nomicfoundation/hardhat-toolbox");

const { INFURA_API_KEY, INFURA_KEY, SEPOLIA_PRIVATE_KEY, PRIVATE_KEY, MAINNET_PRIVATE_KEY, HEDERA_TESTNET_PRIVATE_KEY, ETHERSCAN_API_KEY } = require("./config");
// The Infura project key: INFURA_KEY, or the older INFURA_API_KEY when it is a real one
const INFURA = INFURA_KEY || (INFURA_API_KEY && INFURA_API_KEY !== "dummy" ? INFURA_API_KEY : "");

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
    // RPC_TIMEOUT_MS for a forked node, which fetches mainnet state while it runs a large transaction
    localhost: { url: process.env.E2E_RPC_URL || "http://127.0.0.1:8545", timeout: Number(process.env.RPC_TIMEOUT_MS) || 40000 },
    hardhat: {
      // A block every 2 s keeps a local `hardhat node` moving for the UI. Tests mine only their own
      // blocks: an interval block landing between time.increase's read and its mine repeats a timestamp
      mining: {
        auto: true,
        interval: process.argv.includes("test") ? 0 : 2000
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
      url: process.env.SEPOLIA_RPC || (INFURA ? `https://sepolia.infura.io/v3/${INFURA}` : "https://ethereum-sepolia-rpc.publicnode.com"),
      chainId: 11155111,
      accounts: [`0x${SEPOLIA_PRIVATE_KEY}`],
    },
    // Ethereum mainnet. The deployer key is MAINNET_PRIVATE_KEY in config.js; MAINNET_RPC overrides the RPC
    mainnet: {
      url: process.env.MAINNET_RPC || (INFURA ? `https://mainnet.infura.io/v3/${INFURA}` : "https://ethereum-rpc.publicnode.com"),
      chainId: 1,
      accounts: MAINNET_PRIVATE_KEY ? [`0x${MAINNET_PRIVATE_KEY}`] : [],
      timeout: 600000,
    },
    // The other mainnets the suite is deployed on, from the same key (so a fresh key gives the suite the
    // same addresses on every chain). POLYGON_RPC, ARBITRUM_RPC and ETHERLINK_RPC override the RPC
    polygon: {
      url: process.env.POLYGON_RPC || (INFURA ? `https://polygon-mainnet.infura.io/v3/${INFURA}` : "https://polygon-bor-rpc.publicnode.com"),
      chainId: 137,
      accounts: MAINNET_PRIVATE_KEY ? [`0x${MAINNET_PRIVATE_KEY}`] : [],
      timeout: 600000,
    },
    arbitrum: {
      url: process.env.ARBITRUM_RPC || (INFURA ? `https://arbitrum-mainnet.infura.io/v3/${INFURA}` : "https://arb1.arbitrum.io/rpc"),
      chainId: 42161,
      accounts: MAINNET_PRIVATE_KEY ? [`0x${MAINNET_PRIVATE_KEY}`] : [],
      timeout: 600000,
    },
    // Etherlink mainnet for the suite (etm below is the older network entry, on the older key)
    etherlink: {
      url: process.env.ETHERLINK_RPC || "https://node.mainnet.etherlink.com",
      chainId: 42793,
      accounts: MAINNET_PRIVATE_KEY ? [`0x${MAINNET_PRIVATE_KEY}`] : [],
      timeout: 600000,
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
    // Hedera testnet (Hedera build, branch hedera). HEDERA_RPC overrides the RPC (hashio rate-limits;
    // https://296.rpc.thirdweb.com is the alternative). No mempool: one transaction at a time.
    hedera: {
      url: process.env.HEDERA_RPC || "https://testnet.hashio.io/api",
      chainId: 296,
      accounts: HEDERA_TESTNET_PRIVATE_KEY ? [`0x${HEDERA_TESTNET_PRIVATE_KEY}`] : [],
      timeout: 600000,
    },
    // Hedera mainnet (Hedera build, branch hedera), deployed by the mainnet deployer (the curator)
    hederaMainnet: {
      url: process.env.HEDERA_RPC || "https://mainnet.hashio.io/api",
      chainId: 295,
      accounts: MAINNET_PRIVATE_KEY ? [`0x${MAINNET_PRIVATE_KEY}`] : [],
      timeout: 600000,
    },
    baseSepolia: {
      url: `https://sepolia.base.org`,
      chainId: 84532,
      accounts: [`0x${SEPOLIA_PRIVATE_KEY}`],
    },
  },
  // Explorer verification (scripts/lib/verify.js). Etherscan's V2 API takes one key for every chain it
  // serves (Ethereum, Polygon, Arbitrum and Base); Blockscout and Sourcify need none.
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
