use crate::db::Db;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::Manager;
use tokio::sync::Notify;
use tokio::time::{sleep_until, Instant};

pub const KEY: &str = "webdav_auto_sync";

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
        let deadline = schedule.deadline(Instant::now(), std::mem::take(&mut startup));
        if wait_until(&state.webdav_wake, deadline).await {
            // Start the next interval after completion, without queueing missed ticks.
            let _ = super::run(&app, super::Mode::Automatic).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::webdav::save_target;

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
