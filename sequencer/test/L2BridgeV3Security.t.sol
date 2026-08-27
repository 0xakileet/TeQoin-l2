// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {L2BridgeV3} from "../src/contracts/l2/L2BridgeV3.sol";

interface BridgeVm {
    function prank(address sender) external;
    function expectRevert(bytes calldata data) external;
}

contract WrappedTokenSecurityMock {
    address public bridge;
    mapping(address => uint256) public balanceOf;

    function setBridge(address bridge_) external {
        bridge = bridge_;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == bridge, "OnlyBridge");
        balanceOf[to] += amount;
    }

    function burn(address from, uint256 amount) external {
        require(msg.sender == bridge, "OnlyBridge");
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
    }
}

contract L2BridgeV3SecurityTest {
    BridgeVm private constant vm = BridgeVm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address private constant SEQUENCER = address(0x5E0);
    address private constant L1_TOKEN = address(0x1111);
    address private constant USER = address(0xBEEF);

    function testTokenPairRequiresContractBoundToThisBridge() public {
        L2BridgeV3 bridge = new L2BridgeV3(SEQUENCER);

        vm.expectRevert(bytes("L2 token is not a contract"));
        bridge.addTokenPair(L1_TOKEN, address(0x2222));

        WrappedTokenSecurityMock wrapped = new WrappedTokenSecurityMock();
        wrapped.setBridge(address(0xBAD));
        vm.expectRevert(bytes("L2 token bridge mismatch"));
        bridge.addTokenPair(L1_TOKEN, address(wrapped));

        wrapped.setBridge(address(bridge));
        bridge.addTokenPair(L1_TOKEN, address(wrapped));
        require(bridge.l1ToL2Tokens(L1_TOKEN) == address(wrapped), "pair missing");
    }

    function testDepositIsSequencerOnlyAndReplayProtected() public {
        L2BridgeV3 bridge = new L2BridgeV3(SEQUENCER);
        WrappedTokenSecurityMock wrapped = new WrappedTokenSecurityMock();
        wrapped.setBridge(address(bridge));
        bridge.addTokenPair(L1_TOKEN, address(wrapped));
        bytes32 depositId = keccak256("deposit");

        vm.expectRevert(bytes("Only sequencer"));
        bridge.processDeposit(L1_TOKEN, USER, 25, depositId);

        vm.prank(SEQUENCER);
        bridge.processDeposit(L1_TOKEN, USER, 25, depositId);
        require(wrapped.balanceOf(USER) == 25, "deposit not minted");

        vm.prank(SEQUENCER);
        vm.expectRevert(bytes("Already processed"));
        bridge.processDeposit(L1_TOKEN, USER, 25, depositId);
        require(wrapped.balanceOf(USER) == 25, "replay minted tokens");
    }
}
