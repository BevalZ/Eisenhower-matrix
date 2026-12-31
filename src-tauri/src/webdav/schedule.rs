use super::{Failure, LocalVersion, LAST_ERROR, LAST_VERSION};
use crate::db::Db;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{Emitter, Manager};
use tokio::sync::Notify;
use tokio::time::{sleep_until, Instant};

pub const KEY: &str = "webdav_auto_sync";
const SAMPLE: Duration = Duration::from_secs(2);
const QUIET: Duration = Duration::from_secs(5);
const RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(15),
    Duration::from_secs(60),
    Duration::from_secs(300),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub struct Schedule {
    pub enabled: bool,
    pub interval_minutes: u16,
    pub on_startup: bool,
    pub on_change: bool,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_minutes: 60,
            on_startup: true,
            on_change: true,
        }
    }
}

impl Schedule {
    fn deadline(self, now: Instant, startup: bool) -> Option<Instant> {
        if !self.enabled {
            return None;
        }
        let delay = if startup && self.on_startup {
            Duration::from_secs(3)
        } else {
            Duration::from_secs(u64::from(self.interval_minutes) * 60)
        };
        Some(now + delay)
    }

    pub fn load(db: &Db) -> Result<Self, String> {
        Ok(Self::parse(db.get_setting(KEY)?.as_ref()))
    }

    pub fn parse(value: Option<&String>) -> Self {
        value
            .and_then(|value| serde_json::from_str::<Self>(value).ok())
            .filter(|s| (1..=1440).contains(&s.interval_minutes))
            .unwrap_or_default()
    }

    pub fn save(self, db: &Db) -> Result<(), String> {
        if !(1..=1440).contains(&self.interval_minutes) {
            return Err("同步间隔需为 1 至 1440 分钟".into());
        }
        if self.enabled && db.get_setting("webdav_url")?.unwrap_or_default().is_empty() {
            return Err("请先保存 WebDAV 服务器配置".into());
        }
        db.set_setting(
            KEY,
            &serde_json::to_string(&self).map_err(|e| e.to_string())?,
        )
    }
}

// A saved preference or manual round invalidates a pending timer, never an active transfer.
async fn wait_until(wake: &Notify, deadline: Option<Instant>) -> bool {
    let Some(deadline) = deadline else {
        wake.notified().await;
        return false;
    };
    tokio::select! {
        biased;
        _ = wake.notified() => false,
        _ = sleep_until(deadline) => true,
    }
}

struct Changes {
    seen: LocalVersion,
    due: Option<Instant>,
}

impl Changes {
    fn start(db: &Db, startup: bool) -> Result<Self, String> {
        // After a successful round compare against the transferred snapshot. An edit
        // committed during PUT is already present in the live database at this point.
        let previous = if !startup && db.get_setting(LAST_ERROR)?.as_deref() == Some("") {
            db.get_setting(LAST_VERSION)?
                .and_then(|s| serde_json::from_str(&s).ok())
        } else {
            None
        };
        let seen = match previous {
            Some(version) => version,
            None => LocalVersion::read(db)?,
        };
        Ok(Self { seen, due: None })
    }

    fn observe(&mut self, current: LocalVersion, now: Instant) -> bool {
        if self.seen == current {
            return false;
        }
        self.seen = current;
        self.due = Some(now + QUIET);
        true
    }
}

async fn wait_for_work(
    app: &tauri::AppHandle,
    state: &crate::AppState,
    schedule: Schedule,
    startup: bool,
) -> bool {
    let deadline = schedule.deadline(Instant::now(), startup);
    let wake = &state.webdav_wake;
    let Some(limit) = deadline.filter(|_| schedule.on_change) else {
        return wait_until(wake, deadline).await;
    };
    let db = &state.db;
    let mut changes = Changes::start(db, startup).ok();
    loop {
        let now = Instant::now();
        if now >= limit {
            return true;
        }
        let mut next = (now + SAMPLE).min(limit);
        if let Some(watch) = &mut changes {
            if let Ok(version) = LocalVersion::read(db) {
                if watch.observe(version, now) {
                    let _ = app.emit("webdav-status-changed", ());
                }
                if let Some(due) = watch.due {
                    if now >= due {
                        return true;
                    }
                    next = next.min(due);
                }
            }
        } else {
            changes = Changes::start(db, startup).ok();
        }
        if !wait_until(wake, Some(next)).await {
            return false;
        }
    }
}

async fn retry_transient<T, F>(
    wake: &Notify,
    delays: &[Duration],
    mut attempt: impl FnMut() -> F,
) -> Result<T, Failure>
where
    F: std::future::Future<Output = Result<T, Failure>>,
{
    let mut delays = delays.iter();
    loop {
        let result = attempt().await;
        if !matches!(&result, Err(Failure::Temporary(_))) {
            return result;
        }
        let Some(delay) = delays.next() else {
            return result;
        };
        // No lock is held during backoff. Manual sync and changed preferences supersede it.
        if !wait_until(wake, Some(Instant::now() + *delay)).await {
            return result;
        }
    }
}

