//! One loopback WebDAV file. Callbacks run after the actual request arrives
//! and before its preconditions are evaluated. No sleeps or real accounts.
use super::*;
use crate::models::{AgentBatchOp, NoteInput, Task, TaskInput, TaskRef};
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

#[derive(Debug, PartialEq)]
enum Request {
    Get(Option<String>),
    Create,
    Replace(String),
}
use Request::*;

const JIANGUOYUN_URL: &str = "https://dav.jianguoyun.com/dav/tasks.json";

struct Dav {
    listener: TcpListener,
    body: Option<String>,
    version: usize,
    tags: bool,
    jianguoyun: bool,
    omit_put_tag: bool,
    reject_upload: bool,
    requests: Vec<Request>,
}

impl Dav {
    async fn new() -> Self {
        Self {
            listener: TcpListener::bind("127.0.0.1:0").await.unwrap(),
            body: None,
            version: 0,
            tags: true,
            jianguoyun: false,
            omit_put_tag: false,
            reject_upload: false,
            requests: vec![],
        }
    }

    fn url(&self) -> String {
        format!("http://{}/tasks.json", self.listener.local_addr().unwrap())
    }

    fn tag(&self) -> String {
        if self.jianguoyun {
            format!("abcD_eFghi-jKlmN{:05}Q", self.version)
        } else {
            format!("\"v{}\"", self.version)
        }
    }

    fn write(&mut self, body: String) {
        self.version += 1;
        self.body = Some(body);
    }

    fn replace_from(&mut self, db: &Db) {
        let (snapshot, _) = db.webdav_snapshot(Default::default()).unwrap();
        self.write(serde_json::to_string(&snapshot).unwrap());
    }

    fn file(&self) -> SyncEnvelope {
        serde_json::from_str(self.body.as_deref().unwrap()).unwrap()
    }

    fn titles(&self) -> Vec<String> {
        let mut titles: Vec<_> = self
            .file()
            .tasks
            .into_iter()
            .filter(|t| t.deleted_at.is_none())
            .map(|t| t.title)
            .collect();
        titles.sort();
        titles
    }

    async fn round(&mut self, db: &Db) -> SyncResult {
        self.interleave(db, |_, _| {}).await.unwrap()
    }

    async fn interleave(
        &mut self,
        db: &Db,
        before: impl FnMut(&mut Self, &Request),
    ) -> Result<SyncResult, String> {
        self.run(db, Mode::Manual, before).await
    }

