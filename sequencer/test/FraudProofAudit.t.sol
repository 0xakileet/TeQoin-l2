// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {BondManager} from "../src/contracts/fraudproof/BondManager.sol";
import {ChallengePeriod} from "../src/contracts/fraudproof/ChallengePeriod.sol";
import {DisputeGame} from "../src/contracts/fraudproof/DisputeGame.sol";
import {FaultProofVM} from "../src/contracts/fraudproof/FaultProofVM.sol";
import {CannonFaultProofVM} from "../src/contracts/fraudproof/CannonFaultProofVM.sol";
import {SequencerFacetV3} from "../src/contracts/fraudproof/SequencerFacetV3.sol";
import {LibAppStorage} from "../src/contracts/diamond/libraries/LibAppStorage.sol";
import {LibDiamond} from "../src/contracts/diamond/libraries/LibDiamond.sol";

interface Vm {
    function expectRevert() external;
    function expectRevert(bytes4 selector) external;
    function prank(address msgSender) external;
    function deal(address who, uint256 amount) external;
    function warp(uint256 newTimestamp) external;
}

contract CommitmentMock {
    struct Commitment {
        uint256 l2StartBlock;
        uint256 l2EndBlock;
        bytes32 preStateRoot;
        bytes32 postStateRoot;
        bytes32 transactionsRoot;
        bytes32 withdrawalsRoot;
        uint256 timestamp;
        address sequencer;
        bool exists;
    }

    mapping(uint256 => Commitment) public commitments;
    mapping(uint256 => bool) public invalidated;
    mapping(uint256 => uint256) public activeDisputes;
    mapping(uint256 => uint256) public challengeDeadline;
    mapping(uint256 => uint8) public faultProofVersion;
    mapping(uint256 => bytes32) public executionTraceRoot;
    mapping(uint256 => uint64) public executionTraceLength;
    mapping(uint256 => bytes32) public programPrestate;
    mapping(uint256 => bytes32) public localContext;

    function setCommitment(
        uint256 batchNumber,
        uint256 l2StartBlock,
        uint256 l2EndBlock,
        bytes32 preStateRoot,
        bytes32 postStateRoot,
        address sequencer
    ) external {
        commitments[batchNumber] = Commitment({
            l2StartBlock: l2StartBlock,
            l2EndBlock: l2EndBlock,
            preStateRoot: preStateRoot,
            postStateRoot: postStateRoot,
            transactionsRoot: keccak256("tx-root"),
            withdrawalsRoot: keccak256("wd-root"),
            timestamp: block.timestamp,
            sequencer: sequencer,
            exists: true
        });
        challengeDeadline[batchNumber] = block.timestamp + 7 days;
    }

    function setExecutionTrace(
        uint256 batchNumber,
        uint8 version,
        bytes32 traceRoot,
        uint64 traceLength,
        bytes32 prestate,
        bytes32 context
    ) external {
        faultProofVersion[batchNumber] = version;
        executionTraceRoot[batchNumber] = traceRoot;
        executionTraceLength[batchNumber] = traceLength;
        programPrestate[batchNumber] = prestate;
        localContext[batchNumber] = context;
    }

    function getBatchExecutionTrace(uint256 batchNumber) external view returns (
        uint8 version,
        bytes32 traceRoot,
        uint64 traceLength,
        bytes32 prestate,
        bytes32 context
    ) {
        return (
            faultProofVersion[batchNumber],
            executionTraceRoot[batchNumber],
            executionTraceLength[batchNumber],
            programPrestate[batchNumber],
            localContext[batchNumber]
        );
    }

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
    ) {
        Commitment memory c = commitments[batchNumber];
        return (
            c.l2StartBlock,
            c.l2EndBlock,
            c.preStateRoot,
            c.postStateRoot,
            c.transactionsRoot,
            c.withdrawalsRoot,
            c.timestamp,
            c.sequencer,
            c.exists
        );
    }

    function invalidateBatch(uint256 batchNumber) external {
        invalidated[batchNumber] = true;
    }

    function notifyBatchDisputeStarted(uint256 batchNumber) external {
        require(commitments[batchNumber].exists, "batch missing");
        require(block.timestamp < challengeDeadline[batchNumber], "challenge expired");
        activeDisputes[batchNumber]++;
    }

    function notifyBatchDisputeResolved(uint256 batchNumber, bool isInvalidated) external {
        require(activeDisputes[batchNumber] > 0, "no active dispute");
        activeDisputes[batchNumber]--;
        if (isInvalidated) invalidated[batchNumber] = true;
    }
}

