// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.0;

import "./IEconomy.sol";
import "./IGovernedEconomy.sol";
import "./DaoProposalHold.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

contract NativeProject is Initializable {
    IEconomy public economy;
    uint public coolingOffPeriodEnds;
    uint public disputeStarted;
    string public name;
    address public author;
    address public contractor;
    address public arbiter;
    string public termsHash;
    string public repo;
    address[] public backers;

    // Immediate release: backers can specify what portion is available to contractor at signing
    struct Contribution {
        uint total;           // Total amount contributed
        uint immediate;       // Total immediate portion (released at signing)
        uint locked;          // Total locked portion (in escrow until resolution)
    }
    mapping(address => Contribution) public contributions;
    uint public totalImmediate;    // Sum of all immediate portions (released at signing)
    uint public totalLocked;       // Sum of all locked portions (in escrow)
    uint public immediateReleased; // Amount of immediate funds already paid out

    mapping(address => uint) public contributorsReleasing;  // Tracks locked amount voting to release
    mapping(address => uint) public contributorsDisputing;  // Tracks locked amount voting to dispute
    uint public availableToContractor;
    uint public totalVotesForRelease;
    uint public totalVotesForDispute;
    uint public projectValue;
    uint public disputeResolution;
    string public ruling_hash;
    bool public fundsReleased;
    uint public arbitrationFee;
    bool public arbitrationFeePaidOut = false;
    bool public contractorReclaimedStake = false;
    mapping(address => bool) public contributorSettled; // withdrew after close

    address public daoTimelock;
    address public daoGovernor;

    // Appeal is no longer entered (appeals run on the DAO side); kept so stage numbers stay stable
    enum Stage { Open, Pending, Ongoing, Dispute, Appealable, Appeal, Closed }
    Stage public stage;

    uint public appealEnds;
    uint public originalDisputeResolution;
    string public originalRulingHash;
    bool public arbiterHasRuled = false;

    // The latest moment a registered DAO veto or overrule could land; signing, the arbitration timeout
    // and finalizing wait until it has passed
    uint public heldUntil;
    bool public overruleFiled; // an overrule registered in Dispute or Appealable lands after the window
    uint public arbitrationDeadline; // when a dispute the arbiter hasn't ruled on can be closed
    uint public vetoFeeBps; // the platform fee kept from backers' refunds on a veto

    struct ProjectDetails {
        string name;
        address author;
        address contractor;
        address arbiter;
        Stage stage;
        uint projectValue;
        uint totalImmediate;
        uint totalLocked;
        uint immediateReleased;
        uint totalVotesForRelease;
        uint totalVotesForDispute;
        uint availableToContractor;
        uint arbitrationFee;
        bool fundsReleased;
    }


    // What a payee couldn't be sent (a contract refusing payment, a blocklisted address): theirs to claim
    mapping(address => uint) public owed;

    event SetParties(address _contractor, address _arbiter, string _termsHash);
    event SendFunds(address who, uint256 howMuch, uint256 immediateBps);
    event ImmediateFundsReleased(address contractor, uint256 amount);
    event ContractorPaid(address contractor, uint256 amount);
    event ContributorWithdrawn(address contributor, uint256 amount);
    event ProjectDisputed(address by);
    event ProjectClosed(address by);
    event ContractSigned(address contractor);
    event ArbitrationDecision(address arbiter, uint256 percent, string rulingHash);
    event ArbitrationFinalized(address indexed finalizer);
    event DaoOverruled(address indexed timelock, uint256 percent, string rulingHash);
    event AuthorPaid(address author, uint256 amount);
    event VetoedByDao(address indexed timelock);
    event DaoProposalRegistered(uint256 indexed proposalId, bool overrule, uint256 heldUntil);
    event BackerVoteCast(address indexed voter, uint256 votingPower, bool forDispute);
    event ArbitrationStakeReclaimed(address contractor, uint256 amount);
    event PaymentOwed(address indexed payee, uint256 amount);
    event OwedClaimed(address indexed payee, uint256 amount);

    /// Deployed once as an implementation the Economy clones; the implementation itself is locked
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address payable _economy,
        string memory _name,
        address _author,
        address _contractor,
        address _arbiter,
        string memory _termsHash,
        string memory _repo,
        address _daoTimelock,
        address _daoGovernor
    ) public payable initializer {
        economy = IEconomy(_economy);
        fundsReleased = false;
        name = _name;
        author = _author;
        contractor = _contractor;
        arbiter = _arbiter;
        termsHash = _termsHash;
        repo = _repo;

        daoTimelock = _daoTimelock;
        daoGovernor = _daoGovernor;

        // arbitrationFee is now calculated at signing time based on projectValue

        economy.registerProjectRoles(address(this), _author, _contractor, _arbiter);

        if (contractor != address(0) && arbiter != address(0)) {
            // Parties named at creation get the same cooling-off as setParties
            coolingOffPeriodEnds = block.timestamp + IGovernedEconomy(address(economy)).coolingOffPeriod();
            stage = Stage.Pending;
        } else {
            stage = Stage.Open;
        }

        // Initial funding from author (if any) goes to projectValue
        // Author's initial funding has 0% immediate (all locked)
        if (msg.value > 0) {
            backers.push(_author);
            economy.registerBacker(_author);
            contributions[_author] = Contribution({
                total: msg.value,
                immediate: 0,
                locked: msg.value
            });
            totalLocked = msg.value;
            projectValue = msg.value;
            emit SendFunds(_author, msg.value, 0);
        }
    }
    
    receive() external payable {
        sendFundsWithImmediate(0); // Default to 0% immediate for direct transfers
    }

    function getProjectDetails() public view returns (ProjectDetails memory) {
        return ProjectDetails({
            name: name,
            author: author,
            contractor: contractor,
            arbiter: arbiter,
            stage: stage,
            projectValue: projectValue,
            totalImmediate: totalImmediate,
            totalLocked: totalLocked,
            immediateReleased: immediateReleased,
            totalVotesForRelease: totalVotesForRelease,
            totalVotesForDispute: totalVotesForDispute,
            availableToContractor: availableToContractor,
            arbitrationFee: arbitrationFee,
            fundsReleased: fundsReleased
        });
    }

    function arbitrationPeriodExpired() public {
        require(stage == Stage.Dispute, "Project must be in dispute stage");
        require(
            block.timestamp > arbitrationDeadline,
            "Arbitration period has not expired yet"
        );
        require(!heldByDao(), "A DAO proposal about this project is pending");
        stage = Stage.Closed;
        emit ProjectClosed(msg.sender);
    }

    function setParties(address _contractor, address _arbiter, string memory _termsHash) public {
        require(stage == Stage.Open, "Parties can only be set in 'open' stage.");
        require(msg.sender == author, "Only the Project's Author can set the other parties.");
        require(_contractor != address(0) && _arbiter != address(0), "Contractor and arbiter addresses must be valid.");

        coolingOffPeriodEnds = block.timestamp + IGovernedEconomy(address(economy)).coolingOffPeriod();
        contractor = _contractor;
        arbiter = _arbiter;
        termsHash = _termsHash;

        economy.registerProjectRoles(address(this), address(0), _contractor, _arbiter);

        emit SetParties(_contractor, _arbiter, _termsHash);
        stage = Stage.Pending;
    }

    // Legacy function for backwards compatibility - defaults to 0% immediate
    function sendFunds() public payable {
        sendFundsWithImmediate(0);
    }

    function sendFundsWithImmediate(uint immediateBps) public payable {
        require(
            stage == Stage.Open || stage == Stage.Pending,
            "Funding is only allowed when the project is in 'open' or 'pending' stage."
        );
        require(msg.value > 0, "Amount must be greater than zero.");
        require(immediateBps <= IGovernedEconomy(address(economy)).maxImmediateBps(), "Immediate percentage exceeds maximum allowed");

        uint immediateAmount = (msg.value * immediateBps) / 10000;

        if (contributions[msg.sender].total == 0) {
            backers.push(msg.sender);
            economy.registerBacker(msg.sender);
            contributions[msg.sender].total = msg.value;
            contributions[msg.sender].immediate = immediateAmount;
            contributions[msg.sender].locked = msg.value - immediateAmount;
        } else {
            // Accumulate actual amounts for additional contributions
            contributions[msg.sender].total = contributions[msg.sender].total + msg.value;
            contributions[msg.sender].immediate += immediateAmount;
            contributions[msg.sender].locked += msg.value - immediateAmount;
        }

        totalImmediate += immediateAmount;
        totalLocked += msg.value - immediateAmount;
        projectValue += msg.value;

        emit SendFunds(msg.sender, msg.value, immediateBps);
    }

    function signContract() public payable {
        require(msg.sender == contractor, "Only the designated contractor can sign the contract");
        require(stage == Stage.Pending, "The project can only be signed while in `pending` stage.");
        require(block.timestamp > coolingOffPeriodEnds, "Contract signing is blocked during the cooling-off period.");
        require(!heldByDao(), "A DAO proposal about this project is pending");
        require(projectValue > 0, "Can't sign a contract with no funds in it.");

        // Calculate arbitration fee based on locked value only at signing time
        uint feeBps = IGovernedEconomy(address(economy)).arbitrationFeeBps();
        arbitrationFee = (totalLocked * feeBps) / 10000;

        // Contractor must stake their half of the arbitration fee
        require(msg.value >= arbitrationFee / 2, "Must stake half the arbitration fee to sign the contract.");

        stage = Stage.Ongoing;
        emit ContractSigned(msg.sender);

        // Release immediate funds to contractor (taxed like any other payout)
        if (totalImmediate > 0) {
            immediateReleased = totalImmediate;
            uint paid = _payContractor(totalImmediate);
            emit ImmediateFundsReleased(contractor, paid);
        }

        _refundExcessStake();
    }

    // Anything sent above the stake goes back to the contractor
    function _refundExcessStake() private {
        uint excess = msg.value - arbitrationFee / 2;
        if (excess > 0) {
            (bool refunded, ) = payable(msg.sender).call{value: excess}("");
            require(refunded, "Failed to refund excess stake");
        }
    }

    // Every payout that accrues reputation pays the platform fee to the treasury first.
    // Returns the amount the payee actually received.
    function _payWithFees(address payee, uint amount, bool withAuthorFee) private returns (uint) {
        IGovernedEconomy governedEconomy = IGovernedEconomy(address(economy));
        address nativeCurrency = economy.NATIVE_CURRENCY();

        uint platformFee = (amount * governedEconomy.platformFeeBps()) / 10000;
        uint remainder = amount - platformFee;
        uint authorFee = withAuthorFee ? (remainder * governedEconomy.authorFeeBps()) / 10000 : 0;
        uint net = remainder - authorFee;

        if (platformFee > 0) {
            (bool sentRegistry, ) = payable(governedEconomy.registryAddress()).call{value: platformFee}("");
            require(sentRegistry, "Failed to send platform fee to DAO treasury");
        }
        if (authorFee > 0) {
            economy.updateEarnings(author, authorFee, nativeCurrency);
            _pay(author, authorFee);
            emit AuthorPaid(author, authorFee);
        }
        if (net > 0) {
            economy.updateEarnings(payee, net, nativeCurrency);
            _pay(payee, net);
        }
        return net;
    }

    // Gas a payee's receive gets: enough for a smart wallet, too little to grief the caller
    uint private constant PAY_GAS = 50_000;

    /// Pays `to`, or credits it to `owed` if `to` refuses (or runs out of gas): a party that rejects
    /// payment can't freeze a payout, a ruling or the DAO's overrule for everyone else
    function _pay(address to, uint amount) private {
        (bool sent, ) = payable(to).call{value: amount, gas: PAY_GAS}("");
        if (!sent) {
            owed[to] += amount;
            emit PaymentOwed(to, amount);
        }
    }

    /// What this project couldn't pay the sender when it was due
    function claimOwed() external {
        uint amount = owed[msg.sender];
        require(amount > 0, "Nothing owed");
        owed[msg.sender] = 0;
        (bool sent, ) = payable(msg.sender).call{value: amount}("");
        require(sent, "Failed to send Ether");
        emit OwedClaimed(msg.sender, amount);
    }

    function _payContractor(uint amount) private returns (uint) {
        return _payWithFees(contractor, amount, true);
    }

    // Helper to calculate locked amount for a contributor
    function _getLockedAmount(address contributor) internal view returns (uint) {
        Contribution memory contrib = contributions[contributor];
        // Use stored locked amount directly (no rounding errors)
        return contrib.locked;
    }

    function voteToReleasePayment() public {
        require(stage == Stage.Ongoing, "Project must be ongoing to vote");

        // Voting power = locked portion only (immediate givers have less say)
        uint lockedAmount = _getLockedAmount(msg.sender);
        require(lockedAmount > 0, "Only contributors with locked funds can vote");

        if (contributorsDisputing[msg.sender] > 0) {
            totalVotesForDispute -= contributorsDisputing[msg.sender];
            contributorsDisputing[msg.sender] = 0;
        }
        if (contributorsReleasing[msg.sender] == 0) {
            totalVotesForRelease += lockedAmount;
            contributorsReleasing[msg.sender] = lockedAmount;
            emit BackerVoteCast(msg.sender, lockedAmount, false);
        }

        // Quorum calculated against totalLocked (not totalImmediate which is already released)
        uint quorumBps = IGovernedEconomy(address(economy)).backersVoteQuorumBps();
        if (totalVotesForRelease * 10000 >= totalLocked * quorumBps) {
            stage = Stage.Closed;
            availableToContractor = totalLocked; // Only locked portion remains to distribute
            fundsReleased = true;
            disputeResolution = 100; // 100% to contractor means 0% back to backers
            emit ProjectClosed(msg.sender);
        }
    }

    function voteToDispute() public {
        require(stage == Stage.Ongoing, "Project must be ongoing to vote");

        // Voting power = locked portion only
        uint lockedAmount = _getLockedAmount(msg.sender);
        require(lockedAmount > 0, "Only contributors with locked funds can vote");

        if (contributorsReleasing[msg.sender] > 0) {
            totalVotesForRelease -= contributorsReleasing[msg.sender];
            contributorsReleasing[msg.sender] = 0;
        }
        if (contributorsDisputing[msg.sender] == 0) {
            totalVotesForDispute += lockedAmount;
            contributorsDisputing[msg.sender] = lockedAmount;
            emit BackerVoteCast(msg.sender, lockedAmount, true);
        }

        // Quorum calculated against totalLocked
        uint quorumBps = IGovernedEconomy(address(economy)).backersVoteQuorumBps();
        if (totalVotesForDispute * 10000 >= totalLocked * quorumBps) {
            stage = Stage.Dispute;
            disputeStarted = block.timestamp;
            arbitrationDeadline = block.timestamp + IGovernedEconomy(address(economy)).arbitrationTimeout();
            emit ProjectDisputed(msg.sender);
        }
    }
    
    function disputeAsContractor() public {
        require(msg.sender == contractor, "Only the designated Contractor can call this function");
        require(stage == Stage.Ongoing, "This can only be called while the project is ongoing");
        stage = Stage.Dispute;
        disputeStarted = block.timestamp;
        arbitrationDeadline = block.timestamp + IGovernedEconomy(address(economy)).arbitrationTimeout();
        emit ProjectDisputed(msg.sender);
    }

    function reimburse() public {
        require(msg.sender == contractor, "Only the contractor can call this function.");
        require(stage == Stage.Ongoing, "This action can only be performed while the project is ongoing.");
        stage = Stage.Closed;
        emit ProjectClosed(msg.sender);
    }

    function arbitrate(uint256 percent, string memory rulingHash) public {
        require(msg.sender == arbiter, "Only the Arbiter can call this function");
        require(stage == Stage.Dispute, "Arbitration can only occur if the project is in dispute.");
        // Within the timeout only: a hold on the timeout close is for the DAO, not a late ruling
        require(block.timestamp <= arbitrationDeadline, "The arbitration period has ended");
        require(percent <= 100, "Resolution needs to be a number between 0 and 100");

        originalDisputeResolution = percent;
        originalRulingHash = rulingHash;
        arbiterHasRuled = true;
        stage = Stage.Appealable;
        appealEnds = block.timestamp + IGovernedEconomy(address(economy)).appealPeriod();
        
        emit ArbitrationDecision(msg.sender, percent, rulingHash);
    }

    // Holds this project for a live DAO proposal that vetoes or overrules it. Anyone can register one
    // (the indexer does on ProposalCreated), but only inside a window: while Pending until the
    // cooling-off ends, holding signing; in Dispute until the arbitration deadline, holding the timeout
    // close; in Appealable until appealEnds, holding finalization. The project keeps one timestamp, the
    // latest moment a registered proposal could land, so filing many costs the DAO nothing extra and
    // none can hold past its own lifecycle. A registered overrule lands even after the appeal window.
    function registerDaoProposal(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata calldatas,
        bytes32 descriptionHash
    ) external {
        uint windowEnds = stage == Stage.Pending ? coolingOffPeriodEnds
            : stage == Stage.Dispute ? arbitrationDeadline
            : stage == Stage.Appealable ? appealEnds : 0;
        require(windowEnds != 0, "Nothing to hold in this stage");
        require(block.timestamp <= windowEnds, "The window to hold this project has closed");
        (bool about, bool overrule) = DaoProposalHold.projectCalls(address(this), targets, calldatas);
        require(about, "Proposal doesn't veto or overrule this project");
        uint256 id = DaoProposalHold.proposalId(daoGovernor, targets, values, calldatas, descriptionHash);
        uint256 until = DaoProposalHold.holdUntil(daoGovernor, daoTimelock, id);
        if (until > heldUntil) heldUntil = until;
        if (overrule && stage != Stage.Pending) overruleFiled = true;
        emit DaoProposalRegistered(id, overrule, until);
    }

    function heldByDao() public view returns (bool) {
        return block.timestamp <= heldUntil;
    }

    // Appeals happen on the DAO side: an overrule proposal calls this when it executes, within the
    // appeal window or, once registered in time, whenever it passes. A silent arbiter can be
    // overruled once the dispute has gone unruled for the appeal period.
    function daoOverrule(uint256 percent, string memory rulingHash) public {
        require(msg.sender == daoTimelock, "Only the DAO Timelock can overrule");
        IGovernedEconomy governedEconomy = IGovernedEconomy(address(economy));
        require(
            (stage == Stage.Appealable && (block.timestamp <= appealEnds || overruleFiled)) ||
            (stage == Stage.Dispute && block.timestamp > disputeStarted + governedEconomy.appealPeriod()),
            "DAO can only overrule an open ruling or a silent arbiter"
        );
        require(percent <= 100, "Resolution needs to be a number between 0 and 100");

        _finalizeDispute(percent, rulingHash);
        emit DaoOverruled(msg.sender, percent, rulingHash);
    }

    function finalizeArbitration() public {
        require(
            stage == Stage.Appealable,
            "Project not in a finalizable stage"
        );
        require(block.timestamp > appealEnds, "Appeal/Finalization period has not ended yet");
        require(!heldByDao(), "A DAO proposal about this project is pending");
        
        _finalizeDispute(originalDisputeResolution, originalRulingHash);
        emit ArbitrationFinalized(msg.sender);
    }

    function _finalizeDispute(uint256 percent, string memory rulingHash) private {
        disputeResolution = percent;
        ruling_hash = rulingHash;
        stage = Stage.Closed;
        arbitrationFeePaidOut = true;

        // Arb fee: half from contractor's stake, half from backer pool
        // Pool = totalLocked - backer's share of arb fee (immediateReleased already sent at signing)
        uint backersArbShare = arbitrationFee - (arbitrationFee / 2); // Handles odd amounts
        uint pool = totalLocked - backersArbShare;
        availableToContractor = (pool * percent) / 100;

        if (arbiterHasRuled) {
            // Pay arbiter the fee, less the platform fee
            _payWithFees(arbiter, arbitrationFee, false);
        } else {
            // Arbiter didn't rule - forfeit fee to DAO treasury
            address registry = IGovernedEconomy(address(economy)).registryAddress();
            (bool sentRegistry, ) = payable(registry).call{value: arbitrationFee}("");
            require(sentRegistry, "Failed to send forfeited fee to DAO treasury");
        }

        emit ProjectClosed(msg.sender);
    }

    function withdrawAsContractor() public {
        require(stage == Stage.Closed, "The contractor can only withdraw once the project is closed.");
        require(msg.sender == contractor, "Only the contractor can withdraw.");
        
        uint256 amountToPay = availableToContractor;
        require(amountToPay > 0, "Nothing to withdraw");
        availableToContractor = 0;

        uint paid = _payContractor(amountToPay);
        emit ContractorPaid(contractor, paid);
    }

    // What a backer gets back from a closed project.
    function _closedExit(address contributor) internal view returns (uint) {
        Contribution memory contrib = contributions[contributor];
        // If the contract was never signed (e.g. vetoed while pending), immediate funds were never released
        uint exitAmount = immediateReleased == 0 ? contrib.immediate : 0;
        if (arbitrationFeePaidOut) {
            // Pool = totalLocked - backer's share of arb fee (same as _finalizeDispute)
            uint backersArbShare = arbitrationFee - (arbitrationFee / 2);
            uint pool = totalLocked - backersArbShare;
            // Proportion based on lockedAmount / totalLocked (not total contribution)
            exitAmount += ((pool * (100 - disputeResolution)) / 100) * contrib.locked / totalLocked;
        } else {
            // No dispute: disputeResolution is 0 if cancelled, 100 if released
            exitAmount += (contrib.locked * (100 - disputeResolution)) / 100;
        }
        if (vetoFeeBps > 0) exitAmount = exitAmount * (10000 - vetoFeeBps) / 10000;
        return exitAmount;
    }

    /// What a backer spent on this project. Zero until the project closes.
    function spentBy(address contributor) external view returns (uint) {
        if (stage != Stage.Closed) return 0;
        return contributions[contributor].total - _closedExit(contributor);
    }

    function withdrawAsContributor() public {
        require(stage == Stage.Open || stage == Stage.Pending || stage == Stage.Closed, "Withdrawals only allowed when the project is open, pending or closed.");

        Contribution memory contrib = contributions[msg.sender];
        require(contrib.total > 0, "No contributions to withdraw.");

        uint256 exitAmount;
        if (stage == Stage.Open || stage == Stage.Pending) {
            // Pre-signing withdrawal: get everything back
            contributions[msg.sender].total = 0;
            contributions[msg.sender].immediate = 0;
            contributions[msg.sender].locked = 0;
            exitAmount = contrib.total;
            totalImmediate -= contrib.immediate;
            totalLocked -= contrib.locked;
            projectValue -= contrib.total;
        } else {
            // Closed: the contribution record stays so spentBy() keeps reporting spending
            require(!contributorSettled[msg.sender], "Already withdrawn.");
            contributorSettled[msg.sender] = true;
            exitAmount = _closedExit(msg.sender);
        }

        if (exitAmount > 0) {
            (bool sent, ) = payable(msg.sender).call{value: exitAmount}("");
            require(sent, "Failed to send Ether");
        }

        emit ContributorWithdrawn(msg.sender, exitAmount);
    }
    
    function reclaimArbitrationStake() public {
        require(stage == Stage.Closed, "Stake can only be reclaimed once the project is closed.");
        require(arbitrationFeePaidOut == false, "Stake was used to pay the arbiter.");
        require(msg.sender == contractor, "Only the contractor can reclaim their stake.");
        require(contractorReclaimedStake == false, "You have already reclaimed your stake.");

        contractorReclaimedStake = true;
        uint stakeAmount = arbitrationFee / 2;
        (bool sent, ) = payable(contractor).call{value: stakeAmount}("");
        require(sent, "Failed to withdraw stake.");
        emit ArbitrationStakeReclaimed(contractor, stakeAmount);
    }
    
    function daoVeto() public {
        require(msg.sender == daoTimelock, "Only the DAO Timelock can veto a project.");
        if (stage == Stage.Closed) return;
        stage = Stage.Closed;
        disputeResolution = 0; // Backers get everything back, less the platform fee
        // The platform fee on the refund goes to the treasury, so a vetoed project still costs something
        vetoFeeBps = IGovernedEconomy(address(economy)).platformFeeBps();
        uint fee = ((immediateReleased == 0 ? totalImmediate : 0) + totalLocked) * vetoFeeBps / 10000;
        if (fee > 0) {
            address registry = IGovernedEconomy(address(economy)).registryAddress();
            (bool sent, ) = payable(registry).call{value: fee}("");
            require(sent, "Failed to send the veto fee to DAO treasury");
        }
        emit VetoedByDao(msg.sender);
    }
}
// NativeProject.sol