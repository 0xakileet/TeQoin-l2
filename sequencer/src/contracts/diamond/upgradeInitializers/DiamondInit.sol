// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {LibAppStorage} from "../libraries/LibAppStorage.sol";

/**
 * @title DiamondInit
 * @notice Initialization contract for Diamond
 * @dev This contract is used to initialize state variables during diamond deployment or upgrades
 * 
 * IMPORTANT: This contract is executed via delegatecall from Diamond, so:
 * - State changes affect Diamond's storage
 * - msg.sender is the original caller (not Diamond)
 * - Can only be called once via diamondCut
 */
contract DiamondInit {
    
    /**
     * @notice Initialize Diamond with initial state
     * @dev Called once during deployment via diamondCut
     * @param _args ABI encoded initialization arguments
     */
    function init(bytes memory _args) external {
        // Decode initialization arguments
        (
            address teqToken,
            uint256 challengePeriod,
            uint256 blocksPerRotation,
            uint256 stakeAmount
        ) = abi.decode(_args, (address, uint256, uint256, uint256));
        
        require(teqToken != address(0), "DiamondInit: Invalid TEQ token");
        require(challengePeriod > 0, "DiamondInit: Invalid challenge period");
        require(blocksPerRotation > 0, "DiamondInit: Invalid blocks per rotation");
        require(stakeAmount > 0, "DiamondInit: Invalid stake amount");

        LibAppStorage.AppStorage storage s = LibAppStorage.appStorage();
        require(!s.diamondInitialized, "DiamondInit: Already initialized");
        s.diamondInitialized = true;
        s.teqToken = teqToken;
        s.challengePeriod = challengePeriod;
        s.blocksPerRotation = blocksPerRotation;
        s.stakeAmount = stakeAmount;
        if (s.reentrancyStatus == 0) s.reentrancyStatus = 1;
    }
}
