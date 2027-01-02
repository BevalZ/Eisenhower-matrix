use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use chrono::Utc;
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpSocket};
use tokio::sync::{oneshot, watch, Semaphore};
use tokio::task::JoinSet;

use crate::db::Db;
use crate::models::*;

const AUTO_SYNC_FIRST: Duration = Duration::from_secs(3);
const AUTO_SYNC_INTERVAL: Duration = Duration::from_secs(45);
/// Short timeout for parallel peer liveness & watermark probing so offline peers never stall a round.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// Maximum concurrent peer exchanges to cap memory spikes on large full snapshots.
const EXCHANGE_CONCURRENCY: usize = 3;

static APP: OnceLock<AppHandle> = OnceLock::new();

pub fn set_app(app: AppHandle) {
    let _ = APP.set(app);
}

fn notify_tasks_changed() {
    if let Some(app) = APP.get() {
        let _ = app.emit("tasks-changed", ());
    }
}

const MAX_HEADER: usize = 64 * 1024;
/// A full task history is shipped in one payload, so this has to fit a long one: roughly
/// 70k rows of ~220 bytes. Beyond that the peer reports the error instead of failing silently.
const MAX_BODY: usize = 16 * 1024 * 1024;
/// A hung `tailscale` binary must not stall a sync round for good.
const TAILSCALE_TIMEOUT: Duration = Duration::from_secs(5);
const TOO_LARGE: &str = "同步数据过大（超过 16MB）。请先用「清除已完成」清理历史任务，或改用 WebDAV 同步。";

pub struct SyncControl {
    running: std::sync::Mutex<Option<Running>>,
    last_error: Arc<std::sync::Mutex<String>>,
    auto_sync_busy: Arc<AtomicBool>,
}

struct Running {
    addr: String,
    stop: watch::Sender<bool>,
    done: oneshot::Receiver<()>,
}

struct BusyGuard(Arc<AtomicBool>);

impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl SyncControl {
    pub fn new() -> Self {
        Self {
            running: std::sync::Mutex::new(None),
            last_error: Arc::new(std::sync::Mutex::new(String::new())),
            auto_sync_busy: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn status(&self) -> (bool, String, String) {
        let addr = self
            .running
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|running| running.addr.clone()))
            .unwrap_or_default();
        let err = self
            .last_error
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        (!addr.is_empty(), addr, err)
    }

    pub async fn start(&self, db: Arc<Db>) -> Result<String, String> {
        self.stop().await;
        let snapshot = tailscale_status().await;
        if !snapshot.running || snapshot.ip.is_empty() {
            let message = if snapshot.message.is_empty() {
                "Tailscale 未连接".into()
            } else {
                snapshot.message
            };
            self.set_error(&message);
            return Err(message);
        }
        let port = db.sync_port()?;
        db.require_sync_secret()?;
        let addr: SocketAddr = format!("{}:{port}", snapshot.ip)
            .parse()
            .map_err(|_| "Tailscale 地址无效".to_string())?;
        let socket = TcpSocket::new_v4().map_err(|e| e.to_string())?;
        socket.set_reuseaddr(true).map_err(|e| e.to_string())?;
        socket.bind(addr).map_err(|e| {
            format!("无法监听 {addr}：{e}。请确认 Tailscale 已连接，且端口未被占用。")
        })?;
        let listener = socket.listen(128).map_err(|e| e.to_string())?;
        let (stop_tx, stop_rx) = watch::channel(false);
        let (done_tx, done_rx) = oneshot::channel();
        let server_db = Arc::clone(&db);
        tokio::spawn(async move {
            run_server(listener, server_db, stop_rx).await;
            let _ = done_tx.send(());
        });
        let auto_db = db;
        let mut auto_stop = stop_tx.subscribe();
        let auto_error = Arc::clone(&self.last_error);
        let auto_busy = Arc::clone(&self.auto_sync_busy);
        tokio::spawn(async move {
            let mut delay = AUTO_SYNC_FIRST;
            loop {
                tokio::select! {
                    changed = auto_stop.changed() => {
                        if changed.is_err() || *auto_stop.borrow() {
                            break;
                        }
                    }
                    _ = tokio::time::sleep(delay) => {
                        delay = AUTO_SYNC_INTERVAL;
                        if *auto_stop.borrow() {
                            break;
                        }
                        if auto_busy
                            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                            .is_err()
                        {
                            continue;
                        }
                        let _guard = BusyGuard(Arc::clone(&auto_busy));
                        let result = sync_online(Arc::clone(&auto_db)).await;
                        if *auto_stop.borrow() {
                            break;
                        }
                        match result {
                            Ok(()) => set_shared_error(&auto_error, ""),
                            Err(err) => set_shared_error(&auto_error, &format!("自动同步：{err}")),
                        }
                    }
                }
            }
        });
        let bound = addr.to_string();
        if let Ok(mut guard) = self.running.lock() {
            *guard = Some(Running {
                addr: bound.clone(),
                stop: stop_tx,
                done: done_rx,
            });
        }
        self.set_error("");
        Ok(bound)
    }

    pub async fn stop(&self) {
        let done = {
            let mut guard = match self.running.lock() {
                Ok(guard) => guard,
                Err(_) => return,
            };
            guard.take().map(|running| {
                let _ = running.stop.send(true);
                running.done
            })
        };
        if let Some(done) = done {
            let _ = tokio::time::timeout(Duration::from_secs(2), done).await;
        }
    }

    fn set_error(&self, message: &str) {
        if let Ok(mut guard) = self.last_error.lock() {
            *guard = message.to_string();
        }
    }
}

