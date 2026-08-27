// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {L1GasPriceOracle} from "../src/contracts/l2/L1GasPriceOracle.sol";

interface OracleVm {
    function expectRevert(bytes4 selector) external;
    function expectRevert() external;
    function prank(address msgSender) external;
    function roll(uint256 newHeight) external;
}

contract L1GasPriceOracleTest {
    OracleVm private constant vm = OracleVm(address(uint160(uint256(keccak256("hevm cheat code")))));

    L1GasPriceOracle private oracle;

    address private owner = address(0xA11CE);
    address private sequencer = address(0x5E0);
    address private stranger = address(0xBAD);
    address private nextOwner = address(0xBEEF);

    uint256 private constant P = 1_000_000;

    function setUp() public {
        vm.roll(100);
        oracle = new L1GasPriceOracle(owner, sequencer, 1_100_000, 500_000);
    }

    function testInitialConfig() public view {
        require(oracle.owner() == owner, "owner mismatch");
        require(oracle.sequencer() == sequencer, "sequencer mismatch");
        require(oracle.scalar() == 1_100_000, "scalar mismatch");
        require(oracle.compressionRatio() == 500_000, "compression mismatch");
        require(oracle.l1BaseFee() == 30 gwei, "base fee mismatch");
        require(oracle.l1BlobBaseFee() == 1 gwei, "blob fee mismatch");
        require(!oracle.useBlobPricing(), "blob pricing should be off");
    }

    function testFeeMatchesBreakdownForCalldataPricing() public {
        bytes memory data = hex"000102030000ff";

        vm.prank(sequencer);
        oracle.setL1GasData(40 gwei, 2 gwei, 500_000);

        vm.prank(owner);
        oracle.setL1BaseFeeScalar(1_250_000);

        uint256 fee = oracle.getL1Fee(data);
        (
            uint256 breakdownFee,
            uint256 l1GasUsed,
            uint256 l1Price,
            uint256 currentScalar,
            uint256 currentRatio
        ) = oracle.getFeeBreakdown(data);

        require(fee == breakdownFee, "fee/breakdown mismatch");
        require(l1Price == 40 gwei, "wrong calldata price");
        require(currentScalar == 1_100_000, "wrong scalar");
        require(currentRatio == 500_000, "wrong ratio");

        uint256 rawGas = (3 * 4) + (4 * 16) + 1088;
        uint256 expectedGasUsed = (((rawGas * 500_000) / P) * 1_250_000) / P;
        uint256 expectedFee = (expectedGasUsed * 40 gwei * 1_100_000) / P;
        require(l1GasUsed == expectedGasUsed, "gas used mismatch");
        require(fee == expectedFee, "fee mismatch");
    }

    function testFeeMatchesBreakdownForBlobPricing() public {
        bytes memory data = hex"01020304";

        vm.prank(sequencer);
        oracle.setL1GasData(50 gwei, 3 gwei, 400_000);

        vm.prank(owner);
        oracle.setL1BlobBaseFeeScalar(2_000_000);

        vm.prank(owner);
        oracle.setUseBlobPricing(true);

        uint256 fee = oracle.getL1Fee(data);
        (
            uint256 breakdownFee,
            uint256 l1GasUsed,
            uint256 l1Price,
            uint256 currentScalar,
        ) = oracle.getFeeBreakdown(data);

        require(fee == breakdownFee, "fee/breakdown mismatch");
        require(l1Price == 3 gwei, "wrong blob price");
        require(currentScalar == 1_100_000, "wrong scalar");

        uint256 rawGas = (4 * 16) + 1088;
        uint256 expectedGasUsed = (((rawGas * 400_000) / P) * 2_000_000) / P;
        uint256 expectedFee = (expectedGasUsed * 3 gwei * 1_100_000) / P;
        require(l1GasUsed == expectedGasUsed, "blob gas used mismatch");
        require(fee == expectedFee, "blob fee mismatch");
    }

    function testEffectiveL1PriceUsesActivePricingMode() public {
        require(oracle.getEffectiveL1Price() == (30 gwei * 1_000_000 * 1_100_000) / P / P, "calldata effective price");

        vm.prank(owner);
        oracle.setL1BlobBaseFeeScalar(2_500_000);
        vm.prank(owner);
        oracle.setUseBlobPricing(true);

        require(oracle.getEffectiveL1Price() == (1 gwei * 2_500_000 * 1_100_000) / P / P, "blob effective price");
    }

    function testOnlySequencerCanUpdateGasData() public {
        vm.prank(stranger);
        vm.expectRevert(L1GasPriceOracle.OnlySequencer.selector);
        oracle.setL1GasData(20 gwei, 1 gwei, 500_000);

        vm.prank(sequencer);
        oracle.setL1GasData(20 gwei, 1 gwei, 500_000);
        require(oracle.l1BaseFee() == 20 gwei, "sequencer update failed");
    }

    function testRejectsSameBlockDuplicateGasUpdate() public {
        vm.prank(sequencer);
        oracle.setL1GasData(20 gwei, 1 gwei, 500_000);

        vm.prank(sequencer);
        vm.expectRevert(L1GasPriceOracle.StaleUpdate.selector);
        oracle.setL1GasData(21 gwei, 1 gwei, 500_000);
    }

    function testAllowsNextBlockGasUpdate() public {
        vm.prank(sequencer);
        oracle.setL1GasData(20 gwei, 1 gwei, 500_000);

        vm.roll(block.number + 1);
        vm.prank(sequencer);
        oracle.setL1GasData(21 gwei, 2 gwei, 600_000);

        require(oracle.l1BaseFee() == 21 gwei, "next block base fee");
        require(oracle.l1BlobBaseFee() == 2 gwei, "next block blob fee");
        require(oracle.compressionRatio() == 600_000, "next block ratio");
    }

    function testRejectsOutOfRangeGasData() public {
        vm.prank(sequencer);
        vm.expectRevert(L1GasPriceOracle.ZeroValue.selector);
        oracle.setL1GasData(0, 1 gwei, 500_000);

        vm.prank(sequencer);
        vm.expectRevert(L1GasPriceOracle.InvalidL1BaseFee.selector);
        oracle.setL1GasData(10_001 gwei, 1 gwei, 500_000);

        vm.prank(sequencer);
        vm.expectRevert(L1GasPriceOracle.InvalidL1BlobBaseFee.selector);
        oracle.setL1GasData(1 gwei, 10_001 gwei, 500_000);

        vm.prank(sequencer);
        vm.expectRevert(L1GasPriceOracle.InvalidCompressionRatio.selector);
        oracle.setL1GasData(1 gwei, 1 gwei, 99_999);
    }

    function testScalarBounds() public {
        vm.prank(sequencer);
        vm.expectRevert(L1GasPriceOracle.InvalidScalar.selector);
        oracle.setScalar(1_000_000);

        vm.prank(sequencer);
        oracle.setScalar(1_500_000);
        require(oracle.scalar() == 1_500_000, "sequencer scalar update failed");

        vm.prank(owner);
        vm.expectRevert(L1GasPriceOracle.InvalidScalar.selector);
        oracle.emergencySetScalar(10_000_001);

        vm.prank(owner);
        oracle.emergencySetScalar(5_000_000);
        require(oracle.scalar() == 5_000_000, "emergency scalar failed");
    }

    function testOnlyOwnerCanSetPolicyAndSequencer() public {
        vm.prank(stranger);
        vm.expectRevert(L1GasPriceOracle.OnlyOwner.selector);
        oracle.setUseBlobPricing(true);

        vm.prank(owner);
        oracle.setUseBlobPricing(true);
        require(oracle.useBlobPricing(), "blob toggle failed");

        vm.prank(stranger);
        vm.expectRevert(L1GasPriceOracle.OnlyOwner.selector);
        oracle.setSequencer(address(0x1234));

        vm.prank(owner);
        oracle.setSequencer(address(0x1234));
        require(oracle.sequencer() == address(0x1234), "sequencer update failed");
    }

    function testTwoStepOwnershipTransfer() public {
        vm.prank(owner);
        oracle.transferOwnership(nextOwner);
        require(oracle.pendingOwner() == nextOwner, "pending owner mismatch");

        vm.prank(stranger);
        vm.expectRevert(L1GasPriceOracle.OnlyPendingOwner.selector);
        oracle.acceptOwnership();

        vm.prank(nextOwner);
        oracle.acceptOwnership();
        require(oracle.owner() == nextOwner, "ownership not accepted");
        require(oracle.pendingOwner() == address(0), "pending owner not cleared");
    }

    function testStaleness() public {
        vm.prank(sequencer);
        oracle.setL1GasData(20 gwei, 1 gwei, 500_000);
        require(!oracle.isStale(10), "should not be stale immediately");

        vm.roll(block.number + 11);
        require(oracle.isStale(10), "should be stale after max age");
    }

    function testOracleDataShape() public view {
        (
            uint256 l1BaseFee,
            uint256 l1BlobBaseFee,
            uint256 scalar,
            uint256 compressionRatio,
            uint256 lastUpdateBlock,
            uint256 l1BaseFeeScalar,
            uint256 l1BlobBaseFeeScalar,
            bool useBlobPricing
        ) = oracle.getOracleData();

        require(l1BaseFee == 30 gwei, "data base fee");
        require(l1BlobBaseFee == 1 gwei, "data blob fee");
        require(scalar == 1_100_000, "data scalar");
        require(compressionRatio == 500_000, "data ratio");
        require(lastUpdateBlock == 0, "data update block");
        require(l1BaseFeeScalar == P, "data base scalar");
        require(l1BlobBaseFeeScalar == P, "data blob scalar");
        require(!useBlobPricing, "data blob mode");
    }
}
