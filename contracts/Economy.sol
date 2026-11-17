// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/proxy/Clones.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "./IEconomy.sol";
import "./NativeProject.sol";
import "./ERC20Project.sol";
import "./ProposalLifecycle.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

// NEW: Interface to check RepToken balance for projectThreshold
interface IRepToken {
    function balanceOf(address account) external view returns (uint256);
}

interface IProjectSpending {
    function spentBy(address backer) external view returns (uint);
}

/// Deployed once as an implementation; each economy module is a clone (EIP-1167) that EconomySetup
/// initializes in the transaction that creates it.
contract Economy is IEconomy, Initializable {
    using SafeERC20 for IERC20;
    // --- STATE: DAO Governance ---
    address public timelockAddress;
    address public registryAddress;
    address public governorAddress;
    address public repTokenAddress;

    address public constant override NATIVE_CURRENCY = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

    // --- STATE: DAO-Controlled Parameters ---
    // A project fixes the fees and periods below when its parties are named: changing one here applies
    // to projects whose parties are named afterwards, never to money already committed under the old value.
    // The arbiter fee, in basis points of a disputed share (e.g., 500 = 5%): what a backer deposits to
    // dispute their share and the contractor matches to contest
    uint public arbitrationFeeBps;
    uint public platformFeeBps;
    uint public authorFeeBps;
    uint public coolingOffPeriod;
    // After the contractor declares the work done: how long backers have to dispute their share
    uint public disputeWindow;
    // After the dispute window: how long the contractor has to contest the disputes
    uint public contestWindow;
    uint public projectThreshold;
    uint public appealPeriod;
    // How long an arbiter has to rule before anyone can close the dispute with a full refund
    uint public arbitrationTimeout;
    uint public maxImmediateBps; // Max % of contribution that can be released immediately (basis points)

    // Every payout that accrues reputation pays the platform fee to the treasury, so the floor
    // is the minimum price of reputation. Without it, wash trading mints REP for free.
    uint public constant MIN_PLATFORM_FEE_BPS = 100; // 1%
    uint public constant MAX_PLATFORM_FEE_BPS = 5000; // 50%
    // Platform + author fees stay well below 100% of any payout
    uint public constant MAX_AUTHOR_FEE_BPS = 2500; // 25%
    uint public constant MAX_ARBITRATION_FEE_BPS = 2500; // 25% of the disputed share
    // Backers always get this long to withdraw after the author names the contractor and arbiter.
    // Fixed by the deployer before the DAO takes over; the DAO can't lower it.
    uint public minCoolingOffPeriod;

    // Configures the economy until the DAO addresses are set; after that only the timelock can.
    address public admin;

    // --- STATE: Project & User Ledgers ---
    address public nativeProjectImplementation;
    address public erc20ProjectImplementation;

    address[] public deployedProjects;
    mapping(address => bool) public isProjectContract;

    mapping(address => mapping(address => uint)) public earnings; // user => token => amount
    mapping(address => mapping(address => uint)) public spendings; // user => token => amount

    mapping(address => address[]) private _earnedTokens;
    mapping(address => address[]) private _spentTokens;
    mapping(address => mapping(address => bool)) private _hasEarnedToken;
    mapping(address => mapping(address => bool)) private _hasSpentToken;

    mapping(address => address[]) public projectsAsAuthor;
    mapping(address => address[]) public projectsAsContractor;
    mapping(address => address[]) public projectsAsArbiter;

    // Backers' spending is read from each backed project once it closes, so it accrues
    // without the backer having to withdraw and without per-backer loops at close.
    mapping(address => address[]) public projectsAsBacker;
    mapping(address => mapping(address => bool)) private _isBackerOf;
    mapping(address => address) public projectToken; // project => payment token (NATIVE_CURRENCY for native)

    struct UserProfile {
        address[] earnedTokens;
        uint[] earnedAmounts;
        address[] spentTokens;
        uint[] spentAmounts;
        address[] projectsAsAuthor;
        address[] projectsAsContractor;
        address[] projectsAsArbiter;
    }

    struct EconomyConfig {
        // DAO Governance Addresses
        address timelockAddress;
        address registryAddress;
        address governorAddress;
        address repTokenAddress;
        // DAO-Controlled Parameters
        uint arbitrationFeeBps;
        uint platformFeeBps;
        uint authorFeeBps;
        uint coolingOffPeriod;
        uint disputeWindow;
        uint contestWindow;
        uint projectThreshold;
        uint appealPeriod;
        uint arbitrationTimeout;
        uint maxImmediateBps;
        // Implementation addresses
        address nativeProjectImplementation;
        address erc20ProjectImplementation;
        // Stats
        uint numberOfProjects;
    }

    // --- EVENTS ---
    event InboundValue();
    event NewProject(address indexed contractAddress, string projectName, address contractor, address arbiter, string termsHash, string repo, string description, address token);
    event DaoAddressesSet(address timellock, address registry, address governor, address repToken);
    event PlatformFeeSet(uint newFeeBps);
    event AuthorFeeSet(uint newFeeBps);
    event ArbitrationFeeSet(uint newFeeBps);
    event CoolingOffPeriodSet(uint newPeriod);
    event DisputeWindowSet(uint newPeriod);
    event ContestWindowSet(uint newPeriod);
    event ProjectThresholdSet(uint newThreshold);
    event AppealPeriodSet(uint newPeriod);
    event ArbitrationTimeoutSet(uint newTimeout);
    event MaxImmediateBpsSet(uint newMaxBps);
    event AdminTransferred(address newAdmin);
    event MinCoolingOffPeriodSet(uint newMin);

    /// The implementation can't be initialized: only its clones are
    constructor() {
        _disableInitializers();
    }

    /// The caller (EconomySetup) is the admin until it hands the Economy to the timelock
    function initialize(uint _arbitrationFeeBps) external initializer {
        require(_arbitrationFeeBps <= MAX_ARBITRATION_FEE_BPS, "Arbitration fee too high");
        arbitrationFeeBps = _arbitrationFeeBps;
        platformFeeBps = 100; // 1%
        authorFeeBps = 100;   // 1%
        minCoolingOffPeriod = 1 days;
        coolingOffPeriod = 1 days;
        disputeWindow = 7 days;
        contestWindow = 3 days;
        appealPeriod = 7 days;
        arbitrationTimeout = 30 days;
        maxImmediateBps = 2000; // 20% - max portion of contribution available to contractor immediately
        admin = msg.sender;
    }

    modifier onlyGovernance() {
        if (timelockAddress == address(0)) {
            require(msg.sender == admin, "Protected");
        } else {
            require(msg.sender == timelockAddress, "Protected");
        }
        _;
    }

    function transferAdmin(address newAdmin) external {
        require(timelockAddress == address(0) && msg.sender == admin, "Protected");
        admin = newAdmin;
        emit AdminTransferred(newAdmin);
    }

    function setMinCoolingOffPeriod(uint newMin) external {
        require(timelockAddress == address(0) && msg.sender == admin, "Protected");
        minCoolingOffPeriod = newMin;
        if (coolingOffPeriod < newMin) coolingOffPeriod = newMin;
        emit MinCoolingOffPeriodSet(newMin);
    }

    /// Set by the module's setup before the handover, and fixed after it: a project clone is trusted to
    /// report earnings (which mint REP), so swapping its code would let a majority mint at will. A new
    /// implementation comes with a new module version (detach and attach), which is constitutional.
    function setImplementations(address _native, address _erc20) external {
        require(timelockAddress == address(0) && msg.sender == admin, "Protected");
        nativeProjectImplementation = _native;
        erc20ProjectImplementation = _erc20;
    }
    
    // Plain transfers only. There is no fallback: a call to a function the Economy doesn't have (a
    // misspelled setter in a proposal, a project's call sent here by mistake) reverts instead of
    // succeeding and changing nothing
    receive() external payable { emit InboundValue(); }

    // Voting delay, voting period and timelock delay: the time a DAO proposal takes at least
    function proposalLifecycle() public view returns (uint) {
        return ProposalLifecycle.total(governorAddress, timelockAddress);
    }

    function getNumberOfProjects() public view returns (uint) { return deployedProjects.length; }

    function getConfig() public view returns (EconomyConfig memory c) {
        // Assigned field by field: a struct literal this long overflows the stack under viaIR
        c.timelockAddress = timelockAddress;
        c.registryAddress = registryAddress;
        c.governorAddress = governorAddress;
        c.repTokenAddress = repTokenAddress;
        c.arbitrationFeeBps = arbitrationFeeBps;
        c.platformFeeBps = platformFeeBps;
        c.authorFeeBps = authorFeeBps;
        c.coolingOffPeriod = coolingOffPeriod;
        c.disputeWindow = disputeWindow;
        c.contestWindow = contestWindow;
        c.projectThreshold = projectThreshold;
        c.appealPeriod = appealPeriod;
        c.arbitrationTimeout = arbitrationTimeout;
        c.maxImmediateBps = maxImmediateBps;
        c.nativeProjectImplementation = nativeProjectImplementation;
        c.erc20ProjectImplementation = erc20ProjectImplementation;
        c.numberOfProjects = deployedProjects.length;
    }

    /// A user's earnings and spendings per token, without the role lists getUser returns
    function ledgerOf(address user) external view returns (address[] memory earnedTokens, uint[] memory earnedAmounts,
        address[] memory spentTokens, uint[] memory spentAmounts)
    {
        (earnedTokens, earnedAmounts) = earningsOf(user);
        (spentTokens, spentAmounts) = _spendingsOf(user);
    }

    // What the REP claim reads. Earnings are per token, so no number of projects naming someone can make
    // their claim unaffordable. Spending is read project by project, in ranges, so a member who backed
    // more projects than one transaction can read still claims.

    function earningsOf(address user) public view returns (address[] memory tokens, uint[] memory amounts) {
        tokens = _earnedTokens[user];
        amounts = new uint[](tokens.length);
        for (uint i = 0; i < tokens.length; i++) amounts[i] = earnings[user][tokens[i]];
    }

    /// Spendings written to the ledger directly (none by the current projects, which report theirs
    /// through spentBy)
    function recordedSpendingsOf(address user) external view returns (address[] memory tokens, uint[] memory amounts) {
        tokens = _spentTokens[user];
        amounts = new uint[](tokens.length);
        for (uint i = 0; i < tokens.length; i++) amounts[i] = spendings[user][tokens[i]];
    }

    function backedCount(address user) external view returns (uint) {
        return projectsAsBacker[user].length;
    }

    /// The projects `user` backed, from index `start`, at most `count` of them: each one's payment
    /// token and what it reports the user spent on it (0 until the user's share is settled)
    function backedSpendings(address user, uint start, uint count) external view
        returns (address[] memory projects, address[] memory tokens, uint[] memory amounts)
    {
        address[] storage backed = projectsAsBacker[user];
        if (start > backed.length) start = backed.length;
        if (count > backed.length - start) count = backed.length - start;
        projects = new address[](count);
        tokens = new address[](count);
        amounts = new uint[](count);
        for (uint i = 0; i < count; i++) {
            address project = backed[start + i];
            projects[i] = project;
            tokens[i] = projectToken[project];
            amounts[i] = IProjectSpending(project).spentBy(user);
        }
    }

    function getUser(address userAddress) public view returns (UserProfile memory) {
        address[] memory earnedTokenList = _earnedTokens[userAddress];
        uint[] memory earnedAmounts = new uint[](earnedTokenList.length);
        for(uint i = 0; i < earnedTokenList.length; i++) {
            earnedAmounts[i] = earnings[userAddress][earnedTokenList[i]];
        }

        (address[] memory spentTokenList, uint[] memory spentAmounts) = _spendingsOf(userAddress);

        return UserProfile({
            earnedTokens: earnedTokenList,
            earnedAmounts: earnedAmounts,
            spentTokens: spentTokenList,
            spentAmounts: spentAmounts,
            projectsAsAuthor: projectsAsAuthor[userAddress],
            projectsAsContractor: projectsAsContractor[userAddress],
            projectsAsArbiter: projectsAsArbiter[userAddress]
        });
    }

    /// `duration`: how long after signing the contractor has to declare the work done. It is the
    /// author's to set when naming the contractor and arbiter, here or later with the project's
    /// `setParties`; without both parties it is ignored.
    function createProject(
        string memory name,
        address contractor,
        address arbiter,
        string memory termsHash,
        string memory repo,
        string memory description,
        uint duration
    ) public payable {
        require(nativeProjectImplementation != address(0), "Native implementation not set.");
        require(repTokenAddress != address(0) && IRepToken(repTokenAddress).balanceOf(msg.sender) >= projectThreshold, "Insufficient reputation to create a project");

        address payable clone = payable(Clones.clone(nativeProjectImplementation));
        
        deployedProjects.push(clone);
        isProjectContract[clone] = true;
        projectToken[clone] = NATIVE_CURRENCY;

        NativeProject(clone).initialize{value: msg.value}(
            payable(address(this)), name, msg.sender, contractor, arbiter,
            termsHash, repo, duration
        );

        emit NewProject(clone, name, contractor, arbiter, termsHash, repo, description, address(0));
    }

    function createERC20Project(
        string memory name,
        address contractor,
        address arbiter,
        string memory termsHash,
        string memory repo,
        string memory description,
        address tokenAddress,
        uint duration
    ) public {
        require(erc20ProjectImplementation != address(0), "ERC20 implementation not set.");
        require(repTokenAddress != address(0) && IRepToken(repTokenAddress).balanceOf(msg.sender) >= projectThreshold, "Insufficient reputation to create a project");

        address clone = Clones.clone(erc20ProjectImplementation);

        deployedProjects.push(clone);
        isProjectContract[clone] = true;
        projectToken[clone] = tokenAddress;

        ERC20Project(clone).initialize(
            payable(address(this)), tokenAddress, name, msg.sender, contractor, arbiter,
            termsHash, repo, duration
        );

        emit NewProject(clone, name, contractor, arbiter, termsHash, repo, description, tokenAddress);
    }

    // Recorded spendings plus what the user spent on each closed project they backed, per token.
    function _spendingsOf(address user) internal view returns (address[] memory tokens, uint[] memory amounts) {
        address[] memory recorded = _spentTokens[user];
        address[] memory backed = projectsAsBacker[user];
        tokens = new address[](recorded.length + backed.length);
        amounts = new uint[](recorded.length + backed.length);
        uint n = recorded.length;
        for (uint i = 0; i < n; i++) {
            tokens[i] = recorded[i];
            amounts[i] = spendings[user][recorded[i]];
        }
        for (uint i = 0; i < backed.length; i++) {
            uint spent = IProjectSpending(backed[i]).spentBy(user);
            if (spent == 0) continue;
            address token = projectToken[backed[i]];
            uint j = 0;
            while (j < n && tokens[j] != token) j++;
            if (j == n) { tokens[n] = token; n++; }
            amounts[j] += spent;
        }
        assembly { mstore(tokens, n) mstore(amounts, n) }
    }

    function registerBacker(address backer) external override {
        require(isProjectContract[msg.sender], "Only Project contracts can call this function.");
        if (!_isBackerOf[backer][msg.sender]) {
            _isBackerOf[backer][msg.sender] = true;
            projectsAsBacker[backer].push(msg.sender);
        }
    }

    function updateEarnings(address user, uint amount, address tokenAddress) external override {
        require(isProjectContract[msg.sender], "Only Project contracts can call this function.");
        earnings[user][tokenAddress] += amount;
        if (!_hasEarnedToken[user][tokenAddress]) {
            _earnedTokens[user].push(tokenAddress);
            _hasEarnedToken[user][tokenAddress] = true;
        }
    }

    function updateSpendings(address user, uint amount, address tokenAddress) external override {
        require(isProjectContract[msg.sender], "Only Project contracts can call this function.");
        spendings[user][tokenAddress] += amount;
        if (!_hasSpentToken[user][tokenAddress]) {
            _spentTokens[user].push(tokenAddress);
            _hasSpentToken[user][tokenAddress] = true;
        }
    }
    
    function registerProjectRoles(address projectAddress, address author, address contractor, address arbiter) external override {
        require(isProjectContract[msg.sender], "Only Project contracts can call this function.");
        require(msg.sender == projectAddress, "Project can only register its own roles.");

        if (author != address(0)) { projectsAsAuthor[author].push(projectAddress); }
        if (contractor != address(0)) { projectsAsContractor[contractor].push(projectAddress); }
        if (arbiter != address(0)) { projectsAsArbiter[arbiter].push(projectAddress); }
    }

    function setDaoAddresses(address _timelock, address _registry, address _governor, address _repToken) external {
        require(timelockAddress == address(0), "DAO addresses can only be set once.");
        require(msg.sender == admin, "Protected");
        require(_timelock != address(0), "Invalid timelock");
        require(_registry != address(0), "Invalid registry"); // the treasury every project pays its fees to
        timelockAddress = _timelock;
        registryAddress = _registry;
        governorAddress = _governor;
        repTokenAddress = _repToken;
        emit DaoAddressesSet(_timelock, _registry, _governor, _repToken);
    }

    function setPlatformFee(uint newFeeBps) external onlyGovernance {
        require(newFeeBps >= MIN_PLATFORM_FEE_BPS && newFeeBps <= MAX_PLATFORM_FEE_BPS, "Platform fee out of range");
        platformFeeBps = newFeeBps;
        emit PlatformFeeSet(newFeeBps);
    }

    function setAuthorFee(uint newFeeBps) external onlyGovernance {
        require(newFeeBps <= MAX_AUTHOR_FEE_BPS, "Author fee too high");
        authorFeeBps = newFeeBps;
        emit AuthorFeeSet(newFeeBps);
    }

    function setArbitrationFee(uint newFeeBps) external onlyGovernance {
        require(newFeeBps <= MAX_ARBITRATION_FEE_BPS, "Arbitration fee too high");
        arbitrationFeeBps = newFeeBps;
        emit ArbitrationFeeSet(newFeeBps);
    }

    /// Upper bound on the period settings, so block.timestamp + a period can't overflow
    uint public constant MAX_PERIOD = 365 days;

    function setCoolingOffPeriod(uint newPeriod) external onlyGovernance {
        require(newPeriod >= minCoolingOffPeriod, "Cooling-off below the minimum");
        require(newPeriod <= MAX_PERIOD, "Period too long");
        coolingOffPeriod = newPeriod;
        emit CoolingOffPeriodSet(newPeriod);
    }

    function setDisputeWindow(uint newPeriod) external onlyGovernance {
        require(newPeriod > 0 && newPeriod <= MAX_PERIOD, "Period out of range");
        disputeWindow = newPeriod;
        emit DisputeWindowSet(newPeriod);
    }

    function setContestWindow(uint newPeriod) external onlyGovernance {
        require(newPeriod > 0 && newPeriod <= MAX_PERIOD, "Period out of range");
        contestWindow = newPeriod;
        emit ContestWindowSet(newPeriod);
    }

    function setProjectThreshold(uint newThreshold) external onlyGovernance {
        projectThreshold = newThreshold;
        emit ProjectThresholdSet(newThreshold);
    }

    function setAppealPeriod(uint newPeriod) external onlyGovernance {
        require(newPeriod <= MAX_PERIOD, "Period too long");
        appealPeriod = newPeriod;
        emit AppealPeriodSet(newPeriod);
    }

    function setArbitrationTimeout(uint newTimeout) external onlyGovernance {
        require(newTimeout <= MAX_PERIOD, "Period too long");
        arbitrationTimeout = newTimeout;
        emit ArbitrationTimeoutSet(newTimeout);
    }

    function setMaxImmediateBps(uint newMaxBps) external onlyGovernance {
        require(newMaxBps <= 5000, "Max immediate cannot exceed 50%");
        maxImmediateBps = newMaxBps;
        emit MaxImmediateBpsSet(newMaxBps);
    }

    function withdrawNative() public {
        require(msg.sender == timelockAddress, "Only the DAO can withdraw Ether");
        (bool sent, ) = payable(registryAddress).call{value: address(this).balance}("");
        require(sent, "Native withdrawal failed.");
    }

    function withdrawTokens(address tokenAddress) public {
        require(msg.sender == timelockAddress, "Only the DAO can withdraw tokens.");
        IERC20 token = IERC20(tokenAddress);
        uint256 balance = token.balanceOf(address(this));
        require(balance > 0, "No tokens to withdraw.");
        token.safeTransfer(registryAddress, balance);
    }
}
// Economy.sol