/// 手机端没有 `tailscale` 命令可以查询，但 Tailscale 的地址确实在本机接口上：
/// 用一次 UDP connect（不发包，只让系统按路由表挑源地址）就能拿到自己的 100.x 地址。
/// 100.100.100.100 是 Tailscale 内部的 MagicDNS 地址，只有连着 Tailscale 时才可达。
#[cfg(any(target_os = "android", target_os = "ios"))]
fn local_tailscale_ip() -> Option<String> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("100.100.100.100:53").ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if is_cgnat(ip) => Some(ip.to_string()),
        _ => None,
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn mobile_status() -> TailscaleStatus {
    match local_tailscale_ip() {
        Some(ip) => TailscaleStatus {
            running: true,
            hostname: String::new(),
            ip,
            // 手机端列不出其他设备，改成手动填对端地址
            peers: Vec::new(),
            message: "手机端无法自动列出其他设备：在下面手动填写对方的 Tailscale 地址即可同步".into(),
        },
        None => TailscaleStatus {
            running: false,
            hostname: String::new(),
            ip: String::new(),
            peers: Vec::new(),
            message: "未检测到 Tailscale 地址：请确认 Tailscale 已连接，并允许本应用使用 VPN".into(),
        },
    }
}

pub async fn tailscale_status() -> TailscaleStatus {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        mobile_status()
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    match read_tailscale_status(TAILSCALE_BINS).await {
        Ok(status) => status,
        Err(message) => TailscaleStatus {
            running: false,
            hostname: String::new(),
            ip: String::new(),
            peers: Vec::new(),
            message,
        },
    }
}

#[derive(Debug, Clone)]
pub enum ProbeResult {
    /// Peer speaks the new delta-capable health endpoint.
    Reachable(SyncHealth),
    /// Peer is reachable and alive but runs an older version without `/v1/health`; fall back to full sync.
    Legacy,
    /// Shared secret rejected.
    AuthError(String),
    /// Timed out or connection refused.
    Unreachable(String),
}

pub async fn probe_peer(ip: &str, port: u16, secret: &str) -> ProbeResult {
    if !is_tailscale_ipv4(ip) {
        return ProbeResult::Unreachable("只能同步 Tailscale 设备地址".into());
    }
    let client = match crate::http::client_no_redirect() {
        Ok(c) => c,
        Err(e) => return ProbeResult::Unreachable(e),
    };
    let url = format!("http://{ip}:{port}/v1/health");
    let resp = match client
        .get(&url)
        .timeout(PROBE_TIMEOUT)
        .bearer_auth(secret)
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => {
            return ProbeResult::Unreachable(format!(
                "无法连接 {ip}:{port}。请确认对方已开始接受同步，且 Tailscale 在线。"
            ));
        }
    };
    let status = resp.status();
    if status.as_u16() == 401 {
        return ProbeResult::AuthError("同步密钥不匹配，或对方还没设置密钥".into());
    }
    if status.is_success() {
        if let Ok(health) = resp.json::<SyncHealth>().await {
            return ProbeResult::Reachable(health);
        }
        return ProbeResult::Legacy;
    }
    // Older peers reject `GET /v1/health` with 400 / 404 / 405; treat them as alive legacy peers.
    if matches!(status.as_u16(), 400 | 404 | 405) {
        return ProbeResult::Legacy;
    }
    ProbeResult::Unreachable(format!("对端探测返回 {status}"))
}

