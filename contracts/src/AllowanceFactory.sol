// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Allowance} from "./Allowance.sol";
import {IERC3009} from "./IERC3009.sol";

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @notice Deploys one Allowance per Owner and Agent, optionally funding it in the same call.
contract AllowanceFactory {
    using SafeERC20 for IERC20;

    event AllowanceCreated(address indexed owner, address indexed agent, address allowance, address token);

    error AgentTaken(address agent, address allowance);
    error GasTransferFailed();
    error FeeTooHigh(uint256 fee, uint256 value);
    /// The Owner must be a different wallet from the Agent, or the Agent could raise its own limits.
    error OwnerIsAgent();
    event RelayerPaid(address indexed allowance, address indexed relayer, uint256 fee);

    mapping(address => address[]) internal _byOwner;
    /// The Allowance an Agent key spends from (one per Agent key).
    mapping(address => address) public allowanceOfAgent;

    struct Setup {
        address owner;
        address agent;
        uint64 agentExpiry;
        IERC20 token;
        Allowance.Policy policy;
        address[] payees;
        address swapper;
        Allowance.SwapInit[] pools;
    }

    /// @notice Create an Allowance owned by the caller (no swap setup).
    /// @param funding Tokens pulled from the caller into the new Allowance (needs prior ERC-20 approval).
    function create(
        address agent,
        uint64 agentExpiry,
        IERC20 token,
        Allowance.Policy calldata policy,
        address[] calldata payees,
        uint256 funding
    ) external returns (Allowance a) {
        a = _deploy(msg.sender, agent, agentExpiry, token, policy, payees, address(0), new Allowance.SwapInit[](0));
        if (funding > 0) token.safeTransferFrom(msg.sender, address(a), funding);
    }

    /// @notice One-transaction onboarding: deploy for `s.owner` (the caller or e.g. a governed account),
    ///         configure swaps, fund it, and forward `msg.value` to the Agent as gas.
    /// @param funding    Tokens pulled from the caller (needs prior ERC-20 approval).
    /// @param testMint   Testnet only: tokens minted straight into the Allowance (token must expose mint).
    function createFor(Setup calldata s, uint256 funding, uint256 testMint) external payable returns (Allowance a) {
        a = _deploy(s.owner, s.agent, s.agentExpiry, s.token, s.policy, s.payees, s.swapper, s.pools);
        if (funding > 0) s.token.safeTransferFrom(msg.sender, address(a), funding);
        if (testMint > 0) IMintable(address(s.token)).mint(address(a), testMint);
        if (msg.value > 0) {
            (bool ok,) = s.agent.call{value: msg.value}("");
            if (!ok) revert GasTransferFailed();
        }
    }

    /// What the Owner's EIP-3009 authorization commits to, besides the transfer itself.
    struct SignedSetup {
        address owner; // the human's own wallet: signs, funds, and alone can change the Policy
        address agent; // the agent's wallet (e.g. PayBox); can only spend within the Policy
        uint64 agentExpiry;
        IERC20 token; // must implement EIP-3009 (USDC)
        Allowance.Policy policy;
        uint256 fee; // paid to msg.sender (the Relayer) out of `value`
    }

    /// @notice Gasless onboarding: the Owner signs one USDC ReceiveWithAuthorization to this factory from their
    ///         own wallet, and anyone submits it. The Allowance is created for `s.agent`, owned by `s.owner`,
    ///         any payee allowed, and funded with `value - s.fee`.
    /// @dev The authorization's nonce must equal setupNonce(s), so a Relayer can't reuse the signature with a
    ///      different Agent, Policy or fee: USDC would reject it.
    function createWithAuth(
        SignedSetup calldata s,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes calldata signature
    ) external returns (Allowance a) {
        if (s.fee > value) revert FeeTooHigh(s.fee, value);
        if (s.owner == s.agent) revert OwnerIsAgent();
        IERC3009(address(s.token)).receiveWithAuthorization(
            s.owner, address(this), value, validAfter, validBefore, setupNonce(s), signature
        );
        address[] memory payees = new address[](1); // [ANY_PAYEE]
        a = _deploy(s.owner, s.agent, s.agentExpiry, s.token, s.policy, payees, address(0), new Allowance.SwapInit[](0));
        s.token.safeTransfer(address(a), value - s.fee);
        if (s.fee > 0) {
            s.token.safeTransfer(msg.sender, s.fee);
            emit RelayerPaid(address(a), msg.sender, s.fee);
        }
    }

    /// @notice The EIP-3009 nonce the Owner signs for createWithAuth.
    function setupNonce(SignedSetup calldata s) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), s.owner, s.agent, s.agentExpiry, s.token, s.policy, s.fee));
    }

    function allowancesOf(address owner) external view returns (address[] memory) {
        return _byOwner[owner];
    }

    function _deploy(
        address owner,
        address agent,
        uint64 agentExpiry,
        IERC20 token,
        Allowance.Policy memory policy,
        address[] memory payees,
        address swapper,
        Allowance.SwapInit[] memory pools
    ) internal returns (Allowance a) {
        address existing = allowanceOfAgent[agent];
        if (existing != address(0)) revert AgentTaken(agent, existing);
        a = new Allowance(owner, agent, agentExpiry, token, policy, payees, swapper, pools);
        _byOwner[owner].push(address(a));
        allowanceOfAgent[agent] = address(a);
        emit AllowanceCreated(owner, agent, address(a), address(token));
    }
}