pub async fn run(app: tauri::AppHandle) {
    let state = app.state::<crate::AppState>();
    let mut startup = true;
    loop {
        let Ok(schedule) = Schedule::load(&state.db) else {
            wait_until(
                &state.webdav_wake,
                Some(Instant::now() + Duration::from_secs(60)),
            )
            .await;
            continue;
        };
        // Consume startup even when disabled or when a setting change cancels the delay.
        if wait_for_work(&app, &state, schedule, std::mem::take(&mut startup)).await {
            // Start the next interval after completion, without queueing missed ticks.
            // Each attempt must fetch and merge again, never replay a failed PUT body.
            let _ = retry_transient(&state.webdav_wake, &RETRY_DELAYS, || {
                super::run(&app, super::Mode::Automatic)
            })
            .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::webdav::save_target;

    #[tokio::test]
    async fn retry_is_bounded_and_only_for_transient_failures() {
        let wake = Notify::new();
        let immediate = [Duration::ZERO; RETRY_DELAYS.len()];
        for (code, expected) in [(503, 4), (429, 4), (401, 1), (412, 1), (507, 1)] {
            let mut calls = 0;
            let result = retry_transient(&wake, &immediate, || {
                calls += 1;
                let status = reqwest::StatusCode::from_u16(code).unwrap();
                std::future::ready(Err::<(), _>(super::super::status_error(status)))
            })
            .await;
            assert!(result.is_err());
            assert_eq!(calls, expected);
        }
    }

    #[tokio::test]
    async fn retry_stops_after_recovery_or_a_schedule_change() {
        let wake = Notify::new();
        let mut calls = 0;
        let result = retry_transient(&wake, &[Duration::ZERO; 3], || {
            calls += 1;
            std::future::ready(if calls < 2 {
                Err(Failure::Temporary("offline".into()))
            } else {
                Ok(calls)
            })
        })
        .await;
        assert_eq!(result.unwrap(), 2);
        wake.notify_one();
        calls = 0;
        let result = retry_transient(&wake, &[Duration::ZERO; 3], || {
            calls += 1;
            std::future::ready(Err::<(), _>(Failure::Temporary("offline".into())))
        })
        .await;
        assert!(result.is_err());
        assert_eq!(calls, 1);
    }

    #[test]
    fn changes_reset_the_quiet_period_and_include_edits_during_upload() {
        let db = Db::open_in_memory().unwrap();
        let sent = LocalVersion::read(&db).unwrap();
        super::super::completed(&db, sent, String::new(), 0);
        db.set_setting("webdav_revision", "1").unwrap();
        let now = Instant::now();
        let changed = LocalVersion::read(&db).unwrap();
        let mut watch = Changes::start(&db, false).unwrap();
        assert!(watch.observe(changed, now));
        assert!(!watch.observe(changed, now + SAMPLE));
        assert_eq!(watch.due, Some(now + QUIET));
        db.set_setting("ai_saved_at", "2").unwrap();
        let current = LocalVersion::read(&db).unwrap();
        assert!(watch.observe(current, now + SAMPLE));
        assert_eq!(watch.due, Some(now + SAMPLE + QUIET));
        // Cold start does not defeat a disabled startup option.
        assert!(!Changes::start(&db, true).unwrap().observe(current, now));
        // A partially merged failed round must not trigger its own retry loop.
        db.set_setting(LAST_ERROR, "conflict").unwrap();
        assert!(!Changes::start(&db, false).unwrap().observe(current, now));
        super::super::completed(&db, current, String::new(), 0);
        assert!(!Changes::start(&db, false).unwrap().observe(current, now));
    }

    #[test]
    fn startup_runs_once_only_when_opted_in() {
        let now = Instant::now();
        let mut schedule = Schedule::default();
        assert_eq!(schedule.deadline(now, true), None);
        schedule.enabled = true;
        let interval = Some(now + Duration::from_secs(3600));
        assert_eq!(
            schedule.deadline(now, true),
            Some(now + Duration::from_secs(3))
        );
        assert_eq!(schedule.deadline(now, false), interval);
        schedule.on_startup = false;
        assert_eq!(schedule.deadline(now, true), interval);
    }

    #[tokio::test]
    async fn disabled_schedules_sleep_and_setting_changes_win_over_expired_timers() {
        let wake = Notify::new();
        let now = Instant::now();
        let mut schedule = Schedule::default();
        assert_eq!(schedule.deadline(now, false), None);
        wake.notify_one();
        assert!(!wait_until(&wake, None).await);
        schedule.enabled = true;
        schedule.interval_minutes = 7;
        assert_eq!(
            schedule.deadline(now, false),
            Some(now + Duration::from_secs(420))
        );
        wake.notify_one();
        assert!(!wait_until(&wake, Some(now)).await);
        assert!(wait_until(&wake, Some(now)).await);
    }

    #[test]
    fn schedule_requires_a_target_and_stays_local_to_it() {
        let db = Db::open_in_memory().unwrap();
        let read = || crate::read_settings(&db).unwrap().webdav_auto_sync;
        assert!(!read().enabled);
        let active = Schedule {
            enabled: true,
            interval_minutes: 12,
            on_startup: false,
            on_change: true,
        };
        assert!(active.save(&db).is_err());
        let target = "https://example.invalid/tasks.json";
        save_target(&db, target, "").unwrap();
        active.save(&db).unwrap();
        save_target(&db, target, "").unwrap();
        assert_eq!(read(), active);
        for interval_minutes in [0, 1441] {
            assert!((Schedule {
                interval_minutes,
                ..active
            })
            .save(&db)
            .is_err());
            assert_eq!(read(), active);
        }
        save_target(&db, target, "other").unwrap();
        assert_eq!(read(), Schedule::default());
        db.set_setting(KEY, "invalid").unwrap();
        assert!(!read().enabled);
    }
}