    async fn run(
        &mut self,
        db: &Db,
        mode: Mode,
        mut before: impl FnMut(&mut Self, &Request),
    ) -> Result<SyncResult, String> {
        self.requests.clear();
        let mut endpoint = parse_endpoint(&self.url()).unwrap();
        if self.jianguoyun {
            // Use the real endpoint's ETag rules with loopback transport only.
            endpoint.jianguoyun = parse_endpoint(JIANGUOYUN_URL).unwrap().jianguoyun;
        }
        let server = async {
            loop {
                let (mut socket, _) = self.listener.accept().await.unwrap();
                let mut reader = BufReader::new(&mut socket);
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                let method = line.split_whitespace().next().unwrap().to_string();
                let (mut len, mut if_match, mut if_none) = (0usize, None, None);
                loop {
                    line.clear();
                    assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
                    if line.trim().is_empty() {
                        break;
                    }
                    let (k, v) = line.split_once(':').unwrap();
                    match k.to_ascii_lowercase().as_str() {
                        "content-length" => len = v.trim().parse().unwrap(),
                        "if-match" => if_match = Some(v.trim().to_string()),
                        "if-none-match" => if_none = Some(v.trim().to_string()),
                        _ => {}
                    }
                }
                let mut body = vec![0; len];
                reader.read_exact(&mut body).await.unwrap();
                let request = match (method.as_str(), if_match, if_none) {
                    ("GET", None, tag) => Get(tag),
                    ("PUT", None, Some(tag)) if tag == "*" => Create,
                    ("PUT", Some(tag), None) => Replace(tag),
                    _ => panic!("unexpected or unconditional WebDAV request"),
                };
                before(self, &request);
                assert!(self.requests.len() < 6, "unbounded retries");
                let current = self.tag();
                let status = match &request {
                    Get(_) if self.body.is_none() => 404,
                    Get(Some(tag)) if *tag == current => 304,
                    Get(_) => 200,
                    _ if self.reject_upload => 503,
                    Create if self.body.is_some() => 412,
                    Replace(tag) if self.body.is_none() || (tag != "*" && *tag != current) => 412,
                    _ => {
                        self.write(String::from_utf8(body).unwrap());
                        201
                    }
                };
                self.requests.push(request);
                let tag = if self.tags && (status == 200 || (status == 201 && !self.omit_put_tag)) {
                    format!("ETag: {}\r\n", self.tag())
                } else {
                    String::new()
                };
                let response = if status == 200 {
                    self.body.as_deref().unwrap()
                } else {
                    ""
                };
                let reply = format!("HTTP/1.1 {status} Test\r\n{tag}Content-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len());
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        };
        tokio::select! {
            result = sync(db, &endpoint, "", "", mode) => result.map_err(Failure::message),
            _ = server => unreachable!(),
            _ = tokio::time::sleep(std::time::Duration::from_secs(10)) => panic!("WebDAV test timed out"),
        }
    }
}

fn add(db: &Db, title: &str, parent: Option<i64>) -> Task {
    let mut input = TaskInput {
        title: title.into(),
        description: String::new(),
        quadrant: 1,
        priority: 50.0,
        importance_score: 3.0,
        urgency_score: 3.0,
        due_at: None,
        recurrence: None,
        links: Default::default(),
        workspace: Default::default(),
    };
    input.links.parent_id = parent.map(|id| Some(TaskRef::Id(id)));
    db.create_task(&input).unwrap()
}

fn note(db: &Db, id: i64, body: &str) {
    db.save_note(
        id,
        None,
        Some(NoteInput {
            body: body.into(),
            kind: None,
            reusable: false,
        }),
    )
    .unwrap();
}

fn task(db: &Db, title: &str) -> Task {
    db.get_tasks()
        .unwrap()
        .into_iter()
        .find(|t| t.title == title)
        .unwrap()
}

fn batch(db: &Db, ops: serde_json::Value) {
    let ops: Vec<AgentBatchOp> = serde_json::from_value(ops).unwrap();
    db.execute_batch_ops(&ops).unwrap();
}

#[tokio::test]
async fn simultaneous_creation_reloads_the_winning_file_before_writing() {
    let mut dav = Dav::new().await;
    let a = Db::open_in_memory().unwrap();
    let b = Db::open_in_memory().unwrap();
    add(&a, "A", None);
    add(&b, "B", None);
    let result = dav
        .interleave(&a, |srv, req| {
            if *req == Create {
                srv.replace_from(&b);
            }
        })
        .await
        .unwrap();
    assert_eq!(
        dav.requests,
        [Get(None), Create, Get(None), Replace("\"v1\"".into())]
    );
    assert_eq!(result.task_count, 1);
    assert_eq!(dav.titles(), ["A", "B"]);
    assert_eq!(dav.round(&b).await.task_count, 1);
    assert_eq!(dav.requests, [Get(None)]);
    assert_eq!(b.get_tasks().unwrap().len(), 2);
}

#[tokio::test]
async fn last_success_tracks_upload_read_only_and_not_modified_rounds() {
    let mut dav = Dav::new().await;
    let db = Db::open_in_memory().unwrap();
    let last_success = || crate::read_settings(&db).unwrap().webdav_last_success_at;
    save_target(&db, &dav.url(), "").unwrap();
    assert_eq!(last_success(), None);
    add(&db, "local", None);
    dav.round(&db).await;
    assert!(last_success().is_some());

    // Seed an earlier value so even rounds in the same millisecond are distinguishable.
    db.set_setting(LAST_SUCCESS_AT, "1").unwrap();
    dav.round(&db).await;
    assert!(matches!(dav.requests.as_slice(), [Get(Some(_))]));
    assert!(last_success().unwrap() > 1);

    db.set_setting(LAST_SUCCESS_AT, "1").unwrap();
    save_target(&db, &dav.url(), "").unwrap();
    assert_eq!(last_success(), Some(1));
    dav.round(&db).await;
    assert_eq!(dav.requests, [Get(None)]);
    assert!(last_success().unwrap() > 1);

    save_target(&db, &dav.url(), "another-user").unwrap();
    assert_eq!(last_success(), None);
    db.set_setting(LAST_SUCCESS_AT, "1").unwrap();
    save_target(&db, "https://example.invalid/other.json", "another-user").unwrap();
    assert_eq!(last_success(), None);
}

#[tokio::test]
async fn status_follows_local_edits_failed_upload_and_retry_without_an_etag() {
    let mut dav = Dav::new().await;
    let db = Db::open_in_memory().unwrap();
    let status = || crate::read_settings(&db).unwrap().webdav_status;
    save_target(&db, &dav.url(), "").unwrap();
    assert_eq!(status(), None);
    add(&db, "first", None);
    assert_eq!(status(), Some(Status::Pending));
    dav.tags = false;
    dav.round(&db).await;
    assert_eq!(status(), Some(Status::Synced));
    add(&db, "next", None);
    dav.interleave(&db, |_, req| {
        if matches!(req, Replace(_)) {
            add(&db, "during upload", None);
        }
    })
    .await
    .unwrap();
    assert_eq!(status(), Some(Status::Pending));
    dav.reject_upload = true;
    dav.interleave(&db, |_, _| {}).await.unwrap_err();
    assert_eq!(status(), Some(Status::Failed));
    dav.reject_upload = false;
    dav.round(&db).await;
    assert_eq!(status(), Some(Status::Synced));
    assert_eq!(dav.titles(), ["during upload", "first", "next"]);
}

#[tokio::test]
async fn retry_uses_fresh_etag_and_stops_on_a_second_conflict() {
    let mut dav = Dav::new().await;
    let a = Db::open_in_memory().unwrap();
    let b = Db::open_in_memory().unwrap();
    add(&a, "base", None);
    dav.round(&a).await;
    dav.round(&b).await;
    let previous = a.get_setting(CURSOR).unwrap();
    a.set_setting(LAST_SUCCESS_AT, "1").unwrap();
    a.set_setting("webdav_url", &dav.url()).unwrap();
    add(&a, "local", None);
    let err = dav
        .interleave(&a, |srv, req| {
            if matches!(req, Replace(_)) {
                add(&b, &format!("peer{}", srv.version), None);
                srv.replace_from(&b);
            }
        })
        .await
        .unwrap_err();
    assert!(err.contains("再次"));
    assert_eq!(
        crate::read_settings(&a).unwrap().webdav_status,
        Some(Status::Conflict)
    );
    assert_eq!(
        dav.requests,
        [
            Get(None),
            Replace("\"v1\"".into()),
            Get(None),
            Replace("\"v2\"".into())
        ]
    );
    assert_eq!(dav.titles(), ["base", "peer1", "peer2"]);
    assert_eq!(a.get_setting(CURSOR).unwrap(), previous);
    assert_eq!(
        crate::read_settings(&a).unwrap().webdav_last_success_at,
        Some(1)
    );
    assert_eq!(a.get_tasks().unwrap().len(), 3);
    assert_eq!(dav.round(&a).await.task_count, 1);
    assert_eq!(dav.titles(), ["base", "local", "peer1", "peer2"]);
    assert_eq!(dav.round(&a).await.task_count, 0);
    assert_eq!(dav.requests, [Get(Some("\"v4\"".into()))]);
}

#[tokio::test]
async fn losing_the_etag_on_retry_never_downgrades_to_an_unchecked_write() {
    let mut dav = Dav::new().await;
    let db = Db::open_in_memory().unwrap();
    add(&db, "saved", None);
    dav.round(&db).await;
    add(&db, "pending", None);
    let before = db.get_setting(CURSOR).unwrap();
    let error = dav
        .interleave(&db, |srv, req| {
            if matches!(req, Replace(_)) {
                srv.tags = false;
                srv.version += 1;
            }
        })
        .await
        .unwrap_err();
    assert!(error.contains("版本"));
    assert_eq!(
        dav.requests,
        [Get(None), Replace("\"v1\"".into()), Get(None)]
    );
    assert_eq!(dav.titles(), ["saved"]);
    assert_eq!(db.get_setting(CURSOR).unwrap(), before);
}

#[tokio::test]
async fn edit_during_download_survives_a_newer_remote_watermark() {
    let mut dav = Dav::new().await;
    let a = Db::open_in_memory().unwrap();
    let b = Db::open_in_memory().unwrap();
    add(&a, "base", None);
    dav.round(&a).await;
    dav.round(&b).await;
    add(&b, "remote", None);
    let (mut future, _) = b.webdav_snapshot(Default::default()).unwrap();
    future.watermark += 86_400_000;
    future
        .tasks
        .iter_mut()
        .find(|t| t.title == "remote")
        .unwrap()
        .updated_at = future.watermark;
    dav.write(serde_json::to_string(&future).unwrap());

    let result = dav
        .interleave(&a, |_, req| {
            if matches!(req, Get(Some(_))) {
                add(&a, "local", None);
            }
        })
        .await
        .unwrap();
    assert_eq!(result.task_count, 1);
    assert_eq!(
        dav.requests,
        [Get(Some("\"v1\"".into())), Replace("\"v2\"".into())]
    );
    assert!(task(&a, "local").updated_at < future.watermark);
    assert_eq!(dav.file().watermark, future.watermark);
    assert_eq!(dav.titles(), ["base", "local", "remote"]);
    dav.round(&a).await;
    assert_eq!(dav.requests, [Get(Some("\"v3\"".into()))]);
}

#[tokio::test]
async fn local_change_during_304_refetches_the_body_before_uploading() {
    let mut dav = Dav::new().await;
    let db = Db::open_in_memory().unwrap();
    let root = add(&db, "root", None);
    dav.round(&db).await;
    dav.interleave(&db, |_, req| {
        if matches!(req, Get(Some(_))) {
            note(&db, root.id, "during GET");
        }
    })
    .await
    .unwrap();
    assert_eq!(
        dav.requests,
        [
            Get(Some("\"v1\"".into())),
            Get(None),
            Replace("\"v1\"".into())
        ]
    );
    assert_eq!(dav.file().workspace.comments[0].body, "during GET");
    // Changes confined to groups must also get uploaded.
    batch(&db, json!([{"action":"create_group","title":"group"}]));
    dav.round(&db).await;
    assert_eq!(dav.file().workspace.groups.len(), 1);
    assert_eq!(dav.file().workspace.groups[0].name, "group");
}

#[tokio::test]
async fn writes_during_put_remain_pending_for_the_next_round() {
    let mut dav = Dav::new().await;
    let db = Db::open_in_memory().unwrap();
    let root = add(&db, "root", None);
    let result = dav
        .interleave(&db, |_, req| {
            if *req == Create {
                note(&db, root.id, "during PUT");
                add(&db, "child", Some(root.id));
            }
        })
        .await
        .unwrap();
    assert!(result.message.contains("请再次同步"));
    assert_eq!(dav.titles(), ["root"]);
    assert!(dav.file().workspace.comments.is_empty());
    assert_eq!(dav.file().watermark, root.updated_at);
    assert!(db.sync_watermark().unwrap() > dav.file().watermark);
    assert!(!dav.round(&db).await.message.contains("请再次同步"));
    assert_eq!(dav.requests, [Get(None), Replace("\"v1\"".into())]);
    assert_eq!(dav.titles(), ["child", "root"]);
    assert_eq!(dav.file().workspace.comments[0].body, "during PUT");
    dav.round(&db).await;
    assert_eq!(dav.requests, [Get(Some("\"v2\"".into()))]);
}

#[tokio::test]
async fn older_peer_rows_and_imports_invalidate_the_cache_even_at_equal_watermarks() {
    let mut dav = Dav::new().await;
    let db = Db::open_in_memory().unwrap();
    let peer = Db::open_in_memory().unwrap();
    add(&peer, "older", None);
    let rows = peer.sync_snapshot().unwrap();
    let newer = add(&db, "newer", None);
    let stamp = newer.updated_at;
    let backup = db.export_all().unwrap();
    let result = dav
        .interleave(&db, |_, req| {
            if *req == Create {
                assert_eq!(db.merge_remote(&rows, SYNC_SCHEMA).unwrap(), 1);
            }
        })
        .await
        .unwrap();
    assert!(result.message.contains("请再次同步"));
    assert_eq!(db.sync_watermark().unwrap(), stamp);
    dav.round(&db).await;
    assert_eq!(dav.requests, [Get(None), Replace("\"v1\"".into())]);
    assert_eq!(dav.titles(), ["newer", "older"]);
    db.import_all(&backup).unwrap();
    assert_eq!(db.sync_watermark().unwrap(), stamp);
    assert_eq!(dav.round(&db).await.task_count, 1);
    assert_eq!(dav.requests, [Get(None)]);
    assert_eq!(db.get_tasks().unwrap().len(), 2);
}

#[tokio::test]
async fn two_offline_boards_keep_their_numbers_notes_and_deletion_history() {
    let mut dav = Dav::new().await;
    let a = Db::open_in_memory().unwrap();
    let b = Db::open_in_memory().unwrap();
    let root = add(&a, "root", None);
    dav.round(&a).await;
    dav.round(&b).await;
    let other = task(&b, "root");
    let left = add(&a, "left", Some(root.id));
    let right = add(&b, "right", Some(other.id));
    assert_eq!(left.display_id, "1.1");
    assert_eq!(right.display_id, "1.1");
    note(&a, root.id, "A");
    note(&b, other.id, "B");
    dav.round(&a).await;
    dav.round(&b).await;
    dav.round(&a).await;
    assert_eq!(dav.requests, [Get(Some("\"v2\"".into()))]);
    assert_eq!(task(&a, "left").display_id, "1.1");
    assert_eq!(task(&a, "right").display_id, "1.2");
    assert_eq!(task(&b, "right").display_id, "1.1");
    assert_eq!(task(&b, "left").display_id, "1.2");
    for db in [&a, &b] {
        let mut notes: Vec<_> = db
            .notes(task(db, "root").id, false, -1, 0)
            .unwrap()
            .into_iter()
            .map(|n| n.body)
            .collect();
        notes.sort();
        assert_eq!(notes, ["A", "B"]);
    }
    a.delete_task(left.id).unwrap();
    dav.round(&a).await;
    dav.round(&b).await;
    assert_eq!(dav.titles(), ["right", "root"]);
    let deleted = b.get_deleted_tasks().unwrap().remove(0);
    assert_eq!(deleted.title, "left");
    assert_eq!(deleted.display_id, "1.2");
    b.restore_tasks(&[deleted.id]).unwrap();
    dav.round(&b).await;
    dav.round(&a).await;
    assert_eq!(task(&a, "left").display_id, "1.1");
    assert_eq!(task(&b, "left").display_id, "1.2");
    let version = dav.version;
    for db in [&a, &b, &a, &b] {
        assert_eq!(dav.round(db).await.task_count, 0);
        assert_eq!(db.get_tasks().unwrap().len(), 3);
        assert_eq!(task(db, "root").note_count, 2);
    }
    assert_eq!(dav.version, version);
}

#[tokio::test]
async fn two_disk_boards_resume_a_failed_automatic_upload_after_restart() {
    let sandbox = tempfile::tempdir().unwrap();
    let open = |side: &str| Db::open(sandbox.path().join(side).join("tasks.db")).unwrap();
    let mut dav = Dav::new().await;
    let (a, b) = (open("a"), open("b"));
    for db in [&a, &b] {
        db.set_sync_ai_key(false).unwrap();
        save_target(db, &dav.url(), "").unwrap();
    }
    let b_device = b.device_id().unwrap();
    assert_ne!(a.device_id().unwrap(), b_device);

    let root = add(&a, "root", None);
    dav.run(&a, Mode::Automatic, |_, _| {}).await.unwrap();
    dav.run(&b, Mode::Automatic, |_, _| {}).await.unwrap();
    let other = task(&b, "root");
    assert_eq!(add(&a, "left", Some(root.id)).display_id, "1.1");
    assert_eq!(add(&b, "right", Some(other.id)).display_id, "1.1");
    note(&a, root.id, "from A");
    note(&b, other.id, "from B");

    // Record identities before the two offline branches meet. Local row numbers can differ.
    let identities = |db: &Db| {
        db.sync_snapshot()
            .unwrap()
            .into_iter()
            .map(|row| (row.title, row.uid))
            .collect::<HashSet<_>>()
    };
    let mut expected = identities(&a);
    expected.extend(identities(&b));
    assert_eq!(expected.len(), 3);
    dav.run(&a, Mode::Automatic, |_, _| {}).await.unwrap();
    let cursor = b.get_setting(CURSOR).unwrap().unwrap();
    dav.reject_upload = true;
    let error = dav.run(&b, Mode::Automatic, |_, _| {}).await.unwrap_err();
    assert!(error.contains("503"));
    assert_eq!(dav.titles(), ["left", "root"]);
    drop(b);

    // Reopen without saving the target again, which would invalidate the cursor.
    let b = open("b");
    assert_eq!(b.device_id().unwrap(), b_device);
    assert!(!b.sync_ai_key_enabled().unwrap());
    assert_eq!(b.get_setting(CURSOR).unwrap(), Some(cursor));
    assert_eq!(
        crate::read_settings(&b).unwrap().webdav_status,
        Some(Status::Failed)
    );
    assert_eq!(identities(&b), expected);
    assert_eq!(task(&b, "root").note_count, 2);

    dav.reject_upload = false;
    dav.run(&b, Mode::Automatic, |_, _| {}).await.unwrap();
    assert_eq!(dav.requests, [Get(None), Replace("\"v2\"".into())]);
    dav.run(&a, Mode::Automatic, |_, _| {}).await.unwrap();
    assert_eq!(dav.titles(), ["left", "right", "root"]);
    assert_eq!(dav.file().workspace.comments.len(), 2);
    drop((a, b));

    for (side, local, incoming) in [("a", "left", "right"), ("b", "right", "left")] {
        let db = open(side);
        assert_eq!(identities(&db), expected);
        assert_eq!(task(&db, local).display_id, "1.1");
        assert_eq!(task(&db, incoming).display_id, "1.2");
        let mut notes: Vec<_> = db
            .notes(task(&db, "root").id, false, -1, 0)
            .unwrap()
            .into_iter()
            .map(|n| n.body)
            .collect();
        notes.sort();
        assert_eq!(notes, ["from A", "from B"]);
        assert_eq!(
            crate::read_settings(&db).unwrap().webdav_status,
            Some(Status::Synced)
        );
        dav.run(&db, Mode::Automatic, |_, _| {}).await.unwrap();
        assert_eq!(dav.requests, [Get(Some("\"v3\"".into()))]);
    }
    assert_eq!(dav.version, 3);
    sandbox.close().unwrap();
}

#[tokio::test]
async fn jianguoyun_matches_the_bare_version_and_remerges_after_a_race() {
    let mut dav = Dav::new().await;
    dav.jianguoyun = true;
    let a = Db::open_in_memory().unwrap();
    let b = Db::open_in_memory().unwrap();
    add(&a, "local", None);
    add(&b, "peer", None);
    dav.replace_from(&b);
    let initial = dav.tag();
    let mut newer = String::new();
    dav.interleave(&a, |srv, req| {
        if matches!(req, Replace(_)) && srv.version == 1 {
            add(&b, "concurrent", None);
            srv.replace_from(&b);
            newer = srv.tag();
        }
    })
    .await
    .unwrap();
    assert_eq!(
        dav.requests,
        [Get(None), Replace(initial), Get(None), Replace(newer)]
    );
    assert_eq!(dav.titles(), ["concurrent", "local", "peer"]);
    assert!(a.get_setting(CURSOR).unwrap().is_none());

    add(&a, "automatic", None);
    let current = dav.tag();
    dav.run(&a, Mode::Automatic, |_, _| {}).await.unwrap();
    assert_eq!(dav.requests, [Get(None), Replace(current)]);
    assert_eq!(dav.titles(), ["automatic", "concurrent", "local", "peer"]);
    dav.round(&a).await;
    assert_eq!(dav.requests, [Get(None)]);
}

#[tokio::test]
async fn automatic_sync_never_replaces_an_unversioned_file() {
    let mut dav = Dav::new().await;
    let a = Db::open_in_memory().unwrap();
    let b = Db::open_in_memory().unwrap();
    save_target(&a, &dav.url(), "").unwrap();
    dav.tags = false;
    add(&b, "peer", None);
    dav.run(&b, Mode::Automatic, |_, _| {}).await.unwrap();
    assert_eq!(dav.requests, [Get(None), Create]);
    dav.run(&a, Mode::Automatic, |_, _| {}).await.unwrap();
    assert_eq!(dav.requests, [Get(None)]);
    add(&a, "local", None);
    let err = dav.run(&a, Mode::Automatic, |_, _| {}).await.unwrap_err();
    assert!(err.contains("ETag"));
    assert_eq!(dav.requests, [Get(None)]);
    assert_eq!(dav.titles(), ["peer"]);
    assert_eq!(a.get_tasks().unwrap().len(), 2);
    assert_eq!(
        crate::read_settings(&a).unwrap().webdav_status,
        Some(Status::Conflict)
    );

    dav.tags = true;
    dav.run(&a, Mode::Automatic, |_, _| {}).await.unwrap();
    assert_eq!(dav.requests, [Get(None), Replace("\"v1\"".into())]);
    assert_eq!(dav.titles(), ["local", "peer"]);
}

#[tokio::test]
async fn missing_tags_never_reuse_an_old_validator_and_target_changes_reset_it() {
    let mut dav = Dav::new().await;
    let db = Db::open_in_memory().unwrap();
    add(&db, "A", None);
    dav.round(&db).await;
    assert!(db.get_setting(CURSOR).unwrap().is_some());
    dav.omit_put_tag = true;
    add(&db, "B", None);
    dav.round(&db).await;
    assert!(db.get_setting(CURSOR).unwrap().is_none());
    dav.round(&db).await;
    assert_eq!(dav.requests, [Get(None)]);

    dav.tags = false;
    dav.version += 1;
    dav.round(&db).await;
    assert!(db.get_setting(CURSOR).unwrap().is_none());
    add(&db, "C", None);
    let result = dav.round(&db).await;
    assert!(result.message.contains("未提供版本号"));
    assert_eq!(dav.requests, [Get(None), Replace("*".into())]);
    assert_eq!(dav.titles(), ["A", "B", "C"]);

    dav.tags = true;
    dav.round(&db).await;
    assert!(db.get_setting(CURSOR).unwrap().is_some());
    save_target(&db, &dav.url(), "another-user").unwrap();
    dav.round(&db).await;
    assert_eq!(dav.requests, [Get(None)]);
}

#[tokio::test]
async fn successful_retry_reports_both_merges_and_keeps_all_three_edits() {
    let mut dav = Dav::new().await;
    let a = Db::open_in_memory().unwrap();
    let b = Db::open_in_memory().unwrap();
    add(&a, "local", None);
    add(&b, "before", None);
    dav.replace_from(&b);
    let result = dav
        .interleave(&a, |srv, req| {
            if matches!(req, Replace(_)) && srv.version == 1 {
                add(&b, "during", None);
                srv.replace_from(&b);
            }
        })
        .await
        .unwrap();
    assert_eq!(result.task_count, 2);
    assert_eq!(
        dav.requests,
        [
            Get(None),
            Replace("\"v1\"".into()),
            Get(None),
            Replace("\"v2\"".into())
        ]
    );
    assert_eq!(dav.titles(), ["before", "during", "local"]);
    dav.round(&a).await;
    assert_eq!(dav.requests, [Get(Some("\"v3\"".into()))]);
}

#[tokio::test]
async fn upgrade_rechecks_a_falsely_clean_legacy_cursor_and_recovers_after_503() {
    let mut dav = Dav::new().await;
    let db = Db::open_in_memory().unwrap();
    add(&db, "already uploaded", None);
    dav.replace_from(&db);
    let pending = add(&db, "previously missed", None);
    // The previous implementation could save the live watermark next to an
    // ETag for a file that did not contain the local edit.
    db.set_settings_batch(&[
        ("webdav_last_etag", "\"v1\""),
        ("webdav_last_watermark", &pending.updated_at.to_string()),
        ("webdav_last_ai_saved_at", "0"),
    ])
    .unwrap();
    dav.reject_upload = true;
    let err = dav.interleave(&db, |_, _| {}).await.unwrap_err();
    assert!(err.contains("503"));
    assert_eq!(dav.requests, [Get(None), Replace("\"v1\"".into())]);
    assert!(db.get_setting(CURSOR).unwrap().is_none());
    assert_eq!(
        crate::read_settings(&db).unwrap().webdav_last_success_at,
        None
    );
    assert_eq!(dav.titles(), ["already uploaded"]);
    dav.reject_upload = false;
    dav.round(&db).await;
    assert_eq!(dav.titles(), ["already uploaded", "previously missed"]);
    dav.round(&db).await;
    assert_eq!(dav.requests, [Get(Some("\"v2\"".into()))]);
}

#[tokio::test]
async fn group_archive_and_restore_sync_even_when_no_task_version_changes() {
    let mut dav = Dav::new().await;
    let a = Db::open_in_memory().unwrap();
    let b = Db::open_in_memory().unwrap();
    batch(&a, json!([{"action":"create_group","title":"跨端归档"}]));
    let group = a.groups().unwrap().remove(0).uid;
    dav.round(&a).await;
    dav.round(&b).await;
    batch(&a, json!([{"action":"archive_group","group_id":group}]));
    dav.round(&a).await;
    assert_eq!(dav.round(&b).await.task_count, 1);
    assert!(b.groups().unwrap()[0].archived_at.is_some());
    batch(
        &b,
        json!([{"action":"archive_group","group_id":group,"archived":false}]),
    );
    dav.round(&b).await;
    assert_eq!(dav.round(&a).await.task_count, 1);
    assert!(a.groups().unwrap()[0].archived_at.is_none());
    assert_eq!(dav.version, 3);
}

#[tokio::test]
async fn settings_only_edits_during_put_do_not_advance_the_uploaded_version() {
    let mut dav = Dav::new().await;
    let db = Db::open_in_memory().unwrap();
    db.set_settings_batch(&[("ai_saved_at", "1"), ("ai_model", "first")])
        .unwrap();
    let result = dav
        .interleave(&db, |_, req| {
            if *req == Create {
                db.set_settings_batch(&[("ai_saved_at", "2"), ("ai_model", "second")])
                    .unwrap();
            }
        })
        .await
        .unwrap();
    assert!(result.message.contains("请再次同步"));
    assert_eq!(dav.file().ai.unwrap().model, "first");
    dav.round(&db).await;
    assert_eq!(dav.requests, [Get(None), Replace("\"v1\"".into())]);
    assert_eq!(dav.file().ai.unwrap().model, "second");
}

#[test]
fn only_single_quoted_validators_are_strong() {
    assert!(strong_etag("\"version,1\""));
    assert!(strong_etag("\"\""));
    for tag in ["*", "W/\"v1\"", "v1", "\"v1\", \"v2\"", "\"a b\""] {
        assert!(!strong_etag(tag));
    }
}

#[test]
fn bare_etags_are_specific_to_the_jianguoyun_dav_endpoint() {
    use reqwest::header::{HeaderMap, ETAG};
    let mut headers = HeaderMap::new();
    let bare = "abcD_eFghi-jKlmN00001Q";
    headers.insert(ETAG, bare.parse().unwrap());
    for url in [
        JIANGUOYUN_URL,
        "https://DAV.JIANGUOYUN.COM:443/dav/a/b.json",
    ] {
        assert!(matches!(
            parse_endpoint(url).unwrap().etag(&headers),
            Etag::Jianguoyun(tag) if tag == bare
        ));
    }
    for url in [
        "https://example.org/dav/tasks.json",
        "https://dav.jianguoyun.com.example.org/dav/tasks.json",
        "https://example.org/dav.jianguoyun.com/dav/tasks.json",
        "http://dav.jianguoyun.com/dav/tasks.json",
        "https://dav.jianguoyun.com:8443/dav/tasks.json",
        "https://dav.jianguoyun.com/other/tasks.json",
    ] {
        assert!(
            matches!(parse_endpoint(url).unwrap().etag(&headers), Etag::Invalid),
            "{url}"
        );
    }
}

#[test]
fn jianguoyun_still_rejects_weak_and_ambiguous_versions() {
    use reqwest::header::{HeaderMap, HeaderValue, ETAG};
    let endpoint = parse_endpoint(JIANGUOYUN_URL).unwrap();
    let mut headers = HeaderMap::new();
    assert!(matches!(endpoint.etag(&headers), Etag::Missing));
    for tag in [
        "",
        "*",
        "W/\"v1\"",
        "\"v1\", \"v2\"",
        "abcD_eFghi,jKlmN00001Q",
        "abcD_eFghi jKlmN00001Q",
    ] {
        headers.insert(ETAG, tag.parse().unwrap());
        assert!(matches!(endpoint.etag(&headers), Etag::Invalid), "{tag:?}");
    }
    headers.insert(ETAG, HeaderValue::from_bytes(b"\xff").unwrap());
    assert!(matches!(endpoint.etag(&headers), Etag::Invalid));
    headers.insert(ETAG, "\"v1\"".parse().unwrap());
    assert!(matches!(endpoint.etag(&headers), Etag::Strong(_)));
    headers.append(ETAG, "abcD_eFghi-jKlmN00001Q".parse().unwrap());
    assert!(matches!(endpoint.etag(&headers), Etag::Invalid));
}

#[test]
fn restore_rejects_concurrent_writes_and_allows_fresh_confirmation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    let local = Db::open(path.clone()).unwrap();
    let agent = Db::open(path).unwrap();
    let remote = Db::open_in_memory().unwrap();
    add(&remote, "remote", None);
    let backup = remote.export_all().unwrap();
    let id = add(&local, "original", None).id;

    for change in ["add", "edit", "note", "group", "delete"] {
        let version = local.webdav_restore_version().unwrap();
        match change {
            "add" => { add(&agent, "added", None); }
            "edit" => {
                agent.conn.lock().unwrap().execute(
                    "UPDATE tasks SET title = 'edited' WHERE id = ?1", [id],
                ).unwrap();
            }
            "note" => note(&agent, id, "during download"),
            "group" => batch(&agent, json!([{"action":"create_group","title":"new group"}])),
            "delete" => agent.delete_task(id).unwrap(),
            _ => unreachable!(),
        }
        let latest = local.webdav_restore_version().unwrap();
        let err = restore(&local, &backup, &version).err().expect("stale restore");
        assert!(err.contains("本机数据已变化"), "{change}: {err}");
        assert_eq!(local.webdav_restore_version().unwrap(), latest);
        assert_eq!(task(&local, "added").title, "added");
    }

    let fresh = local.webdav_restore_version().unwrap();
    let result = restore(&local, &backup, &fresh).unwrap();
    assert_eq!(result.task_count, 1);
    assert_eq!(local.get_tasks().unwrap()[0].title, "remote");
    assert!(restore(&local, &backup, &fresh).is_err());
}

#[test]
fn rejected_restore_does_not_adopt_remote_ai() {
    let local = Db::open_in_memory().unwrap();
    let before = local.webdav_restore_version().unwrap();
    add(&local, "keep me", None);
    let backup = json!({
        "schema": 4, "device_id": "remote", "tasks": [],
        "ai": {"provider":"openai", "model":"remote-model", "base_url":"https://example.org",
               "capabilities":"", "saved_at":123456}
    });
    let err = restore(&local, &backup.to_string(), &before).err().expect("stale restore");
    assert!(err.contains("本机数据已变化"), "{err}");
    assert_eq!(local.get_setting("ai_saved_at").unwrap(), None);
    assert_eq!(task(&local, "keep me").title, "keep me");
}
