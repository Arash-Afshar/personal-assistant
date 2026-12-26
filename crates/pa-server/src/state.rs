use crate::config::Config;
use crate::store::Store;
use pa_agent_client::Sidecar;
use pa_plugin_api::{discover_plugins, DiscoveredPlugin};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex, RwLock};

pub const EVENT_BUFFER: usize = 512;

#[derive(Clone, Debug)]
pub struct SequencedEvent {
    pub seq: u64,
    pub payload: Value,
}

struct SessionBus {
    tx: broadcast::Sender<SequencedEvent>,
    buffer: VecDeque<SequencedEvent>,
    next_seq: u64,
}

impl SessionBus {
    fn new() -> Self {
        let (tx, _) = broadcast::channel(256);
        Self {
            tx,
            buffer: VecDeque::with_capacity(EVENT_BUFFER),
            next_seq: 1,
        }
    }

    fn publish(&mut self, mut payload: Value) -> SequencedEvent {
        let seq = self.next_seq;
        self.next_seq += 1;
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("seq".into(), json!(seq));
        }
        let event = SequencedEvent { seq, payload };
        if self.buffer.len() >= EVENT_BUFFER {
            self.buffer.pop_front();
        }
        self.buffer.push_back(event.clone());
        let _ = self.tx.send(event.clone());
        event
    }

    fn last_seq(&self) -> u64 {
        self.next_seq.saturating_sub(1)
    }

    fn replay_after(&self, after: u64) -> Result<Vec<SequencedEvent>, ReplayGap> {
        if after == 0 {
            return Ok(Vec::new());
        }
        if let Some(front) = self.buffer.front() {
            if front.seq > after + 1 {
                return Err(ReplayGap {
                    oldest: front.seq,
                    last: self.last_seq(),
                });
            }
        } else if after < self.last_seq() {
            return Err(ReplayGap {
                oldest: self.next_seq,
                last: self.last_seq(),
            });
        }
        Ok(self
            .buffer
            .iter()
            .filter(|e| e.seq > after)
            .cloned()
            .collect())
    }
}

#[derive(Debug, Clone)]
pub struct ReplayGap {
    pub oldest: u64,
    pub last: u64,
}

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub store: Arc<Store>,
    pub sidecar: Sidecar,
    pub plugins: Arc<RwLock<Vec<DiscoveredPlugin>>>,
    /// Primary token shown on /pair
    pub device_token: Arc<String>,
    /// Accepted bearer tokens (`device.token` only; legacy `ios.token` is retired).
    pub accepted_tokens: Arc<HashSet<String>>,
    buses: Arc<RwLock<HashMap<String, Arc<Mutex<SessionBus>>>>>,
}

impl AppState {
    pub fn new(
        config: Config,
        store: Store,
        sidecar: Sidecar,
        device_token: String,
        accepted_tokens: HashSet<String>,
    ) -> Self {
        Self {
            config: Arc::new(config),
            store: Arc::new(store),
            sidecar,
            plugins: Arc::new(RwLock::new(Vec::new())),
            device_token: Arc::new(device_token),
            accepted_tokens: Arc::new(accepted_tokens),
            buses: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub async fn reload_plugins(&self) -> anyhow::Result<()> {
        let found = discover_plugins(&self.config.plugins_dirs)?;
        *self.plugins.write().await = found;
        Ok(())
    }

    async fn bus(&self, session_id: &str) -> Arc<Mutex<SessionBus>> {
        let mut map = self.buses.write().await;
        map.entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(SessionBus::new())))
            .clone()
    }

    pub async fn event_seq(&self, session_id: &str) -> u64 {
        let bus = self.bus(session_id).await;
        let seq = bus.lock().await.last_seq();
        seq
    }

    pub async fn subscribe(
        &self,
        session_id: &str,
    ) -> broadcast::Receiver<SequencedEvent> {
        let bus = self.bus(session_id).await;
        let rx = bus.lock().await.tx.subscribe();
        rx
    }

    pub async fn replay_after(
        &self,
        session_id: &str,
        after: u64,
    ) -> Result<Vec<SequencedEvent>, ReplayGap> {
        let bus = self.bus(session_id).await;
        let replay = bus.lock().await.replay_after(after);
        replay
    }

    pub async fn publish(&self, session_id: &str, event: Value) {
        let bus = self.bus(session_id).await;
        bus.lock().await.publish(event);
    }
}

