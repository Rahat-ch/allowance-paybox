// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC3009} from "./IERC3009.sol";
import {PoolKey, ISwapper} from "./uniswap/IV4.sol";

/// @title Allowance
/// @notice One Owner's budget for exactly one Agent, in a single ERC-20 token, governed by one Policy.
///         The Agent can only ask to spend. Spends at or below the Auto Limit are paid at once;
///         spends above it wait for the Owner; anything that breaks the Policy reverts (Blocked).
/// @dev Rolling limits use hourly buckets. A spend reserves its amount against the Daily Cap the
///      moment it is Approved or Pending, so no mix of small, split or retried spends can exceed it.
/// @dev PayBox edition: a payee entry of address(0) is a wildcard (any recipient allowed), and the Agent can
///      also spend by EIP-712 signature (spendWithSig) so a Relayer pays the gas and is repaid in the token.
contract Allowance is ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.Bytes32Set;

    // ---------------------------------------------------------------- types

    struct Policy {
        /// Most that Approved and Pending spends may reserve over any rolling 24 hours.
        uint128 dailyCap;
        /// Largest spend paid without the Owner.
        uint128 autoLimit;
        /// Largest single spend allowed at all, even with the Owner's approval.
        uint128 hardCeiling;
        /// Most Approved and Pending spends per rolling hour.
        uint32 velocityLimit;
    }

    enum Status {
        None,
        Pending, // waiting for the Owner; holds a Reservation
        Paid, // money left the Allowance
        Rejected, // Owner turned it down
        Expired, // nobody decided within PENDING_TTL
        Cancelled // ended by Revoke
    }

    enum Kind {
        Pay, // send `amount` of token to `payee`
        Swap // swap `amount` of token into `payee` (= tokenOut) via Uniswap v4; output stays here
    }

    struct Request {
        address payee; // Pay: recipient. Swap: tokenOut.
        uint128 amount; // Pay: amount paid. Swap: amountIn of token.
        uint64 requestedAt;
        uint64 reservedHour; // bucket holding its Reservation
        Status status;
        bytes32 memoHash;
        Kind kind;
        uint128 minAmountOut; // Swap only
    }

    /// Owner-allowed Uniswap v4 pool for swapping token -> tokenOut (hooks always none).
    struct SwapPool {
        uint24 fee;
        int24 tickSpacing; // 0 = not allowed
        /// Owner's price floor: every swap must return at least amountIn * minOutPerInWad / 1e18 of tokenOut
        /// (base units), whatever minAmountOut the Agent asks for. 0 = no floor.
        uint256 minOutPerInWad;
    }

    /// A swap pool to allow at creation (see setSwapPool).
    struct SwapInit {
        address tokenOut;
        uint24 fee;
        int24 tickSpacing;
        uint256 minOutPerInWad;
    }

    // ---------------------------------------------------------------- constants

    uint256 public constant HOUR = 1 hours;
    /// Buckets in the Daily Cap window: this hour and the 24 before it.
    uint256 public constant DAY_BUCKETS = 25;
    /// Buckets in the Velocity window: this hour and the one before it.
    uint256 public constant VELOCITY_BUCKETS = 2;
    /// A Pending spend expires this long after it was requested.
    uint256 public constant PENDING_TTL = 24 hours;
    /// Most requests that may wait for the Owner at once; bounds the cost of sweeping and revoking.
    uint256 public constant MAX_OPEN = 16;
    /// What the Agent signs to spend through a Relayer. `fee` goes to whoever submits it.
    bytes32 public constant SPEND_TYPEHASH = keccak256(
        "Spend(bytes32 requestId,address payee,uint256 amount,uint256 fee,bytes32 memoHash,uint256 deadline)"
    );
    /// isPayee[ANY_PAYEE] == true lets the Agent pay any recipient (still within the Policy).
    address public constant ANY_PAYEE = address(0);

    // ---------------------------------------------------------------- state

    address public owner;
    IERC20 public immutable token;
    address public agent;
    /// Unix time after which the Agent can no longer spend: the Agent's access is temporary.
    uint64 public agentExpiry;

    Policy public policy;
    bool public paused;
    bool public revoked;

    mapping(address => bool) public isPayee;
    mapping(uint256 => uint256) public reservedIn; // hour => amount
    mapping(uint256 => uint256) public countIn; // hour => spends
    mapping(bytes32 => Request) internal _requests;
    EnumerableSet.Bytes32Set internal _open;

    /// Sum of Pending amounts: funds the Owner can't withdraw.
    uint256 public held;

    /// Contract that executes swaps (UniswapV4Swapper). Set by the Owner.
    address public swapper;
    mapping(address => SwapPool) public swapPools; // tokenOut => pool

    // ---------------------------------------------------------------- events

    event SpendPaid(bytes32 indexed requestId, address indexed payee, uint256 amount, bool byOwner);
    event SpendPending(
        bytes32 indexed requestId, address indexed payee, uint256 amount, uint256 expiresAt, string memo
    );
    event SpendClosed(bytes32 indexed requestId, Status status);
    event PolicySet(Policy policy);
    event PayeeSet(address indexed payee, bool allowed);
    event Paused(bool paused);
    event Revoked(uint256 cancelled);
    event AgentSet(address indexed agent, uint64 expiry);
    event Withdrawn(address indexed to, uint256 amount);
    event SwapExecuted(
        bytes32 indexed requestId, address indexed tokenOut, uint256 amountIn, uint256 amountOut, bool byOwner
    );
    event SwapPending(
        bytes32 indexed requestId,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        uint256 expiresAt,
        string memo
    );
    event SwapperSet(address indexed swapper);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event SwapPoolSet(address indexed tokenOut, uint24 fee, int24 tickSpacing, uint256 minOutPerInWad);
    event TokenWithdrawn(address indexed token, address indexed to, uint256 amount);
    event RelayerPaid(bytes32 indexed key, address indexed relayer, uint256 fee);
    event ToppedUp(address indexed from, uint256 amount);

    // ---------------------------------------------------------------- errors (Blocked reasons)

    error NotOwner();
    error NotAgent();
    error IsPaused();
    error IsRevoked();
    error AgentExpired(uint256 expiredAt);
    error UnknownPayee(address payee);
    error OverHardCeiling(uint256 amount, uint256 hardCeiling);
    /// @param retryAfter unix time from which it fits; 0 if it never can.
    error DailyCapExceeded(uint256 used, uint256 cap, uint256 retryAfter);
    error VelocityExceeded(uint256 used, uint256 limit, uint256 retryAfter);
    error IdempotencyConflict(bytes32 requestId);
    error InvalidRequest();
    error InvalidPolicy();
    error NotPending(bytes32 requestId, Status status);
    error InsufficientFree(uint256 requested, uint256 free);
    error UnknownSwapPool(address tokenOut);
    error NoSwapper();
    error SwapSlippage(uint256 amountOut, uint256 minAmountOut);
    error SwapOverspent(uint256 spent, uint256 amountIn);
    error TooManyPending(uint256 open);
    error SignatureExpired(uint256 deadline);
    error BadSignature();
    /// A signed spend must be payable at once; amounts above the Auto Limit need the Owner.
    error NeedsOwner(uint256 total, uint256 autoLimit);

    // ---------------------------------------------------------------- setup

    constructor(
        address owner_,
        address agent_,
        uint64 agentExpiry_,
        IERC20 token_,
        Policy memory policy_,
        address[] memory payees,
        address swapper_,
        SwapInit[] memory pools
    ) EIP712("Allowance", "1") {
        if (owner_ == address(0) || agent_ == address(0) || address(token_) == address(0)) {
            revert InvalidRequest();
        }
        owner = owner_;
        token = token_;
        _setAgent(agent_, agentExpiry_);
        _setPolicy(policy_);
        for (uint256 i; i < payees.length; ++i) {
            isPayee[payees[i]] = true;
            emit PayeeSet(payees[i], true);
        }
        if (swapper_ != address(0)) {
            swapper = swapper_;
            emit SwapperSet(swapper_);
        }
        for (uint256 i; i < pools.length; ++i) {
            _setSwapPool(pools[i].tokenOut, pools[i].fee, pools[i].tickSpacing, pools[i].minOutPerInWad);
        }
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    // ---------------------------------------------------------------- agent

    /// @notice The Agent asks to pay `amount` to `payee`.
    /// @param requestId The Agent's idempotency key. An identical retry returns the current status
    ///        and never pays twice; a retry with different details reverts IdempotencyConflict.
    /// @return status Paid (at or below the Auto Limit) or Pending (waiting for the Owner).
    function spend(bytes32 requestId, address payee, uint256 amount, string calldata memo)
        external
        nonReentrant
        returns (Status status)
    {
        if (msg.sender != agent) revert NotAgent();
        if (requestId == bytes32(0) || amount == 0 || payee == ANY_PAYEE) revert InvalidRequest();
        _sweepExpired();

        Request storage r = _requests[requestId];
        if (r.status != Status.None) {
            if (r.kind != Kind.Pay || r.payee != payee || r.amount != amount || r.memoHash != keccak256(bytes(memo))) {
                revert IdempotencyConflict(requestId);
            }
            _applyExpiry(requestId, r);
            return r.status;
        }

        _check(payee, amount, false);
        // Never pay out of funds held for Pending requests.
        if (amount > _free()) revert InsufficientFree(amount, _free());
        _record(r, payee, amount, memo);

        if (amount <= policy.autoLimit) {
            r.status = Status.Paid;
            token.safeTransfer(payee, amount);
            emit SpendPaid(requestId, payee, amount, false);
        } else {
            if (_open.length() >= MAX_OPEN) revert TooManyPending(_open.length());
            r.status = Status.Pending;
            held += amount;
            _open.add(requestId);
            emit SpendPending(requestId, payee, amount, block.timestamp + PENDING_TTL, memo);
        }
        return r.status;
    }

    /// @notice Pay `payee` on the Agent's EIP-712 signature, submitted by anyone (a Relayer), who receives `fee`.
    ///         `amount + fee` counts against every limit, and must be payable now (at or below the Auto Limit).
    ///         `requestId` is the replay guard: a resubmission returns the existing status and pays nothing.
    function spendWithSig(
        bytes32 requestId,
        address payee,
        uint256 amount,
        uint256 fee,
        string calldata memo,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant returns (Status) {
        _verifySpend(requestId, payee, amount, fee, keccak256(bytes(memo)), deadline, signature);
        return _spendSigned(requestId, payee, amount, fee, memo);
    }

    function _verifySpend(
        bytes32 requestId,
        address payee,
        uint256 amount,
        uint256 fee,
        bytes32 memoHash,
        uint256 deadline,
        bytes calldata signature
    ) internal view {
        if (block.timestamp > deadline) revert SignatureExpired(deadline);
        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(SPEND_TYPEHASH, requestId, payee, amount, fee, memoHash, deadline))
        );
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        if (err != ECDSA.RecoverError.NoError || signer != agent) revert BadSignature();
    }

    function _spendSigned(bytes32 requestId, address payee, uint256 amount, uint256 fee, string calldata memo)
        internal
        returns (Status)
    {
        if (requestId == bytes32(0) || amount == 0 || payee == ANY_PAYEE) revert InvalidRequest();
        _sweepExpired();

        uint256 total = amount + fee;
        Request storage r = _requests[requestId];
        if (r.status != Status.None) {
            if (r.kind != Kind.Pay || r.payee != payee || r.amount != total || r.memoHash != keccak256(bytes(memo))) {
                revert IdempotencyConflict(requestId);
            }
            return r.status;
        }

        _check(payee, total, false);
        if (total > policy.autoLimit) revert NeedsOwner(total, policy.autoLimit);
        if (total > _free()) revert InsufficientFree(total, _free());
        _record(r, payee, total, memo);
        r.status = Status.Paid;
        token.safeTransfer(payee, amount);
        emit SpendPaid(requestId, payee, amount, false);
        if (fee > 0) {
            token.safeTransfer(msg.sender, fee);
            emit RelayerPaid(requestId, msg.sender, fee);
        }
        return Status.Paid;
    }

    /// @notice Fund this Allowance from `from` with a signed EIP-3009 USDC authorization (no gas for `from`).
    ///         The authorization's nonce must be keccak256(abi.encode(address(this), fee, salt)), which binds the
    ///         Relayer's `fee` (paid to msg.sender out of `value`) to what `from` signed.
    function topUpWithAuth(
        address from,
        uint256 value,
        uint256 fee,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 salt,
        bytes calldata signature
    ) external nonReentrant {
        if (fee > value) revert InvalidRequest();
        bytes32 nonce = keccak256(abi.encode(address(this), fee, salt));
        IERC3009(address(token)).receiveWithAuthorization(
            from, address(this), value, validAfter, validBefore, nonce, signature
        );
        emit ToppedUp(from, value - fee);
        if (fee > 0) {
            token.safeTransfer(msg.sender, fee);
            emit RelayerPaid(nonce, msg.sender, fee);
        }
    }

    /// @notice The Agent asks to swap `amountIn` of `token` into an Owner-allowed `tokenOut` via Uniswap v4.
    ///         Same guardrails as `spend` (amountIn counts as the amount). The output stays in this contract.
    /// @param minAmountOut Least tokenOut to accept; also used if the Owner approves it later.
    /// @return status Paid (swapped now, at or below the Auto Limit) or Pending (waiting for the Owner).
    function swap(bytes32 requestId, address tokenOut, uint256 amountIn, uint256 minAmountOut, string calldata memo)
        external
        nonReentrant
        returns (Status status)
    {
        if (msg.sender != agent) revert NotAgent();
        if (requestId == bytes32(0) || amountIn == 0 || minAmountOut > type(uint128).max) revert InvalidRequest();
        _sweepExpired();

        Request storage r = _requests[requestId];
        if (r.status != Status.None) {
            if (
                r.kind != Kind.Swap || r.payee != tokenOut || r.amount != amountIn || r.minAmountOut != minAmountOut
                    || r.memoHash != keccak256(bytes(memo))
            ) revert IdempotencyConflict(requestId);
            _applyExpiry(requestId, r);
            return r.status;
        }

        _check(tokenOut, amountIn, true);
        if (amountIn > _free()) revert InsufficientFree(amountIn, _free());
        _record(r, tokenOut, amountIn, memo);
        r.kind = Kind.Swap;
        r.minAmountOut = uint128(minAmountOut);

        if (amountIn <= policy.autoLimit) {
            r.status = Status.Paid;
            uint256 out = _swap(tokenOut, amountIn, minAmountOut);
            emit SwapExecuted(requestId, tokenOut, amountIn, out, false);
        } else {
            if (_open.length() >= MAX_OPEN) revert TooManyPending(_open.length());
            r.status = Status.Pending;
            held += amountIn;
            _open.add(requestId);
            emit SwapPending(requestId, tokenOut, amountIn, minAmountOut, block.timestamp + PENDING_TTL, memo);
        }
        return r.status;
    }

    /// @notice What `spend` would do right now, without doing it. Reverts with the same Blocked error.
    function preview(address payee, uint256 amount) external view returns (Status) {
        _check(payee, amount, false);
        if (amount > _freeAfterExpiry()) revert InsufficientFree(amount, _freeAfterExpiry());
        return amount <= policy.autoLimit ? Status.Paid : Status.Pending;
    }

    /// @notice What `swap` would do right now (guardrails only, not price). Reverts with the same Blocked error.
    function previewSwap(address tokenOut, uint256 amountIn) external view returns (Status) {
        _check(tokenOut, amountIn, true);
        if (amountIn > _freeAfterExpiry()) revert InsufficientFree(amountIn, _freeAfterExpiry());
        return amountIn <= policy.autoLimit ? Status.Paid : Status.Pending;
    }

    // ---------------------------------------------------------------- owner: decisions

    /// @notice Approve a Pending spend (pay it) or swap (execute it with its stored minAmountOut) now.
    ///         Allowlist / allowed pool and Hard Ceiling are re-checked.
    function approve(bytes32 requestId) external onlyOwner nonReentrant {
        Request storage r = _decidable(requestId);
        bool isSwap = r.kind == Kind.Swap;
        if (isSwap ? swapPools[r.payee].tickSpacing == 0 : !_payeeAllowed(r.payee)) _revertUnknown(r.payee, isSwap);
        if (r.amount > policy.hardCeiling) revert OverHardCeiling(r.amount, policy.hardCeiling);
        if (revoked) revert IsRevoked();

        // Move the Reservation to now so it counts for a full window from payment.
        uint256 hour = block.timestamp / HOUR;
        if (r.reservedHour != hour) {
            reservedIn[r.reservedHour] -= r.amount;
            reservedIn[hour] += r.amount;
            r.reservedHour = uint64(hour);
        }
        held -= r.amount;
        _open.remove(requestId);
        r.status = Status.Paid;
        if (isSwap) {
            uint256 out = _swap(r.payee, r.amount, r.minAmountOut);
            emit SwapExecuted(requestId, r.payee, r.amount, out, true);
        } else {
            token.safeTransfer(r.payee, r.amount);
            emit SpendPaid(requestId, r.payee, r.amount, true);
        }
    }

    function reject(bytes32 requestId) external onlyOwner {
        Request storage r = _decidable(requestId);
        _close(requestId, r, Status.Rejected);
    }

    /// @notice Anyone may release every expired Pending request at once.
    function sweepExpired() external {
        _sweepExpired();
    }

    /// @notice Anyone may apply a due expiry, releasing its Reservation.
    function expire(bytes32 requestId) external returns (Status) {
        Request storage r = _requests[requestId];
        _applyExpiry(requestId, r);
        return r.status;
    }

    // ---------------------------------------------------------------- owner: controls

    function pause() external onlyOwner {
        paused = true;
        emit Paused(true);
    }

    function unpause() external onlyOwner {
        if (revoked) revert IsRevoked();
        paused = false;
        emit Paused(false);
    }

    /// @notice Permanently remove the Agent and cancel every open spend.
    function revoke() external onlyOwner {
        if (revoked) revert IsRevoked();
        revoked = true;
        uint256 n = _open.length();
        while (_open.length() > 0) {
            bytes32 id = _open.at(_open.length() - 1);
            _close(id, _requests[id], Status.Cancelled);
        }
        emit Revoked(n);
    }

    /// @notice Replace the Agent's key and/or extend or shorten its access.
    function setAgent(address newAgent, uint64 expiry) external onlyOwner {
        if (revoked) revert IsRevoked();
        _setAgent(newAgent, expiry);
    }

    function setPolicy(Policy calldata p) external onlyOwner {
        _setPolicy(p);
    }

    function setPayee(address payee, bool allowed) external onlyOwner {
        isPayee[payee] = allowed;
        emit PayeeSet(payee, allowed);
    }

    function setSwapper(address swapper_) external onlyOwner {
        swapper = swapper_;
        emit SwapperSet(swapper_);
    }

    /// @notice Allow swapping into `tokenOut` through the v4 pool (token, tokenOut, fee, tickSpacing, no hooks).
    ///         tickSpacing 0 disallows it.
    function setSwapPool(address tokenOut, uint24 fee, int24 tickSpacing, uint256 minOutPerInWad) external onlyOwner {
        _setSwapPool(tokenOut, fee, tickSpacing, minOutPerInWad);
    }

    /// @notice Hand control to a new Owner, e.g. a governed (multisig / Bloxchain) account.
    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidRequest();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function _setSwapPool(address tokenOut, uint24 fee, int24 tickSpacing, uint256 minOutPerInWad) internal {
        if (tokenOut == address(token) || tokenOut == address(0) || tickSpacing < 0) revert InvalidRequest();
        swapPools[tokenOut] = SwapPool(fee, tickSpacing, minOutPerInWad);
        emit SwapPoolSet(tokenOut, fee, tickSpacing, minOutPerInWad);
    }

    /// @notice Withdraw any token other than the budget token (e.g. swap output).
    function withdrawToken(IERC20 t, address to, uint256 amount) external onlyOwner nonReentrant {
        if (t == token) revert InvalidRequest();
        t.safeTransfer(to, amount);
        emit TokenWithdrawn(address(t), to, amount);
    }

    /// @notice Withdraw funds not held by Pending spends.
    function withdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        _sweepExpired();
        uint256 avail = _free();
        if (amount > avail) revert InsufficientFree(amount, avail);
        token.safeTransfer(to, amount);
        emit Withdrawn(to, amount);
    }

    // ---------------------------------------------------------------- views

    function getRequest(bytes32 requestId) external view returns (Request memory r) {
        r = _requests[requestId];
        if (r.status == Status.Pending && block.timestamp >= r.requestedAt + PENDING_TTL) r.status = Status.Expired;
    }

    function openRequests() external view returns (bytes32[] memory) {
        return _open.values();
    }

    function usedInWindow() public view returns (uint256 used) {
        uint256 now_ = block.timestamp / HOUR;
        for (uint256 h = _windowStart(now_, DAY_BUCKETS); h <= now_; ++h) used += reservedIn[h];
    }

    function velocityUsed() public view returns (uint256 used) {
        uint256 now_ = block.timestamp / HOUR;
        for (uint256 h = _windowStart(now_, VELOCITY_BUCKETS); h <= now_; ++h) used += countIn[h];
    }

    /// @notice Daily Cap left right now.
    function available() external view returns (uint256) {
        uint256 used = usedInWindow();
        return used >= policy.dailyCap ? 0 : policy.dailyCap - used;
    }

    /// @notice Budget-token funds not held by live Pending requests (expired ones count as released).
    function free() external view returns (uint256) {
        return _freeAfterExpiry();
    }

    // ---------------------------------------------------------------- internal

    /// @param target Pay: payee. Swap: tokenOut.
    function _check(address target, uint256 amount, bool isSwap) internal view {
        if (revoked) revert IsRevoked();
        if (paused) revert IsPaused();
        if (block.timestamp >= agentExpiry) revert AgentExpired(agentExpiry);
        if (isSwap ? swapPools[target].tickSpacing == 0 : !_payeeAllowed(target)) _revertUnknown(target, isSwap);
        Policy memory p = policy;
        if (amount > p.hardCeiling) revert OverHardCeiling(amount, p.hardCeiling);

        uint256 now_ = block.timestamp / HOUR;

        uint256 used = usedInWindow();
        if (used + amount > p.dailyCap) {
            uint256 retryAfter;
            if (amount <= p.dailyCap) {
                // Walk the window oldest first: bucket h leaves it when hour h + DAY_BUCKETS starts.
                uint256 still = used;
                for (uint256 h = _windowStart(now_, DAY_BUCKETS); h <= now_; ++h) {
                    still -= reservedIn[h];
                    if (still + amount <= p.dailyCap) {
                        retryAfter = (h + DAY_BUCKETS) * HOUR;
                        break;
                    }
                }
            }
            revert DailyCapExceeded(used, p.dailyCap, retryAfter);
        }

        uint256 vUsed = velocityUsed();
        if (vUsed >= p.velocityLimit) {
            uint256 retryAfter = countIn[now_] < p.velocityLimit ? (now_ + 1) * HOUR : (now_ + VELOCITY_BUCKETS) * HOUR;
            revert VelocityExceeded(vUsed, p.velocityLimit, retryAfter);
        }
    }

    function _payeeAllowed(address payee) internal view returns (bool) {
        return isPayee[payee] || (payee != ANY_PAYEE && isPayee[ANY_PAYEE]);
    }

    /// @notice EIP-712 domain separator for Spend signatures (name "Allowance", version "1").
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function _revertUnknown(address target, bool isSwap) internal pure {
        if (isSwap) revert UnknownSwapPool(target);
        revert UnknownPayee(target);
    }

    /// Reserves against the Daily Cap and Velocity and fills the common Request fields.
    function _record(Request storage r, address target, uint256 amount, string calldata memo) internal {
        uint256 hour = block.timestamp / HOUR;
        reservedIn[hour] += amount;
        countIn[hour] += 1;
        r.payee = target;
        r.amount = uint128(amount);
        r.requestedAt = uint64(block.timestamp);
        r.reservedHour = uint64(hour);
        r.memoHash = keccak256(bytes(memo));
    }

    /// Swaps exactly-in through the Owner's swapper and pool; the contract builds the call itself and
    /// checks real balance changes rather than trusting the swapper.
    function _swap(address tokenOut, uint256 amountIn, uint256 minAmountOut) internal returns (uint256 out) {
        address s = swapper;
        if (s == address(0)) revert NoSwapper();
        SwapPool memory p = swapPools[tokenOut];
        // The Owner's price floor applies whatever the Agent asked for.
        uint256 floor = amountIn * p.minOutPerInWad / 1e18;
        if (floor > minAmountOut) minAmountOut = floor;
        bool zeroForOne = address(token) < tokenOut;
        PoolKey memory key = PoolKey({
            currency0: zeroForOne ? address(token) : tokenOut,
            currency1: zeroForOne ? tokenOut : address(token),
            fee: p.fee,
            tickSpacing: p.tickSpacing,
            hooks: address(0)
        });

        IERC20 tOut = IERC20(tokenOut);
        uint256 inBefore = token.balanceOf(address(this));
        uint256 outBefore = tOut.balanceOf(address(this));
        token.forceApprove(s, amountIn);
        ISwapper(s).swapExactIn(key, zeroForOne, amountIn, minAmountOut, address(this));
        token.forceApprove(s, 0);

        uint256 spent = inBefore - token.balanceOf(address(this));
        if (spent > amountIn) revert SwapOverspent(spent, amountIn);
        out = tOut.balanceOf(address(this)) - outBefore;
        if (out < minAmountOut) revert SwapSlippage(out, minAmountOut);
    }

    function _decidable(bytes32 requestId) internal returns (Request storage r) {
        r = _requests[requestId];
        _applyExpiry(requestId, r);
        if (r.status != Status.Pending) revert NotPending(requestId, r.status);
    }

    function _applyExpiry(bytes32 requestId, Request storage r) internal {
        if (r.status == Status.Pending && block.timestamp >= r.requestedAt + PENDING_TTL) {
            _close(requestId, r, Status.Expired);
        }
    }

    /// Ends a Pending spend without paying: releases its Reservation (Velocity is never given back).
    function _close(bytes32 requestId, Request storage r, Status status) internal {
        reservedIn[r.reservedHour] -= r.amount;
        held -= r.amount;
        _open.remove(requestId);
        r.status = status;
        emit SpendClosed(requestId, status);
    }

    /// Releases expired Pending requests (at most MAX_OPEN, newest first).
    function _sweepExpired() internal {
        for (uint256 i = _open.length(); i > 0; --i) {
            bytes32 id = _open.at(i - 1);
            _applyExpiry(id, _requests[id]);
        }
    }

    /// What _free() will be once expired requests are swept (for views).
    function _freeAfterExpiry() internal view returns (uint256) {
        uint256 h = held;
        for (uint256 i; i < _open.length(); ++i) {
            Request storage r = _requests[_open.at(i)];
            if (block.timestamp >= r.requestedAt + PENDING_TTL) h -= r.amount;
        }
        uint256 bal = token.balanceOf(address(this));
        return bal > h ? bal - h : 0;
    }

    function _free() internal view returns (uint256) {
        uint256 bal = token.balanceOf(address(this));
        return bal > held ? bal - held : 0;
    }

    function _setPolicy(Policy memory p) internal {
        if (
            p.dailyCap == 0 || p.hardCeiling == 0 || p.velocityLimit == 0 || p.autoLimit > p.hardCeiling
                || p.autoLimit > p.dailyCap
        ) revert InvalidPolicy();
        policy = p;
        emit PolicySet(p);
    }

    function _setAgent(address agent_, uint64 expiry) internal {
        if (agent_ == address(0) || expiry <= block.timestamp) revert InvalidRequest();
        agent = agent_;
        agentExpiry = expiry;
        emit AgentSet(agent_, expiry);
    }

    function _windowStart(uint256 now_, uint256 buckets) internal pure returns (uint256) {
        return now_ >= buckets - 1 ? now_ - (buckets - 1) : 0;
    }
}