pub async fn exchange(db: &Db, ip: &str, port: u16) -> Result<usize, String> {
    if !is_tailscale_ipv4(ip) {
        return Err("只能同步 Tailscale 设备地址".into());
    }
    let secret = db.require_sync_secret()?;
    let probe = probe_peer(ip, port, &secret).await;
    exchange_with_probe(db, ip, port, &secret, probe).await
}

async fn exchange_with_probe(
    db: &Db,
    ip: &str,
    port: u16,
    secret: &str,
    probe: ProbeResult,
) -> Result<usize, String> {
    let health = match probe {
        ProbeResult::Reachable(h) => Some(h),
        ProbeResult::Legacy => None,
        ProbeResult::AuthError(err) | ProbeResult::Unreachable(err) => return Err(err),
    };

    let local_device = db.device_id()?;
    let local_wm = db.sync_watermark()?;
    let local_gen = db.sync_generation();
    let tombstone_bound = db.tombstone_pruned_before()?;
    let local_ai = crate::secrets::ai_sync_snapshot(db)?;

    let cursor = match health.as_ref().filter(|h| h.delta_supported && !h.device_id.is_empty()) {
        Some(h) => db.get_peer_cursor(&h.device_id)?,
        None => None,
    };

    // Fast path: neither peer has written any task or newer AI config since our last sync.
    if let (Some(h), Some(c)) = (health.as_ref().filter(|h| h.delta_supported), cursor.as_ref()) {
        let local_unchanged = c.last_local_generation == local_gen
            && c.last_local_watermark > 0
            && c.last_local_watermark > tombstone_bound
            && local_wm <= c.last_local_watermark;
        let remote_unchanged = h.watermark <= c.last_remote_watermark
            && h.watermark >= 0
            && (c.last_remote_watermark == 0 || h.watermark == c.last_remote_watermark);
        let ai_unchanged = local_ai.saved_at == h.ai_saved_at;
        if local_unchanged && remote_unchanged && ai_unchanged {
            return Ok(0);
        }
    }

    let send_delta = health.as_ref().is_some_and(|h| h.delta_supported)
        && cursor.as_ref().is_some_and(|c| {
            c.last_local_generation == local_gen
                && c.last_local_watermark > 0
                && c.last_local_watermark > tombstone_bound
                && c.last_local_watermark <= local_wm
        });

    let tasks = if send_delta {
        db.sync_snapshot_since(cursor.as_ref().unwrap().last_local_watermark)?
    } else {
        db.sync_snapshot()?
    };

    let request_since = health.as_ref().filter(|h| h.delta_supported).and_then(|h| {
        cursor.as_ref().and_then(|c| {
            if c.last_remote_watermark > 0 && h.watermark >= c.last_remote_watermark {
                Some(c.last_remote_watermark)
            } else {
                None
            }
        })
    });

    let envelope = SyncEnvelope {
        workspace: db.sync_workspace(if send_delta { cursor.as_ref().unwrap().last_local_watermark } else { 0 })?,
        device_id: local_device,
        tasks,
        schema: SYNC_SCHEMA,
        ai: Some(local_ai),
        watermark: local_wm,
        since: request_since,
        full: !send_delta,
        delta_supported: true,
    };

    // Report an oversized history locally instead of letting the peer answer 400.
    let body = serde_json::to_vec(&envelope).map_err(|e| e.to_string())?;
    if body.len() > MAX_BODY {
        return Err(TOO_LARGE.into());
    }
    let client = crate::http::client_no_redirect()?;
    let url = format!("http://{ip}:{port}/v1/sync");
    let response = client
        .post(&url)
        .timeout(Duration::from_secs(60))
        .bearer_auth(secret)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
        .map_err(|_| {
            format!("无法连接 {ip}:{port}。请确认对方已开始接受同步，且 Tailscale 在线。")
        })?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        if status.as_u16() == 401 {
            return Err("同步密钥不匹配，或对方还没设置密钥".into());
        }
        return Err(format!("对方返回 {status}：{body}"));
    }
    let remote: SyncEnvelope = response
        .json()
        .await
        .map_err(|e| format!("无法解析对方数据: {e}"))?;
    let applied = db.merge_workspace(&remote.tasks, remote.schema,&remote.workspace)?;
    if let Some(ai) = remote.ai.as_ref() {
        crate::secrets::apply_remote_ai(db, ai)?;
    }

    // Persist per-peer delta cursor only after the exchange & merge succeeded.
    if remote.delta_supported && !remote.device_id.is_empty() {
        let remote_wm = remote
            .watermark
            .max(health.as_ref().map(|h| h.watermark).unwrap_or(0));
        let after_local_wm = db.sync_watermark()?;
        let after_local_gen = db.sync_generation();
        let _ = db.save_peer_cursor(&SyncPeerCursor {
            device_id: remote.device_id.clone(),
            last_local_watermark: after_local_wm,
            last_remote_watermark: remote_wm,
            last_local_generation: after_local_gen,
            last_sync_at: Utc::now().timestamp_millis(),
        });
    }

    if applied > 0 {
        notify_tasks_changed();
    }
    Ok(applied)
}

