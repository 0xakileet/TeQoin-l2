// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title L1GasPriceOracle
 * @author TeQoin
 * @notice Tracks L1 gas prices and calculates L1 data fees for L2 transactions.
 *         Updated by the sequencer every L1 block via a system transaction.
 *
 * @dev This contract is the economic engine of TeQoin L2. Every transaction's
 *      L1 data fee is calculated by reading from this oracle.
 *
 *      Fee formula:
 *        l1Fee = adjustedGasUsed * l1Price * scalar / PRECISION
 *
 *        Where:
 *          rawDataGas =
 *              zeroBytes * 4 +
 *              nonZeroBytes * 16 +
 *              1088
 *
 *          compressedGas =
 *              rawDataGas * compressionRatio / PRECISION
 *
 *          adjustedGasUsed =
 *              compressedGas * priceScalar / PRECISION
 *
 *          l1Price =
 *              useBlobPricing ? l1BlobBaseFee : l1BaseFee
 *
 *          priceScalar =
 *              useBlobPricing ? l1BlobBaseFeeScalar : l1BaseFeeScalar
 *
 *      Storage layout (fixed slots for upgrade safety):
 *        slot 0:  l1BaseFee
 *        slot 1:  l1BlobBaseFee
 *        slot 2:  scalar
 *        slot 3:  compressionRatio
 *        slot 4:  lastUpdateBlock
 *        slot 5:  sequencer
 *        slot 6:  owner
 *        slot 7:  l1BaseFeeScalar
 *        slot 8:  l1BlobBaseFeeScalar
 *        slot 9:  useBlobPricing
 *        slot 10: pendingOwner
 */
