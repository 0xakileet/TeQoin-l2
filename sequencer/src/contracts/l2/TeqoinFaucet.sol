// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title TeqoinFaucet
/// @notice L2 faucet that lets each recipient receive the configured ETH/ERC20 package once per cooldown window.
/// @dev Backend can sponsor claims through claimFor(recipient); users can also call claim() directly.
contract TeqoinFaucet is Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct TokenDrip {
        address token;
        uint256 amount;
        bool enabled;
    }

    uint256 public constant MAX_TOKENS = 16;

    uint256 public nativeAmount;
    uint256 public cooldownSeconds;

    TokenDrip[] private _tokenDrips;
    mapping(address => uint256) public lastClaimAt;

    event FaucetClaimed(
        address indexed operator,
        address indexed recipient,
        address indexed token,
        uint256 amount,
        uint256 claimedAt,
        uint256 nextClaimAt
    );

    event FaucetClaimBatch(
        address indexed operator,
        address indexed recipient,
        uint256 nativeAmount,
        uint256 tokenCount,
        uint256 claimedAt,
        uint256 nextClaimAt
    );

    event NativeAmountUpdated(uint256 oldAmount, uint256 newAmount);
    event CooldownUpdated(uint256 oldCooldownSeconds, uint256 newCooldownSeconds);
    event TokenDripAdded(uint256 indexed index, address indexed token, uint256 amount, bool enabled);
    event TokenDripUpdated(uint256 indexed index, address indexed token, uint256 amount, bool enabled);
    event RescueETH(address indexed to, uint256 amount);
    event RescueERC20(address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    error InvalidCooldown();
    error TooManyTokens();
    error InvalidTokenIndex();
    error ClaimOnCooldown(uint256 nextClaimAt);
    error InsufficientETH(uint256 available, uint256 required);
    error ETHTransferFailed();

    constructor(address initialOwner, uint256 initialNativeAmount, uint256 initialCooldownSeconds)
        Ownable(initialOwner)
    {
        if (initialOwner == address(0)) revert ZeroAddress();
        if (initialCooldownSeconds == 0) revert InvalidCooldown();
        nativeAmount = initialNativeAmount;
        cooldownSeconds = initialCooldownSeconds;
    }

    receive() external payable {}

    function tokenDripsLength() external view returns (uint256) {
        return _tokenDrips.length;
    }

    function tokenDrip(uint256 index) external view returns (address token, uint256 amount, bool enabled) {
        if (index >= _tokenDrips.length) revert InvalidTokenIndex();
        TokenDrip memory drip = _tokenDrips[index];
        return (drip.token, drip.amount, drip.enabled);
    }

    function allTokenDrips() external view returns (TokenDrip[] memory) {
        return _tokenDrips;
    }

    function nextClaimAt(address recipient) public view returns (uint256) {
        uint256 lastClaim = lastClaimAt[recipient];
        if (lastClaim == 0) return 0;
        return lastClaim + cooldownSeconds;
    }

    function canClaim(address recipient) public view returns (bool allowed, uint256 nextAllowedAt) {
        nextAllowedAt = nextClaimAt(recipient);
        allowed = nextAllowedAt == 0 || block.timestamp >= nextAllowedAt;
    }

    /// @notice Claim the full faucet package for msg.sender: ETH plus every enabled ERC20 drip.
    function claim() external {
        _claim(msg.sender, true);
    }

    /// @notice Backend-sponsored full faucet package claim for a recipient.
    function claimFor(address recipient) external {
        _claim(recipient, true);
    }

    /// @notice Claim only the native ETH drip for msg.sender.
    function claimNative() external {
        _claim(msg.sender, false);
    }

    /// @notice Backend-sponsored native ETH-only claim for a recipient.
    function claimNativeFor(address recipient) external {
        _claim(recipient, false);
    }

    function setNativeAmount(uint256 newAmount) external onlyOwner {
        emit NativeAmountUpdated(nativeAmount, newAmount);
        nativeAmount = newAmount;
    }

    function setCooldownSeconds(uint256 newCooldownSeconds) external onlyOwner {
        if (newCooldownSeconds == 0) revert InvalidCooldown();
        emit CooldownUpdated(cooldownSeconds, newCooldownSeconds);
        cooldownSeconds = newCooldownSeconds;
    }

    function addTokenDrip(address token, uint256 amount, bool enabled) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        if (_tokenDrips.length >= MAX_TOKENS) revert TooManyTokens();
        _tokenDrips.push(TokenDrip({token: token, amount: amount, enabled: enabled}));
        emit TokenDripAdded(_tokenDrips.length - 1, token, amount, enabled);
    }

    function setTokenDrip(uint256 index, address token, uint256 amount, bool enabled) external onlyOwner {
        if (index >= _tokenDrips.length) revert InvalidTokenIndex();
        if (token == address(0)) revert ZeroAddress();
        _tokenDrips[index] = TokenDrip({token: token, amount: amount, enabled: enabled});
        emit TokenDripUpdated(index, token, amount, enabled);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function rescueETH(address payable to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        if (address(this).balance < amount) revert InsufficientETH(address(this).balance, amount);
        (bool success,) = to.call{value: amount}("");
        if (!success) revert ETHTransferFailed();
        emit RescueETH(to, amount);
    }

    function rescueERC20(address token, address to, uint256 amount) external onlyOwner {
        if (token == address(0) || to == address(0)) revert ZeroAddress();
        IERC20(token).safeTransfer(to, amount);
        emit RescueERC20(token, to, amount);
    }

    function _claim(address recipient, bool includeTokens) internal nonReentrant whenNotPaused {
        if (recipient == address(0)) revert ZeroAddress();

        (bool allowed, uint256 nextAllowedAt) = canClaim(recipient);
        if (!allowed) revert ClaimOnCooldown(nextAllowedAt);

        uint256 claimTime = block.timestamp;
        uint256 nextAllowed = claimTime + cooldownSeconds;
        uint256 ethAmount = nativeAmount;

        lastClaimAt[recipient] = claimTime;

        if (ethAmount > 0) {
            if (address(this).balance < ethAmount) revert InsufficientETH(address(this).balance, ethAmount);
            (bool success,) = payable(recipient).call{value: ethAmount}("");
            if (!success) revert ETHTransferFailed();
            emit FaucetClaimed(msg.sender, recipient, address(0), ethAmount, claimTime, nextAllowed);
        }

        uint256 enabledTokenCount;
        if (includeTokens) {
            for (uint256 i = 0; i < _tokenDrips.length; i++) {
                TokenDrip memory drip = _tokenDrips[i];
                if (!drip.enabled || drip.amount == 0) continue;
                enabledTokenCount++;
                IERC20(drip.token).safeTransfer(recipient, drip.amount);
                emit FaucetClaimed(msg.sender, recipient, drip.token, drip.amount, claimTime, nextAllowed);
            }
        }

        emit FaucetClaimBatch(msg.sender, recipient, ethAmount, enabledTokenCount, claimTime, nextAllowed);
    }
}
