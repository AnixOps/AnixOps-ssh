//! Who may do what: the permission level and the approval gate.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;

/// How long the approval dialog waits before it counts as denied.
pub const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    /// Act tools are refused.
    ReadOnly,
    /// Every act tool asks. The default.
    Ask,
    /// Act tools run without asking until the app restarts. Never saved.
    AllowRun,
}

impl Level {
    fn code(self) -> u8 {
        match self {
            Level::ReadOnly => 0,
            Level::Ask => 1,
            Level::AllowRun => 2,
        }
    }

    fn from_code(code: u8) -> Level {
        match code {
            0 => Level::ReadOnly,
            2 => Level::AllowRun,
            _ => Level::Ask,
        }
    }

    /// What is written to the settings: a run-time allowance is not kept.
    pub fn persisted(self) -> Level {
        match self {
            Level::AllowRun => Level::Ask,
            other => other,
        }
    }
}

/// What an act tool must do before it runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    Deny,
    /// Ask; `offer_run` says whether "allow until restart" is offered.
    Ask {
        offer_run: bool,
    },
    Allow,
}

pub struct Policy {
    level: AtomicU8,
    approval_timeout: Duration,
}

impl Policy {
    pub fn new(level: Level) -> Self {
        Policy {
            level: AtomicU8::new(level.code()),
            approval_timeout: APPROVAL_TIMEOUT,
        }
    }

    pub fn with_approval_timeout(mut self, timeout: Duration) -> Self {
        self.approval_timeout = timeout;
        self
    }

    pub fn approval_timeout(&self) -> Duration {
        self.approval_timeout
    }

    pub fn level(&self) -> Level {
        Level::from_code(self.level.load(Ordering::Relaxed))
    }

    pub fn set_level(&self, level: Level) {
        self.level.store(level.code(), Ordering::Relaxed);
    }

    /// Moves from Ask to AllowRun after the user chose "allow until
    /// restart". Read only stays read only.
    pub fn grant_run(&self) {
        let _ = self.level.compare_exchange(
            Level::Ask.code(),
            Level::AllowRun.code(),
            Ordering::Relaxed,
            Ordering::Relaxed,
        );
    }

    /// The gate for an act tool on a host. Production hosts always ask.
    pub fn gate(&self, production: bool) -> Gate {
        match (self.level(), production) {
            (Level::ReadOnly, _) => Gate::Deny,
            (_, true) => Gate::Ask { offer_run: false },
            (Level::Ask, false) => Gate::Ask { offer_run: true },
            (Level::AllowRun, false) => Gate::Allow,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_matrix() {
        let cases = [
            (Level::ReadOnly, false, Gate::Deny),
            (Level::ReadOnly, true, Gate::Deny),
            (Level::Ask, false, Gate::Ask { offer_run: true }),
            (Level::Ask, true, Gate::Ask { offer_run: false }),
            (Level::AllowRun, false, Gate::Allow),
            (Level::AllowRun, true, Gate::Ask { offer_run: false }),
        ];
        for (level, production, expected) in cases {
            assert_eq!(
                Policy::new(level).gate(production),
                expected,
                "{level:?} {production}"
            );
        }
    }

    #[test]
    fn a_run_allowance_is_not_saved_and_read_only_cannot_be_granted() {
        assert_eq!(Level::AllowRun.persisted(), Level::Ask);
        assert_eq!(Level::ReadOnly.persisted(), Level::ReadOnly);
        let policy = Policy::new(Level::ReadOnly);
        policy.grant_run();
        assert_eq!(policy.level(), Level::ReadOnly);
        let policy = Policy::new(Level::Ask);
        policy.grant_run();
        assert_eq!(policy.level(), Level::AllowRun);
    }
}