/// Probe all online peers concurrently with a short timeout, then sync reachable peers
/// with bounded concurrency so offline devices never drag down the whole round.
pub async fn sync_peers_parallel(
    db: Arc<Db>,
    peers: Vec<TailscalePeer>,
    port: u16,
) -> Result<Vec<(TailscalePeer, Result<usize, String>)>, String> {
    if peers.is_empty() {
        return Ok(Vec::new());
    }
    let secret = db.require_sync_secret()?;

    // Phase 1: short-timeout parallel probing.
    let mut probe_set = JoinSet::new();
    for (idx, peer) in peers.iter().enumerate() {
        let ip = peer.ip.clone();
        let sec = secret.clone();
        probe_set.spawn(async move { (idx, probe_peer(&ip, port, &sec).await) });
    }
    let mut probes: Vec<Option<ProbeResult>> = vec![None; peers.len()];
    while let Some(joined) = probe_set.join_next().await {
        if let Ok((idx, res)) = joined {
            probes[idx] = Some(res);
        }
    }

    // Phase 2: bounded-concurrency delta exchange for reachable peers.
    let sem = Arc::new(Semaphore::new(EXCHANGE_CONCURRENCY));
    let mut sync_set = JoinSet::new();
    let mut outcomes: Vec<Option<Result<usize, String>>> = (0..peers.len()).map(|_| None).collect();

    for (idx, peer) in peers.iter().enumerate() {
        let probe = probes[idx]
            .take()
            .unwrap_or_else(|| ProbeResult::Unreachable("探测任务中断".into()));
        match probe {
            ProbeResult::Unreachable(err) | ProbeResult::AuthError(err) => {
                outcomes[idx] = Some(Err(err));
            }
            alive => {
                let db = Arc::clone(&db);
                let sem = Arc::clone(&sem);
                let ip = peer.ip.clone();
                let sec = secret.clone();
                sync_set.spawn(async move {
                    let _permit = sem.acquire_owned().await.ok();
                    let res = exchange_with_probe(&db, &ip, port, &sec, alive).await;
                    (idx, res)
                });
            }
        }
    }

    while let Some(joined) = sync_set.join_next().await {
        if let Ok((idx, res)) = joined {
            outcomes[idx] = Some(res);
        }
    }

    Ok(peers
        .into_iter()
        .zip(outcomes.into_iter())
        .map(|(peer, res)| (peer, res.unwrap_or_else(|| Err("同步任务中断".into()))))
        .collect())
}