contract AuditMips64Mock {
    uint256 public constant stateVersion = 8;
    bytes32 public postState;

    function setPostState(bytes32 value) external {
        postState = value;
    }

    function step(bytes calldata, bytes calldata, bytes32) external view returns (bytes32) {
        return postState;
    }
}

contract SequencerFacetV3Harness is SequencerFacetV3 {
    function harnessSetOwner(address owner) external {
        LibDiamond.setContractOwner(owner);
    }

    function harnessSetCursor(uint256 batchNumber, uint256 l2BlockNumber, bytes32 withdrawalRoot) external {
        LibAppStorage.AppStorage storage s = LibAppStorage.appStorage();
        s.latestBatchNumber = batchNumber;
        s.latestL2Block = l2BlockNumber;
        s.batchWithdrawalRoots[batchNumber] = withdrawalRoot;
    }

    function harnessSetSequencer(address sequencer, bool active) external {
        LibAppStorage.AppStorage storage s = LibAppStorage.appStorage();
        s.sequencers[sequencer].operator = sequencer;
        s.sequencers[sequencer].isActive = active;
    }
}

contract FraudProofAuditTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address private owner = address(0xA11CE);
    address private challenger = address(0xC0FFEE);
    address private defender = address(0xD0D0);
    address private treasury = address(0x7E);

    uint256 private constant BOND = 1 ether;

    BondManager private bonds;
    FaultProofVM private fpvm;
    CommitmentMock private diamond;
    DisputeGame private disputes;

    function setUp() public {
        vm.deal(owner, 100 ether);
        vm.deal(challenger, 100 ether);
        vm.deal(defender, 100 ether);

        vm.prank(owner);
        bonds = new BondManager(BOND, treasury, 1_000);

        fpvm = new FaultProofVM();
        diamond = new CommitmentMock();

        disputes = new DisputeGame(address(bonds), address(fpvm), address(diamond), 1 days, 4);

        vm.prank(owner);
        bonds.setDisputeGame(address(disputes));
        fpvm.setDisputeGame(address(disputes));

        vm.prank(defender);
        bonds.depositSequencerStake{value: 3 ether}(defender);
    }

    function testBondManagerRejectsProtocolShareOver100Percent() public {
        vm.expectRevert(BondManager.InvalidProtocolShare.selector);
        new BondManager(BOND, treasury, 10_001);
    }

    function testDisputeRequiresDefenderStake() public {
        (bytes32 preHash, bytes32 postHash,) = _validEthTransferClaim();
        diamond.setCommitment(1, 1, 1, preHash, postHash, address(0xBADDEF));

        vm.prank(challenger);
        vm.expectRevert();
        disputes.startDispute{value: BOND}(1, keccak256("challenger-root"));
    }

    function testAuthenticatedDisputeRequiresValidEndpointProofs() public {
        bytes32 pre = keccak256("trace-pre");
        bytes32 defenderPost = keccak256("trace-defender-post");
        bytes32 challengerPost = keccak256("trace-challenger-post");
        bytes32[] memory defenderStates = _fourStates(pre, keccak256("d1"), keccak256("d2"), defenderPost);
        bytes32[] memory challengerStates = _fourStates(pre, keccak256("c1"), keccak256("c2"), challengerPost);
        bytes32 defenderRoot = _traceRoot4(defenderStates);
        bytes32 challengerRoot = _traceRoot4(challengerStates);

        diamond.setCommitment(1, 10, 12, pre, defenderPost, defender);
        diamond.setExecutionTrace(1, 1, defenderRoot, 4, keccak256("prestate"), keccak256("context"));

        bytes32[] memory badEndProof = _traceProof4(defenderStates, 3);
        badEndProof[0] = keccak256("tampered");
        vm.prank(challenger);
        vm.expectRevert(DisputeGame.InvalidTraceProof.selector);
        disputes.startDisputeAuthenticated{value: BOND}(
            1,
            challengerPost,
            challengerRoot,
            _traceProof4(defenderStates, 0),
            badEndProof,
            _traceProof4(challengerStates, 0),
            _traceProof4(challengerStates, 3)
        );
    }

    function testAuthenticatedDisputeVerifiesMidpointsAndRejectsLegacyResponses() public {
        bytes32 pre = keccak256("trace-pre");
        bytes32 defenderPost = keccak256("trace-defender-post");
        bytes32 challengerPost = keccak256("trace-challenger-post");
        bytes32[] memory defenderStates = _fourStates(pre, keccak256("d1"), keccak256("d2"), defenderPost);
        bytes32[] memory challengerStates = _fourStates(pre, keccak256("c1"), keccak256("c2"), challengerPost);
        bytes32 defenderRoot = _traceRoot4(defenderStates);
        bytes32 challengerRoot = _traceRoot4(challengerStates);

        diamond.setCommitment(1, 10, 12, pre, defenderPost, defender);
        diamond.setExecutionTrace(1, 1, defenderRoot, 4, keccak256("prestate"), keccak256("context"));

        vm.prank(challenger);
        vm.expectRevert(DisputeGame.LegacyDisputeNotAllowed.selector);
        disputes.startDispute{value: BOND}(1, challengerPost);

        vm.prank(challenger);
        uint256 disputeId = disputes.startDisputeAuthenticated{value: BOND}(
            1,
            challengerPost,
            challengerRoot,
            _traceProof4(defenderStates, 0),
            _traceProof4(defenderStates, 3),
            _traceProof4(challengerStates, 0),
            _traceProof4(challengerStates, 3)
        );

        vm.prank(defender);
        vm.expectRevert(DisputeGame.AuthenticatedTraceRequired.selector);
        disputes.respondBisection(disputeId, defenderStates[1]);

        bytes32[] memory badMidProof = _traceProof4(defenderStates, 1);
        badMidProof[1] = keccak256("tampered-midpoint");
        vm.prank(defender);
        vm.expectRevert(DisputeGame.InvalidTraceProof.selector);
        disputes.respondBisectionAuthenticated(disputeId, defenderStates[1], badMidProof);

        vm.prank(defender);
        disputes.respondBisectionAuthenticated(disputeId, defenderStates[1], _traceProof4(defenderStates, 1));
        vm.prank(challenger);
        disputes.respondBisectionAuthenticated(disputeId, challengerStates[1], _traceProof4(challengerStates, 1));
    }

    function testCanonicalCannonResolutionAcceptsPinnedStepResult() public {
        AuditMips64Mock mips = new AuditMips64Mock();
        CannonFaultProofVM cannon = new CannonFaultProofVM(address(mips), address(disputes));
        disputes.setCannonFaultProofVM(address(cannon));

        bytes memory witness = new bytes(188);
        bytes32 pre = cannon.stateHash(witness);
        bytes32 defenderPost = keccak256("canonical-defender-post");
        bytes32 challengerPost = keccak256("canonical-challenger-post");
        mips.setPostState(defenderPost);
        diamond.setCommitment(1, 10, 12, pre, defenderPost, defender);
        bytes32 defenderRoot = _traceRoot2(pre, defenderPost);
        bytes32 challengerRoot = _traceRoot2(pre, challengerPost);
        diamond.setExecutionTrace(1, 1, defenderRoot, 2, keccak256("prestate"), keccak256("context"));

        vm.prank(challenger);
        uint256 id = disputes.startDisputeAuthenticated{value: BOND}(
            1,
            challengerPost,
            challengerRoot,
            _traceProof2(1, defenderPost),
            _traceProof2(0, pre),
            _traceProof2(1, challengerPost),
            _traceProof2(0, pre)
        );
        disputes.resolveDisputeAuthenticated(id, witness, hex"1234");
        (, , , DisputeGame.DisputeStatus status, , , , ,) = disputes.getDispute(id);
        require(status == DisputeGame.DisputeStatus.RESOLVED_DEFENDER_WIN, "canonical defender should win");
    }

    function testAuthenticatedDisputeCannotUseSimplifiedResolver() public {
        bytes32 pre = keccak256("authenticated-pre");
        bytes32 defenderPost = keccak256("authenticated-defender-post");
        bytes32 challengerPost = keccak256("authenticated-challenger-post");
        bytes32 defenderRoot = _traceRoot2(pre, defenderPost);
        bytes32 challengerRoot = _traceRoot2(pre, challengerPost);
        diamond.setCommitment(11, 10, 11, pre, defenderPost, defender);
        diamond.setExecutionTrace(11, 1, defenderRoot, 2, keccak256("prestate"), keccak256("context"));

        vm.prank(challenger);
        uint256 id = disputes.startDisputeAuthenticated{value: BOND}(
            11,
            challengerPost,
            challengerRoot,
            _traceProof2(1, defenderPost),
            _traceProof2(0, pre),
            _traceProof2(1, challengerPost),
            _traceProof2(0, pre)
        );

        (,, FaultProofVM.TransitionClaim memory claim) = _validEthTransferClaim();
        vm.expectRevert(DisputeGame.AuthenticatedTraceRequired.selector);
        disputes.resolveDispute(id, claim);
    }

    function testCannonVerifierReplacementRequiresTimelock() public {
        AuditMips64Mock firstMips = new AuditMips64Mock();
        AuditMips64Mock secondMips = new AuditMips64Mock();
        CannonFaultProofVM first = new CannonFaultProofVM(address(firstMips), address(disputes));
        CannonFaultProofVM second = new CannonFaultProofVM(address(secondMips), address(disputes));

        disputes.setCannonFaultProofVM(address(first));
        vm.expectRevert(DisputeGame.CannonVerifierAlreadyConfigured.selector);
        disputes.setCannonFaultProofVM(address(second));

        disputes.scheduleCannonFaultProofVMUpdate(address(second));
        vm.expectRevert(DisputeGame.CannonVerifierUpdateNotReady.selector);
        disputes.executeCannonFaultProofVMUpdate();

        vm.warp(block.timestamp + disputes.CANNON_VERIFIER_UPDATE_DELAY());
        disputes.executeCannonFaultProofVMUpdate();
        require(address(disputes.cannonFaultProofVM()) == address(second), "timelocked verifier not installed");
    }

    function _fourStates(bytes32 a, bytes32 b, bytes32 c, bytes32 d)
        internal
        pure
        returns (bytes32[] memory states)
    {
        states = new bytes32[](4);
        states[0] = a;
        states[1] = b;
        states[2] = c;
        states[3] = d;
    }

    function _traceLeaf(uint64 step, bytes32 stateHash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("TEQOIN_TRACE_LEAF_V1", step, stateHash));
    }

    function _traceRoot2(bytes32 first, bytes32 second) internal pure returns (bytes32) {
        bytes32 inner = _traceNode(_traceLeaf(0, first), _traceLeaf(1, second));
        return keccak256(abi.encodePacked("TEQOIN_TRACE_ROOT_V1", uint64(2), inner));
    }

    function _traceProof2(uint64 siblingStep, bytes32 siblingState)
        internal
        pure
        returns (bytes32[] memory proof)
    {
        proof = new bytes32[](1);
        proof[0] = _traceLeaf(siblingStep, siblingState);
    }

    function _traceNode(bytes32 left, bytes32 right) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("TEQOIN_TRACE_NODE_V1", left, right));
    }

    function _traceRoot4(bytes32[] memory states) internal pure returns (bytes32) {
        bytes32 left = _traceNode(_traceLeaf(0, states[0]), _traceLeaf(1, states[1]));
        bytes32 right = _traceNode(_traceLeaf(2, states[2]), _traceLeaf(3, states[3]));
        return keccak256(abi.encodePacked("TEQOIN_TRACE_ROOT_V1", uint64(4), _traceNode(left, right)));
    }

    function _traceProof4(bytes32[] memory states, uint64 index)
        internal
        pure
        returns (bytes32[] memory proof)
    {
        proof = new bytes32[](2);
        uint64 sibling = index ^ 1;
        proof[0] = _traceLeaf(sibling, states[sibling]);
        if (index < 2) {
            proof[1] = _traceNode(_traceLeaf(2, states[2]), _traceLeaf(3, states[3]));
        } else {
            proof[1] = _traceNode(_traceLeaf(0, states[0]), _traceLeaf(1, states[1]));
        }
    }

    function testFalseChallengeDefenderWinsAndRewardAccrues() public {
        (bytes32 preHash, bytes32 postHash, FaultProofVM.TransitionClaim memory claim) = _validEthTransferClaim();
        diamond.setCommitment(1, 1, 1, preHash, postHash, defender);

        vm.prank(challenger);
        uint256 id = disputes.startDispute{value: BOND}(1, keccak256("wrong-challenger-root"));

        disputes.resolveDispute(id, claim);

        (, , , DisputeGame.DisputeStatus status, , , , ,) = disputes.getDispute(id);
        require(status == DisputeGame.DisputeStatus.RESOLVED_DEFENDER_WIN, "defender should win false challenge");
        require(!diamond.invalidated(1), "false challenge must not invalidate batch");
        require(bonds.claimableRewards(defender, id) == 0.9 ether, "defender reward mismatch");
    }

    function testValidChallengeInvalidatesBatchAndRewardsChallenger() public {
        (bytes32 preHash,, FaultProofVM.TransitionClaim memory claim) = _validEthTransferClaim();
        diamond.setCommitment(2, 2, 2, preHash, keccak256("bad-defender-post-root"), defender);

        vm.prank(challenger);
        uint256 id = disputes.startDispute{value: BOND}(2, keccak256("challenger-correct-root"));

        disputes.resolveDispute(id, claim);

        (, , , DisputeGame.DisputeStatus status, , , , ,) = disputes.getDispute(id);
        require(status == DisputeGame.DisputeStatus.RESOLVED_CHALLENGER_WIN, "challenger should win bad batch");
        require(diamond.invalidated(2), "bad batch must be invalidated");
        require(bonds.claimableRewards(challenger, id) == 0.9 ether, "challenger reward mismatch");
    }

    function testDefenderTimeoutInvalidatesBatch() public {
        (bytes32 preHash, bytes32 postHash,) = _validEthTransferClaim();
        diamond.setCommitment(3, 3, 3, preHash, postHash, defender);

        vm.prank(challenger);
        uint256 id = disputes.startDispute{value: BOND}(3, keccak256("wrong-challenger-root"));

        vm.warp(block.timestamp + 1 days + 1);
        disputes.timeout(id);

        (, , , DisputeGame.DisputeStatus status, , , , ,) = disputes.getDispute(id);
        require(status == DisputeGame.DisputeStatus.TIMEOUT_CHALLENGER_WIN, "challenger should win defender timeout");
        require(diamond.invalidated(3), "defender timeout must invalidate batch");
    }

    function testChallengerTimeoutDefenderWinsWithoutInvalidation() public {
        (bytes32 preHash, bytes32 postHash,) = _validEthTransferClaim();
        diamond.setCommitment(4, 4, 5, preHash, postHash, defender);

        vm.prank(challenger);
        uint256 id = disputes.startDispute{value: BOND}(4, keccak256("wrong-challenger-root"));

        vm.prank(defender);
        disputes.respondBisection(id, keccak256("midpoint-defender"));

        vm.warp(block.timestamp + 1 days + 1);
        disputes.timeout(id);

        (, , , DisputeGame.DisputeStatus status, , , , ,) = disputes.getDispute(id);
        require(status == DisputeGame.DisputeStatus.TIMEOUT_DEFENDER_WIN, "defender should win challenger timeout");
        require(!diamond.invalidated(4), "challenger timeout must not invalidate batch");
    }

    function testCannotStartDisputeWithSamePostRoot() public {
        (bytes32 preHash, bytes32 postHash,) = _validEthTransferClaim();
        diamond.setCommitment(5, 5, 5, preHash, postHash, defender);

        vm.prank(challenger);
        vm.expectRevert(DisputeGame.InvalidClaim.selector);
        disputes.startDispute{value: BOND}(5, postHash);
    }

    function testBisectionTracksExplicitBoundaryRootsAndTerminates() public {
        bytes32 preRoot = keccak256("trace-pre");
        bytes32 defenderEnd = keccak256("defender-end");
        bytes32 challengerEnd = keccak256("challenger-end");
        diamond.setCommitment(6, 10, 17, preRoot, defenderEnd, defender);

        vm.prank(challenger);
        uint256 id = disputes.startDispute{value: BOND}(6, challengerEnd);

        bytes32 agreedAt4 = keccak256("agreed-at-4");
        vm.prank(defender);
        disputes.respondBisection(id, agreedAt4);
        vm.prank(challenger);
        disputes.respondBisection(id, agreedAt4);

        bytes32 defenderAt6 = keccak256("defender-at-6");
        bytes32 challengerAt6 = keccak256("challenger-at-6");
        vm.prank(defender);
        disputes.respondBisection(id, defenderAt6);
        vm.prank(challenger);
        disputes.respondBisection(id, challengerAt6);

        bytes32 defenderAt5 = keccak256("defender-at-5");
        bytes32 challengerAt5 = keccak256("challenger-at-5");
        vm.prank(defender);
        disputes.respondBisection(id, defenderAt5);
        vm.prank(challenger);
        disputes.respondBisection(id, challengerAt5);

        (,,,,, uint256 rangeStart, uint256 rangeEnd, uint256 rounds,) = disputes.getDispute(id);
        require(rangeStart == 4 && rangeEnd == 5, "wrong terminal segment");
        require(rounds == 3, "wrong round count");

        vm.prank(defender);
        vm.expectRevert(DisputeGame.RangeAlreadyNarrowed.selector);
        disputes.respondBisection(id, keccak256("must-not-loop"));
    }

    function testBisectionOddTraceAlsoNarrowsToOne() public {
        diamond.setCommitment(7, 20, 26, keccak256("pre"), keccak256("def-end"), defender);
        vm.prank(challenger);
        uint256 id = disputes.startDispute{value: BOND}(7, keccak256("challenger-end"));

        vm.prank(defender);
        disputes.respondBisection(id, keccak256("d3"));
        vm.prank(challenger);
        disputes.respondBisection(id, keccak256("c3"));

        bytes32 agreedAt1 = keccak256("agreed-at-1");
        vm.prank(defender);
        disputes.respondBisection(id, agreedAt1);
        vm.prank(challenger);
        disputes.respondBisection(id, agreedAt1);

        vm.prank(defender);
        disputes.respondBisection(id, keccak256("d2"));
        vm.prank(challenger);
        disputes.respondBisection(id, keccak256("c2"));

        (,,,,, uint256 rangeStart, uint256 rangeEnd,,) = disputes.getDispute(id);
        require(rangeStart == 1 && rangeEnd == 2, "odd trace did not terminate");
    }

    function testDisputeRequiresExactBond() public {
        (bytes32 preHash, bytes32 postHash,) = _validEthTransferClaim();
        diamond.setCommitment(8, 30, 30, preHash, postHash, defender);
        vm.prank(challenger);
        vm.expectRevert(DisputeGame.InsufficientBond.selector);
        disputes.startDispute{value: BOND + 1}(8, keccak256("challenger-root"));
    }

    function testFaultProofVmRejectsPreStateHashMismatch() public {
        (, bytes32 postHash, FaultProofVM.TransitionClaim memory claim) = _validEthTransferClaim();

        vm.prank(address(disputes));
        vm.expectRevert(FaultProofVM.StateHashMismatch.selector);
        fpvm.verifyStep(keccak256("wrong-pre"), postHash, claim);
    }

    function testFaultProofVmRejectsGenericStorageWriteShortcut() public {
        FaultProofVM.StorageSlot[] memory preSlots = new FaultProofVM.StorageSlot[](1);
        FaultProofVM.StorageSlot[] memory postSlots = new FaultProofVM.StorageSlot[](1);
        preSlots[0] = FaultProofVM.StorageSlot(address(0xCAFE), bytes32(uint256(1)), bytes32(uint256(1)));
        postSlots[0] = FaultProofVM.StorageSlot(address(0xCAFE), bytes32(uint256(1)), bytes32(uint256(2)));

        FaultProofVM.AccountState[] memory emptyAccounts = new FaultProofVM.AccountState[](0);
        bytes32 preHash = keccak256(abi.encode(emptyAccounts, preSlots));
        bytes32 postHash = keccak256(abi.encode(emptyAccounts, postSlots));

        FaultProofVM.TransitionClaim memory claim = FaultProofVM.TransitionClaim({
            transitionType: FaultProofVM.TransitionType.STORAGE_WRITE,
            preAccounts: emptyAccounts,
            preStorage: preSlots,
            postAccounts: emptyAccounts,
            postStorage: postSlots,
            from: address(0),
            to: address(0),
            value: 0,
            data: ""
        });

        vm.prank(address(disputes));
        (bool valid,) = fpvm.verifyStep(preHash, postHash, claim);
        require(!valid, "generic storage write must fail closed");
    }

    function testFaultProofVmRejectsOversizedInputs() public {
        FaultProofVM.AccountState[] memory tooManyAccounts = new FaultProofVM.AccountState[](17);
        FaultProofVM.AccountState[] memory postAccounts = new FaultProofVM.AccountState[](0);
        FaultProofVM.StorageSlot[] memory emptyStorage = new FaultProofVM.StorageSlot[](0);

        bytes32 preHash = keccak256(abi.encode(tooManyAccounts, emptyStorage));
        bytes32 postHash = keccak256(abi.encode(postAccounts, emptyStorage));

        FaultProofVM.TransitionClaim memory claim = FaultProofVM.TransitionClaim({
            transitionType: FaultProofVM.TransitionType.ETH_TRANSFER,
            preAccounts: tooManyAccounts,
            preStorage: emptyStorage,
            postAccounts: postAccounts,
            postStorage: emptyStorage,
            from: address(0),
            to: address(0),
            value: 0,
            data: ""
        });

        vm.prank(address(disputes));
        vm.expectRevert(FaultProofVM.InputTooLarge.selector);
        fpvm.verifyStep(preHash, postHash, claim);
    }

    function testFaultProofVmOwnerCannotBypassDisputeGame() public {
        (bytes32 preHash, bytes32 postHash, FaultProofVM.TransitionClaim memory claim) = _validEthTransferClaim();
        vm.expectRevert();
        fpvm.verifyStep(preHash, postHash, claim);
    }

    function testChallengePeriodStatsAreAuthenticated() public {
        ChallengePeriod cp = new ChallengePeriod();

        vm.expectRevert();
        cp.recordBatchSubmitted();

        vm.expectRevert();
        cp.recordBatchDisputed();

        vm.expectRevert();
        cp.confirmBatch(1);
    }

    function testSequencerFacetEnforcesChainingAndContinuity() public {
        SequencerFacetV3Harness facet = new SequencerFacetV3Harness();
        bytes32 rootA = keccak256("root-a");
        bytes32 rootB = keccak256("root-b");
        bytes32 txRoot = keccak256("tx");
        bytes32 wdRoot = keccak256("wd");

        facet.harnessSetOwner(owner);
        facet.harnessSetCursor(10, 1000, wdRoot);
        facet.harnessSetSequencer(defender, true);

        vm.prank(owner);
        facet.anchorStateCommitment(10, 1000, rootA);

        vm.prank(defender);
        facet.submitBatch(11, 1001, 1100, rootA, rootB, txRoot, wdRoot);

        vm.prank(defender);
        vm.expectRevert(SequencerFacetV3.BatchNumberNotSequential.selector);
        facet.submitBatch(13, 1101, 1200, rootB, keccak256("root-c"), txRoot, wdRoot);

        vm.prank(defender);
        vm.expectRevert(SequencerFacetV3.StateRootNotChained.selector);
        facet.submitBatch(12, 1101, 1200, keccak256("wrong-pre"), keccak256("root-c"), txRoot, wdRoot);

        vm.prank(challenger);
        vm.expectRevert(SequencerFacetV3.OnlySequencer.selector);
        facet.submitBatch(12, 1101, 1200, rootB, keccak256("root-c"), txRoot, wdRoot);
    }

    function _validEthTransferClaim()
        internal
        pure
        returns (bytes32 preHash, bytes32 postHash, FaultProofVM.TransitionClaim memory claim)
    {
        address from = address(0xF00);
        address to = address(0xB0B);
        uint256 value = 10;

        FaultProofVM.AccountState[] memory preAccounts = new FaultProofVM.AccountState[](2);
        FaultProofVM.AccountState[] memory postAccounts = new FaultProofVM.AccountState[](2);
        FaultProofVM.StorageSlot[] memory emptyStorage = new FaultProofVM.StorageSlot[](0);

        preAccounts[0] = FaultProofVM.AccountState(from, 100, 7);
        preAccounts[1] = FaultProofVM.AccountState(to, 5, 0);
        postAccounts[0] = FaultProofVM.AccountState(from, 90, 8);
        postAccounts[1] = FaultProofVM.AccountState(to, 15, 0);

        preHash = keccak256(abi.encode(preAccounts, emptyStorage));
        postHash = keccak256(abi.encode(postAccounts, emptyStorage));

        claim = FaultProofVM.TransitionClaim({
            transitionType: FaultProofVM.TransitionType.ETH_TRANSFER,
            preAccounts: preAccounts,
            preStorage: emptyStorage,
            postAccounts: postAccounts,
            postStorage: emptyStorage,
            from: from,
            to: to,
            value: value,
            data: ""
        });
    }
}
