// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {FaultProofVM} from "./FaultProofVM.sol";
import {ExecutionTraceLib} from "./ExecutionTraceLib.sol";

interface IBondManager {
    function lockBond(address party, uint256 disputeId) external payable;
    function lockStakeBond(address party, uint256 disputeId) external;
    function slashBond(address loser, uint256 disputeId) external returns (uint256 winnerShare);
    function refundBond(address party, uint256 disputeId) external;
    function rewardWinner(address winner, uint256 disputeId, uint256 amount) external;
    function bondAmount() external view returns (uint256);
}

interface IFaultProofVM {
    function verifyStep(bytes32 preHash, bytes32 postHash, FaultProofVM.TransitionClaim calldata claim)
        external returns (bool valid, string memory reason);
}

interface ICannonFaultProofVM {
    function verifyStep(
        bytes32 expectedPreState,
        bytes32 expectedPostState,
        bytes calldata stateData,
        bytes calldata proof,
        bytes32 localContext
    ) external returns (bool);
}

interface IBridgeFacet {
    function invalidateBatch(uint256 batchNumber) external;
    function notifyBatchDisputeStarted(uint256 batchNumber) external;
    function notifyBatchDisputeResolved(uint256 batchNumber, bool invalidated) external;
}

interface IStateCommitmentFacet {
    function getStateCommitment(uint256 batchNumber) external view returns (
        uint256 l2StartBlock,
        uint256 l2EndBlock,
        bytes32 preStateRoot,
        bytes32 postStateRoot,
        bytes32 transactionsRoot,
        bytes32 withdrawalsRoot,
        uint256 timestamp,
        address sequencer,
        bool exists
    );
    function getBatchExecutionTrace(uint256 batchNumber) external view returns (
        uint8 faultProofVersion,
        bytes32 executionTraceRoot,
        uint64 executionTraceLength,
        bytes32 programPrestate,
        bytes32 localContext
    );
}

interface IChallengePeriod {
    function recordBatchDisputed() external;
}

/**
 * @title DisputeGame
 * @author TeQoin
 * @notice Interactive bisection fraud proof protocol.
 *
 * Lifecycle:
 *   1. startDispute()    — challenger posts bond, dispute begins
 *   2. respondBisection() — parties alternate narrowing the range
 *   3. resolveDispute()   — single step verified by FaultProofVM
 *   4. timeout()          — forfeit if party doesn't respond in time
 *
 * The dispute narrows N transactions to 1 in log2(N) rounds.
 * Each round, the active party must claim a state root at the midpoint.
 * When range = 1, FaultProofVM verifies the single step.
 */
