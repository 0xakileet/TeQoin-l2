// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ExecutionTraceLib} from "../src/contracts/fraudproof/ExecutionTraceLib.sol";

contract ExecutionTraceHarness {
    function leaf(uint64 step, bytes32 stateHash) external pure returns (bytes32) {
        return ExecutionTraceLib.hashLeafV1(step, stateHash);
    }

    function node(bytes32 left, bytes32 right) external pure returns (bytes32) {
        return ExecutionTraceLib.hashNodeV1(left, right);
    }

    function root(uint64 length, bytes32 merkleRoot) external pure returns (bytes32) {
        return ExecutionTraceLib.hashRootV1(length, merkleRoot);
    }

    function verify(uint64 step, bytes32 stateHash, bytes32[] calldata proof, bytes32 traceRoot, uint64 length)
        external
        pure
        returns (bool)
    {
        return ExecutionTraceLib.verifyV1(step, stateHash, proof, traceRoot, length);
    }
}

contract ExecutionTraceLibTest {
    ExecutionTraceHarness private harness = new ExecutionTraceHarness();

    function testOrderedFourLeafProofs() public view {
        bytes32 s0 = keccak256("s0");
        bytes32 s1 = keccak256("s1");
        bytes32 s2 = keccak256("s2");
        bytes32 s3 = keccak256("s3");
        bytes32 l0 = harness.leaf(0, s0);
        bytes32 l1 = harness.leaf(1, s1);
        bytes32 l2 = harness.leaf(2, s2);
        bytes32 l3 = harness.leaf(3, s3);
        bytes32 n0 = harness.node(l0, l1);
        bytes32 n1 = harness.node(l2, l3);
        bytes32 root = harness.root(4, harness.node(n0, n1));
        require(root == 0xd9889aec22485225ab4fdeac16c7e30c7fb50024940fc8be15945c47d9cad6dd, "golden root mismatch");

        bytes32[] memory proof = new bytes32[](2);
        proof[0] = l0;
        proof[1] = n1;
        require(harness.verify(1, s1, proof, root, 4), "valid trace proof rejected");
        require(!harness.verify(1, s0, proof, root, 4), "wrong state accepted");
    }

    function testTraceLengthIsBoundIntoRoot() public view {
        bytes32 leaf = harness.leaf(0, keccak256("s0"));
        require(harness.root(1, leaf) != harness.root(2, leaf), "trace length not bound");
    }
}
