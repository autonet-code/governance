// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.0;

import "./IEconomy.sol";
import "./IGovernedEconomy.sol";
import "./DaoProposalHold.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

/// @title ProjectBase
/// @notice An escrow between backers and a contractor, the same for native currency and ERC20 projects
///         (which differ only in how money moves).
///
///         Backers fund the project and can withdraw until the contractor signs. When the author names
///         the contractor and the arbiter, the fees, periods and maximum duration are fixed for this
///         project and the cooling-off starts: the backers' time to examine the parties and the terms
///         and leave. After signing, the contractor declares the work done, which opens the dispute
///         window. Each backer decides for their own share only: one who disputes deposits the arbiter
///         fee for that share, and every share nobody disputed is the contractor's once the window
///         closes. The contractor then matches the deposits to contest, or the disputing backers get
///         their shares and deposits back. One ruling covers every disputed share, and the arbiter fee
///         is divided the way the ruling divides the shares, so the side that loses pays it. A
///         contractor who declares nothing before the duration ends is paid nothing: backers take
///         their money back.
///
///         The DAO can veto the project at any time before it closes, and overrule the arbiter.
abstract contract ProjectBase is Initializable {
    IEconomy public economy;
    string public name;
    address public author;
    address public contractor;
    address public arbiter;
    string public termsHash;
    string public repo;
    address[] public backers; // everyone who ever funded, once each
    mapping(address => bool) private _listedBacker;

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
    uint public projectValue;

    /// The jurisdiction's settings as they were when the parties were named, and the duration the author
    /// set then. A later vote changes them for projects whose parties are named afterwards, not this one.
    struct Terms {
        uint16 platformFeeBps;
        uint16 authorFeeBps;
        uint16 arbitrationFeeBps;
        uint40 disputeWindow;      // after the contractor declares the work done
        uint40 contestWindow;      // the contractor's time to contest the disputes, after the dispute window
        uint40 arbitrationTimeout; // the arbiter's time to rule
        uint40 appealPeriod;       // the DAO's time to overrule a ruling
        uint40 duration;           // from signing: the contractor's time to declare the work done
    }
    Terms public terms;
    /// So that signing time + duration can't overflow; not a limit anyone should meet
    uint public constant MAX_DURATION = 100 * 365 days;

    enum Stage { Open, Pending, Ongoing, Review, Dispute, Appealable, Closed }
    Stage public stage;

    uint public coolingOffPeriodEnds;
    uint public deadline;      // the last moment the contractor can declare the work done
    uint public reviewEnds;    // the end of the dispute window

    mapping(address => bool) public disputing; // backers who disputed their share
    mapping(address => uint) public depositOf; // what each put down to dispute
    uint public totalDisputed;     // locked funds under dispute
    uint public arbitrationFee;    // the arbiter's fee: the disputing backers' deposits, matched by the contractor
    uint public contractorDeposit; // what the contractor put down to contest
    bool public reviewSettled;     // the dispute window closed and the undisputed shares became the contractor's
    bool public feeCharged;        // a ruling divided the arbiter fee between the two sides
    uint public availableToContractor;
    uint public disputeResolution; // percent of the disputed shares that goes to the contractor
    string public ruling_hash;
    mapping(address => bool) public contributorSettled; // withdrew after close

    address public daoTimelock;
    address public daoGovernor;

    uint public disputeStarted;
    uint public arbitrationDeadline; // when a dispute the arbiter hasn't ruled on can be closed
    uint public appealEnds;
    uint public originalDisputeResolution;
    string public originalRulingHash;
    bool public arbiterHasRuled;

    // The latest moment a registered DAO veto or overrule could land; signing, the payout of undisputed
    // shares, the arbitration timeout and finalizing wait until it has passed
    uint public heldUntil;
    bool public overruleFiled; // an overrule registered in Dispute or Appealable lands after the window
    uint public vetoFeeBps;    // the platform fee kept from backers' refunds on a veto

    // What a payee couldn't be sent (a contract refusing payment, a blocklisted address): theirs to claim
    mapping(address => uint) public owed;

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
        uint totalDisputed;
        uint availableToContractor;
        uint arbitrationFee;
        uint deadline;
        uint reviewEnds;
    }

    event SetParties(address _contractor, address _arbiter, string _termsHash);
    event TermsFixed(uint platformFeeBps, uint authorFeeBps, uint arbitrationFeeBps, uint disputeWindow,
        uint contestWindow, uint arbitrationTimeout, uint appealPeriod, uint duration, uint coolingOffPeriodEnds);
    event SendFunds(address who, uint256 howMuch, uint256 immediateBps);
    event ImmediateFundsReleased(address contractor, uint256 amount);
    event ContractSigned(address contractor);
    event WorkDeclared(address indexed contractor, uint256 reviewEnds);
    event ShareDisputed(address indexed backer, uint256 amount, uint256 deposit);
    event UndisputedReleased(uint256 amount);
    event DisputeContested(address indexed contractor, uint256 deposit);
    event DisputeUncontested(address indexed contractor, uint256 disputed);
    event DurationExpired(address indexed contractor);
    event ContractorPaid(address contractor, uint256 amount);
    event ContributorWithdrawn(address contributor, uint256 amount);
    event ProjectDisputed(address by);
    event ProjectClosed(address by);
    event ArbitrationDecision(address arbiter, uint256 percent, string rulingHash);
    event ArbitrationFinalized(address indexed finalizer);
    event DaoOverruled(address indexed timelock, uint256 percent, string rulingHash);
    event AuthorPaid(address author, uint256 amount);
    event VetoedByDao(address indexed timelock);
    event DaoProposalRegistered(uint256 indexed proposalId, bool overrule, uint256 heldUntil);
    event PaymentOwed(address indexed payee, uint256 amount);
    event OwedClaimed(address indexed payee, uint256 amount);

    // ----- How money moves: the only difference between a native and an ERC20 project -----

    /// Takes `amount` from the sender (and hands back anything sent above it)
    function _collect(uint amount) internal virtual;
    /// Sends `amount` to `to`, or reverts
    function _send(address to, uint amount) internal virtual;
    /// Pays `to`, or credits it to `owed` if `to` can't be paid: a party that rejects payment can't
    /// freeze a payout, a ruling or the DAO's overrule for everyone else
    function _pay(address to, uint amount) internal virtual;
    /// The token this project is paid in, as the Economy's ledger names it
    function _currency() internal view virtual returns (address);

    // ----- Creation, parties and funding -----

    function _initProject(
        address payable _economy,
        string memory _name,
        address _author,
        address _contractor,
        address _arbiter,
        string memory _termsHash,
        string memory _repo,
        uint _duration
    ) internal onlyInitializing {
        economy = IEconomy(_economy);
        name = _name;
        author = _author;
        termsHash = _termsHash;
        repo = _repo;
        // The DAO that can veto and overrule this project is the Economy's, as it is now
        daoTimelock = IGovernedEconomy(_economy).timelockAddress();
        daoGovernor = IGovernedEconomy(_economy).governorAddress();

        if (_contractor != address(0) && _arbiter != address(0)) {
            // Parties named at creation get the same cooling-off as setParties
            contractor = _contractor;
            arbiter = _arbiter;
            economy.registerProjectRoles(address(this), _author, _contractor, _arbiter);
            _fixTerms(_duration);
            stage = Stage.Pending;
        } else {
            // One party alone names nobody: both come with setParties, and are listed once, then
            economy.registerProjectRoles(address(this), _author, address(0), address(0));
            // No parties, no terms yet. Only a veto can take a fee from an open project, and it takes
            // the platform fee of this moment, which every backer can read before funding
            terms.platformFeeBps = uint16(IGovernedEconomy(_economy).platformFeeBps());
            stage = Stage.Open;
        }
    }

    function setParties(address _contractor, address _arbiter, string memory _termsHash, uint _duration) public {
        require(stage == Stage.Open, "Parties can only be set in 'open' stage.");
        require(msg.sender == author, "Only the Project's Author can set the other parties.");
        require(_contractor != address(0) && _arbiter != address(0), "Contractor and arbiter addresses must be valid.");

        contractor = _contractor;
        arbiter = _arbiter;
        termsHash = _termsHash;
        _fixTerms(_duration);

        economy.registerProjectRoles(address(this), address(0), _contractor, _arbiter);

        emit SetParties(_contractor, _arbiter, _termsHash);
        stage = Stage.Pending;
    }

    /// The terms backers examine during the cooling-off are the ones the project runs on
    function _fixTerms(uint duration) private {
        require(duration > 0 && duration <= MAX_DURATION, "The project needs a duration");
        IGovernedEconomy e = IGovernedEconomy(address(economy));
        coolingOffPeriodEnds = block.timestamp + e.coolingOffPeriod();
        terms = Terms({
            platformFeeBps: uint16(e.platformFeeBps()),
            authorFeeBps: uint16(e.authorFeeBps()),
            arbitrationFeeBps: uint16(e.arbitrationFeeBps()),
            disputeWindow: uint40(e.disputeWindow()),
            contestWindow: uint40(e.contestWindow()),
            arbitrationTimeout: uint40(e.arbitrationTimeout()),
            appealPeriod: uint40(e.appealPeriod()),
            duration: uint40(duration)
        });
        emit TermsFixed(terms.platformFeeBps, terms.authorFeeBps, terms.arbitrationFeeBps, terms.disputeWindow,
            terms.contestWindow, terms.arbitrationTimeout, terms.appealPeriod, duration, coolingOffPeriodEnds);
    }

    function _fund(address who, uint amount, uint immediateBps) internal {
        require(
            stage == Stage.Open || stage == Stage.Pending,
            "Funding is only allowed when the project is in 'open' or 'pending' stage."
        );
        require(amount > 0, "Amount must be greater than zero.");
        require(immediateBps <= IGovernedEconomy(address(economy)).maxImmediateBps(), "Immediate percentage exceeds maximum allowed");

        uint immediateAmount = (amount * immediateBps) / 10000;

        if (!_listedBacker[who]) {
            // Once, also for a backer who withdrew everything and funds again
            _listedBacker[who] = true;
            backers.push(who);
            economy.registerBacker(who);
        }
        contributions[who].total += amount;
        contributions[who].immediate += immediateAmount;
        contributions[who].locked += amount - immediateAmount;

        totalImmediate += immediateAmount;
        totalLocked += amount - immediateAmount;
        projectValue += amount;

        emit SendFunds(who, amount, immediateBps);
    }

    function getProjectDetails() public view returns (ProjectDetails memory d) {
        // Assigned field by field: a 14-field struct literal overflows the stack under viaIR
        d.name = name;
        d.author = author;
        d.contractor = contractor;
        d.arbiter = arbiter;
        d.stage = stage;
        d.projectValue = projectValue;
        d.totalImmediate = totalImmediate;
        d.totalLocked = totalLocked;
        d.immediateReleased = immediateReleased;
        d.totalDisputed = totalDisputed;
        d.availableToContractor = availableToContractor;
        d.arbitrationFee = arbitrationFee;
        d.deadline = deadline;
        d.reviewEnds = reviewEnds;
    }

    // ----- Signing and the work -----

    function signContract() public {
        require(msg.sender == contractor, "Only the designated contractor can sign the contract");
        require(stage == Stage.Pending, "The project can only be signed while in `pending` stage.");
        require(block.timestamp > coolingOffPeriodEnds, "Contract signing is blocked during the cooling-off period.");
        require(!heldByDao(), "A DAO proposal about this project is pending");
        require(projectValue > 0, "Can't sign a contract with no funds in it.");

        // The stage moves before any money does: a token that calls back (ERC777 hooks) finds the
        // project signed and can't sign it again
        stage = Stage.Ongoing;
        deadline = block.timestamp + terms.duration;
        emit ContractSigned(msg.sender);

        // The immediate portions go to the contractor now. They are an advance, paid before any work and
        // outside the dispute window, so they earn nobody reputation, and pay no platform fee (the
        // fee is the price of reputation): otherwise funding, signing and giving the work up would
        // mint reputation at once, with no window in which the DAO could object. The author's fee
        // is part of the project's terms and is paid on them as on every contractor payout.
        if (totalImmediate > 0) {
            immediateReleased = totalImmediate;
            uint authorFee = (totalImmediate * terms.authorFeeBps) / 10000;
            if (authorFee > 0) {
                _pay(author, authorFee);
                emit AuthorPaid(author, authorFee);
            }
            _pay(contractor, totalImmediate - authorFee);
            emit ImmediateFundsReleased(contractor, totalImmediate - authorFee);
        }
    }

    /// The contractor says the work is done. Backers have the dispute window to object, each for their
    /// own share; a share nobody disputes is the contractor's when the window closes.
    function declareDone() public {
        require(msg.sender == contractor, "Only the contractor can declare the work done");
        require(stage == Stage.Ongoing, "The project must be ongoing");
        require(block.timestamp <= deadline, "The project's duration has ended");
        stage = Stage.Review;
        reviewEnds = block.timestamp + terms.disputeWindow;
        emit WorkDeclared(msg.sender, reviewEnds);
    }

    /// The contractor gives the work up: backers take their money back
    function reimburse() public {
        require(msg.sender == contractor, "Only the contractor can call this function.");
        require(stage == Stage.Ongoing, "This action can only be performed while the project is ongoing.");
        stage = Stage.Closed;
        emit ProjectClosed(msg.sender);
    }

    /// The duration ended and the contractor declared nothing: backers take their money back
    function closeExpired() public {
        require(stage == Stage.Ongoing, "The project must be ongoing");
        require(block.timestamp > deadline, "The project's duration has not ended");
        _expire();
    }

    function _expire() private {
        stage = Stage.Closed;
        emit DurationExpired(contractor);
        emit ProjectClosed(msg.sender);
    }

    // ----- The dispute window -----

    /// A backer disputes their own share, putting down the arbiter fee for it. They get the deposit
    /// back if the contractor doesn't contest, and otherwise as much of it as the ruling gives them.
    function dispute() public payable {
        require(stage == Stage.Review && block.timestamp <= reviewEnds, "Shares can only be disputed during the dispute window");
        uint locked = contributions[msg.sender].locked;
        require(locked > 0, "Only backers with locked funds can dispute");
        require(!disputing[msg.sender], "Share already disputed");

        uint deposit = locked * terms.arbitrationFeeBps / 10000;
        disputing[msg.sender] = true;
        depositOf[msg.sender] = deposit;
        totalDisputed += locked;
        arbitrationFee += deposit;
        emit ShareDisputed(msg.sender, locked, deposit);

        _collect(deposit);
    }

    /// The dispute window has closed and no DAO proposal about the project is pending
    function reviewOver() public view returns (bool) {
        return stage == Stage.Review && block.timestamp > reviewEnds && !heldByDao();
    }

    /// The contractor's last moment to contest the disputes
    function contestDeadline() public view returns (uint) {
        return (heldUntil > reviewEnds ? heldUntil : reviewEnds) + terms.contestWindow;
    }

    // Whatever is not disputed is paid: once the window closes those shares are the contractor's,
    // whatever happens to the disputed ones afterwards
    function _settleReview() private {
        if (reviewSettled) return;
        reviewSettled = true;
        uint undisputed = totalLocked - totalDisputed;
        availableToContractor += undisputed;
        emit UndisputedReleased(undisputed);
        if (totalDisputed == 0) {
            stage = Stage.Closed;
            emit ProjectClosed(msg.sender);
        }
    }

    // Brings the project to where the clock already put it: the undisputed shares to the contractor
    // once the dispute window has closed, and the project closed if nothing was disputed or the
    // contractor let the time to contest pass
    function _advanceReview() private {
        if (!reviewOver()) return;
        _settleReview();
        if (stage == Stage.Review && block.timestamp > contestDeadline()) {
            stage = Stage.Closed; // the disputing backers get their shares and deposits back
            emit DisputeUncontested(contractor, totalDisputed);
            emit ProjectClosed(msg.sender);
        }
    }

    // Brings the project to where the clock already put it. Every step here is one anyone could have
    // taken (closeExpired, closeReview, arbitrationPeriodExpired, finalizeArbitration), so nothing that
    // happens next (a withdrawal, the DAO's veto or overrule) depends on whether somebody took it first.
    function _advance() private {
        if (stage == Stage.Ongoing) {
            if (block.timestamp > deadline) _expire();
        } else if (stage == Stage.Review) {
            _advanceReview();
        } else if (heldByDao()) {
            return; // a registered DAO proposal holds the timeout close and the finalization
        } else if (stage == Stage.Dispute) {
            if (block.timestamp > arbitrationDeadline) _timeOut();
        } else if (stage == Stage.Appealable) {
            if (block.timestamp > appealEnds) {
                _finalizeDispute(originalDisputeResolution, originalRulingHash);
                emit ArbitrationFinalized(msg.sender);
            }
        }
    }

    /// Anyone, once the dispute window has closed: gives the contractor the undisputed shares, and
    /// closes the project if nothing was disputed or the contractor let the time to contest pass
    function closeReview() public {
        require(reviewOver(), "The dispute window is still open");
        _advanceReview();
    }

    /// The contractor stands by the work: matches the disputing backers' deposits, and the arbiter rules
    function contest() public payable {
        require(msg.sender == contractor, "Only the contractor can contest");
        require(reviewOver(), "The dispute window is still open");
        _settleReview();
        require(stage == Stage.Review, "Nothing is disputed");
        require(block.timestamp <= contestDeadline(), "The time to contest has ended");

        contractorDeposit = arbitrationFee;
        stage = Stage.Dispute;
        disputeStarted = block.timestamp;
        arbitrationDeadline = block.timestamp + terms.arbitrationTimeout;
        emit DisputeContested(msg.sender, arbitrationFee);
        emit ProjectDisputed(msg.sender);

        _collect(arbitrationFee);
    }

    // ----- Arbitration -----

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
        appealEnds = block.timestamp + terms.appealPeriod;

        emit ArbitrationDecision(msg.sender, percent, rulingHash);
    }

    /// The arbiter didn't rule in time: the disputing backers get their shares back, and both sides
    /// their deposits
    function arbitrationPeriodExpired() public {
        require(stage == Stage.Dispute, "Project must be in dispute stage");
        require(block.timestamp > arbitrationDeadline, "Arbitration period has not expired yet");
        require(!heldByDao(), "A DAO proposal about this project is pending");
        _timeOut();
    }

    function _timeOut() private {
        stage = Stage.Closed;
        emit ProjectClosed(msg.sender);
        _pay(contractor, contractorDeposit);
    }

    // Appeals happen on the DAO side: an overrule proposal calls this when it executes, within the
    // appeal window or, once registered in time, while its hold lasts. A silent arbiter can be
    // overruled once the dispute has gone unruled for the appeal period, until the arbitration
    // deadline (or the end of a hold registered before it). A ruling the appeal period has made
    // final, or a dispute the arbiter's timeout has ended, is past overruling: the project is
    // advanced first, and the overrule then finds it closed.
    function daoOverrule(uint256 percent, string memory rulingHash) public {
        require(msg.sender == daoTimelock, "Only the DAO Timelock can overrule");
        _advance();
        require(
            (stage == Stage.Appealable && (block.timestamp <= appealEnds || overruleFiled)) ||
            (stage == Stage.Dispute && block.timestamp > disputeStarted + terms.appealPeriod),
            "DAO can only overrule an open ruling or a silent arbiter"
        );
        require(percent <= 100, "Resolution needs to be a number between 0 and 100");

        _finalizeDispute(percent, rulingHash);
        emit DaoOverruled(msg.sender, percent, rulingHash);
    }

    function finalizeArbitration() public {
        require(stage == Stage.Appealable, "Project not in a finalizable stage");
        require(block.timestamp > appealEnds, "Appeal/Finalization period has not ended yet");
        require(!heldByDao(), "A DAO proposal about this project is pending");

        _finalizeDispute(originalDisputeResolution, originalRulingHash);
        emit ArbitrationFinalized(msg.sender);
    }

    // One ruling for every disputed share: `percent` of each goes to the contractor, the rest back to
    // its backer. The arbiter fee is divided the same way, so the side that loses pays it: each
    // disputing backer pays `percent` of their deposit, the contractor the rest of the fee, and both
    // get back what they didn't pay. Every division rounds down, so the project never owes more than
    // it holds.
    function _finalizeDispute(uint256 percent, string memory rulingHash) private {
        disputeResolution = percent;
        ruling_hash = rulingHash;
        stage = Stage.Closed;
        feeCharged = true;
        availableToContractor += (totalDisputed * percent) / 100;

        uint fee = arbitrationFee;
        if (fee > 0) {
            if (arbiterHasRuled) {
                // Pay arbiter the fee, less the platform fee
                _payWithFees(arbiter, fee, false);
            } else {
                // The arbiter didn't rule: the fee goes to the DAO, which ruled in their place
                _pay(IGovernedEconomy(address(economy)).registryAddress(), fee);
            }
        }
        _pay(contractor, (contractorDeposit * percent) / 100);

        emit ProjectClosed(msg.sender);
    }

    // ----- The DAO -----

    // Holds this project for a live DAO proposal that vetoes or overrules it. Anyone can register one
    // (the indexer does on ProposalCreated), but only inside a window: while Pending until the
    // cooling-off ends, holding signing; while Ongoing until the deadline and in Review until the
    // dispute window ends, holding the payout of the undisputed shares (a proposal made while the work
    // is under way must not lose to a declaration and a short window); in Dispute until the arbitration
    // deadline, holding the timeout close; in Appealable until appealEnds, holding finalization. The project keeps one timestamp, the latest
    // moment a registered proposal could land, so filing many costs the DAO nothing extra and none can
    // hold past its own lifecycle. A registered overrule lands even after the appeal window.
    function registerDaoProposal(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata calldatas,
        bytes32 descriptionHash
    ) external {
        uint windowEnds = stage == Stage.Pending ? coolingOffPeriodEnds
            : stage == Stage.Ongoing ? deadline
            : stage == Stage.Review ? reviewEnds
            : stage == Stage.Dispute ? arbitrationDeadline
            : stage == Stage.Appealable ? appealEnds : 0;
        require(windowEnds != 0, "Nothing to hold in this stage");
        require(block.timestamp <= windowEnds, "The window to hold this project has closed");
        (bool about, bool overrule) = DaoProposalHold.projectCalls(address(this), targets, calldatas);
        require(about, "Proposal doesn't veto or overrule this project");
        uint256 id = DaoProposalHold.proposalId(daoGovernor, targets, values, calldatas, descriptionHash);
        uint256 until = DaoProposalHold.holdUntil(daoGovernor, daoTimelock, id);
        if (until > heldUntil) heldUntil = until;
        if (overrule && (stage == Stage.Dispute || stage == Stage.Appealable)) overruleFiled = true;
        emit DaoProposalRegistered(id, overrule, until);
    }

    function heldByDao() public view returns (bool) {
        return block.timestamp <= heldUntil;
    }

    /// The DAO closes the project, at any time before it closes by itself. Backers get back what the
    /// project still holds for them, less the platform fee: everything before the dispute window has
    /// closed, and the disputed shares after it (the undisputed ones are the contractor's by then).
    /// Deposits go back in full to both sides. A project that has run its course by the clock (its
    /// duration ended, its disputes conceded, its arbiter timed out, its ruling past appeal) has closed
    /// by itself, whether or not anyone has called it since: the veto does nothing.
    function daoVeto() public {
        require(msg.sender == daoTimelock, "Only the DAO Timelock can veto a project.");
        _advance();
        if (stage == Stage.Closed) return; // closed already, or it had run its course by the time this landed
        vetoFeeBps = terms.platformFeeBps;
        stage = Stage.Closed;
        disputeResolution = 0;
        // The platform fee on the refund goes to the treasury, so a vetoed project still costs something
        uint refunded = (immediateReleased == 0 ? totalImmediate : 0) + (reviewSettled ? totalDisputed : totalLocked);
        uint fee = refunded * vetoFeeBps / 10000;
        _pay(IGovernedEconomy(address(economy)).registryAddress(), fee);
        _pay(contractor, contractorDeposit);
        emit VetoedByDao(msg.sender);
    }

    // ----- Payouts -----

    // Every payout that accrues reputation pays the platform fee to the treasury first, and only those
    // do (the immediate portions paid at signing accrue none and pay none). The fee rounds up, so no
    // payout is small enough to accrue reputation for nothing.
    // Returns the amount the payee actually received.
    function _payWithFees(address payee, uint amount, bool withAuthorFee) private returns (uint) {
        uint platformFee = (amount * terms.platformFeeBps + 9999) / 10000;
        uint remainder = amount - platformFee;
        uint authorFee = withAuthorFee ? (remainder * terms.authorFeeBps) / 10000 : 0;
        uint net = remainder - authorFee;

        _pay(IGovernedEconomy(address(economy)).registryAddress(), platformFee);
        if (authorFee > 0) {
            economy.updateEarnings(author, authorFee, _currency());
            _pay(author, authorFee);
            emit AuthorPaid(author, authorFee);
        }
        if (net > 0) {
            economy.updateEarnings(payee, net, _currency());
            _pay(payee, net);
        }
        return net;
    }

    function _payContractor(uint amount) private returns (uint) {
        return _payWithFees(contractor, amount, true);
    }

    /// What this project couldn't pay the sender when it was due
    function claimOwed() external {
        payOwed(msg.sender);
    }

    /// Anyone can send a payee what the project owes it: a payee that can't call (the DAO's treasury)
    /// is paid once it can be
    function payOwed(address payee) public {
        uint amount = owed[payee];
        require(amount > 0, "Nothing owed");
        owed[payee] = 0;
        _send(payee, amount);
        emit OwedClaimed(payee, amount);
    }

    /// The contractor takes what is theirs so far: the undisputed shares once the dispute window has
    /// closed, and their part of the disputed ones once those are ruled on
    function withdrawAsContractor() public {
        require(msg.sender == contractor, "Only the contractor can withdraw.");
        _advance();

        uint256 amountToPay = availableToContractor;
        require(amountToPay > 0, "Nothing to withdraw");
        availableToContractor = 0;

        uint paid = _payContractor(amountToPay);
        emit ContractorPaid(contractor, paid);
    }

    // What a backer gets back of their contribution from a closed project
    function _contributionExit(address contributor) internal view returns (uint exitAmount) {
        Contribution memory contrib = contributions[contributor];
        // If the contract was never signed (e.g. vetoed while pending), immediate funds were never released
        exitAmount = immediateReleased == 0 ? contrib.immediate : 0;
        if (!reviewSettled) {
            // Closed before the dispute window paid anyone: cancelled, expired or vetoed
            exitAmount += contrib.locked;
        } else if (disputing[contributor]) {
            exitAmount += (contrib.locked * (100 - disputeResolution)) / 100;
        }
        if (vetoFeeBps > 0) exitAmount = exitAmount * (10000 - vetoFeeBps) / 10000;
    }

    // What a disputing backer gets back of their deposit: all of it unless a ruling charged the fee
    function _depositRefund(address contributor) internal view returns (uint) {
        uint deposit = depositOf[contributor];
        return feeCharged ? (deposit * (100 - disputeResolution)) / 100 : deposit;
    }

    /// What a backer spent on this project, for the reputation ledger: their locked share and their
    /// deposit, less what came back (and what a veto kept of a refund). An immediate portion paid to
    /// the contractor is not counted: it earns nobody reputation. Zero until the backer's share is
    /// settled, which for an undisputed share is when the dispute window closes (by the clock,
    /// whether or not anyone has touched the project since).
    function spentBy(address contributor) external view returns (uint) {
        Contribution memory contrib = contributions[contributor];
        if (stage == Stage.Closed) {
            uint advanced = immediateReleased == 0 ? 0 : contrib.immediate;
            return contrib.total - advanced - _contributionExit(contributor)
                + depositOf[contributor] - _depositRefund(contributor);
        }
        if ((reviewSettled || reviewOver()) && !disputing[contributor]) return contrib.locked;
        return 0;
    }

    function withdrawAsContributor() public {
        _advance();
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
            exitAmount = _contributionExit(msg.sender) + _depositRefund(msg.sender);
        }

        _send(msg.sender, exitAmount);
        emit ContributorWithdrawn(msg.sender, exitAmount);
    }
}