contract L1GasPriceOracle {
    uint256 public constant PRECISION = 1_000_000;

    uint256 public constant SCALAR_MIN = 1_010_000;
    uint256 public constant SCALAR_MAX = 2_000_000;

    uint256 public constant COMPRESSION_MIN = 100_000;
    uint256 public constant COMPRESSION_MAX = 1_000_000;

    uint256 public constant FEE_SCALAR_MIN = 100_000;
    uint256 public constant FEE_SCALAR_MAX = 10_000_000;
    uint256 public constant EMERGENCY_SCALAR_MAX = 10_000_000;
    uint256 public constant L1_BASE_FEE_MAX = 10_000 gwei;
    uint256 public constant L1_BLOB_BASE_FEE_MAX = 10_000 gwei;

    uint256 internal constant TX_DATA_ZERO_GAS = 4;
    uint256 internal constant TX_DATA_NON_ZERO_GAS = 16;
    uint256 internal constant TX_ENVELOPE_OVERHEAD = 1088;

    uint256 public l1BaseFee;           // slot 0
    uint256 public l1BlobBaseFee;       // slot 1
    uint256 public scalar;              // slot 2
    uint256 public compressionRatio;    // slot 3
    uint256 public lastUpdateBlock;     // slot 4
    address public sequencer;           // slot 5
    address public owner;               // slot 6
    uint256 public l1BaseFeeScalar;     // slot 7
    uint256 public l1BlobBaseFeeScalar; // slot 8
    bool public useBlobPricing;         // slot 9
    address public pendingOwner;        // slot 10

    event L1GasDataUpdated(
        uint256 oldL1BaseFee,
        uint256 newL1BaseFee,
        uint256 oldL1BlobBaseFee,
        uint256 newL1BlobBaseFee,
        uint256 oldCompressionRatio,
        uint256 newCompressionRatio,
        uint256 oldScalar,
        uint256 newScalar,
        uint256 updateBlock
    );

    event ScalarUpdated(uint256 oldScalar, uint256 newScalar);
    event SequencerUpdated(address indexed oldSequencer, address indexed newSequencer);
    event OwnershipTransferStarted(address indexed oldOwner, address indexed pendingOwner);
    event OwnerUpdated(address indexed oldOwner, address indexed newOwner);
    event BlobPricingToggled(bool useBlobPricing);
    event L1BaseFeeScalarUpdated(uint256 oldScalar, uint256 newScalar);
    event L1BlobBaseFeeScalarUpdated(uint256 oldScalar, uint256 newScalar);

    error OnlySequencer();
    error OnlyOwner();
    error OnlyPendingOwner();
    error InvalidScalar();
    error InvalidCompressionRatio();
    error InvalidFeeScalar();
    error InvalidL1BaseFee();
    error InvalidL1BlobBaseFee();
    error ZeroAddress();
    error ZeroValue();
    error StaleUpdate();

    modifier onlySequencer() {
        if (msg.sender != sequencer) revert OnlySequencer();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    /**
     * @param _owner        Owner address for admin controls
     * @param _sequencer    Sequencer address that updates pricing
     * @param _scalar       Initial scalar (recommended: 1_100_000 = 1.10x)
     * @param _compression  Initial compression ratio (recommended: 500_000 = 0.50)
     */
    constructor(
        address _owner,
        address _sequencer,
        uint256 _scalar,
        uint256 _compression
    ) {
        if (_owner == address(0) || _sequencer == address(0)) revert ZeroAddress();
        if (_scalar < SCALAR_MIN || _scalar > SCALAR_MAX) revert InvalidScalar();
        if (_compression < COMPRESSION_MIN || _compression > COMPRESSION_MAX) revert InvalidCompressionRatio();

        owner = _owner;
        sequencer = _sequencer;
        scalar = _scalar;
        compressionRatio = _compression;

        l1BaseFee = 30 gwei;
        l1BlobBaseFee = 1 gwei;
        l1BaseFeeScalar = PRECISION;
        l1BlobBaseFeeScalar = PRECISION;
        useBlobPricing = false;
    }

    /**
     * @notice Update L1 gas data.
     * @dev Same-block duplicate updates are rejected to prevent silent overwrites.
     */
    function setL1GasData(
        uint256 _l1BaseFee,
        uint256 _l1BlobBaseFee,
        uint256 _compressionRatio
    ) external onlySequencer {
        if (block.number == lastUpdateBlock) revert StaleUpdate();
        _validateL1GasData(_l1BaseFee, _l1BlobBaseFee, _compressionRatio);

        _applyL1GasData(_l1BaseFee, _l1BlobBaseFee, _compressionRatio, scalar);
    }

    function setScalar(uint256 _newScalar) external onlySequencer {
        if (_newScalar < SCALAR_MIN || _newScalar > SCALAR_MAX) revert InvalidScalar();

        uint256 oldScalar = scalar;
        scalar = _newScalar;

        emit ScalarUpdated(oldScalar, _newScalar);
    }

    function setL1GasDataAndScalar(
        uint256 _l1BaseFee,
        uint256 _l1BlobBaseFee,
        uint256 _compressionRatio,
        uint256 _newScalar
    ) external onlySequencer {
        if (block.number == lastUpdateBlock) revert StaleUpdate();
        _validateL1GasData(_l1BaseFee, _l1BlobBaseFee, _compressionRatio);
        if (_newScalar < SCALAR_MIN || _newScalar > SCALAR_MAX) revert InvalidScalar();

        _applyL1GasData(_l1BaseFee, _l1BlobBaseFee, _compressionRatio, _newScalar);
    }

    function getL1Fee(bytes calldata _data) external view returns (uint256 fee) {
        (uint256 l1GasUsed, uint256 l1Price, uint256 currentScalar) = _feeInputs(_data);
        fee = (l1GasUsed * l1Price * currentScalar) / PRECISION;
    }

    function getL1GasUsed(bytes calldata _data) public view returns (uint256 gasUsed) {
        return _getL1GasUsed(_data);
    }

    function getFeeBreakdown(bytes calldata _data)
        external
        view
        returns (
            uint256 l1Fee,
            uint256 l1GasUsed,
            uint256 l1Price,
            uint256 currentScalar,
            uint256 currentRatio
        )
    {
        currentRatio = compressionRatio;
        (l1GasUsed, l1Price, currentScalar) = _feeInputs(_data);
        l1Fee = (l1GasUsed * l1Price * currentScalar) / PRECISION;
    }

    function getEffectiveL1Price() external view returns (uint256) {
        return _effectiveL1Price();
    }

    function isStale(uint256 _maxAge) external view returns (bool) {
        return block.number > lastUpdateBlock + _maxAge;
    }

    function getOracleData()
        external
        view
        returns (
            uint256 _l1BaseFee,
            uint256 _l1BlobBaseFee,
            uint256 _scalar,
            uint256 _compressionRatio,
            uint256 _lastUpdateBlock,
            uint256 _l1BaseFeeScalar,
            uint256 _l1BlobBaseFeeScalar,
            bool _useBlobPricing
        )
    {
        return (
            l1BaseFee,
            l1BlobBaseFee,
            scalar,
            compressionRatio,
            lastUpdateBlock,
            l1BaseFeeScalar,
            l1BlobBaseFeeScalar,
            useBlobPricing
        );
    }

    function setSequencer(address _newSequencer) external onlyOwner {
        if (_newSequencer == address(0)) revert ZeroAddress();

        address old = sequencer;
        sequencer = _newSequencer;
        emit SequencerUpdated(old, _newSequencer);
    }

    function transferOwnership(address _newOwner) external onlyOwner {
        if (_newOwner == address(0)) revert ZeroAddress();

        pendingOwner = _newOwner;
        emit OwnershipTransferStarted(owner, _newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert OnlyPendingOwner();

        address oldOwner = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnerUpdated(oldOwner, msg.sender);
    }

    /**
     * @notice Toggle between blob pricing and calldata pricing.
     * @dev Owner only because changing pricing mode is a governance-level fee policy change.
     */
    function setUseBlobPricing(bool _useBlob) external onlyOwner {
        useBlobPricing = _useBlob;
        emit BlobPricingToggled(_useBlob);
    }

    function setL1BaseFeeScalar(uint256 _scalar) external onlyOwner {
        _validateFeeScalar(_scalar);

        uint256 oldScalar = l1BaseFeeScalar;
        l1BaseFeeScalar = _scalar;
        emit L1BaseFeeScalarUpdated(oldScalar, _scalar);
    }

    function setL1BlobBaseFeeScalar(uint256 _scalar) external onlyOwner {
        _validateFeeScalar(_scalar);

        uint256 oldScalar = l1BlobBaseFeeScalar;
        l1BlobBaseFeeScalar = _scalar;
        emit L1BlobBaseFeeScalarUpdated(oldScalar, _scalar);
    }

    function emergencySetScalar(uint256 _scalar) external onlyOwner {
        if (_scalar < SCALAR_MIN || _scalar > EMERGENCY_SCALAR_MAX) revert InvalidScalar();

        uint256 old = scalar;
        scalar = _scalar;
        emit ScalarUpdated(old, _scalar);
    }

    function _validateL1GasData(
        uint256 _l1BaseFee,
        uint256 _l1BlobBaseFee,
        uint256 _compressionRatio
    ) internal pure {
        if (_l1BaseFee == 0 || _l1BlobBaseFee == 0) revert ZeroValue();
        if (_l1BaseFee > L1_BASE_FEE_MAX) revert InvalidL1BaseFee();
        if (_l1BlobBaseFee > L1_BLOB_BASE_FEE_MAX) revert InvalidL1BlobBaseFee();
        if (_compressionRatio < COMPRESSION_MIN || _compressionRatio > COMPRESSION_MAX) {
            revert InvalidCompressionRatio();
        }
    }

    function _validateFeeScalar(uint256 _scalar) internal pure {
        if (_scalar < FEE_SCALAR_MIN || _scalar > FEE_SCALAR_MAX) revert InvalidFeeScalar();
    }

    function _applyL1GasData(
        uint256 _newL1BaseFee,
        uint256 _newL1BlobBaseFee,
        uint256 _newCompressionRatio,
        uint256 _newScalar
    ) internal {
        uint256 oldL1BaseFee = l1BaseFee;
        uint256 oldL1BlobBaseFee = l1BlobBaseFee;
        uint256 oldCompressionRatio = compressionRatio;
        uint256 oldScalar = scalar;

        l1BaseFee = _newL1BaseFee;
        l1BlobBaseFee = _newL1BlobBaseFee;
        compressionRatio = _newCompressionRatio;
        lastUpdateBlock = block.number;
        scalar = _newScalar;

        emit L1GasDataUpdated(
            oldL1BaseFee,
            _newL1BaseFee,
            oldL1BlobBaseFee,
            _newL1BlobBaseFee,
            oldCompressionRatio,
            _newCompressionRatio,
            oldScalar,
            _newScalar,
            block.number
        );

        if (oldScalar != _newScalar) {
            emit ScalarUpdated(oldScalar, _newScalar);
        }
    }

    function _feeInputs(bytes calldata _data)
        internal
        view
        returns (uint256 l1GasUsed, uint256 l1Price, uint256 currentScalar)
    {
        l1GasUsed = _getL1GasUsed(_data);
        l1Price = useBlobPricing ? l1BlobBaseFee : l1BaseFee;
        currentScalar = scalar;
    }

    function _effectiveL1Price() internal view returns (uint256) {
        uint256 basePrice = useBlobPricing ? l1BlobBaseFee : l1BaseFee;
        uint256 priceScalar = useBlobPricing ? l1BlobBaseFeeScalar : l1BaseFeeScalar;
        return (basePrice * priceScalar * scalar) / PRECISION / PRECISION;
    }

    function _getL1GasUsed(bytes calldata _data) internal view returns (uint256 gasUsed) {
        uint256 dataGas;
        assembly {
            let dataLen := _data.length
            let dataOffset := _data.offset
            let zeroCount := 0

            let chunks := div(dataLen, 32)
            let remainder := mod(dataLen, 32)

            for { let i := 0 } lt(i, chunks) { i := add(i, 1) } {
                let word := calldataload(add(dataOffset, mul(i, 32)))
                for { let j := 0 } lt(j, 32) { j := add(j, 1) } {
                    if iszero(byte(j, word)) { zeroCount := add(zeroCount, 1) }
                }
            }

            if gt(remainder, 0) {
                let word := calldataload(add(dataOffset, mul(chunks, 32)))
                for { let j := 0 } lt(j, remainder) { j := add(j, 1) } {
                    if iszero(byte(j, word)) { zeroCount := add(zeroCount, 1) }
                }
            }

            let nonZeroCount := sub(dataLen, zeroCount)
            dataGas := add(add(mul(zeroCount, 4), mul(nonZeroCount, 16)), 1088)
        }

        uint256 compressedGas = (dataGas * compressionRatio) / PRECISION;
        uint256 priceScalar = useBlobPricing ? l1BlobBaseFeeScalar : l1BaseFeeScalar;
        gasUsed = (compressedGas * priceScalar) / PRECISION;
    }
}