contract DisputeGame {

    // ═══════════════════════════════════════════════════════
    // TYPES
    // ═══════════════════════════════════════════════════════

    enum DisputeStatus {
        NONE,
        BISECTING,       // Parties are bisecting
        RESOLVED_CHALLENGER_WIN,
        RESOLVED_DEFENDER_WIN,
        TIMEOUT_CHALLENGER_WIN,
        TIMEOUT_DEFENDER_WIN
    }

    enum Turn {
        CHALLENGER,
        DEFENDER
    }

    struct Dispute {
        uint256 batchNumber;
        address challenger;
        address defender;          // sequencer who submitted the batch
        DisputeStatus status;
        Turn currentTurn;

        // Bisection range
        uint256 rangeStart;        // first step in dispute
        uint256 rangeEnd;          // last step in dispute
        uint256 agreedStep;        // highest step both parties agree on
        bytes32 agreedStateRoot;   // state root both agree on at agreedStep

        // Claims
        bytes32 challengerClaim;   // challenger's claimed state at disputed point
        bytes32 defenderClaim;     // defender's claimed state at disputed point
        uint256 disputedStep;      // the step currently being disputed
        bytes32 defenderMidClaim;  // defender midpoint claim awaiting challenger response
        uint256 pendingMidStep;    // midpoint both parties must answer for this round
        bytes32 defenderTraceRoot;
        bytes32 challengerTraceRoot;
        uint64 executionTraceLength;

        // Timing
        uint256 createdAt;
        uint256 lastActionAt;
        uint256 roundCount;
    }

    // ═══════════════════════════════════════════════════════
    // STATE
    // ═══════════════════════════════════════════════════════

    IBondManager public bondManager;
    IFaultProofVM public faultProofVM;
    address public diamond;         // Diamond proxy for state commitments and invalidation
    address public challengePeriod; // Optional authenticated stats sink
    address public owner;
    ICannonFaultProofVM public cannonFaultProofVM;
    address public pendingCannonFaultProofVM;
    uint256 public pendingCannonFaultProofVMActivation;
    uint256 public constant CANNON_VERIFIER_UPDATE_DELAY = 2 days;

    /// @notice Time limit per response (seconds)
    uint256 public responseTimeout;

    /// @notice Maximum concurrent disputes per batch
    uint256 public maxDisputesPerBatch;

    /// @notice Dispute counter
    uint256 public nextDisputeId;

    /// @notice All disputes
    mapping(uint256 => Dispute) public disputes;

    /// @notice Active dispute count per batch
    mapping(uint256 => uint256) public activeDisputeCount;

    /// @notice Whether a batch has been proven fraudulent
    mapping(uint256 => bool) public batchProvenFraudulent;

    // ═══════════════════════════════════════════════════════
    // EVENTS
    // ═══════════════════════════════════════════════════════

    event DisputeStarted(
        uint256 indexed disputeId,
        uint256 indexed batchNumber,
        address indexed challenger,
        address defender
    );

    event BisectionStep(
        uint256 indexed disputeId,
        Turn turn,
        uint256 step,
        bytes32 claimedStateRoot,
        uint256 roundCount
    );

    event DisputeResolved(
        uint256 indexed disputeId,
        DisputeStatus status,
        address winner,
        address loser
    );
    event CannonFaultProofVMUpdated(address indexed oldVerifier, address indexed newVerifier);
    event CannonFaultProofVMUpdateScheduled(address indexed verifier, uint256 activationTime);
    event CannonFaultProofVMUpdateCancelled(address indexed verifier);

    event DisputeTimedOut(
        uint256 indexed disputeId,
        Turn timedOutParty
    );

    event DisputeSegmentUpdated(
        uint256 indexed disputeId,
        uint256 rangeStart,
        uint256 rangeEnd,
        bytes32 agreedStartRoot,
        bytes32 challengerEndRoot,
        bytes32 defenderEndRoot
    );

    // ═══════════════════════════════════════════════════════
    // ERRORS
    // ═══════════════════════════════════════════════════════

    error OnlyOwner();
    error DisputeNotFound();
    error DisputeNotActive();
    error NotYourTurn();
    error BatchNotFound();
    error BatchAlreadyFraudulent();
    error TooManyDisputes();
    error TimeoutNotReached();
    error TimeoutAlreadyPassed();
    error RangeNotNarrowedToOne();
    error InsufficientBond();
    error CannotDisputeOwnBatch();
    error ZeroAddress();
    error InvalidClaim();
    error RangeAlreadyNarrowed();
    error InvalidMidpoint();
    error AuthenticatedTraceRequired();
    error LegacyDisputeNotAllowed();
    error InvalidTraceProof();
    error TraceLengthMismatch();
    error CannonVerifierNotConfigured();
    error CannonVerifierAlreadyConfigured();
    error CannonVerifierUpdateNotReady();
    error NoPendingCannonVerifier();

    // ═══════════════════════════════════════════════════════
    // CONSTRUCTOR
    // ═══════════════════════════════════════════════════════

    constructor(
        address _bondManager,
        address _faultProofVM,
        address _diamond,
        uint256 _responseTimeout,
        uint256 _maxDisputesPerBatch
    ) {
        if (_bondManager == address(0) || _faultProofVM == address(0) || _diamond == address(0)) {
            revert ZeroAddress();
        }
        bondManager = IBondManager(_bondManager);
        faultProofVM = IFaultProofVM(_faultProofVM);
        diamond = _diamond;
        responseTimeout = _responseTimeout;
        maxDisputesPerBatch = _maxDisputesPerBatch;
        owner = msg.sender;
        nextDisputeId = 1;
    }

    // ═══════════════════════════════════════════════════════
    // START DISPUTE
    // ═══════════════════════════════════════════════════════

    /**
     * @notice Start a dispute against a specific batch.
     *         Challenger must send exactly bondAmount in ETH.
     *         The challenger claims the postStateRoot is wrong.
     *
     * @param _batchNumber       Batch to dispute
     * @param _challengerPostRoot Challenger's claimed correct postStateRoot
     */
    function startDispute(
        uint256 _batchNumber,
        bytes32 _challengerPostRoot
    ) external payable returns (uint256 disputeId) {
        (uint8 fpVersion,,,,) = IStateCommitmentFacet(diamond).getBatchExecutionTrace(_batchNumber);
        if (fpVersion != 0) revert LegacyDisputeNotAllowed();
        return _startDispute(_batchNumber, _challengerPostRoot, bytes32(0), bytes32(0), 0);
    }

    function startDisputeAuthenticated(
        uint256 _batchNumber,
        bytes32 _challengerPostRoot,
        bytes32 _challengerTraceRoot,
        bytes32[] calldata _defenderStartProof,
        bytes32[] calldata _defenderEndProof,
        bytes32[] calldata _challengerStartProof,
        bytes32[] calldata _challengerEndProof
    ) external payable returns (uint256 disputeId) {
        (
            ,
            ,
            bytes32 preStateRoot,
            bytes32 defenderPostRoot,
            ,
            ,
            ,
            ,

        ) = IStateCommitmentFacet(diamond).getStateCommitment(_batchNumber);

        (uint8 fpVersion, bytes32 defenderTraceRoot, uint64 traceLength,,) =
            IStateCommitmentFacet(diamond).getBatchExecutionTrace(_batchNumber);
        if (fpVersion != 1 || defenderTraceRoot == bytes32(0) || traceLength <= 1) {
            revert AuthenticatedTraceRequired();
        }
        uint64 endStep = traceLength - 1;
        if (!ExecutionTraceLib.verifyV1(0, preStateRoot, _defenderStartProof, defenderTraceRoot, traceLength)) {
            revert InvalidTraceProof();
        }
        if (!ExecutionTraceLib.verifyV1(endStep, defenderPostRoot, _defenderEndProof, defenderTraceRoot, traceLength)) {
            revert InvalidTraceProof();
        }
        if (!ExecutionTraceLib.verifyV1(0, preStateRoot, _challengerStartProof, _challengerTraceRoot, traceLength)) {
            revert InvalidTraceProof();
        }
        if (!ExecutionTraceLib.verifyV1(endStep, _challengerPostRoot, _challengerEndProof, _challengerTraceRoot, traceLength)) {
            revert InvalidTraceProof();
        }
        return _startDispute(_batchNumber, _challengerPostRoot, defenderTraceRoot, _challengerTraceRoot, traceLength);
    }

    function _startDispute(
        uint256 _batchNumber,
        bytes32 _challengerPostRoot,
        bytes32 _defenderTraceRoot,
        bytes32 _challengerTraceRoot,
        uint64 _traceLength
    ) internal returns (uint256 disputeId) {
        (
            uint256 startBlock,
            uint256 endBlock,
            bytes32 preStateRoot,
            bytes32 defenderPostRoot,
            ,
            ,
            ,
            address batchSequencer,
            bool exists
        ) = IStateCommitmentFacet(diamond).getStateCommitment(_batchNumber);

        if (!exists) revert BatchNotFound();
        if (batchProvenFraudulent[_batchNumber]) revert BatchAlreadyFraudulent();
        if (activeDisputeCount[_batchNumber] >= maxDisputesPerBatch) revert TooManyDisputes();
        if (_challengerPostRoot == bytes32(0) || _challengerPostRoot == defenderPostRoot) {
            revert InvalidClaim();
        }

        // Can't dispute your own batch
        if (msg.sender == batchSequencer) revert CannotDisputeOwnBatch();

        // Post bond
        uint256 requiredBond = bondManager.bondAmount();
        if (msg.value != requiredBond) revert InsufficientBond();

        disputeId = nextDisputeId++;

        bondManager.lockBond{value: msg.value}(msg.sender, disputeId);
        bondManager.lockStakeBond(batchSequencer, disputeId);

        // The total steps = number of L2 blocks in batch
        // (simplified: 1 step per block, real system would use transaction count)
        uint256 totalSteps = _traceLength == 0 ? endBlock - startBlock + 1 : uint256(_traceLength) - 1;

        disputes[disputeId] = Dispute({
            batchNumber: _batchNumber,
            challenger: msg.sender,
            defender: batchSequencer,
            status: DisputeStatus.BISECTING,
            currentTurn: Turn.DEFENDER,  // Defender responds first
            rangeStart: 0,
            rangeEnd: totalSteps,
            agreedStep: 0,
            agreedStateRoot: preStateRoot,
            challengerClaim: _challengerPostRoot,
            defenderClaim: defenderPostRoot,
            disputedStep: totalSteps,
            defenderMidClaim: bytes32(0),
            pendingMidStep: 0,
            defenderTraceRoot: _defenderTraceRoot,
            challengerTraceRoot: _challengerTraceRoot,
            executionTraceLength: _traceLength,
            createdAt: block.timestamp,
            lastActionAt: block.timestamp,
            roundCount: 0
        });

        activeDisputeCount[_batchNumber]++;
        IBridgeFacet(diamond).notifyBatchDisputeStarted(_batchNumber);
        if (challengePeriod != address(0)) {
            IChallengePeriod(challengePeriod).recordBatchDisputed();
        }

        emit DisputeStarted(disputeId, _batchNumber, msg.sender, batchSequencer);
    }

    // ═══════════════════════════════════════════════════════
    // BISECTION
    // ═══════════════════════════════════════════════════════

    /**
     * @notice Respond in a bisection round.
     *         The active party claims a state root at the midpoint.
     *         This narrows the disputed range by half each round.
     *
     * @param _disputeId         Dispute to respond to
     * @param _claimedStateRoot  State root claimed at the midpoint
     */
    function respondBisection(
        uint256 _disputeId,
        bytes32 _claimedStateRoot
    ) external {
        Dispute storage d = disputes[_disputeId];
        if (d.executionTraceLength != 0) revert AuthenticatedTraceRequired();
        _respondBisection(_disputeId, _claimedStateRoot);
    }

    function respondBisectionAuthenticated(
        uint256 _disputeId,
        bytes32 _claimedStateRoot,
        bytes32[] calldata _proof
    ) external {
        Dispute storage d = disputes[_disputeId];
        if (d.executionTraceLength == 0) revert AuthenticatedTraceRequired();
        if (d.rangeEnd - d.rangeStart <= 1) revert RangeAlreadyNarrowed();
        uint256 midStep = (d.rangeStart + d.rangeEnd) / 2;
        if (midStep > type(uint64).max) revert InvalidMidpoint();
        bytes32 root = d.currentTurn == Turn.DEFENDER ? d.defenderTraceRoot : d.challengerTraceRoot;
        if (!ExecutionTraceLib.verifyV1(uint64(midStep), _claimedStateRoot, _proof, root, d.executionTraceLength)) {
            revert InvalidTraceProof();
        }
        _respondBisection(_disputeId, _claimedStateRoot);
    }

    function _respondBisection(uint256 _disputeId, bytes32 _claimedStateRoot) internal {
        Dispute storage d = disputes[_disputeId];
        if (d.status != DisputeStatus.BISECTING) revert DisputeNotActive();
        if (_claimedStateRoot == bytes32(0)) revert InvalidClaim();

        // Check it's the caller's turn
        address expectedResponder = d.currentTurn == Turn.DEFENDER ? d.defender : d.challenger;
        if (msg.sender != expectedResponder) revert NotYourTurn();

        // Check timeout hasn't passed
        if (block.timestamp > d.lastActionAt + responseTimeout) revert TimeoutAlreadyPassed();

        if (d.rangeEnd - d.rangeStart <= 1) revert RangeAlreadyNarrowed();

        // Midpoint is strictly inside the current segment. The terminal
        // one-step segment is resolved directly and is never bisected again.
        uint256 midStep = (d.rangeStart + d.rangeEnd) / 2;
        if (midStep <= d.rangeStart || midStep >= d.rangeEnd) revert InvalidMidpoint();

        if (d.currentTurn == Turn.DEFENDER) {
            d.defenderMidClaim = _claimedStateRoot;
            d.pendingMidStep = midStep;
        } else {
            if (d.pendingMidStep != midStep || d.defenderMidClaim == bytes32(0)) revert InvalidMidpoint();
        }

        d.disputedStep = midStep;

        // If both parties have now responded for this range, narrow it
        // The responding party's claim for the midpoint determines agreement
        // If they agree at midpoint: dispute is in upper half
        // If they disagree at midpoint: dispute is in lower half

        // For simplicity in this version: alternate narrows range
        if (d.currentTurn == Turn.DEFENDER) {
            // Defender claimed midpoint state. Now challenger must respond.
            d.currentTurn = Turn.CHALLENGER;
        } else {
            // Challenger responded. Check if they agree at midpoint.
            if (_claimedStateRoot == d.defenderMidClaim) {
                // Agree at midpoint → dispute in upper half
                d.rangeStart = midStep;
                d.agreedStep = midStep;
                d.agreedStateRoot = d.defenderMidClaim;
            } else {
                // Disagree at midpoint → dispute in lower half
                d.rangeEnd = midStep;
                d.challengerClaim = _claimedStateRoot;
                d.defenderClaim = d.defenderMidClaim;
            }
            d.defenderMidClaim = bytes32(0);
            d.pendingMidStep = 0;
            d.currentTurn = Turn.DEFENDER;
            d.roundCount++;
            emit DisputeSegmentUpdated(
                _disputeId,
                d.rangeStart,
                d.rangeEnd,
                d.agreedStateRoot,
                d.challengerClaim,
                d.defenderClaim
            );
        }

        d.lastActionAt = block.timestamp;

        emit BisectionStep(_disputeId, d.currentTurn, midStep, _claimedStateRoot, d.roundCount);
    }

    // ═══════════════════════════════════════════════════════
    // RESOLUTION
    // ═══════════════════════════════════════════════════════

    /**
     * @notice Resolve the dispute after bisection narrows to a single step.
     *         Calls FaultProofVM to verify the disputed step.
     *
     * @param _disputeId  Dispute to resolve
     * @param _claim      The state transition claim for the single disputed step
     */
    function resolveDispute(
        uint256 _disputeId,
        FaultProofVM.TransitionClaim calldata _claim
    ) external {
        Dispute storage d = disputes[_disputeId];
        if (d.status != DisputeStatus.BISECTING) revert DisputeNotActive();
        if (d.executionTraceLength != 0) revert AuthenticatedTraceRequired();

        // Range must be narrowed to 1 step
        if (d.rangeEnd - d.rangeStart > 1) revert RangeNotNarrowedToOne();

        // Call FaultProofVM to verify
        (bool valid, ) = faultProofVM.verifyStep(
            d.agreedStateRoot,    // pre-state both parties agreed on
            d.defenderClaim,      // defender's claimed post-state
            _claim
        );

        if (valid) {
            // Defender (sequencer) was correct
            _resolveInFavorOf(d, _disputeId, d.defender, d.challenger, DisputeStatus.RESOLVED_DEFENDER_WIN);
            IBridgeFacet(diamond).notifyBatchDisputeResolved(d.batchNumber, false);
        } else {
            // Challenger was correct — sequencer lied
            _resolveInFavorOf(d, _disputeId, d.challenger, d.defender, DisputeStatus.RESOLVED_CHALLENGER_WIN);
            _invalidateBatch(d.batchNumber);
            IBridgeFacet(diamond).notifyBatchDisputeResolved(d.batchNumber, true);
        }
    }

    /// @notice Configure the Cannon adapter. The adapter itself permanently
    ///         binds its caller to this dispute game and its MIPS state version.
    function setCannonFaultProofVM(address verifier) external {
        if (msg.sender != owner) revert OnlyOwner();
        if (verifier == address(0)) revert ZeroAddress();
        if (address(cannonFaultProofVM) != address(0)) revert CannonVerifierAlreadyConfigured();
        cannonFaultProofVM = ICannonFaultProofVM(verifier);
        emit CannonFaultProofVMUpdated(address(0), verifier);
    }

    function scheduleCannonFaultProofVMUpdate(address verifier) external {
        if (msg.sender != owner) revert OnlyOwner();
        if (verifier == address(0)) revert ZeroAddress();
        pendingCannonFaultProofVM = verifier;
        pendingCannonFaultProofVMActivation = block.timestamp + CANNON_VERIFIER_UPDATE_DELAY;
        emit CannonFaultProofVMUpdateScheduled(verifier, pendingCannonFaultProofVMActivation);
    }

    function executeCannonFaultProofVMUpdate() external {
        if (msg.sender != owner) revert OnlyOwner();
        address verifier = pendingCannonFaultProofVM;
        if (verifier == address(0)) revert NoPendingCannonVerifier();
        if (block.timestamp < pendingCannonFaultProofVMActivation) revert CannonVerifierUpdateNotReady();
        address oldVerifier = address(cannonFaultProofVM);
        pendingCannonFaultProofVM = address(0);
        pendingCannonFaultProofVMActivation = 0;
        cannonFaultProofVM = ICannonFaultProofVM(verifier);
        emit CannonFaultProofVMUpdated(oldVerifier, verifier);
    }

    function cancelCannonFaultProofVMUpdate() external {
        if (msg.sender != owner) revert OnlyOwner();
        address verifier = pendingCannonFaultProofVM;
        if (verifier == address(0)) revert NoPendingCannonVerifier();
        pendingCannonFaultProofVM = address(0);
        pendingCannonFaultProofVMActivation = 0;
        emit CannonFaultProofVMUpdateCancelled(verifier);
    }

    /// @notice Resolve a one-instruction Cannon segment using the authenticated
    ///         local oracle context committed atomically with the batch.
    function resolveDisputeAuthenticated(
        uint256 _disputeId,
        bytes calldata _stateData,
        bytes calldata _proof
    ) external {
        Dispute storage d = disputes[_disputeId];
        if (d.status != DisputeStatus.BISECTING) revert DisputeNotActive();
        if (d.executionTraceLength == 0) revert AuthenticatedTraceRequired();
        if (d.rangeEnd - d.rangeStart != 1) revert RangeNotNarrowedToOne();
        if (address(cannonFaultProofVM) == address(0)) revert CannonVerifierNotConfigured();

        (uint8 version,,,, bytes32 localContext) =
            IStateCommitmentFacet(diamond).getBatchExecutionTrace(d.batchNumber);
        if (version != 1 || localContext == bytes32(0)) revert AuthenticatedTraceRequired();

        bool valid = cannonFaultProofVM.verifyStep(
            d.agreedStateRoot,
            d.defenderClaim,
            _stateData,
            _proof,
            localContext
        );
        if (valid) {
            _resolveInFavorOf(d, _disputeId, d.defender, d.challenger, DisputeStatus.RESOLVED_DEFENDER_WIN);
            IBridgeFacet(diamond).notifyBatchDisputeResolved(d.batchNumber, false);
        } else {
            _resolveInFavorOf(d, _disputeId, d.challenger, d.defender, DisputeStatus.RESOLVED_CHALLENGER_WIN);
            _invalidateBatch(d.batchNumber);
            IBridgeFacet(diamond).notifyBatchDisputeResolved(d.batchNumber, true);
        }
    }

    // ═══════════════════════════════════════════════════════
    // TIMEOUT
    // ═══════════════════════════════════════════════════════

    /**
     * @notice Claim timeout if the other party didn't respond in time.
     *         Anyone can call this to enforce the timeout.
     */
    function timeout(uint256 _disputeId) external {
        Dispute storage d = disputes[_disputeId];
        if (d.status != DisputeStatus.BISECTING) revert DisputeNotActive();
        if (block.timestamp <= d.lastActionAt + responseTimeout) revert TimeoutNotReached();

        if (d.currentTurn == Turn.DEFENDER) {
            // Defender timed out → challenger wins
            _resolveInFavorOf(d, _disputeId, d.challenger, d.defender, DisputeStatus.TIMEOUT_CHALLENGER_WIN);
            _invalidateBatch(d.batchNumber);
            IBridgeFacet(diamond).notifyBatchDisputeResolved(d.batchNumber, true);
            emit DisputeTimedOut(_disputeId, Turn.DEFENDER);
        } else {
            // Challenger timed out → defender wins
            _resolveInFavorOf(d, _disputeId, d.defender, d.challenger, DisputeStatus.TIMEOUT_DEFENDER_WIN);
            IBridgeFacet(diamond).notifyBatchDisputeResolved(d.batchNumber, false);
            emit DisputeTimedOut(_disputeId, Turn.CHALLENGER);
        }
    }

    // ═══════════════════════════════════════════════════════
    // INTERNAL
    // ═══════════════════════════════════════════════════════

    function _resolveInFavorOf(
        Dispute storage d,
        uint256 _disputeId,
        address _winner,
        address _loser,
        DisputeStatus _status
    ) internal {
        d.status = _status;
        activeDisputeCount[d.batchNumber]--;

        // Slash loser's bond and reward winner
        uint256 reward = bondManager.slashBond(_loser, _disputeId);
        bondManager.refundBond(_winner, _disputeId);
        bondManager.rewardWinner(_winner, _disputeId, reward);

        emit DisputeResolved(_disputeId, _status, _winner, _loser);
    }

    function _invalidateBatch(uint256 _batchNumber) internal {
        batchProvenFraudulent[_batchNumber] = true;
    }

    // ═══════════════════════════════════════════════════════
    // VIEWS
    // ═══════════════════════════════════════════════════════

    function getDispute(uint256 _disputeId) external view returns (
        uint256 batchNumber, address challenger, address defender,
        DisputeStatus status, Turn currentTurn,
        uint256 rangeStart, uint256 rangeEnd,
        uint256 roundCount, uint256 lastActionAt
    ) {
        Dispute memory d = disputes[_disputeId];
        return (d.batchNumber, d.challenger, d.defender, d.status, d.currentTurn,
                d.rangeStart, d.rangeEnd, d.roundCount, d.lastActionAt);
    }

    function getDisputeCount() external view returns (uint256) {
        return nextDisputeId - 1;
    }

    function isDisputeActive(uint256 _disputeId) external view returns (bool) {
        return disputes[_disputeId].status == DisputeStatus.BISECTING;
    }

    function hasTimedOut(uint256 _disputeId) external view returns (bool) {
        Dispute memory d = disputes[_disputeId];
        return d.status == DisputeStatus.BISECTING &&
               block.timestamp > d.lastActionAt + responseTimeout;
    }

    // ═══════════════════════════════════════════════════════
    // ADMIN
    // ═══════════════════════════════════════════════════════

    function setResponseTimeout(uint256 _timeout) external {
        require(msg.sender == owner, "Only owner");
        responseTimeout = _timeout;
    }

    function setMaxDisputesPerBatch(uint256 _max) external {
        require(msg.sender == owner, "Only owner");
        maxDisputesPerBatch = _max;
    }

    function setChallengePeriod(address _challengePeriod) external {
        require(msg.sender == owner, "Only owner");
        challengePeriod = _challengePeriod;
    }

    function transferOwnership(address _newOwner) external {
        require(msg.sender == owner, "Only owner");
        if (_newOwner == address(0)) revert ZeroAddress();
        owner = _newOwner;
    }
}