async fn sync_online(db: Arc<Db>) -> Result<(), String> {
    let status = tailscale_status().await;
    if !status.running {
        return Err(if status.message.is_empty() {
            "Tailscale 未连接".into()
        } else {
            status.message
        });
    }
    let peers: Vec<_> = status.peers.into_iter().filter(|peer| peer.online).collect();
    if peers.is_empty() {
        return Ok(());
    }
    let port = db.sync_port()?;
    let results = sync_peers_parallel(db, peers, port).await?;
    let mut errors = Vec::new();
    for (peer, res) in results {
        if let Err(err) = res {
            errors.push(format!("{}：{err}", peer.hostname));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
const TAILSCALE_BINS: &[&str] = &[
    "tailscale",
    #[cfg(target_os = "macos")]
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    #[cfg(target_os = "macos")]
    "/opt/homebrew/bin/tailscale",
    #[cfg(target_os = "linux")]
    "/usr/bin/tailscale",
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    "/usr/local/bin/tailscale",
    #[cfg(target_os = "windows")]
    r"C:\Program Files\Tailscale\tailscale.exe",
];

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn read_tailscale_status(bins: &[&str]) -> Result<TailscaleStatus, String> {
    let mut failure = None;
    for &bin in bins {
        let mut cmd = tokio::process::Command::new(bin);
        cmd.args(["status", "--json"]);
        // The Mac app doubles as the CLI. A Finder launch lacks terminal environment variables.
        #[cfg(target_os = "macos")]
        cmd.env("TAILSCALE_BE_CLI", "1");
        // Leaving the child behind on timeout would keep it running for the rest of the session.
        cmd.kill_on_drop(true);
        // A GUI app that spawns a console program gets a console window unless told otherwise;
        // with auto-sync every 45 s that window would flash repeatedly.
        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        match tokio::time::timeout(TAILSCALE_TIMEOUT, cmd.output()).await {
            Ok(Ok(output)) if output.status.success() => {
                if let Some(status) = std::str::from_utf8(&output.stdout)
                    .ok()
                    .and_then(parse_status)
                {
                    return Ok(status);
                }
                // Some launchers exit successfully without returning status. Try the next CLI.
                failure = Some("Tailscale 未返回有效的状态 JSON。请确认命令行工具可用，重启 Tailscale 后刷新设备。");
            }
            Ok(Err(err)) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                failure.get_or_insert("读取 Tailscale 状态超时，请重启 Tailscale 后刷新设备。");
            }
            _ => {
                failure.get_or_insert("无法读取 Tailscale 状态，请确认已启动并登录 Tailscale。");
            }
        }
    }
    Err(failure
        .unwrap_or("未找到 Tailscale，请安装并启用命令行工具。")
        .into())
}

fn parse_status(raw: &str) -> Option<TailscaleStatus> {
    // Ignore complete diagnostic lines, but require one intact JSON document.
    let mut raw = raw.trim_start().trim_start_matches('\u{feff}').trim_start();
    while !raw.starts_with('{') {
        let (line, rest) = raw.split_once('\n')?;
        if line.starts_with('[') || line.contains('{') {
            return None;
        }
        raw = rest.trim_start();
    }
    let value: Value = serde_json::from_str(raw).ok()?;
    let state = value.get("BackendState")?.as_str()?.trim();
    if state.is_empty() {
        return None;
    }
    let self_node = &value["Self"];
    let hostname = node_name(self_node);
    let ip = tailscale_ipv4(self_node.get("TailscaleIPs"))
        .or_else(|| tailscale_ipv4(value.get("TailscaleIPs")))
        .unwrap_or_default();
    let mut peers = Vec::new();
    if let Some(map) = value.get("Peer").and_then(Value::as_object) {
        for peer in map.values() {
            let Some(ip) = tailscale_ipv4(peer.get("TailscaleIPs")) else {
                continue;
            };
            peers.push(TailscalePeer {
                hostname: node_name(peer),
                ip,
                online: peer.get("Online").and_then(Value::as_bool).unwrap_or(false),
                os: peer
                    .get("OS")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            });
        }
    }
    peers.sort_by(|a, b| a.hostname.to_lowercase().cmp(&b.hostname.to_lowercase()));
    let running = state == "Running" && !ip.is_empty();
    let message = if running {
        String::new()
    } else if state == "Running" {
        "Tailscale 已运行，但本机没有可用于同步的 Tailscale IPv4 地址。".into()
    } else {
        format!("Tailscale 状态：{state}")
    };
    Some(TailscaleStatus {
        running,
        hostname,
        ip,
        peers,
        message,
    })
}

fn node_name(node: &Value) -> String {
    let host = node.get("HostName").and_then(Value::as_str).unwrap_or("");
    if !host.is_empty() {
        return host.to_string();
    }
    node.get("DNSName")
        .and_then(Value::as_str)
        .unwrap_or("未知设备")
        .trim_end_matches('.')
        .to_string()
}

fn tailscale_ipv4(value: Option<&Value>) -> Option<String> {
    value?
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .find(|ip| is_tailscale_ipv4(ip))
        .map(str::to_string)
}

pub fn is_tailscale_ipv4(ip: &str) -> bool {
    ip.parse::<Ipv4Addr>().is_ok_and(is_cgnat)
}

fn is_cgnat(addr: Ipv4Addr) -> bool {
    let octets = addr.octets();
    octets[0] == 100 && (octets[1] & 0b1100_0000) == 0b0100_0000
}

async fn run_server(listener: TcpListener, db: Arc<Db>, mut stop: watch::Receiver<bool>) {
    loop {
        tokio::select! {
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let Ok((socket, addr)) = accepted else { break };
                let IpAddr::V4(ip) = addr.ip() else { continue };
                if !is_cgnat(ip) {
                    continue;
                }
                let db = Arc::clone(&db);
                tokio::spawn(async move {
                    let _ = handle_socket(socket, db).await;
                });
            }
        }
    }
}

async fn handle_socket(mut socket: tokio::net::TcpStream, db: Arc<Db>) -> Result<(), String> {
    let response = match read_request(&mut socket).await {
        // Always answer, even for a malformed request: closing silently would leave the
        // peer waiting for its own timeout instead of reporting why the sync failed.
        Err(err) => http_response("400 Bad Request", "text/plain; charset=utf-8", &err),
        Ok(request) => match dispatch(&db, &request).await {
            Ok(body) => http_response("200 OK", "application/json", &body),
            Err(err) => {
                let status = if err == "unauthorized" { "401 Unauthorized" } else { "400 Bad Request" };
                let message = if err == "unauthorized" { "同步密钥不匹配" } else { &err };
                http_response(status, "text/plain; charset=utf-8", message)
            }
        },
    };
    let _ = tokio::time::timeout(Duration::from_secs(15), socket.write_all(response.as_bytes())).await;
    Ok(())
}

async fn dispatch(db: &Db, request: &HttpRequest) -> Result<String, String> {
    let secret = db.require_sync_secret().map_err(|_| "unauthorized".to_string())?;
    let presented = request
        .authorization
        .strip_prefix("Bearer ")
        .ok_or_else(|| "unauthorized".to_string())?;
    if !secrets_match(presented.trim(), &secret) {
        return Err("unauthorized".into());
    }

    if request.method == "GET" && request.path == "/v1/health" {
        let (_, _, _, ai_saved_at) = db.ai_config_snapshot()?;
        let health = SyncHealth {
            device_id: db.device_id()?,
            schema: SYNC_SCHEMA,
            watermark: db.sync_watermark()?,
            delta_supported: true,
            ai_saved_at,
        };
        return serde_json::to_string(&health).map_err(|e| e.to_string());
    }

    if request.method != "POST" || request.path != "/v1/sync" {
        return Err("只接受 GET /v1/health 或 POST /v1/sync".into());
    }

    let envelope: SyncEnvelope = serde_json::from_slice(&request.body)
        .map_err(|e| format!("JSON 解析失败: {e}"))?;
    let pre_wm = db.sync_watermark()?;
    let tombstone_bound = db.tombstone_pruned_before()?;
    let applied = db.merge_workspace(&envelope.tasks, envelope.schema,&envelope.workspace)?;
    if let Some(ai) = envelope.ai.as_ref() {
        crate::secrets::apply_remote_ai(db, ai)?;
    }
    if applied > 0 {
        notify_tasks_changed();
    }

    let can_reply_delta = envelope.delta_supported
        && envelope
            .since
            .is_some_and(|s| s > 0 && s > tombstone_bound && s <= pre_wm);

    let (tasks, full) = if can_reply_delta {
        let since = envelope.since.unwrap();
        let mut slice = db.sync_snapshot_since(since)?;
        // Avoid echoing back rows that the caller just pushed to us.
        if !envelope.device_id.is_empty() {
            slice.retain(|t| {
                t.updated_by != envelope.device_id || t.updated_at > envelope.watermark
            });
        }
        (slice, false)
    } else {
        (db.sync_snapshot()?, true)
    };

    let response = SyncEnvelope {
        workspace: db.sync_workspace(if full { 0 } else { envelope.since.unwrap() })?,
        device_id: db.device_id()?,
        tasks,
        schema: SYNC_SCHEMA,
        ai: Some(crate::secrets::ai_sync_snapshot(db)?),
        watermark: db.sync_watermark()?,
        since: None,
        full,
        delta_supported: true,
    };

    serde_json::to_string(&response).map_err(|e| e.to_string())
}

struct HttpRequest {
    method: String,
    path: String,
    authorization: String,
    body: Vec<u8>,
}

async fn read_request(socket: &mut tokio::net::TcpStream) -> Result<HttpRequest, String> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut searched = 0usize;
    let header_end = loop {
        let read = tokio::time::timeout(Duration::from_secs(15), socket.read(&mut tmp))
            .await
            .map_err(|_| "读取超时".to_string())?
            .map_err(|e| e.to_string())?;
        if read == 0 {
            return Err("连接已关闭".into());
        }
        buf.extend_from_slice(&tmp[..read]);
        // Only the bytes that just arrived can complete the terminator; rescanning the whole
        // buffer every round would be O(n²) for a large header. Overlap by 3 for a split match.
        let from = searched.saturating_sub(3);
        if let Some(index) = find_subsequence(&buf[from..], b"\r\n\r\n") {
            break from + index;
        }
        searched = buf.len();
        if buf.len() > MAX_HEADER {
            return Err("请求头过大".into());
        }
    };
    let header_text = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let mut content_length = 0usize;
    let mut authorization = String::new();
    for line in lines {
        let Some((name, value)) = line.split_once(':') else { continue };
        if name.eq_ignore_ascii_case("content-length") {
            content_length = value.trim().parse().map_err(|_| "Content-Length 无效".to_string())?;
        } else if name.eq_ignore_ascii_case("authorization") {
            authorization = value.trim().to_string();
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            return Err("不支持分块传输".into());
        }
    }
    if content_length > MAX_BODY {
        return Err(TOO_LARGE.into());
    }
    let body_start = header_end + 4;
    while buf.len() < body_start + content_length {
        let read = tokio::time::timeout(Duration::from_secs(15), socket.read(&mut tmp))
            .await
            .map_err(|_| "读取超时".to_string())?
            .map_err(|e| e.to_string())?;
        if read == 0 {
            return Err("同步数据不完整".into());
        }
        buf.extend_from_slice(&tmp[..read]);
        if buf.len() > body_start + MAX_BODY {
            return Err(TOO_LARGE.into());
        }
    }
    let body = buf[body_start..body_start + content_length].to_vec();
    Ok(HttpRequest { method, path, authorization, body })
}

