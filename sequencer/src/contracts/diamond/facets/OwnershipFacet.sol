// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {LibDiamond} from "../libraries/LibDiamond.sol";

/**
 * @title OwnershipFacet
 * @notice Facet for managing ownership of the Diamond
 */
contract OwnershipFacet {
    event OwnershipTransferStarted(address indexed currentOwner, address indexed pendingOwner);
    
    /**
     * @notice Transfer ownership of Diamond
     * @param _newOwner The new owner address
     */
    function transferOwnership(address _newOwner) external {
        LibDiamond.enforceIsContractOwner();
        require(_newOwner != address(0), "OwnershipFacet: zero owner");
        LibDiamond.setPendingContractOwner(_newOwner);
        emit OwnershipTransferStarted(LibDiamond.contractOwner(), _newOwner);
    }

    function acceptOwnership() external {
        require(msg.sender == LibDiamond.pendingContractOwner(), "OwnershipFacet: not pending owner");
        LibDiamond.setPendingContractOwner(address(0));
        LibDiamond.setContractOwner(msg.sender);
    }
    
    /**
     * @notice Get the current owner of Diamond
     * @return owner_ The owner address
     */
    function owner() external view returns (address owner_) {
        owner_ = LibDiamond.contractOwner();
    }

    function pendingOwner() external view returns (address) {
        return LibDiamond.pendingContractOwner();
    }
}
