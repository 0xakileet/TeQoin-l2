// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {DiamondInit} from "../src/contracts/diamond/upgradeInitializers/DiamondInit.sol";
import {OwnershipFacet} from "../src/contracts/diamond/facets/OwnershipFacet.sol";
import {LibAppStorage} from "../src/contracts/diamond/libraries/LibAppStorage.sol";
import {LibDiamond} from "../src/contracts/diamond/libraries/LibDiamond.sol";

interface AdminVm {
    function prank(address sender) external;
    function expectRevert(bytes calldata data) external;
}

contract DiamondInitHarness is DiamondInit {
    function config() external view returns (address, uint256, uint256, uint256, bool, uint256) {
        LibAppStorage.AppStorage storage s = LibAppStorage.appStorage();
        return (
            s.teqToken,
            s.challengePeriod,
            s.blocksPerRotation,
            s.stakeAmount,
            s.diamondInitialized,
            s.reentrancyStatus
        );
    }
}

contract OwnershipHarness is OwnershipFacet {
    constructor(address owner_) {
        LibDiamond.setContractOwner(owner_);
    }
}

contract DiamondAdminHardeningTest {
    AdminVm private constant vm = AdminVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant OWNER = address(0xA11CE);
    address private constant NEXT_OWNER = address(0xB0B);

    function testInitializerStoresConfigurationAndCannotRunTwice() public {
        DiamondInitHarness initializer = new DiamondInitHarness();
        bytes memory args = abi.encode(address(0x7E0), 7 days, 100, 32 ether);
        initializer.init(args);

        (address token, uint256 period, uint256 rotation, uint256 stake, bool initialized, uint256 guard) =
            initializer.config();
        require(token == address(0x7E0), "token not initialized");
        require(period == 7 days && rotation == 100 && stake == 32 ether, "config not initialized");
        require(initialized && guard == 1, "hardening state not initialized");

        vm.expectRevert(bytes("DiamondInit: Already initialized"));
        initializer.init(args);
    }

    function testDiamondOwnershipTransferIsTwoStep() public {
        OwnershipHarness ownership = new OwnershipHarness(OWNER);
        vm.prank(OWNER);
        ownership.transferOwnership(NEXT_OWNER);
        require(ownership.owner() == OWNER, "ownership changed before acceptance");
        require(ownership.pendingOwner() == NEXT_OWNER, "pending owner missing");

        vm.expectRevert(bytes("OwnershipFacet: not pending owner"));
        ownership.acceptOwnership();

        vm.prank(NEXT_OWNER);
        ownership.acceptOwnership();
        require(ownership.owner() == NEXT_OWNER, "ownership not accepted");
        require(ownership.pendingOwner() == address(0), "pending owner not cleared");
    }
}
