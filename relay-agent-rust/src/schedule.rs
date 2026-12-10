//! Port of v195 AgentBusinessSchedule.cs and D167SkuSchedule.cs.
//! Time values are signed seconds on a Vietnam-local civil timeline
//! (UTC epoch + 7 hours). Caller must supply the correct local clock.
//! No local decision persistence: Firestore remains authoritative.
const DAY: i64 = 86400;
const CUTOFF: i64 = 5 * 3600;
const START: i64 = 5 * 3600 + 45 * 60;
const END: i64 = 22 * 3600 + 15 * 60;
const FIRST_PROMPT: i64 = 21 * 3600 + 45 * 60;
const LEAD: i64 = 15 * 60;

fn day_start(now: i64) -> i64 { now.div_euclid(DAY) * DAY }
fn time(now: i64) -> i64 { now.rem_euclid(DAY) }

pub fn default_relay_allowed(now: i64) -> bool {
    (START..END).contains(&time(now))
}
pub fn business_allowed(now: i64) -> bool { default_relay_allowed(now) }
pub fn early_start_window(now: i64) -> bool { (CUTOFF..START).contains(&time(now)) }
pub fn overtime_sleep_window(now: i64) -> bool { time(now) >= END || time(now) < CUTOFF }
pub fn next_regular_start(now: i64) -> i64 {
    day_start(now) + START + if time(now) >= END { DAY } else { 0 }
}
pub fn next_overtime_cutoff(now: i64) -> i64 {
    day_start(now) + CUTOFF + if time(now) >= CUTOFF { DAY } else { 0 }
}
pub fn prompt_boundary(now: i64, active_until: Option<i64>) -> Option<i64> {
    if (FIRST_PROMPT..END).contains(&time(now)) {
        return Some(day_start(now) + END);
    }
    active_until.filter(|&until| until > now
        && until <= next_overtime_cutoff(now) && now >= until - LEAD)
}
pub fn needs_confirmation(now: i64) -> bool { prompt_boundary(now, None).is_some() }
pub fn extension_until(boundary: i64) -> i64 {
    let proposed = if time(boundary) == END { day_start(boundary) + DAY }
        else { boundary + 3600 };
    proposed.min(next_overtime_cutoff(boundary + 1))
}
pub fn extend_overtime_until(now: i64, current_override_until: Option<i64>) -> Option<i64> {
    if !overtime_sleep_window(now) { return None; }
    let basis = current_override_until.unwrap_or(now).max(now);
    Some((basis + 3600).min(next_overtime_cutoff(now)))
}
pub fn manual_adjustment_until(now: i64) -> Option<i64> {
    extend_overtime_until(now, None)
}
/// Business date as civil day index; wire yyyyMMdd formatting belongs to integration.
pub fn business_day(now: i64) -> i64 {
    now.div_euclid(DAY) - if time(now) < CUTOFF { 1 } else { 0 }
}
pub fn status_text(now: i64) -> &'static str {
    if default_relay_allowed(now) {
        "Replay PDA hoạt động theo khung kỹ thuật 05:45–22:15."
    } else {
        "Relay PDA đang ngủ; xác nhận trực tiếp tại Agent vẫn dùng được."
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SkuSlot { Initial05, Delta07, Delta10, Delta12, Delta13, Delta16, Delta19 }
impl SkuSlot {
    pub const ALL: [Self; 7] = [Self::Initial05, Self::Delta07, Self::Delta10,
        Self::Delta12, Self::Delta13, Self::Delta16, Self::Delta19];
    pub fn window_start(self, day_vn: i64) -> i64 {
        day_start(day_vn) + 60 * match self {
            Self::Initial05 => 300, Self::Delta07 => 470, Self::Delta10 => 640,
            Self::Delta12 => 720, Self::Delta13 => 810, Self::Delta16 => 980,
            Self::Delta19 => 1140,
        }
    }
    pub fn valid_target(self, target: i64, day_vn: i64) -> bool {
        let start = self.window_start(day_vn);
        match self {
            Self::Initial05 => target == start,
            Self::Delta12 | Self::Delta19 => (start..start + 900).contains(&target),
            _ => (start..start + 300).contains(&target),
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SkuInputs {
    pub primary: bool, pub browser_ready: bool, pub already_done: bool,
    pub initial_full_done: bool, pub confirm_busy: bool,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SkuDecision {
    pub slot: SkuSlot, pub eligible: bool, pub reason: &'static str,
    pub requires_initial_full: bool,
}
pub fn decide_sku(slot: SkuSlot, now: i64, target: i64, input: SkuInputs) -> SkuDecision {
    let reason = if !slot.valid_target(target, now) { "SERVER_SCHEDULE_INVALID" }
        else if input.already_done { "SLOT_DONE" }
        else if !input.primary { "NOT_PRIMARY" }
        else if !input.browser_ready { "WMS_NOT_READY" }
        else if input.confirm_busy { "CONFIRM_PRIORITY" }
        else if now < target { "WAIT_TARGET" }
        else if slot != SkuSlot::Initial05 && !input.initial_full_done { "INITIAL_FULL_REQUIRED" }
        else { "READY" };
    SkuDecision { slot, eligible: reason == "READY", reason,
        requires_initial_full: reason == "INITIAL_FULL_REQUIRED" }
}

#[cfg(test)]
mod tests {
    use super::*;
    const D: i64 = DAY * 20000;
    fn at(h: i64, m: i64) -> i64 { D + h*3600 + m*60 }
    #[test]
    fn v195_shift_selftest() {
        assert!(!default_relay_allowed(at(4,59)));
        assert!(early_start_window(at(5,0)));
        assert!(default_relay_allowed(at(5,45)));
        assert!(default_relay_allowed(at(22,14)));
        assert!(!default_relay_allowed(at(22,15)));
        assert_eq!(prompt_boundary(at(21,44),None),None);
        assert_eq!(prompt_boundary(at(21,45),None),Some(at(22,15)));
        assert!(needs_confirmation(at(22,0)));
        assert_eq!(extension_until(at(22,15)),D+DAY);
        assert_eq!(prompt_boundary(at(23,45),Some(D+DAY)),Some(D+DAY));
        assert_eq!(extension_until(D+DAY),at(25,0));
        assert_eq!(prompt_boundary(at(25,0),None),None);
        assert_eq!(manual_adjustment_until(at(22,15)),Some(at(23,15)));
        assert_eq!(extend_overtime_until(at(22,30),Some(at(23,15))),Some(at(24,15)));
        assert_eq!(extend_overtime_until(at(28,30),None),Some(at(29,0)));
        assert_eq!(manual_adjustment_until(at(29,0)),None);
        assert_eq!(next_regular_start(at(29,0)),at(29,45));
        assert_eq!(business_day(at(28,59)),D/DAY);
        assert_eq!(business_day(at(29,0)),D/DAY+1);
    }
    #[test]
    fn shift_exact_second_boundaries() {
        assert!(!business_allowed(at(5,45)-1));
        assert!(business_allowed(at(5,45)));
        assert!(business_allowed(at(22,15)-1));
        assert!(!business_allowed(at(22,15)));
        assert_eq!(extension_until(at(28,45)),at(29,0));
        assert_eq!(next_overtime_cutoff(at(29,0)),at(53,0));
        assert_eq!(next_regular_start(at(22,15)),at(29,45));
    }
    fn ready() -> SkuInputs { SkuInputs { primary:true,browser_ready:true,
        already_done:false,initial_full_done:true,confirm_busy:false } }
    #[test]
    fn all_seven_slot_windows() {
        let starts = [300,470,640,720,810,980,1140];
        for (s, minutes) in SkuSlot::ALL.into_iter().zip(starts) {
            let t = D + minutes*60;
            assert_eq!(s.window_start(D),t);
            assert!(s.valid_target(t,D));
            assert!(!s.valid_target(t-1,D));
            let span = match s { SkuSlot::Initial05=>1,
                SkuSlot::Delta12|SkuSlot::Delta19=>900,_=>300 };
            assert!(s.valid_target(t+span-1,D));
            assert!(!s.valid_target(t+span,D));
            assert!(!s.valid_target(t+DAY,D));
        }
    }
    #[test]
    fn v195_sku_selftest_and_precedence() {
        let a = SkuSlot::Initial05;
        let b = SkuSlot::Delta12;
        let c = SkuSlot::Delta19;
        let x = at(5,0);
        let y = at(12,0);
        let z = at(19,0);
        let no_full = SkuInputs { initial_full_done:false,..ready() };
        assert!(decide_sku(a,x,x,no_full).eligible);
        assert!(decide_sku(b,y,y,no_full).requires_initial_full);
        assert!(decide_sku(b,y,y,ready()).eligible);
        assert_eq!(decide_sku(c,z,z,SkuInputs {confirm_busy:true,..ready()}).reason,"CONFIRM_PRIORITY");
        assert_eq!(decide_sku(c,z,z,SkuInputs {primary:false,..ready()}).reason,"NOT_PRIMARY");
        assert_eq!(decide_sku(c,z+60,z,SkuInputs {already_done:true,..ready()}).reason,"SLOT_DONE");
        assert_eq!(decide_sku(b,y-1,y,ready()).reason,"WAIT_TARGET");
        assert_eq!(decide_sku(b,y,y,SkuInputs {browser_ready:false,..ready()}).reason,"WMS_NOT_READY");
        let all_blocked = SkuInputs { primary:false,browser_ready:false,already_done:true,
            initial_full_done:false,confirm_busy:true };
        assert_eq!(decide_sku(b,y,y+900,all_blocked).reason,"SERVER_SCHEDULE_INVALID");
        assert_eq!(decide_sku(b,y,y,all_blocked).reason,"SLOT_DONE");
    }
}
