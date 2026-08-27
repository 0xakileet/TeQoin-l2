// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {TeqoinFaucet} from "../src/contracts/l2/TeqoinFaucet.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

interface Vm {
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata revertData) external;
    function expectRevert() external;
    function prank(address msgSender) external;
    function deal(address who, uint256 newBalance) external;
    function warp(uint256 newTimestamp) external;
}

contract MockToken is ERC20 {
    uint8 private immutable _tokenDecimals;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _tokenDecimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _tokenDecimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract RejectETH {
    receive() external payable {
        revert("reject eth");
    }
}

contract TeqoinFaucetTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    TeqoinFaucet private faucet;
    MockToken private usdt;
    MockToken private usdc;
    MockToken private dai;

    address private owner = address(0xA11CE);
    address private backend = address(0xB0B);
    address private user = address(0xCAFE);

    uint256 private constant DAY = 1 days;
    uint256 private constant ETH_DRIP = 0.001 ether;
    uint256 private constant USDT_DRIP = 25 * 1e6;
    uint256 private constant USDC_DRIP = 25 * 1e6;
    uint256 private constant DAI_DRIP = 25 * 1e18;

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

    function setUp() public {
        vm.warp(1_800_000_000);
        faucet = new TeqoinFaucet(owner, ETH_DRIP, DAY);
        usdt = new MockToken("tqUSDT", "tqUSDT", 6);
        usdc = new MockToken("tqUSDC", "tqUSDC", 6);
        dai = new MockToken("tqDAI", "tqDAI", 18);

        vm.prank(owner);
        faucet.addTokenDrip(address(usdt), USDT_DRIP, true);
        vm.prank(owner);
        faucet.addTokenDrip(address(usdc), USDC_DRIP, true);
        vm.prank(owner);
        faucet.addTokenDrip(address(dai), DAI_DRIP, true);

        vm.deal(address(faucet), 10 ether);
        usdt.mint(address(faucet), 1_000_000 * 1e6);
        usdc.mint(address(faucet), 1_000_000 * 1e6);
        dai.mint(address(faucet), 1_000_000 * 1e18);
    }

    function testOwnerAndInitialConfig() public view {
        require(faucet.owner() == owner, "owner mismatch");
        require(faucet.nativeAmount() == ETH_DRIP, "eth amount mismatch");
        require(faucet.cooldownSeconds() == DAY, "cooldown mismatch");
        require(faucet.tokenDripsLength() == 3, "token count mismatch");
    }

    function testClaimForPaysEthAndAllTokens() public {
        uint256 ethBefore = user.balance;

        vm.prank(backend);
        faucet.claimFor(user);

        require(user.balance == ethBefore + ETH_DRIP, "eth not paid");
        require(usdt.balanceOf(user) == USDT_DRIP, "usdt not paid");
        require(usdc.balanceOf(user) == USDC_DRIP, "usdc not paid");
        require(dai.balanceOf(user) == DAI_DRIP, "dai not paid");
        require(faucet.lastClaimAt(user) == block.timestamp, "last claim not set");
        require(faucet.nextClaimAt(user) == block.timestamp + DAY, "next claim mismatch");
    }

    function testDirectClaimUsesMsgSenderAsRecipient() public {
        vm.prank(user);
        faucet.claim();

        require(user.balance == ETH_DRIP, "eth not paid");
        require(usdt.balanceOf(user) == USDT_DRIP, "usdt not paid");
    }

    function testClaimNativeForPaysOnlyEth() public {
        uint256 ethBefore = user.balance;

        vm.prank(backend);
        faucet.claimNativeFor(user);

        require(user.balance == ethBefore + ETH_DRIP, "eth not paid");
        require(usdt.balanceOf(user) == 0, "usdt should not be paid");
        require(usdc.balanceOf(user) == 0, "usdc should not be paid");
        require(dai.balanceOf(user) == 0, "dai should not be paid");
        require(faucet.lastClaimAt(user) == block.timestamp, "last claim not set");
    }

    function testDirectClaimNativeUsesMsgSenderAsRecipient() public {
        vm.prank(user);
        faucet.claimNative();

        require(user.balance == ETH_DRIP, "eth not paid");
        require(usdt.balanceOf(user) == 0, "token should not be paid");
    }

    function testNativeAndFullClaimShareCooldown() public {
        vm.prank(backend);
        faucet.claimNativeFor(user);

        vm.prank(backend);
        vm.expectRevert();
        faucet.claimFor(user);
    }

    function testCannotClaimTwiceInsideCooldown() public {
        vm.prank(backend);
        faucet.claimFor(user);

        vm.prank(backend);
        vm.expectRevert();
        faucet.claimFor(user);
    }

    function testCanClaimAgainAfterCooldown() public {
        vm.prank(backend);
        faucet.claimFor(user);

        vm.warp(block.timestamp + DAY);
        vm.prank(backend);
        faucet.claimFor(user);

        require(usdt.balanceOf(user) == USDT_DRIP * 2, "second usdt not paid");
        require(user.balance == ETH_DRIP * 2, "second eth not paid");
    }

    function testCooldownIsPerRecipientNotPerOperator() public {
        address secondUser = address(0xD00D);

        vm.prank(backend);
        faucet.claimFor(user);
        vm.prank(backend);
        faucet.claimFor(secondUser);

        require(usdt.balanceOf(user) == USDT_DRIP, "first user unpaid");
        require(usdt.balanceOf(secondUser) == USDT_DRIP, "second user unpaid");
    }

    function testPauseBlocksClaims() public {
        vm.prank(owner);
        faucet.pause();

        vm.prank(backend);
        vm.expectRevert();
        faucet.claimFor(user);
    }

    function testOnlyOwnerCanConfigure() public {
        vm.prank(backend);
        vm.expectRevert();
        faucet.setNativeAmount(1 wei);

        vm.prank(owner);
        faucet.setNativeAmount(2 wei);
        require(faucet.nativeAmount() == 2 wei, "owner config failed");
    }

    function testDisabledTokenIsSkipped() public {
        vm.prank(owner);
        faucet.setTokenDrip(1, address(usdc), USDC_DRIP, false);

        vm.prank(backend);
        faucet.claimFor(user);

        require(usdt.balanceOf(user) == USDT_DRIP, "usdt not paid");
        require(usdc.balanceOf(user) == 0, "disabled usdc paid");
        require(dai.balanceOf(user) == DAI_DRIP, "dai not paid");
    }

    function testRevertsIfInsufficientETH() public {
        TeqoinFaucet poorFaucet = new TeqoinFaucet(owner, ETH_DRIP, DAY);

        vm.prank(backend);
        vm.expectRevert();
        poorFaucet.claimFor(user);
    }

    function testRevertsIfRecipientRejectsETH() public {
        RejectETH rejector = new RejectETH();

        vm.prank(backend);
        vm.expectRevert(TeqoinFaucet.ETHTransferFailed.selector);
        faucet.claimFor(address(rejector));
    }

    function testOwnerCanRescueFunds() public {
        uint256 ownerEthBefore = owner.balance;

        vm.prank(owner);
        faucet.rescueETH(payable(owner), 1 ether);
        require(owner.balance == ownerEthBefore + 1 ether, "eth rescue failed");

        vm.prank(owner);
        faucet.rescueERC20(address(usdt), owner, 100);
        require(usdt.balanceOf(owner) == 100, "erc20 rescue failed");
    }
}
