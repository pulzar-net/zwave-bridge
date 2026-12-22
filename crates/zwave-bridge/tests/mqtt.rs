//! End to end: the bridge on the controller simulator and a real Mosquitto
//! broker. An S2 node is included over MQTT (keys granted and PIN typed
//! through request topics), interviewed, and its sensor report arrives on
//! its value topic with a Home Assistant discovery config.
//!
//! A battery deadbolt is included with S2 Access Control and then locked,
//! unlocked and given user codes through the lock requests; what the lock
//! does on its own (keypad, jam, battery) arrives on its value topics, and
//! no code appears on any topic the bridge publishes.
//!
//! Needs `mosquitto` on PATH (or `MOSQUITTO=/path/to/mosquitto`). Without it
//! the test is skipped, unless `ZWAVE_BRIDGE_REQUIRE_MQTT=1` (CI sets it).

use rumqttc::{AsyncClient, Event as MqttEvent, MqttOptions, Packet, QoS};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::mpsc;
use zwave_bridge::config::Config;
use zwave_security::SecurityClass;
use zwave_sim::node::NodeSpec;
use zwave_sim::{SimConfig, Simulator};

fn mosquitto() -> Option<std::path::PathBuf> {
    if let Ok(p) = std::env::var("MOSQUITTO") {
        return Some(p.into());
    }
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .chain(
            ["/usr/sbin", "/opt/homebrew/sbin", "/usr/local/sbin"]
                .iter()
                .map(Into::into),
        )
        .map(|d| d.join("mosquitto"))
        .find(|p| p.is_file())
}

struct Broker {
    child: tokio::process::Child,
    port: u16,
}

impl Drop for Broker {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

/// Starts mosquitto on a free port. `Err` carries why it did not come up.
async fn broker() -> Option<Result<Broker, String>> {
    let bin = mosquitto()?;
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    // No config file: distribution packages confine mosquitto (AppArmor) to
    // reading its config from /etc, and `-p` alone allows anonymous clients.
    let mut child = match tokio::process::Command::new(&bin)
        .arg("-p")
        .arg(port.to_string())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => return Some(Err(format!("{}: {e}", bin.display()))),
    };
    for _ in 0..200 {
        if tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
        {
            return Some(Ok(Broker { child, port }));
        }
        if let Ok(Some(status)) = child.try_wait() {
            let mut err = String::new();
            if let Some(mut e) = child.stderr.take() {
                use tokio::io::AsyncReadExt;
                let _ = e.read_to_string(&mut err).await;
            }
            return Some(Err(format!(
                "{} exited with {status}: {err}",
                bin.display()
            )));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let _ = child.start_kill();
    let mut err = String::new();
    if let Some(mut e) = child.stderr.take() {
        use tokio::io::AsyncReadExt;
        let _ = tokio::time::timeout(Duration::from_secs(1), e.read_to_string(&mut err)).await;
    }
    Some(Err(format!(
        "{} did not listen on {port} within 10 s: {err}",
        bin.display()
    )))
}

async fn next(
    rx: &mut mpsc::Receiver<(String, Vec<u8>)>,
    what: &str,
    mut f: impl FnMut(&str, &[u8]) -> bool,
) -> (String, Vec<u8>) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        match tokio::time::timeout_at(deadline, rx.recv()).await {
            Ok(Some((t, p))) => {
                if f(&t, &p) {
                    return (t, p);
                }
            }
            _ => panic!("timed out waiting for {what}"),
        }
    }
}

