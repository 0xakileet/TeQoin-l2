// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

// ═══ Minimal interface for wrapped tokens ═══
interface IWrappedToken {
    function mint(address to, uint256 amount) external;
    function burn(address from, uint256 amount) external;
}

/**
 * @title L2Bridge V2
 * @notice Handles deposits from L1 and initiates withdrawals to L1
 * @dev Upgraded from V1: adds token pair mappings + actual ERC-20 mint/burn
 *
 * CHANGES FROM V1:
 *   1. Added l1ToL2Tokens / l2ToL1Tokens mappings
 *   2. Added addTokenPair() / removeTokenPair() admin functions
 *   3. processDeposit() now mints wrapped tokens for ERC-20 deposits
 *   4. initiateWithdrawal() now burns wrapped tokens for ERC-20 withdrawals
 *   5. cancelWithdrawal() now mints back wrapped tokens on refund
 *   6. Everything else (events, interfaces, sequencer logic) is IDENTICAL to V1
 */
contract L2Bridge is Ownable, ReentrancyGuard {
    // Sequencer address that can process L1 deposits
    address public sequencer;

    // Withdrawal nonce for unique withdrawal IDs
    uint256 public withdrawalNonce;

    // Mapping of processed L1 deposits to prevent replay
    mapping(bytes32 => bool) public processedDeposits;

    // Mapping of pending withdrawals
    mapping(bytes32 => Withdrawal) public withdrawals;

    // ═══ NEW: Token pair mappings ═══
    // L1 token address → L2 wrapped token address
    mapping(address => address) public l1ToL2Tokens;
    // L2 wrapped token address → L1 token address
    mapping(address => address) public l2ToL1Tokens;

    struct Withdrawal {
        address token;
        address from;
        address to;
        uint256 amount;
        uint256 timestamp;
        bool processed;
    }

    // Events (identical to V1)
    event DepositProcessed(
        bytes32 indexed depositId,
        address indexed token,
        address indexed recipient,
        uint256 amount
    );

    event WithdrawalInitiated(
        bytes32 indexed withdrawalId,
        address indexed token,
        address indexed from,
        address to,
        uint256 amount,
        uint256 nonce
    );

    event WithdrawalCancelled(
        bytes32 indexed withdrawalId,
        address indexed user,
        uint256 amount
    );

    event SequencerUpdated(
        address indexed oldSequencer,
        address indexed newSequencer
    );

    // ═══ NEW: Token pair events ═══
    event TokenPairAdded(
        address indexed l1Token,
        address indexed l2Token
    );

    event TokenPairRemoved(
        address indexed l1Token,
        address indexed l2Token
    );

    constructor(address _sequencer) Ownable(msg.sender) {
        require(_sequencer != address(0), "Invalid sequencer");
        sequencer = _sequencer;
    }

    // ═══════════════════════════════════════════════════════
    // TOKEN PAIR MANAGEMENT (NEW)
    // ═══════════════════════════════════════════════════════

    /**
     * @notice Register an L1 token ↔ L2 wrapped token pair
     * @param l1Token The token address on L1 (e.g. USDT mainnet address)
     * @param l2Token The wrapped token on L2 (e.g. tqUSDT address)
     */
    function addTokenPair(address l1Token, address l2Token) external onlyOwner {
        require(l1Token != address(0), "Invalid L1 token");
        require(l2Token != address(0), "Invalid L2 token");
        require(l1ToL2Tokens[l1Token] == address(0), "L1 token already mapped");
        require(l2ToL1Tokens[l2Token] == address(0), "L2 token already mapped");

        l1ToL2Tokens[l1Token] = l2Token;
        l2ToL1Tokens[l2Token] = l1Token;

        emit TokenPairAdded(l1Token, l2Token);
    }

    /**
     * @notice Remove a token pair (emergency only)
     * @param l1Token The L1 token address to unmap
     */
    function removeTokenPair(address l1Token) external onlyOwner {
        address l2Token = l1ToL2Tokens[l1Token];
        require(l2Token != address(0), "Pair not found");

        delete l1ToL2Tokens[l1Token];
        delete l2ToL1Tokens[l2Token];

        emit TokenPairRemoved(l1Token, l2Token);
    }

    // ═══════════════════════════════════════════════════════
    // DEPOSIT PROCESSING (UPDATED — now mints ERC-20)
    // ═══════════════════════════════════════════════════════

    /**
     * @notice Process a deposit that originated from L1
     * @param token Token address (address(0) for ETH)
     * @param recipient Recipient on L2
     * @param amount Amount to credit
     * @param depositId Unique deposit ID from L1
     *
     * SAME SIGNATURE AS V1 — sequencer code does NOT need to change
     */
    function processDeposit(
        address token,
        address recipient,
        uint256 amount,
        bytes32 depositId
    ) external {
        require(msg.sender == sequencer, "Only sequencer");
        require(!processedDeposits[depositId], "Already processed");
        require(recipient != address(0), "Invalid recipient");
        require(amount > 0, "Invalid amount");

        processedDeposits[depositId] = true;

        if (token == address(0)) {
            // ETH deposit — send ETH to recipient on L2
            (bool success, ) = payable(recipient).call{value: amount}("");
            require(success, "L2Bridge: ETH transfer failed");
        } else {
            // ═══ NEW: ERC-20 deposit — mint wrapped token ═══
            address l2Token = l1ToL2Tokens[token];
            require(l2Token != address(0), "L2Bridge: Token pair not registered");
            IWrappedToken(l2Token).mint(recipient, amount);
        }

        emit DepositProcessed(depositId, token, recipient, amount);
    }

    // ═══════════════════════════════════════════════════════
    // WITHDRAWAL (UPDATED — now burns ERC-20)
    // ═══════════════════════════════════════════════════════

    /**
     * @notice Initiate withdrawal from L2 to L1
     * @param token Token address (address(0) for ETH, L2 wrapped token for ERC-20)
     * @param to Recipient address on L1
     * @param amount Amount to withdraw
     * @return withdrawalId Unique withdrawal ID
     */
    function initiateWithdrawal(
        address token,
        address to,
        uint256 amount
    ) external payable nonReentrant returns (bytes32) {
        require(to != address(0), "Invalid recipient");
        require(amount > 0, "Invalid amount");

        // The token stored in the withdrawal must be the L1 address
        // so the L1 bridge knows which token to release
        address l1Token;

        if (token == address(0)) {
            // ETH withdrawal
            require(msg.value == amount, "Incorrect ETH amount");
            l1Token = address(0);
        } else {
            // ═══ NEW: ERC-20 withdrawal — burn wrapped token ═══
            // User passes the L2 wrapped token address (e.g. tqUSDT)
            l1Token = l2ToL1Tokens[token];
            require(l1Token != address(0), "L2Bridge: Token pair not registered");
            IWrappedToken(token).burn(msg.sender, amount);
        }

        uint256 nonce = withdrawalNonce++;
        bytes32 withdrawalId = keccak256(
            abi.encodePacked(l1Token, msg.sender, to, amount, nonce, block.timestamp)
        );

        withdrawals[withdrawalId] = Withdrawal({
            token: l1Token,
            from: msg.sender,
            to: to,
            amount: amount,
            timestamp: block.timestamp,
            processed: false
        });

        emit WithdrawalInitiated(withdrawalId, l1Token, msg.sender, to, amount, nonce);

        return withdrawalId;
    }

    /**
     * @notice Cancel a pending withdrawal (before it's included in batch)
     * @param withdrawalId The withdrawal to cancel
     */
    function cancelWithdrawal(bytes32 withdrawalId) external nonReentrant {
        Withdrawal storage withdrawal = withdrawals[withdrawalId];

        require(withdrawal.from != address(0), "Withdrawal not found");
        require(withdrawal.from == msg.sender, "Not withdrawal owner");
        require(!withdrawal.processed, "Already processed");
        require(
            block.timestamp < withdrawal.timestamp + 1 hours,
            "Cancellation period expired"
        );

        uint256 amount = withdrawal.amount;
        address token = withdrawal.token; // This is L1 token address

        // Mark as processed to prevent re-entry
        withdrawal.processed = true;

        // Refund
        if (token == address(0)) {
            (bool success, ) = payable(msg.sender).call{value: amount}("");
            require(success, "L2Bridge: ETH refund failed");
        } else {
            // ═══ NEW: Re-mint wrapped tokens on cancel ═══
            address l2Token = l1ToL2Tokens[token];
            require(l2Token != address(0), "L2Bridge: Token pair not found");
            IWrappedToken(l2Token).mint(msg.sender, amount);
        }

        emit WithdrawalCancelled(withdrawalId, msg.sender, amount);
    }

    // ═══════════════════════════════════════════════════════
    // SEQUENCER FUNCTIONS (IDENTICAL TO V1)
    // ═══════════════════════════════════════════════════════

    function markWithdrawalProcessed(bytes32 withdrawalId) external {
        require(msg.sender == sequencer, "Only sequencer");

        Withdrawal storage withdrawal = withdrawals[withdrawalId];
        require(withdrawal.from != address(0), "Withdrawal not found");
        require(!withdrawal.processed, "Already processed");

        withdrawal.processed = true;
    }

    // ═══════════════════════════════════════════════════════
    // ADMIN FUNCTIONS (IDENTICAL TO V1)
    // ═══════════════════════════════════════════════════════

    function updateSequencer(address newSequencer) external onlyOwner {
        require(newSequencer != address(0), "Invalid sequencer");
        address oldSequencer = sequencer;
        sequencer = newSequencer;
        emit SequencerUpdated(oldSequencer, newSequencer);
    }

    // ═══════════════════════════════════════════════════════
    // VIEW FUNCTIONS (IDENTICAL TO V1)
    // ═══════════════════════════════════════════════════════

    function getWithdrawal(bytes32 withdrawalId)
        external
        view
        returns (
            address token,
            address from,
            address to,
            uint256 amount,
            uint256 timestamp,
            bool processed
        )
    {
        Withdrawal memory w = withdrawals[withdrawalId];
        return (w.token, w.from, w.to, w.amount, w.timestamp, w.processed);
    }

    function isDepositProcessed(bytes32 depositId) external view returns (bool) {
        return processedDeposits[depositId];
    }

    // Receive ETH for deposits
    receive() external payable {}
}
