use crate::db::Db;
use serde::{Deserialize, Serialize};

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::webdav::save_target;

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
