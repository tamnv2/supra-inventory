//! Active v195 D160ConfirmPipeline.cs policy (E140/E161).
//! No persistent full-PickList guard: request-ID fencing remains transport-owned.
//! No browser/network I/O in this module. All WMS evidence comes from the
//! existing semantic browser UI and shared PRIMARY generation verification.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RequestTime {
    pub created_at_ms: i64,
    pub recovery_authorized: bool,
}
pub fn age_ms(work: Option<RequestTime>, now_ms: i64) -> i64 {
    match work {
        Some(w) if w.created_at_ms > 0 => now_ms.saturating_sub(w.created_at_ms).max(0),
        _ => i64::MAX,
    }
}
pub fn can_start_mutation(work: Option<RequestTime>, now_ms: i64) -> bool {
    let limit = if work.is_some_and(|w| w.recovery_authorized) { 29_000 } else { 12_000 };
    age_ms(work, now_ms) < limit
}
pub fn has_recovery_budget(works: &[Option<RequestTime>], now_ms: i64) -> bool {
    works.iter().map(|w| age_ms(*w, now_ms)).max().unwrap_or(i64::MAX) < 6_500
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchAction {
    Conflict,
    WmsDataUnavailable,
    RecordNotFound,
    Ambiguous,
    // Caller must ClearFound before the subsequent mutation/checkbox decision.
    ClearFoundThenExactRow,
}
pub fn search_action(state_changed: bool, candidate_count: usize, table_code_count: usize) -> SearchAction {
    if state_changed { SearchAction::Conflict }
    else if candidate_count == 0 {
        if table_code_count == 0 { SearchAction::WmsDataUnavailable }
        else { SearchAction::RecordNotFound }
    } else if candidate_count != 1 { SearchAction::Ambiguous }
    else { SearchAction::ClearFoundThenExactRow }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExactRowAction { RequestExpired, AlreadyConfirmed, NotReady, Ready }
pub fn after_clear_found(work: Option<RequestTime>, now_ms: i64,
    unselectable: bool, same_row_reclaim_proof: bool) -> ExactRowAction {
    if !can_start_mutation(work, now_ms) { ExactRowAction::RequestExpired }
    else if unselectable {
        if same_row_reclaim_proof { ExactRowAction::AlreadyConfirmed }
        else { ExactRowAction::NotReady }
    } else { ExactRowAction::Ready }
}
pub fn missing_result_after_click_requires_readback(final_clicked: bool, result: &str,
    unique_targets: usize) -> bool {
    final_clicked && result == "WMS_CONFIRM_RESPONSE_MISSING" && unique_targets == 1
}
pub fn classify_browser_result<'a>(final_clicked: bool, result: Option<&'a str>,
    unique_targets: usize, exact_readback_proven: bool) -> &'a str {
    let result = result.unwrap_or("WMS_CONFIRM_RESPONSE_MISSING");
    if missing_result_after_click_requires_readback(final_clicked,result,unique_targets)
        && exact_readback_proven { "ALREADY_CONFIRMED" }
    else if !final_clicked && result == "CONFIRM_REJECTED" { "WMS_CONFIRM_ACTION_UNAVAILABLE" }
    else { result }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BrowserBudget {
    pub terminal_wait_ms: i64,
    pub allow_ui_recovery: bool,
}
pub fn browser_budget(works: &[RequestTime], now_ms: i64) -> BrowserBudget {
    let max_age = works.iter().map(|w| age_ms(Some(*w),now_ms)).max().unwrap_or(0);
    let limit: i64 = if works.iter().any(|w| w.recovery_authorized) { 34_000 } else { 17_500 };
    BrowserBudget {
        terminal_wait_ms: limit.saturating_sub(max_age).saturating_sub(4_500).clamp(800,5_200),
        allow_ui_recovery: max_age < 6_000,
    }
}
// The generation fence is checked immediately before the browser mutation by
// the live coordinator, not inferred from a cached role or software version.
pub const FENCE_FAILED_RESULT: &str = "WMS_SESSION_REQUIRED";
pub const FENCE_FAILED_SHOULD_ACK: bool = false;

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: i64 = 100_000;
    fn w(age:i64,recovery_authorized:bool)->RequestTime {
        RequestTime{created_at_ms:NOW-age,recovery_authorized}
    }
    #[test]
    fn mutation_and_reload_fences() {
        assert!(can_start_mutation(Some(w(11_999,false)),NOW));
        assert!(!can_start_mutation(Some(w(12_000,false)),NOW));
        assert!(can_start_mutation(Some(w(28_999,true)),NOW));
        assert!(!can_start_mutation(Some(w(29_000,true)),NOW));
        assert!(!can_start_mutation(None,NOW));
        assert!(!can_start_mutation(Some(RequestTime{created_at_ms:0,recovery_authorized:true}),NOW));
        assert_eq!(age_ms(Some(w(-1,false)),NOW),0);
        assert!(has_recovery_budget(&[Some(w(6_499,false))],NOW));
        assert!(!has_recovery_budget(&[Some(w(1,false)),Some(w(6_500,false))],NOW));
        assert!(!has_recovery_budget(&[],NOW));
    }
    #[test]
    fn no_picker_strike_for_unhydrated_or_changed_wms() {
        assert_eq!(search_action(true,0,0),SearchAction::Conflict);
        assert_eq!(search_action(false,0,0),SearchAction::WmsDataUnavailable);
        assert_eq!(search_action(false,0,3),SearchAction::RecordNotFound);
        assert_eq!(search_action(false,2,3),SearchAction::Ambiguous);
        assert_eq!(search_action(false,1,3),SearchAction::ClearFoundThenExactRow);
    }
    #[test]
    fn same_row_positive_proof_and_expiry_order() {
        assert_eq!(after_clear_found(Some(w(1,false)),NOW,true,false),ExactRowAction::NotReady);
        assert_eq!(after_clear_found(Some(w(1,false)),NOW,true,true),ExactRowAction::AlreadyConfirmed);
        assert_eq!(after_clear_found(Some(w(1,false)),NOW,false,true),ExactRowAction::Ready);
        assert_eq!(after_clear_found(Some(w(12_000,false)),NOW,true,true),ExactRowAction::RequestExpired);
    }
    #[test]
    fn final_click_is_not_success_and_no_replay_policy() {
        let missing="WMS_CONFIRM_RESPONSE_MISSING";
        assert!(missing_result_after_click_requires_readback(true,missing,1));
        assert!(!missing_result_after_click_requires_readback(true,missing,2));
        assert_eq!(classify_browser_result(true,Some(missing),1,false),missing);
        assert_eq!(classify_browser_result(true,Some(missing),1,true),"ALREADY_CONFIRMED");
        assert_eq!(classify_browser_result(true,Some(missing),2,true),missing);
        assert_eq!(classify_browser_result(false,Some("CONFIRM_REJECTED"),1,false),"WMS_CONFIRM_ACTION_UNAVAILABLE");
        assert_eq!(classify_browser_result(true,Some("CONFIRM_REJECTED"),1,false),"CONFIRM_REJECTED");
        assert_eq!(classify_browser_result(true,None,1,false),missing);
        assert!(!FENCE_FAILED_SHOULD_ACK);
    }
    #[test]
    fn ack_budget_boundaries() {
        assert_eq!(browser_budget(&[w(5_999,false)],NOW),BrowserBudget{terminal_wait_ms:5200,allow_ui_recovery:true});
        assert!(!browser_budget(&[w(6_000,false)],NOW).allow_ui_recovery);
        assert_eq!(browser_budget(&[w(11_999,false)],NOW).terminal_wait_ms,1001);
        assert_eq!(browser_budget(&[w(28_999,true)],NOW).terminal_wait_ms,800);
        assert_eq!(browser_budget(&[w(1000,false),w(25_000,true)],NOW).terminal_wait_ms,4500);
    }
}
