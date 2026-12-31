use std::path::Path;

use crate::models::{AgentBindingItem, AgentBindingsOverview};

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop {
    use std::path::{Path, PathBuf};

    use serde_json::{json, Map, Value};

    use super::{AgentBindingItem, AgentBindingsOverview};

    const MCP_SERVER_NAME: &str = "eisenhower-matrix";
    const SKILL_DIR_NAME: &str = "eisenhower-matrix";
    const BUNDLE_MARKER: &str = ".bundle-version";

    const BUNDLED_FILES: &[(&str, &str)] = &[
        ("access.mjs", include_str!("../../agent/access.mjs")),
        ("access-ops.sql", include_str!("../../agent/access-ops.sql")),
        ("access-scope.sql", include_str!("../../agent/access-scope.sql")),
        ("paths.mjs", include_str!("../../agent/paths.mjs")),
        ("handoff-reviews.sql", include_str!("../../agent/handoff-reviews.sql")),
        ("handoffs.mjs", include_str!("../../agent/handoffs.mjs")),
        ("duplicate-titles.sql", include_str!("../../agent/duplicate-titles.sql")),
        ("insights.mjs", include_str!("../../agent/insights.mjs")),
        ("insight-queries.mjs", include_str!("../../agent/insight-queries.mjs")),
        ("changes.mjs", include_str!("../../agent/changes.mjs")),
        ("changes.sql", include_str!("../../agent/changes.sql")),
        ("scoped-edges.sql", include_str!("../../agent/scoped-edges.sql")),
        ("digest.sql", include_str!("../../agent/digest.sql")),
        ("brief.sql", include_str!("../../agent/brief.sql")),
        ("reviews.mjs", include_str!("../../agent/reviews.mjs")),
        ("reads.mjs", include_str!("../../agent/reads.mjs")),
        ("db.mjs", include_str!("../../agent/db.mjs")),
        ("planning.mjs", include_str!("../../agent/planning.mjs")),
        ("proposal-actions.json", include_str!("../../agent/proposal-actions.json")),
        ("preview-labels.mjs", include_str!("../../agent/preview-labels.mjs")),
        ("reusable-notes.sql", include_str!("../../agent/reusable-notes.sql")),
        ("workspace.sql", include_str!("../../agent/workspace.sql")),
        ("batch-guard.mjs", include_str!("../../agent/batch-guard.mjs")),
        ("batch-versions.sql", include_str!("../../agent/batch-versions.sql")),
        ("task-columns.sql", include_str!("../../agent/task-columns.sql")),
        ("history-reads.mjs", include_str!("../../agent/history-reads.mjs")),
        ("history-candidates.sql", include_str!("../../agent/history-candidates.sql")),
        ("history-duplicate.sql", include_str!("../../agent/history-duplicate.sql")),
        ("history-labels.sql", include_str!("../../agent/history-labels.sql")),
        ("history-scope.sql", include_str!("../../agent/history-scope.sql")),
        ("history.mjs", include_str!("../../agent/history.mjs")),
        ("workspace.mjs", include_str!("../../agent/workspace.mjs")),
        ("task-edges.sql", include_str!("../../agent/task-edges.sql")),
        ("ai.mjs", include_str!("../../agent/ai.mjs")),
        ("updater.mjs", include_str!("../../agent/updater.mjs")),
        ("bind.mjs", include_str!("../../agent/bind.mjs")),
        ("ui-base.css", include_str!("../../agent/ui-base.css")),
        ("popup.css", include_str!("../../agent/popup.css")),
        ("popup-review.mjs", include_str!("../../agent/popup-review.mjs")),
        ("standalone-popup.html", include_str!("../../agent/standalone-popup.html")),
        (
            "standalone-server.mjs",
            include_str!("../../agent/standalone-server.mjs"),
        ),
        ("bridge-client.mjs", include_str!("../../agent/bridge-client.mjs")),
        ("mcp-server.mjs", include_str!("../../agent/mcp-server.mjs")),
        ("terminal.mjs", include_str!("../../agent/terminal.mjs")),
        ("cli.mjs", include_str!("../../agent/cli.mjs")),
        ("skill/SKILL.md", include_str!("../../agent/skill/SKILL.md")),
    ];

    struct TargetSpec {
        id: &'static str,
        kind: &'static str,
        label: &'static str,
        config_path: PathBuf,
        detect_dir: PathBuf,
    }

    /// 将随软件内置打包的 MCP Server、CLI 与 SKILL.md 同步释放到 `<data_dir>/agent/`，
    /// 使独立安装包在无源码仓库时也能一键绑定并稳定复用。
    pub fn sync_bundled_agent_files(data_dir: &Path) -> Result<(PathBuf, PathBuf), String> {
        let agent_dir = data_dir.join("agent");
        let marker_path = agent_dir.join(BUNDLE_MARKER);
        // The bundled protocol can change between builds of the same app version.
        use sha2::{Digest, Sha256};
        let mut hash = Sha256::new();
        for (name, source) in BUNDLED_FILES {
            hash.update(name.as_bytes());
            hash.update([0]);
            hash.update(source.as_bytes());
            hash.update([0]);
        }
        let version = format!("{}-agent-{:x}", env!("CARGO_PKG_VERSION"), hash.finalize());

        let mcp_path = agent_dir.join("mcp-server.mjs");
        let skill_path = agent_dir.join("skill").join("SKILL.md");

        let marker_ok = std::fs::read_to_string(&marker_path)
            .map(|s| s.trim() == version)
            .unwrap_or(false);

        if !marker_ok || BUNDLED_FILES.iter().any(|(file, _)| !agent_dir.join(file).is_file()) {
            for (rel, content) in BUNDLED_FILES {
                let target = agent_dir.join(rel);
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("创建 Agent 目录失败：{e}"))?;
                }
                std::fs::write(&target, content)
                    .map_err(|e| format!("写入内置 Agent 文件 {rel} 失败：{e}"))?;
            }
            let _ = std::fs::write(&marker_path, format!("{version}\n"));
        }

        Ok((mcp_path, skill_path))
    }

    fn current_app_bin() -> String {
        std::env::current_exe()
            .ok()
            .map(|p| p.display().to_string())
            .unwrap_or_default()
    }

    fn home_dir() -> Result<PathBuf, String> {
        dirs::home_dir().ok_or_else(|| "无法确定用户主目录".to_string())
    }

    fn build_targets(home: &Path) -> Vec<TargetSpec> {
        let claude_desktop_config = {
            #[cfg(target_os = "macos")]
            {
                home.join("Library")
                    .join("Application Support")
                    .join("Claude")
                    .join("claude_desktop_config.json")
            }
            #[cfg(target_os = "windows")]
            {
                let base = dirs::config_dir().unwrap_or_else(|| home.join("AppData").join("Roaming"));
                base.join("Claude").join("claude_desktop_config.json")
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                home.join(".config")
                    .join("Claude")
                    .join("claude_desktop_config.json")
            }
        };
        let claude_desktop_dir = claude_desktop_config
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| home.to_path_buf());

        vec![
            TargetSpec {
                id: "claude-code-mcp",
                kind: "mcp",
                label: "Claude Code (MCP)",
                config_path: home.join(".claude.json"),
                detect_dir: home.join(".claude"),
            },
            TargetSpec {
                id: "claude-skill",
                kind: "skill",
                label: "Claude Code (Skill)",
                config_path: home
                    .join(".claude")
                    .join("skills")
                    .join(SKILL_DIR_NAME)
                    .join("SKILL.md"),
                detect_dir: home.join(".claude"),
            },
            TargetSpec {
                id: "codex-skill",
                kind: "skill",
                label: "Codex / Agent Skill",
                config_path: home
                    .join(".codex")
                    .join("skills")
                    .join(SKILL_DIR_NAME)
                    .join("SKILL.md"),
                detect_dir: home.join(".codex"),
            },
            TargetSpec {
                id: "cursor-mcp",
                kind: "mcp",
                label: "Cursor (MCP)",
                config_path: home.join(".cursor").join("mcp.json"),
                detect_dir: home.join(".cursor"),
            },
            TargetSpec {
                id: "claude-desktop-mcp",
                kind: "mcp",
                label: "Claude Desktop (MCP)",
                config_path: claude_desktop_config,
                detect_dir: claude_desktop_dir,
            },
        ]
    }

    fn matches_target(id: &str, filter: &str) -> bool {
        match filter {
            "" | "all" => true,
            "mcp" => matches!(id, "claude-code-mcp" | "cursor-mcp" | "claude-desktop-mcp"),
            "skill" => matches!(id, "claude-skill" | "codex-skill"),
            "claude-code" => matches!(id, "claude-code-mcp" | "claude-skill"),
            "cursor" => id == "cursor-mcp",
            "claude-desktop" => id == "claude-desktop-mcp",
            "codex" => id == "codex-skill",
            other => id == other,
        }
    }

    fn read_json_object(path: &Path) -> Result<Map<String, Value>, String> {
        if !path.exists() {
            return Ok(Map::new());
        }
        let text = std::fs::read_to_string(path).map_err(|e| format!("读取配置失败：{e}"))?;
        if text.trim().is_empty() {
            return Ok(Map::new());
        }
        let val: Value = serde_json::from_str(&text)
            .map_err(|e| format!("解析配置文件 {} 失败：{e}", path.display()))?;
        val.as_object()
            .cloned()
            .ok_or_else(|| format!("配置文件 {} 不是合法的 JSON 对象", path.display()))
    }

    fn write_json_object(path: &Path, map: &Map<String, Value>) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
        }
        let text = serde_json::to_string_pretty(&Value::Object(map.clone()))
            .map_err(|e| e.to_string())?;
        std::fs::write(path, format!("{text}\n")).map_err(|e| format!("写入配置失败：{e}"))
    }

    pub fn get_overview_in(data_dir: &Path, home: &Path) -> Result<AgentBindingsOverview, String> {
        let (mcp_script, skill_source) = sync_bundled_agent_files(data_dir)?;
        let specs = build_targets(home);
        let mut items = Vec::with_capacity(specs.len());

        for spec in specs {
            let detected = spec.detect_dir.exists() || spec.config_path.exists();
            let (bound, detail) = if spec.kind == "mcp" {
                match read_json_object(&spec.config_path) {
                    Ok(obj) => {
                        if let Some(entry) = obj
                            .get("mcpServers")
                            .and_then(Value::as_object)
                            .and_then(|s| s.get(MCP_SERVER_NAME))
                        {
                            let detail = entry
                                .get("args")
                                .and_then(Value::as_array)
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(Value::as_str)
                                        .collect::<Vec<_>>()
                                        .join(" ")
                                })
                                .unwrap_or_default();
                            (true, detail)
                        } else {
                            (false, String::new())
                        }
                    }
                    Err(e) => (false, e),
                }
            } else if spec.config_path.exists() {
                match std::fs::read_to_string(&spec.config_path) {
                    Ok(content) => (
                        content.contains("name: eisenhower-matrix"),
                        spec.config_path.display().to_string(),
                    ),
                    Err(e) => (false, e.to_string()),
                }
            } else {
                (false, String::new())
            };

            items.push(AgentBindingItem {
                id: spec.id.to_string(),
                kind: spec.kind.to_string(),
                label: spec.label.to_string(),
                path: spec.config_path.display().to_string(),
                detected,
                bound,
                detail,
            });
        }

        Ok(AgentBindingsOverview {
            mcp_script: mcp_script.display().to_string(),
            skill_source: skill_source.display().to_string(),
            app_bin: current_app_bin(),
            targets: items,
        })
    }

    /// 将新的 MCP 条目非破坏性地合并到已有条目中，保留用户已有的自定义字段与所有 env key。
    fn merge_mcp_entry(existing: Option<&Value>, mcp_script: &Path, app_bin: &str) -> Value {
        let mut entry = existing
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        entry.insert("command".to_string(), json!("node"));
        entry.insert(
            "args".to_string(),
            json!([mcp_script.display().to_string()]),
        );

        let mut env_map = entry
            .get("env")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if !app_bin.trim().is_empty() {
            env_map.insert("EISENHOWER_APP_BIN".to_string(), json!(app_bin.trim()));
        }
        if env_map.is_empty() {
            entry.remove("env");
        } else {
            entry.insert("env".to_string(), Value::Object(env_map));
        }
        Value::Object(entry)
    }

    pub fn bind_in(
        data_dir: &Path,
        home: &Path,
        target: &str,
    ) -> Result<AgentBindingsOverview, String> {
        let (mcp_script, skill_source) = sync_bundled_agent_files(data_dir)?;
        let skill_content = std::fs::read_to_string(&skill_source)
            .map_err(|e| format!("读取内置 Skill 失败：{e}"))?;
        let app_bin = current_app_bin();

        let specs = build_targets(home);
        let mut matched = 0usize;
        for spec in specs {
            if !matches_target(spec.id, target) {
                continue;
            }
            matched += 1;
            if spec.kind == "mcp" {
                let mut root = read_json_object(&spec.config_path)?;
                let servers = root
                    .entry("mcpServers".to_string())
                    .or_insert_with(|| Value::Object(Map::new()));
                if !servers.is_object() {
                    *servers = Value::Object(Map::new());
                }
                if let Some(map) = servers.as_object_mut() {
                    let merged =
                        merge_mcp_entry(map.get(MCP_SERVER_NAME), &mcp_script, &app_bin);
                    map.insert(MCP_SERVER_NAME.to_string(), merged);
                }
                write_json_object(&spec.config_path, &root)?;
            } else {
                if let Some(parent) = spec.config_path.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| format!("创建 Skill 目录失败：{e}"))?;
                }
                std::fs::write(&spec.config_path, &skill_content)
                    .map_err(|e| format!("写入 Skill 文件失败：{e}"))?;
            }
        }
        if matched == 0 {
            return Err(format!("未知绑定目标：{target}"));
        }
        get_overview_in(data_dir, home)
    }

    pub fn unbind_in(
        data_dir: &Path,
        home: &Path,
        target: &str,
    ) -> Result<AgentBindingsOverview, String> {
        let specs = build_targets(home);
        let mut matched = 0usize;
        for spec in specs {
            if !matches_target(spec.id, target) {
                continue;
            }
            matched += 1;
            if spec.kind == "mcp" {
                if spec.config_path.exists() {
                    let mut root = read_json_object(&spec.config_path)?;
                    if let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut)
                    {
                        if servers.remove(MCP_SERVER_NAME).is_some() {
                            write_json_object(&spec.config_path, &root)?;
                        }
                    }
                }
            } else if spec.config_path.exists() {
                let _ = std::fs::remove_file(&spec.config_path);
                if let Some(parent) = spec.config_path.parent() {
                    let _ = std::fs::remove_dir(parent);
                }
            }
        }
        if matched == 0 {
            return Err(format!("未知绑定目标：{target}"));
        }
        get_overview_in(data_dir, home)
    }

    pub fn get_overview(data_dir: &Path) -> Result<AgentBindingsOverview, String> {
        let home = home_dir()?;
        get_overview_in(data_dir, &home)
    }

    pub fn bind(data_dir: &Path, target: &str) -> Result<AgentBindingsOverview, String> {
        let home = home_dir()?;
        bind_in(data_dir, &home, target)
    }

    pub fn unbind(data_dir: &Path, target: &str) -> Result<AgentBindingsOverview, String> {
        let home = home_dir()?;
        unbind_in(data_dir, &home, target)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn bundled_agent_includes_runtime_scripts_and_queries() {
            let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../agent");
            for entry in std::fs::read_dir(source).unwrap() {
                let path = entry.unwrap().path();
                let name = path.file_name().unwrap().to_str().unwrap();
                if matches!(name, "proposal-actions.json" | "standalone-popup.html")
                    || name.ends_with(".css")
                    || name.ends_with(".sql")
                    || (name.ends_with(".mjs") && !name.ends_with(".test.mjs"))
                {
                    let bundled = BUNDLED_FILES.iter().find(|(file, _)| *file == name);
                    let (_, content) = bundled.unwrap_or_else(|| panic!("Missing Agent file: {name}"));
                    assert_eq!(*content, std::fs::read_to_string(&path).unwrap(), "{name}");
                }
            }
        }

        #[test]
        fn bind_and_unbind_preserves_existing_mcp_servers() {
            let root = std::env::temp_dir().join(format!(
                "eisenhower-binding-test-{}",
                uuid::Uuid::new_v4()
            ));
            let data_dir = root.join("data");
            let home = root.join("home");
            std::fs::create_dir_all(&home).unwrap();

            // Pre-populate an unrelated MCP entry to verify non-destructive merge.
            let claude_json = home.join(".claude.json");
            std::fs::write(
                &claude_json,
                r#"{"mcpServers":{"other":{"command":"echo"}},"theme":"dark"}"#,
            )
            .unwrap();

            let bound = bind_in(&data_dir, &home, "claude-code").unwrap();
            assert!(bound
                .targets
                .iter()
                .find(|t| t.id == "claude-code-mcp")
                .unwrap()
                .bound);
            assert!(bound
                .targets
                .iter()
                .find(|t| t.id == "claude-skill")
                .unwrap()
                .bound);

            let after: Value =
                serde_json::from_str(&std::fs::read_to_string(&claude_json).unwrap()).unwrap();
            assert_eq!(after["theme"], "dark");
            assert_eq!(after["mcpServers"]["other"]["command"], "echo");
            assert_eq!(after["mcpServers"]["eisenhower-matrix"]["command"], "node");

            let unbound = unbind_in(&data_dir, &home, "claude-code").unwrap();
            assert!(!unbound
                .targets
                .iter()
                .find(|t| t.id == "claude-code-mcp")
                .unwrap()
                .bound);
            assert!(!unbound
                .targets
                .iter()
                .find(|t| t.id == "claude-skill")
                .unwrap()
                .bound);

            let after_unbind: Value =
                serde_json::from_str(&std::fs::read_to_string(&claude_json).unwrap()).unwrap();
            assert_eq!(after_unbind["mcpServers"]["other"]["command"], "echo");
            assert!(after_unbind["mcpServers"].get("eisenhower-matrix").is_none());

            let _ = std::fs::remove_dir_all(&root);
        }

        #[test]
        fn rebind_preserves_existing_env_keys_and_custom_fields() {
            let root = std::env::temp_dir().join(format!(
                "eisenhower-binding-preserve-{}",
                uuid::Uuid::new_v4()
            ));
            let data_dir = root.join("data");
            let home = root.join("home");
            std::fs::create_dir_all(&home).unwrap();

            let claude_json = home.join(".claude.json");
            let model_value = uuid::Uuid::new_v4().to_string();
            let bridge_value = uuid::Uuid::new_v4().to_string();
            std::fs::write(
                &claude_json,
                json!({
                    "mcpServers": {
                        "eisenhower-matrix": {
                            "command": "node",
                            "args": ["/old/path/mcp-server.mjs"],
                            "disabled": false,
                            "env": {
                                "OPENAI_API_KEY": model_value,
                                "EISENHOWER_AGENT_TOKEN": bridge_value,
                                "CUSTOM_FLAG": "1"
                            }
                        }
                    }
                }).to_string(),
            )
            .unwrap();

            bind_in(&data_dir, &home, "claude-code-mcp").unwrap();

            let after: Value =
                serde_json::from_str(&std::fs::read_to_string(&claude_json).unwrap()).unwrap();
            let entry = &after["mcpServers"]["eisenhower-matrix"];
            assert_eq!(entry["command"], "node");
            assert_eq!(entry["disabled"], false);
            assert_eq!(entry["env"]["OPENAI_API_KEY"], model_value);
            assert_eq!(entry["env"]["EISENHOWER_AGENT_TOKEN"], bridge_value);
            assert_eq!(entry["env"]["CUSTOM_FLAG"], "1");

            let _ = std::fs::remove_dir_all(&root);
        }
    }
}

pub fn sync_bundled_agent_files(data_dir: &Path) {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = desktop::sync_bundled_agent_files(data_dir);
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = data_dir;
    }
}

pub fn get_overview(data_dir: &Path) -> Result<AgentBindingsOverview, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        desktop::get_overview(data_dir)
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = data_dir;
        Ok(AgentBindingsOverview {
            mcp_script: String::new(),
            skill_source: String::new(),
            app_bin: String::new(),
            targets: Vec::<AgentBindingItem>::new(),
        })
    }
}

pub fn bind(data_dir: &Path, target: &str) -> Result<AgentBindingsOverview, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        desktop::bind(data_dir, target)
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (data_dir, target);
        Err("移动端不支持绑定桌面 Agent MCP / Skill".into())
    }
}

pub fn unbind(data_dir: &Path, target: &str) -> Result<AgentBindingsOverview, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        desktop::unbind(data_dir, target)
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (data_dir, target);
        Err("移动端不支持解绑桌面 Agent MCP / Skill".into())
    }
}