fn js(p: &[u8]) -> Value {
    serde_json::from_slice(p).unwrap_or(Value::Null)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn include_s2_node_over_mqtt_and_get_a_sensor_report() {
    let dir = tempfile::tempdir().unwrap();
    let b = match broker().await {
        Some(Ok(b)) => b,
        Some(Err(e)) => panic!("mosquitto: {e}"),
        None => {
            if std::env::var("ZWAVE_BRIDGE_REQUIRE_MQTT").as_deref() == Ok("1") {
                panic!("mosquitto is required but was not found");
            }
            eprintln!("skipped: no mosquitto");
            return;
        }
    };

    // The test's own MQTT client.
    let mut opts = MqttOptions::new("test", "127.0.0.1", b.port);
    opts.set_keep_alive(Duration::from_secs(10));
    opts.set_max_packet_size(256 * 1024, 256 * 1024);
    let (client, mut el) = AsyncClient::new(opts, 64);
    let (tx, mut rx) = mpsc::channel(1024);
    tokio::spawn(async move {
        loop {
            match el.poll().await {
                Ok(MqttEvent::Incoming(Packet::Publish(p))) => {
                    let _ = tx.send((p.topic, p.payload.to_vec())).await;
                }
                Ok(_) => {}
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    });
    client.subscribe("zwave/#", QoS::AtLeastOnce).await.unwrap();
    client
        .subscribe("homeassistant/#", QoS::AtLeastOnce)
        .await
        .unwrap();

    // The simulator and the bridge.
    let spec = NodeSpec::s2_sensor(
        "s2",
        vec![
            SecurityClass::S2Authenticated,
            SecurityClass::S2Unauthenticated,
        ],
    );
    let pin = spec.dsk().pin();
    let (host, dev) = tokio::io::duplex(16 * 1024);
    let sim = Simulator::new(SimConfig::default())
        .with_node(spec)
        .spawn(dev);
    let cfg = Config::parse(&format!(
        "[serial]\nport = \"sim\"\n[store]\ndir = {:?}\n[mqtt]\nport = {}\nclient_id = \"bridge\"\n",
        dir.path().join("state"),
        b.port
    ))
    .unwrap();
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let bridge = tokio::spawn(zwave_bridge::run(cfg, host, async {
        let _ = stop_rx.await;
    }));

    next(&mut rx, "online", |t, p| {
        t == "zwave/bridge/state" && p == b"online"
    })
    .await;
    let (_, info) = next(&mut rx, "info", |t, _| t == "zwave/bridge/info").await;
    assert_eq!(js(&info)["home_id"], "c0ffee01");

    let publish = |topic: &str, body: Value| {
        let c = client.clone();
        let topic = topic.to_string();
        async move {
            c.publish(topic, QoS::AtLeastOnce, false, body.to_string())
                .await
                .unwrap()
        }
    };
    publish(
        "zwave/bridge/request/include",
        json!({ "transaction": "t-1" }),
    )
    .await;
    next(&mut rx, "inclusion started", |t, p| {
        t == "zwave/bridge/event" && js(p)["event"] == "inclusion_started"
    })
    .await;
    let node = sim.press("s2").await.expect("joined");
    let (_, grant) = next(&mut rx, "grant prompt", |t, p| {
        t == "zwave/bridge/event" && js(p)["event"] == "grant_security_classes"
    })
    .await;
    let requested = js(&grant)["requested"].clone();
    assert_eq!(requested, json!(["s2_authenticated", "s2_unauthenticated"]));
    publish(
        "zwave/bridge/request/grant",
        json!({ "classes": requested }),
    )
    .await;
    let (_, dsk) = next(&mut rx, "DSK prompt", |t, p| {
        t == "zwave/bridge/event" && js(p)["event"] == "validate_dsk"
    })
    .await;
    assert!(js(&dsk)["dsk"].as_str().unwrap().starts_with("xxxxx-"));
    publish(
        "zwave/bridge/request/validate_dsk",
        json!({ "pin": format!("{pin:05}") }),
    )
    .await;
    let (_, res) = next(&mut rx, "include response", |t, _| {
        t == "zwave/bridge/response/include"
    })
    .await;
    let res = js(&res);
    assert_eq!(res["ok"], true, "{res}");
    assert_eq!(res["transaction"], "t-1", "echoed");
    assert_eq!(res["node"], node);
    assert_eq!(
        res["security"],
        json!(["s2_authenticated", "s2_unauthenticated"])
    );
    next(&mut rx, "interview", |t, p| {
        t == "zwave/bridge/event"
            && js(p)["event"] == "interview_completed"
            && js(p)["node"] == node
    })
    .await;
    let (_, rec) = next(&mut rx, "node record", |t, p| {
        t == format!("zwave/nodes/{node}") && js(p)["stage"] == "complete"
    })
    .await;
    assert_eq!(
        js(&rec)["security"],
        json!(["s2_authenticated", "s2_unauthenticated"])
    );

    // The node reports a new temperature, S2-encrypted, to its lifeline.
    assert!(sim.set_sensor("s2", 1, 24.6).await);
    let topic = format!("zwave/nodes/{node}/multilevel_sensor/air_temperature");
    let (_, v) = next(&mut rx, "temperature value", |t, p| {
        t == topic && js(p)["value"] == json!(24.6)
    })
    .await;
    assert_eq!(js(&v)["unit"], "°C");
    let disc = format!(
        "homeassistant/sensor/zwave_c0ffee01_{node}/multilevel_sensor_air_temperature/config"
    );
    // Discovery is published before the first value, so it is already in the stream or retained.
    client
        .subscribe(disc.clone(), QoS::AtLeastOnce)
        .await
        .unwrap();
    let (_, d) = next(&mut rx, "discovery config", |t, _| t == disc).await;
    let d = js(&d);
    assert_eq!(d["device_class"], "temperature");
    assert_eq!(d["state_topic"], topic);
    assert_eq!(d["availability_topic"], "zwave/bridge/state");

    let _ = stop_tx.send(());
    bridge.await.unwrap().unwrap();
    assert!(dir.path().join("state/keys.json").is_file());
    assert!(dir.path().join("state/nodes.json").is_file());
}

/// What the bridge published: topic and payload.
type Seen = std::sync::Arc<std::sync::Mutex<Vec<(String, Vec<u8>)>>>;

/// A test client, the simulator with one lock and the bridge on a broker.
struct Rig {
    client: AsyncClient,
    rx: mpsc::Receiver<(String, Vec<u8>)>,
    sim: zwave_sim::SimHandle,
    stop: tokio::sync::oneshot::Sender<()>,
    bridge: tokio::task::JoinHandle<anyhow::Result<()>>,
    /// Every payload the bridge published (requests, which the test wrote, left out).
    seen: Seen,
    mark: usize,
    _broker: Broker,
    _dir: tempfile::TempDir,
}

impl Rig {
    async fn start(spec: NodeSpec) -> Option<Rig> {
        let dir = tempfile::tempdir().unwrap();
        let b = match broker().await {
            Some(Ok(b)) => b,
            Some(Err(e)) => panic!("mosquitto: {e}"),
            None => {
                if std::env::var("ZWAVE_BRIDGE_REQUIRE_MQTT").as_deref() == Ok("1") {
                    panic!("mosquitto is required but was not found");
                }
                eprintln!("skipped: no mosquitto");
                return None;
            }
        };
        let mut opts = MqttOptions::new("test", "127.0.0.1", b.port);
        opts.set_keep_alive(Duration::from_secs(10));
        opts.set_max_packet_size(256 * 1024, 256 * 1024);
        let (client, mut el) = AsyncClient::new(opts, 64);
        let (tx, rx) = mpsc::channel(4096);
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        tokio::spawn(async move {
            loop {
                match el.poll().await {
                    Ok(MqttEvent::Incoming(Packet::Publish(p))) => {
                        if !p.topic.contains("/bridge/request/") {
                            seen2
                                .lock()
                                .unwrap()
                                .push((p.topic.clone(), p.payload.to_vec()));
                        }
                        let _ = tx.send((p.topic, p.payload.to_vec())).await;
                    }
                    Ok(_) => {}
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                }
            }
        });
        client.subscribe("zwave/#", QoS::AtLeastOnce).await.unwrap();
        client
            .subscribe("homeassistant/#", QoS::AtLeastOnce)
            .await
            .unwrap();
        let (host, dev) = tokio::io::duplex(16 * 1024);
        let sim = Simulator::new(SimConfig::default())
            .with_node(spec)
            .spawn(dev);
        let cfg = Config::parse(&format!(
            "[serial]\nport = \"sim\"\n[store]\ndir = {:?}\n[mqtt]\nport = {}\nclient_id = \"bridge\"\n",
            dir.path().join("state"),
            b.port
        ))
        .unwrap();
        let (stop, stop_rx) = tokio::sync::oneshot::channel::<()>();
        let bridge = tokio::spawn(zwave_bridge::run(cfg, host, async {
            let _ = stop_rx.await;
        }));
        let mut rig = Rig {
            client,
            rx,
            sim,
            stop,
            bridge,
            seen,
            mark: 0,
            _broker: b,
            _dir: dir,
        };
        rig.next("online", |t, p| t == "zwave/bridge/state" && p == b"online")
            .await;
        Some(rig)
    }

    async fn next(&mut self, what: &str, f: impl FnMut(&str, &[u8]) -> bool) -> Value {
        js(&next(&mut self.rx, what, f).await.1)
    }

    async fn publish(&self, topic: &str, body: impl Into<Vec<u8>>) {
        self.client
            .publish(topic, QoS::AtLeastOnce, false, body)
            .await
            .unwrap()
    }

    /// Sends a request and returns its response, matched by transaction.
    async fn request(&mut self, name: &str, mut body: Value) -> Value {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let id = format!(
            "{name}-{}",
            N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        body["transaction"] = json!(id);
        self.mark();
        self.publish(&format!("zwave/bridge/request/{name}"), body.to_string())
            .await;
        let topic = format!("zwave/bridge/response/{name}");
        js(&self
            .since(name, |t, p| t == topic && js(p)["transaction"] == json!(id))
            .await)
    }

    /// Remembers where the bridge's output stands: `value` and `since` look
    /// only at what is published after this. `request` does it itself.
    fn mark(&mut self) {
        self.mark = self.seen.lock().unwrap().len();
    }

    /// A message published since the mark that `f` accepts. What a lock
    /// reports can come before or after the response to the request that
    /// caused it, so these are looked up, not read in order.
    async fn since(&mut self, what: &str, mut f: impl FnMut(&str, &[u8]) -> bool) -> Vec<u8> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            while self.rx.try_recv().is_ok() {}
            {
                let seen = self.seen.lock().unwrap();
                if let Some((_, p)) = seen[self.mark..].iter().find(|(t, p)| f(t, p)) {
                    return p.clone();
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for {what}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// A value on a node's value topic, published since the mark, that `f` accepts.
    async fn value(&mut self, node: u16, key: &str, mut f: impl FnMut(&Value) -> bool) -> Value {
        let topic = format!("zwave/nodes/{node}/{key}");
        js(&self.since(key, |t, p| t == topic && f(&js(p))).await)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lock_over_mqtt() {
    let spec = NodeSpec::lock("lock");
    let pin = spec.dsk().pin();
    let Some(mut rig) = Rig::start(spec).await else {
        return;
    };

    // S2 Access Control inclusion: the key is granted and the PIN typed over MQTT.
    rig.publish("zwave/bridge/request/include", "{}").await;
    rig.next("inclusion started", |t, p| {
        t == "zwave/bridge/event" && js(p)["event"] == "inclusion_started"
    })
    .await;
    let node = rig.sim.press("lock").await.expect("joined");
    let grant = rig
        .next("grant prompt", |t, p| {
            t == "zwave/bridge/event" && js(p)["event"] == "grant_security_classes"
        })
        .await;
    assert_eq!(grant["requested"], json!(["s2_access_control"]));
    rig.publish(
        "zwave/bridge/request/grant",
        json!({ "classes": ["s2_access_control"] }).to_string(),
    )
    .await;
    rig.next("DSK prompt", |t, p| {
        t == "zwave/bridge/event" && js(p)["event"] == "validate_dsk"
    })
    .await;
    rig.publish(
        "zwave/bridge/request/validate_dsk",
        json!({ "pin": format!("{pin:05}") }).to_string(),
    )
    .await;
    let res = rig
        .next("include response", |t, _| {
            t == "zwave/bridge/response/include"
        })
        .await;
    assert_eq!(res["ok"], true, "{res}");
    assert_eq!(res["security"], json!(["s2_access_control"]));
    rig.next("interview", |t, p| {
        t == "zwave/bridge/event" && js(p)["event"] == "interview_completed"
    })
    .await;
    let rec = rig
        .next("node record", |t, p| {
            t == format!("zwave/nodes/{node}") && js(p)["stage"] == "complete"
        })
        .await;
    assert_eq!(rec["protocol"]["flirs"], true);
    assert_eq!(rec["endpoints"]["0"]["caps"]["user_codes"], 30);
    assert_eq!(rec["endpoints"]["0"]["ccs"]["98"]["secure"], true);

    // Unlock, then lock: the response comes when the bolt has moved, and the
    // lock's own reports arrive as values.
    let r = rig
        .request("lock", json!({ "node": node, "locked": false }))
        .await;
    assert_eq!(
        (&r["ok"], &r["locked"], &r["mode"]),
        (&json!(true), &json!(false), &json!(0)),
        "{r}"
    );
    let v = rig
        .value(node, "door_lock/locked", |v| v["value"] == false)
        .await;
    assert_eq!(v["label"], "Locked");
    let v = rig
        .value(node, "notification/access_control_event", |v| {
            v["value"] == 4
        })
        .await;
    assert_eq!(v["state"], "RF unlock operation");
    assert!(v.get("user_id").is_none());
    let r = rig
        .request("lock", json!({ "node": node, "locked": true }))
        .await;
    assert_eq!(
        (&r["ok"], &r["locked"], &r["mode"]),
        (&json!(true), &json!(true), &json!(255))
    );
    let v = rig.value(node, "door_lock/bolt", |_| true).await;
    assert_eq!(v["state"], "locked");
    // Home Assistant gets a lock entity.
    let disc = format!("homeassistant/lock/zwave_c0ffee01_{node}/door_lock_locked/config");
    rig.mark = 0;
    let d = js(&rig.since("lock discovery", |t, _| t == disc).await);
    assert_eq!(
        d["command_topic"],
        format!("zwave/nodes/{node}/door_lock/locked/set")
    );

    // User codes. The code is fake and appears nowhere else.
    const CODE: &str = "2468135790";
    let r = rig
        .request(
            "set_user_code",
            json!({ "node": node, "slot": 1, "code": CODE }),
        )
        .await;
    assert_eq!((&r["ok"], &r["slot"]), (&json!(true), &json!(1)), "{r}");
    let r = rig
        .request(
            "set_user_code",
            json!({ "node": node, "slot": 2, "code": CODE }),
        )
        .await;
    assert_eq!(
        (&r["ok"], &r["error_kind"]),
        (&json!(false), &json!("rejected")),
        "a duplicate code: {r}"
    );
    let r = rig
        .request("user_code", json!({ "node": node, "slot": 1 }))
        .await;
    assert_eq!(
        (&r["status"], &r["slots"]),
        (&json!("occupied"), &json!(30))
    );
    let r = rig
        .request("user_code", json!({ "node": node, "slot": 2 }))
        .await;
    assert_eq!(r["status"], "available");
    // Bad arguments: the answer says what kind, and never quotes a code.
    for body in [
        json!({ "node": node, "slot": 3, "code": 135791 }),
        json!({ "node": node, "slot": 3, "code": "13a791" }),
        json!({ "node": node, "slot": 99, "code": "135791" }),
        json!({ "node": node, "code": "135791" }),
    ] {
        let r = rig.request("set_user_code", body).await;
        assert_eq!(
            (&r["ok"], &r["error_kind"]),
            (&json!(false), &json!("invalid")),
            "{r}"
        );
        assert!(!r.to_string().contains("791"), "{r}");
    }

    // The keypad unlocks with the code; the event names the slot.
    rig.mark();
    assert_eq!(rig.sim.keypad("lock", CODE).await, Some(1));
    let v = rig
        .value(node, "notification/access_control_event", |v| {
            v["value"] == 6
        })
        .await;
    assert_eq!(
        (&v["state"], &v["user_id"]),
        (&json!("Keypad unlock operation"), &json!(1))
    );
    rig.value(node, "door_lock/locked", |v| v["value"] == false)
        .await;
    // The thumbturn.
    rig.mark();
    assert!(rig.sim.turn("lock", true).await);
    rig.value(node, "notification/access_control_event", |v| {
        v["value"] == 1
    })
    .await;

    // Clear the slot, then every slot.
    let r = rig
        .request("clear_user_code", json!({ "node": node, "slot": 1 }))
        .await;
    assert_eq!(r["ok"], true, "{r}");
    rig.mark();
    assert_eq!(rig.sim.keypad("lock", CODE).await, None);
    let r = rig
        .request(
            "set_user_code",
            json!({ "node": node, "slot": 4, "code": "4444" }),
        )
        .await;
    assert_eq!(r["ok"], true, "{r}");
    let r = rig
        .request("clear_user_code", json!({ "node": node, "slot": 0 }))
        .await;
    assert_eq!((&r["ok"], &r["slot"]), (&json!(true), &json!(0)), "{r}");
    assert!(rig
        .sim
        .inspect("lock", |n| n.codes.is_empty())
        .await
        .unwrap());

    // A jammed bolt: the request fails as rejected and the jam is a value.
    rig.mark();
    assert!(rig.sim.jam("lock", true).await);
    let r = rig
        .request("lock", json!({ "node": node, "locked": false }))
        .await;
    assert_eq!(
        (&r["ok"], &r["error_kind"]),
        (&json!(false), &json!("rejected")),
        "{r}"
    );
    let v = rig
        .value(node, "notification/access_control_lock_state", |v| {
            v["value"] == 11
        })
        .await;
    assert_eq!(v["state"], "Lock jammed");
    rig.mark();
    assert!(rig.sim.jam("lock", false).await);

    // The value's set topic works too, with Home Assistant's words.
    rig.publish(
        &format!("zwave/nodes/{node}/door_lock/locked/set"),
        "UNLOCK",
    )
    .await;
    rig.value(node, "door_lock/locked", |v| v["value"] == false)
        .await;
    rig.mark();
    rig.publish(&format!("zwave/nodes/{node}/door_lock/locked/set"), "LOCK")
        .await;
    rig.value(node, "door_lock/locked", |v| v["value"] == true)
        .await;

    // The battery: reported by the lock, and read on request.
    rig.mark();
    assert!(rig.sim.set_battery("lock", 15).await);
    let v = rig
        .value(node, "battery/level", |v| v["value"] == 15.0)
        .await;
    assert_eq!(v["unit"], "%");
    let r = rig.request("refresh", json!({ "node": node })).await;
    assert_eq!(
        (&r["ok"], &r["locked"], &r["battery"]),
        (&json!(true), &json!(true), &json!(15)),
        "{r}"
    );

    // Batteries out: unreachable and dead. Back in: alive.
    rig.mark();
    assert!(rig.sim.power_off("lock").await);
    let r = rig
        .request("lock", json!({ "node": node, "locked": false }))
        .await;
    assert_eq!(
        (&r["ok"], &r["error_kind"]),
        (&json!(false), &json!("unreachable")),
        "{r}"
    );
    let status = format!("zwave/nodes/{node}/status");
    rig.since("dead", |t, p| t == status && p == b"dead").await;
    rig.mark();
    assert!(rig.sim.restore_power("lock").await);
    let r = rig
        .request("lock", json!({ "node": node, "locked": false }))
        .await;
    assert_eq!(r["ok"], true, "{r}");
    rig.since("alive", |t, p| t == status && p == b"alive")
        .await;

    // Requests for a node that is no lock, or no node, say so.
    let r = rig
        .request("lock", json!({ "node": 99, "locked": true }))
        .await;
    assert_eq!(r["error_kind"], "unknown_node", "{r}");
    let r = rig.request("lock", json!({ "node": node })).await;
    assert_eq!(r["error_kind"], "invalid", "{r}");

    // The other requests say what kind of failure theirs is too.
    let firmware = rig._dir.path().join("state/firmware");
    std::fs::create_dir_all(&firmware).unwrap();
    std::fs::write(firmware.join("lock.bin"), b"an image").unwrap();
    for (name, body, kind) in [
        ("rename", json!({ "node": 99, "name": "x" }), "unknown_node"),
        ("rename", json!({ "node": "seven" }), "invalid"),
        ("reinterview", json!({}), "invalid"),
        ("remove_failed", json!({}), "invalid"),
        ("provision", json!({}), "invalid"),
        ("unprovision", json!({ "dsk": "1-2-3" }), "invalid"),
        (
            "configure",
            json!({ "node": 99, "settings": { "1": 1 } }),
            "unknown_node",
        ),
        ("restore", json!({ "file": "../nvm.bin" }), "invalid"),
        ("restore", json!({ "file": "missing.bin" }), "failed"),
        (
            "firmware_update",
            json!({ "node": node, "file": "../lock.bin" }),
            "invalid",
        ),
        (
            "firmware_update",
            json!({ "node": 99, "file": "lock.bin" }),
            "unknown_node",
        ),
        // The lock has no Firmware Update Meta Data.
        (
            "firmware_update",
            json!({ "node": node, "file": "lock.bin" }),
            "unsupported",
        ),
        ("no_such_request", json!({}), "invalid"),
    ] {
        let r = rig.request(name, body).await;
        assert_eq!(
            (&r["ok"], &r["error_kind"]),
            (&json!(false), &json!(kind)),
            "{name}: {r}"
        );
        assert!(r["error"].is_string(), "{name}: {r}");
    }
    // A payload that is not JSON has no transaction to echo.
    rig.mark();
    rig.publish("zwave/bridge/request/rename", "{").await;
    let r = js(&rig
        .since("the answer to a payload that is not JSON", |t, p| {
            t == "zwave/bridge/response/rename" && js(p)["transaction"].is_null()
        })
        .await);
    assert_eq!(
        (&r["ok"], &r["error_kind"]),
        (&json!(false), &json!("invalid")),
        "{r}"
    );

    // Nothing the bridge published, and nothing it stored, holds a code.
    let _ = rig.stop.send(());
    rig.bridge.await.unwrap().unwrap();
    for (topic, payload) in rig.seen.lock().unwrap().iter() {
        // A millisecond timestamp can contain a code's digits (1797982844440
        // holds 4444), so leave `time` out of the search.
        let text = match serde_json::from_slice::<Value>(payload) {
            Ok(Value::Object(mut fields)) => {
                fields.remove("time");
                Value::Object(fields).to_string()
            }
            _ => String::from_utf8_lossy(payload).into_owned(),
        };
        for code in [CODE, "135791", "4444"] {
            assert!(!text.contains(code), "{topic} holds a code: {text}");
        }
        // Nor as the bytes a frame dump would show.
        assert!(!text.contains("32343638"), "{topic} holds a code in hex");
    }
    let nodes = std::fs::read_to_string(rig._dir.path().join("state/nodes.json")).unwrap();
    assert!(!nodes.contains(CODE));
}
