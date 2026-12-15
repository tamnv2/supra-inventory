// Executable reference acceptance model ONLY; not production authorization or an Android/Firebase integration test.
// Run: node service/tests/pda-session-link-reference.mjs
function decideSessionLink(s) {
  if (s.event === "RETURN" || s.event === "LAUNCHER_KICK" || s.event === "REPAIR") return "END_EXACT_LINK";
  if (s.event === "INVENTORY_KICK" || s.event === "MANUAL_LOGOUT") return "END_AND_SUPPRESS";
  if (s.event === "STALE_RESULT") return "REJECT_STALE";
  if (!s.appInstalled) return "SKIP";
  if (s.launcher === "ABSENT" || s.launcher === "VERIFIED_UNMANAGED") return "MANUAL_INVENTORY_AUTH";
  if (s.launcher !== "MANAGED" || !s.loan || s.loan.conflict || s.loan.returnPending) return "DENY_MANAGED";
  if (s.suppressedLoan === s.loan.id) return "SUPPRESSED";
  if (!s.network || !s.loan.authoritative) return "WAIT_AUTH";
  if (!s.appIdentityVerified || !s.employeeMappingVerified || !s.borrowerRoleAllowed) return "DENY_IDENTITY";
  if (s.otherDeviceSession) return "CONFLICT_NO_FORCE";
  if (s.existingLink && s.existingLink.loanId === s.loan.id && s.existingLink.generation === s.inventoryGeneration && s.existingLink.appAcknowledged) return "REUSE_EXACT_LINK";
  return s.osBlocksExecution ? "PREPARE_PENDING_ACK" : "START_ACTIVE_SSO";
}

function canApplyLinkResult(current, result) {
  return current.active === true && current.suppressed !== true &&
    typeof current.deviceKey === "string" && current.deviceKey.length > 0 &&
    typeof current.loanId === "string" && current.loanId.length > 0 &&
    Number.isSafeInteger(current.generation) && current.generation > 0 &&
    current.deviceKey === result.deviceKey && current.loanId === result.loanId &&
    current.generation === result.generation;
}

function canRevokeExactLink(current,result) {
  return typeof current.deviceKey === "string" && current.deviceKey.length > 0 &&
    typeof current.loanId === "string" && current.loanId.length > 0 &&
    Number.isSafeInteger(current.generation) && current.generation > 0 &&
    current.deviceKey === result.deviceKey && current.loanId === result.loanId && current.generation === result.generation;
}

function runContractTests() {
  const base={event:"BORROW",appInstalled:true,launcher:"MANAGED",loan:{id:"loan-1",authoritative:true},network:true,appIdentityVerified:true,employeeMappingVerified:true,borrowerRoleAllowed:true,inventoryGeneration:7};
  let count=0;
  function eq(actual,expected,name){if(actual!==expected)throw new Error(name+": expected "+expected+", got "+actual);count++;}
  const tests=[
    ["active auto login",{},"START_ACTIVE_SSO"],
    ["UI lock does not suppress login",{uiLocked:true},"START_ACTIVE_SSO"],
    ["OS suspension is not login success",{uiLocked:true,osBlocksExecution:true},"PREPARE_PENDING_ACK"],
    ["missing app",{appInstalled:false},"SKIP"],
    ["standalone app",{launcher:"ABSENT"},"MANUAL_INVENTORY_AUTH"],
    ["released owner",{launcher:"VERIFIED_UNMANAGED"},"MANUAL_INVENTORY_AUTH"],
    ["uncertain launcher cannot bypass",{launcher:"UNKNOWN"},"DENY_MANAGED"],
    ["no managed loan",{loan:null},"DENY_MANAGED"],
    ["conflict",{loan:{id:"loan-1",authoritative:true,conflict:true}},"DENY_MANAGED"],
    ["return pending",{loan:{id:"loan-1",authoritative:true,returnPending:true}},"DENY_MANAGED"],
    ["offline loan",{loan:{id:"loan-1",authoritative:false}},"WAIT_AUTH"],
    ["offline network",{network:false},"WAIT_AUTH"],
    ["wrong signer",{appIdentityVerified:false},"DENY_IDENTITY"],
    ["unmapped employee",{employeeMappingVerified:false},"DENY_IDENTITY"],
    ["privileged role not implied by MNV",{borrowerRoleAllowed:false},"DENY_IDENTITY"],
    ["other PDA",{otherDeviceSession:true},"CONFLICT_NO_FORCE"],
    ["manual suppression",{suppressedLoan:"loan-1"},"SUPPRESSED"],
    ["new loan clears old suppression",{suppressedLoan:"loan-0"},"START_ACTIVE_SSO"],
    ["exact existing acknowledged link",{existingLink:{loanId:"loan-1",generation:7,appAcknowledged:true}},"REUSE_EXACT_LINK"],
    ["unacknowledged link not shown authenticated",{existingLink:{loanId:"loan-1",generation:7,appAcknowledged:false},osBlocksExecution:true},"PREPARE_PENDING_ACK"],
    ["old generation not reused",{existingLink:{loanId:"loan-1",generation:6,appAcknowledged:true}},"START_ACTIVE_SSO"],
    ["return offline",{event:"RETURN",network:false},"END_EXACT_LINK"],
    ["manager kick",{event:"LAUNCHER_KICK"},"END_EXACT_LINK"],
    ["repair",{event:"REPAIR"},"END_EXACT_LINK"],
    ["inventory kick",{event:"INVENTORY_KICK"},"END_AND_SUPPRESS"],
    ["manual logout",{event:"MANUAL_LOGOUT"},"END_AND_SUPPRESS"],
    ["stale callback",{event:"STALE_RESULT"},"REJECT_STALE"]
  ];
  for(const [name,patch,expected] of tests)eq(decideSessionLink({...base,...patch}),expected,name);
  const c={active:true,deviceKey:"device-A",loanId:"loan-1",generation:7};
  eq(canApplyLinkResult(c,c),true,"exact ACK");
  eq(canApplyLinkResult({...c,active:false},c),false,"ended loan ACK");
  eq(canApplyLinkResult({...c,suppressed:true},c),false,"kick blocks late ACK");
  eq(canApplyLinkResult(c,{...c,generation:6}),false,"stale generation");
  eq(canApplyLinkResult(c,{...c,loanId:"loan-0"}),false,"stale loan");
  eq(canApplyLinkResult(c,{...c,deviceKey:"device-B"}),false,"wrong device");
  eq(canRevokeExactLink(c,c),true,"exact logout");
  eq(canRevokeExactLink(c,{...c,generation:6}),false,"late logout cannot revoke current");
  eq(canRevokeExactLink(c,{...c,loanId:"loan-0"}),false,"late return cannot revoke new borrower");
  eq(canRevokeExactLink(c,{...c,deviceKey:"device-B"}),false,"cannot revoke another PDA");
  eq(canRevokeExactLink({},{}),false,"missing identifiers not valid");
  return count;
}
console.log(`PASS ${runContractTests()} reference acceptance cases`);