fn http_response(status: &str, content_type: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.as_bytes().len()
    )
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

fn set_shared_error(slot: &Arc<std::sync::Mutex<String>>, message: &str) {
    if let Ok(mut guard) = slot.lock() {
        *guard = message.to_string();
    }
}

fn secrets_match(left: &str, right: &str) -> bool {
    let left = left.as_bytes();
    let right = right.as_bytes();
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tailscale_status_reads_cli_notices_and_keeps_only_tailnet_addresses() {
        let json = r#"{
            "BackendState": "Running",
            "Self": {"HostName":"OfficeMac", "TailscaleIPs":["fd00::1","100.64.0.7"]},
            "Peer": {
                "first": {"HostName":"ExamplePC","Online":true,"OS":"windows","TailscaleIPs":["100.65.0.8"]},
                "second": {"HostName":"Unrelated","Online":true,"TailscaleIPs":["192.168.1.2"]}
            }
        }"#;
        for prefix in [
            "",
            "\u{feff}",
            "Warning: CLI and server versions differ\r\n\n",
        ] {
            let status = parse_status(&format!("{prefix}{json}\n")).unwrap();
            assert!(status.running);
            assert_eq!(status.hostname, "OfficeMac");
            assert_eq!(status.ip, "100.64.0.7");
            assert_eq!(status.peers.len(), 1);
            assert_eq!(status.peers[0].ip, "100.65.0.8");
            assert!(status.peers[0].online);
        }
    }

    #[test]
    fn tailscale_status_distinguishes_inactive_states_from_bad_output() {
        for state in ["Stopped", "NeedsLogin", "Starting"] {
            let status =
                parse_status(&format!(r#"{{"BackendState":"{state}","Self":null}}"#)).unwrap();
            assert!(!status.running && status.message.contains(state));
        }
        let running =
            parse_status(r#"{"BackendState":"Running","TailscaleIPs":["100.64.0.7"]}"#).unwrap();
        assert!(running.running);
        let ipv6 =
            parse_status(r#"{"BackendState":"Running","TailscaleIPs":["fd00::1"]}"#).unwrap();
        assert!(!ipv6.running && ipv6.message.contains("IPv4"));
        for invalid in [
            "",
            "not JSON",
            "{}",
            "null",
            r#"{"BackendState":""}"#,
            r#"{"BackendState":42}"#,
            r#"{"BackendState":"Running""#,
            "{\n\"nested\":\n{\"BackendState\":\"Running\"}",
            "{\"BackendState\":\"Stopped\"}\n{\"BackendState\":\"Running\"}",
            "[\n{\"BackendState\":\"Running\"}\n]",
        ] {
            assert!(parse_status(invalid).is_none(), "{invalid:?}");
        }
    }

    #[cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]
    #[tokio::test]
    async fn tailscale_status_tries_another_cli_after_empty_or_invalid_output() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = |name: &str, body: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
            path
        };
        let empty = script("empty", "exit 0");
        let malformed = script("bad", "echo 'private fixture marker'");
        let working = script(
            "Tailscale",
            r#"
            [ "$*" = "status --json" ] || exit 2
            if [ "$(uname -s)" = Darwin ]; then
                [ "$TAILSCALE_BE_CLI" = "1" ] || exit 3
            fi
            echo '{"BackendState":"Running","Self":{"TailscaleIPs":["100.65.0.8"]}}'
        "#,
        );
        let bad = [
            empty.to_str().unwrap(),
            malformed.to_str().unwrap(),
            "/missing/tailscale",
        ];
        let error = read_tailscale_status(&bad).await.unwrap_err();
        assert!(error.contains("JSON") && !error.contains("private fixture marker"));
        let mut bins = bad.to_vec();
        bins.push(working.to_str().unwrap());
        let status = read_tailscale_status(&bins).await.unwrap();
        assert!(status.running);
        assert_eq!(status.ip, "100.65.0.8");
        let offline = script("stopped", r#"echo '{"BackendState":"Stopped"}'"#);
        let status = read_tailscale_status(&[offline.to_str().unwrap(), working.to_str().unwrap()])
            .await
            .unwrap();
        assert!(!status.running && status.message.contains("Stopped"));
    }

    fn sample_input(title: &str) -> TaskInput {
        TaskInput {
            workspace: Default::default(),
            links: Default::default(),
            title: title.into(),
            description: String::new(),
            quadrant: 1,
            priority: 60.0,
            importance_score: 3.0,
            urgency_score: 3.0,
            due_at: None,
            recurrence: None,
        }
    }

    #[tokio::test]
    async fn dispatch_serves_health_and_delta_sync_with_legacy_fallback() {
        let db = Db::open_in_memory().unwrap();
        let token = uuid::Uuid::new_v4().to_string();
        db.save_sync_config(&token, 47321).unwrap();
        db.create_task(&sample_input("t1")).unwrap();
        let wm1 = db.sync_watermark().unwrap();
        db.create_task(&sample_input("t2")).unwrap();

        // 1) GET /v1/health returns watermark & delta_supported.
        let health_req = HttpRequest {
            method: "GET".into(),
            path: "/v1/health".into(),
            authorization: format!("Bearer {token}"),
            body: Vec::new(),
        };
        let health_json = dispatch(&db, &health_req).await.unwrap();
        let health: SyncHealth = serde_json::from_str(&health_json).unwrap();
        assert!(health.delta_supported);
        assert_eq!(health.schema, SYNC_SCHEMA);
        assert!(health.watermark > wm1);

        // 2) Delta POST /v1/sync with `since = wm1` returns only t2 (`full = false`).
        let delta_body = serde_json::to_vec(&SyncEnvelope {
            workspace: Default::default(),
            device_id: "peer-remote".into(),
            tasks: Vec::new(),
            schema: SYNC_SCHEMA,
            ai: None,
            watermark: 0,
            since: Some(wm1),
            full: false,
            delta_supported: true,
        })
        .unwrap();
        let delta_req = HttpRequest {
            method: "POST".into(),
            path: "/v1/sync".into(),
            authorization: format!("Bearer {token}"),
            body: delta_body,
        };
        let delta_resp: SyncEnvelope =
            serde_json::from_str(&dispatch(&db, &delta_req).await.unwrap()).unwrap();
        assert!(!delta_resp.full);
        assert_eq!(delta_resp.tasks.len(), 1);
        assert_eq!(delta_resp.tasks[0].title, "t2");

        // 3) Legacy peer (`delta_supported = false`, no `since`) receives full snapshot.
        let legacy_body = br#"{"device_id":"old-peer","tasks":[],"schema":1}"#.to_vec();
        let legacy_req = HttpRequest {
            method: "POST".into(),
            path: "/v1/sync".into(),
            authorization: format!("Bearer {token}"),
            body: legacy_body,
        };
        let legacy_resp: SyncEnvelope =
            serde_json::from_str(&dispatch(&db, &legacy_req).await.unwrap()).unwrap();
        assert!(legacy_resp.full);
        assert_eq!(legacy_resp.tasks.len(), 2);
    }
}