pub fn ensure_device_token(path: &Path) -> anyhow::Result<String> {
    if path.is_file() {
        let t = std::fs::read_to_string(path)?.trim().to_string();
        if !t.is_empty() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::metadata(path) {
                    let mode = meta.permissions().mode();
                    if mode & 0o077 != 0 {
                        let mut perms = meta.permissions();
                        perms.set_mode(0o600);
                        if let Err(err) = std::fs::set_permissions(path, perms) {
                            tracing::warn!(
                                "could not chmod {} to 0600: {err}",
                                path.display()
                            );
                        }
                    }
                }
            }
            return Ok(t);
        }
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes: [u8; 32] = rand::random();
    let token = hex::encode(bytes);
    std::fs::write(path, &token)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(path)?.permissions();
        perms.set_mode(0o600);
        std::fs::set_permissions(path, perms)?;
    }
    Ok(token)
}

/// Load accepted API tokens. Only `device.token` (and `primary`) count —
/// leftover `ios.token` is deleted.
pub fn load_accepted_tokens(state_dir: &Path, primary: &str) -> HashSet<String> {
    remove_legacy_ios_token(state_dir);

    let mut set = HashSet::new();
    if !primary.is_empty() {
        set.insert(primary.to_string());
    }
    let path = state_dir.join("device.token");
    if let Ok(t) = std::fs::read_to_string(path) {
        let t = t.trim().to_string();
        if !t.is_empty() {
            set.insert(t);
        }
    }
    set
}

fn remove_legacy_ios_token(state_dir: &Path) {
    for name in ["ios.token", "ios.token.revoked"] {
        let path = state_dir.join(name);
        if path.is_file() {
            match std::fs::remove_file(&path) {
                Ok(()) => tracing::info!("removed legacy {name}"),
                Err(err) => tracing::warn!("could not remove {name}: {err}"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{load_accepted_tokens, SessionBus, EVENT_BUFFER};
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;

    fn tmp_state(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pa-token-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn session_bus_seq_is_monotonic_and_stamps_payload() {
        let mut bus = SessionBus::new();
        assert_eq!(bus.last_seq(), 0);
        let e1 = bus.publish(json!({ "type": "a" }));
        let e2 = bus.publish(json!({ "type": "b" }));
        assert_eq!((e1.seq, e2.seq), (1, 2));
        assert_eq!(e1.payload.get("seq"), Some(&json!(1)));
        assert_eq!(e2.payload.get("type"), Some(&json!("b")));
        assert_eq!(bus.last_seq(), 2);
    }

    #[test]
    fn session_bus_replay_after_zero_is_noop_and_after_last_is_empty() {
        let mut bus = SessionBus::new();
        bus.publish(json!({ "type": "a" }));
        bus.publish(json!({ "type": "b" }));
        // `after == 0` means "no cursor" — callers fall back to a snapshot.
        assert!(bus.replay_after(0).unwrap().is_empty());
        assert!(bus.replay_after(2).unwrap().is_empty());
        assert_eq!(bus.replay_after(1).unwrap().len(), 1);
    }

    #[test]
    fn session_bus_replay_after_gap_reports_oldest_and_last() {
        let mut bus = SessionBus::new();
        for i in 0..EVENT_BUFFER + 3 {
            bus.publish(json!({ "type": "tick", "i": i }));
        }
        // Buffer keeps only the last EVENT_BUFFER events; seq 1..=3 evicted.
        let err = bus.replay_after(1).unwrap_err();
        assert_eq!(err.oldest, 4);
        assert_eq!(err.last, (EVENT_BUFFER + 3) as u64);
        // A cursor inside the retained window replays exactly the tail.
        let tail = bus.replay_after(EVENT_BUFFER as u64).unwrap();
        assert_eq!(tail.len(), 3);
        assert_eq!(tail.first().unwrap().seq, EVENT_BUFFER as u64 + 1);
    }

    #[test]
    fn accepts_device_token_only_and_deletes_ios() {
        let dir = tmp_state("delete-ios");
        fs::write(dir.join("device.token"), "device-secret").unwrap();
        fs::write(dir.join("ios.token"), "legacy-secret").unwrap();
        fs::write(dir.join("ios.token.revoked"), "old-revoked").unwrap();

        let accepted = load_accepted_tokens(&dir, "device-secret");
        assert!(accepted.contains("device-secret"));
        assert!(!accepted.contains("legacy-secret"));
        assert!(!accepted.contains("old-revoked"));
        assert!(!dir.join("ios.token").exists());
        assert!(!dir.join("ios.token.revoked").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
