// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IMips64StepVerifier {
    function step(bytes calldata stateData, bytes calldata proof, bytes32 localContext)
        external
        returns (bytes32 postState);

    function stateVersion() external view returns (uint256);
}

/// @title CannonFaultProofVM
/// @notice Fail-closed adapter between TeQoin disputes and a pinned Cannon
///         MIPS64 single-instruction verifier (state version 8).
contract CannonFaultProofVM {
    uint256 public constant REQUIRED_STATE_VERSION = 8;
    uint256 public constant STATE_WITNESS_SIZE = 188;
    uint256 public constant MAX_PROOF_BYTES = 200_000;

    IMips64StepVerifier public immutable mips;
    address public immutable disputeGame;

    error OnlyDisputeGame();
    error ZeroAddress();
    error UnsupportedStateVersion();
    error InvalidStateWitnessLength();
    error ProofTooLarge();
    error PreStateHashMismatch();

    constructor(address mips_, address disputeGame_) {
        if (mips_ == address(0) || disputeGame_ == address(0)) revert ZeroAddress();
        mips = IMips64StepVerifier(mips_);
        disputeGame = disputeGame_;
        if (mips.stateVersion() != REQUIRED_STATE_VERSION) revert UnsupportedStateVersion();
    }

    function verifyStep(
        bytes32 expectedPreState,
        bytes32 expectedPostState,
        bytes calldata stateData,
        bytes calldata proof,
        bytes32 localContext
    ) external returns (bool) {
        if (msg.sender != disputeGame) revert OnlyDisputeGame();
        if (proof.length > MAX_PROOF_BYTES) revert ProofTooLarge();
        if (stateHash(stateData) != expectedPreState) revert PreStateHashMismatch();
        return mips.step(stateData, proof, localContext) == expectedPostState;
    }

    /// @notice Hash a Cannon MIPS64 state-v8 witness exactly as the emulator:
    ///         keccak256(witness), with the high byte replaced by VM status.
    function stateHash(bytes calldata stateData) public pure returns (bytes32 result) {
        if (stateData.length != STATE_WITNESS_SIZE) revert InvalidStateWitnessLength();
        result = keccak256(stateData);
        uint8 exitCode = uint8(stateData[97]);
        bool exited = uint8(stateData[98]) != 0;
        uint8 status = exited ? (exitCode == 0 ? 0 : (exitCode == 1 ? 1 : 2)) : 3;
        result = bytes32((uint256(result) & ((uint256(1) << 248) - 1)) | (uint256(status) << 248));
    }
}
