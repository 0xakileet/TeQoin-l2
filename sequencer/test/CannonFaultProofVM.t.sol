// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {CannonFaultProofVM} from "../src/contracts/fraudproof/CannonFaultProofVM.sol";

interface CannonVm {
    function expectRevert(bytes4 selector) external;
    function prank(address msgSender) external;
}

contract Mips64Mock {
    uint256 public immutable stateVersion;
    bytes32 public nextPostState;
    bytes32 public lastLocalContext;

    constructor(uint256 version) {
        stateVersion = version;
    }

    function setNextPostState(bytes32 value) external {
        nextPostState = value;
    }

    function step(bytes calldata, bytes calldata, bytes32 localContext) external returns (bytes32) {
        lastLocalContext = localContext;
        return nextPostState;
    }
}

contract CannonFaultProofVMTest {
    CannonVm private constant vm = CannonVm(address(uint160(uint256(keccak256("hevm cheat code")))));

    Mips64Mock private mips;
    CannonFaultProofVM private adapter;

    function setUp() public {
        mips = new Mips64Mock(8);
        adapter = new CannonFaultProofVM(address(mips), address(this));
    }

    function testRejectsWrongMipsStateVersion() public {
        Mips64Mock wrong = new Mips64Mock(7);
        vm.expectRevert(CannonFaultProofVM.UnsupportedStateVersion.selector);
        new CannonFaultProofVM(address(wrong), address(this));
    }

    function testStateHashMatchesCannonStatusEncoding() public view {
        bytes memory witness = new bytes(188);
        bytes32 raw = keccak256(witness);
        bytes32 expected = bytes32((uint256(raw) & ((uint256(1) << 248) - 1)) | (uint256(3) << 248));
        require(adapter.stateHash(witness) == expected, "unfinished status mismatch");

        witness[97] = bytes1(uint8(0));
        witness[98] = bytes1(uint8(1));
        raw = keccak256(witness);
        expected = bytes32(uint256(raw) & ((uint256(1) << 248) - 1));
        require(adapter.stateHash(witness) == expected, "valid status mismatch");

        witness[97] = bytes1(uint8(1));
        raw = keccak256(witness);
        expected = bytes32((uint256(raw) & ((uint256(1) << 248) - 1)) | (uint256(1) << 248));
        require(adapter.stateHash(witness) == expected, "invalid status mismatch");
    }

    function testVerifierBindsPrestatePoststateAndLocalContext() public {
        bytes memory witness = new bytes(188);
        bytes32 pre = adapter.stateHash(witness);
        bytes32 post = keccak256("mips-post");
        bytes32 context = keccak256("local-context");
        mips.setNextPostState(post);

        require(adapter.verifyStep(pre, post, witness, hex"1234", context), "valid step rejected");
        require(mips.lastLocalContext() == context, "context not forwarded");
        require(!adapter.verifyStep(pre, keccak256("wrong-post"), witness, hex"1234", context), "wrong post accepted");
    }

    function testRejectsUnauthorizedCallerAndWrongPrestate() public {
        bytes memory witness = new bytes(188);
        bytes32 pre = adapter.stateHash(witness);

        vm.prank(address(0xBEEF));
        vm.expectRevert(CannonFaultProofVM.OnlyDisputeGame.selector);
        adapter.verifyStep(pre, bytes32(0), witness, hex"", bytes32(uint256(1)));

        vm.expectRevert(CannonFaultProofVM.PreStateHashMismatch.selector);
        adapter.verifyStep(keccak256("wrong-pre"), bytes32(0), witness, hex"", bytes32(uint256(1)));
    }

    function testRejectsMalformedWitness() public {
        vm.expectRevert(CannonFaultProofVM.InvalidStateWitnessLength.selector);
        adapter.stateHash(new bytes(187));
    }
}
