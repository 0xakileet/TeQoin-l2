// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

library ExecutionTraceLib {
    bytes internal constant LEAF_DOMAIN_V1 = "TEQOIN_TRACE_LEAF_V1";
    bytes internal constant NODE_DOMAIN_V1 = "TEQOIN_TRACE_NODE_V1";
    bytes internal constant ROOT_DOMAIN_V1 = "TEQOIN_TRACE_ROOT_V1";

    error InvalidTraceLength();
    error TraceStepOutOfBounds();
    error InvalidProofDepth();

    function hashLeafV1(uint64 step, bytes32 stateHash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(LEAF_DOMAIN_V1, step, stateHash));
    }

    function hashNodeV1(bytes32 left, bytes32 right) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(NODE_DOMAIN_V1, left, right));
    }

    function hashRootV1(uint64 traceLength, bytes32 merkleRoot) internal pure returns (bytes32) {
        if (traceLength == 0) revert InvalidTraceLength();
        return keccak256(abi.encodePacked(ROOT_DOMAIN_V1, traceLength, merkleRoot));
    }

    function proofDepth(uint64 traceLength) internal pure returns (uint256 depth) {
        if (traceLength == 0) revert InvalidTraceLength();
        uint64 width = 1;
        while (width < traceLength) {
            if (width > type(uint64).max / 2) revert InvalidTraceLength();
            width <<= 1;
            depth++;
        }
    }

    function verifyV1(
        uint64 step,
        bytes32 stateHash,
        bytes32[] calldata proof,
        bytes32 traceRoot,
        uint64 traceLength
    ) internal pure returns (bool) {
        if (traceLength == 0) revert InvalidTraceLength();
        if (step >= traceLength) revert TraceStepOutOfBounds();
        if (proof.length != proofDepth(traceLength)) revert InvalidProofDepth();

        bytes32 computed = hashLeafV1(step, stateHash);
        uint64 index = step;
        for (uint256 i = 0; i < proof.length; i++) {
            computed = index & 1 == 0 ? hashNodeV1(computed, proof[i]) : hashNodeV1(proof[i], computed);
            index >>= 1;
        }
        return hashRootV1(traceLength, computed) == traceRoot;
    }
}
