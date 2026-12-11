//! A battery deadbolt on the simulator: S2 Access Control inclusion with
//! the DSK's PIN, the interview, lock and unlock with Supervision, user
//! codes (set, duplicate, clear, clear all), keypad and manual operation
//! with the slot reported, a jam, the battery, a keypad lockout, and the
//! lock going dead and coming back. The same on an older lock without
//! Supervision, where the host reads back what it set. And a keypad with
//! more keys than the digits, which a code may then use.

use std::time::Duration;
use zwave_host::node::{InterviewStage, NodeStatus};
use zwave_host::{
    Controller, Error, Event, Events, HostConfig, InclusionOptions, NetworkKeys, Secret,
    SecurityClass, UserCodeStatus, ValueKind, ValueUpdate, LOCK_SECURED, LOCK_UNSECURED,
};
use zwave_sim::node::NodeSpec;
use zwave_sim::{SimConfig, SimHandle, Simulator};

const T: Duration = Duration::from_secs(20);

/// Reads events until `f` picks one, failing after `T`.
async fn expect<R>(ev: &mut Events, what: &str, mut f: impl FnMut(&Event) -> Option<R>) -> R {
    let deadline = tokio::time::Instant::now() + T;
    loop {
        match tokio::time::timeout_at(deadline, ev.recv()).await {
            Ok(Some(e)) => {
                if std::env::var_os("LOCK_TEST_EVENTS").is_some() {
                    eprintln!("event while waiting for {what}: {e:?}");
                }
                if let Some(r) = f(&e) {
                    return r;
                }
            }
            Ok(None) => panic!("event channel closed waiting for {what}"),
            Err(_) => panic!("timed out waiting for {what}"),
        }
    }
}

/// The next value of `property` from `node`.
async fn value(ev: &mut Events, node: u16, property: &str) -> ValueUpdate {
    expect(ev, property, |e| match e {
        Event::Value(u) if u.id.node == node && u.id.property == property => Some(u.clone()),
        _ => None,
    })
    .await
}

/// Starts a host on a simulator with one lock, includes the lock with S2
/// Access Control (keys granted, PIN typed) and waits for its interview.
async fn included(spec: NodeSpec, dir: &std::path::Path) -> (Controller, Events, SimHandle, u16) {
    // `RUST_LOG=debug cargo test -p zwave-host --test lock -- --nocapture` shows the exchange.
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_test_writer()
        .try_init();
    let name = spec.name.clone();
    let dsk = spec.dsk();
    let (host, dev) = tokio::io::duplex(16 * 1024);
    let h = Simulator::new(SimConfig::default())
        .with_node(spec)
        .spawn(dev);
    let mut cfg = HostConfig::new(
        NetworkKeys::generate().unwrap(),
        Some(dir.join("nodes.json")),
    );
    cfg.request_timeout = Duration::from_secs(2);
    cfg.store_delay = Duration::from_millis(50);
    cfg.inclusion_timeout = Duration::from_secs(10);
    let (c, mut ev) = Controller::start(host, cfg).await.expect("start");

    let c2 = c.clone();
    let task = tokio::spawn(async move { c2.include(InclusionOptions::default()).await });
    expect(&mut ev, "inclusion started", |e| {
        matches!(e, Event::InclusionStarted).then_some(())
    })
    .await;
    h.press(&name).await.expect("joined");
    let requested = expect(&mut ev, "grant request", |e| match e {
        Event::GrantSecurityClasses { requested, .. } => Some(requested.clone()),
        _ => None,
    })
    .await;
    assert_eq!(requested, vec![SecurityClass::S2AccessControl]);
    assert!(c.grant_security_classes(requested));
    let masked = expect(&mut ev, "DSK check", |e| match e {
        Event::ValidateDsk { dsk, .. } => Some(dsk.clone()),
        _ => None,
    })
    .await;
    assert_eq!(masked, dsk.masked());
    assert!(c.validate_dsk(Some(dsk.pin())));
    let r = task.await.unwrap().expect("inclusion");
    assert_eq!(r.security, vec![SecurityClass::S2AccessControl]);
    assert_eq!(r.security_error, None);
    expect(&mut ev, "interview completed", |e| {
        matches!(e, Event::InterviewCompleted { node } if *node == r.node).then_some(())
    })
    .await;
    (c, ev, h, r.node)
}

fn code(s: &str) -> Secret {
    Secret::from(s)
}

/// Whether the node received this exact command (decrypted), ever.
async fn received(h: &SimHandle, name: &str, frame: Vec<u8>) -> bool {
    h.inspect(name, move |n| n.received.contains(&frame))
        .await
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s2_lock_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let (c, mut ev, h, node) = included(NodeSpec::lock("lock"), dir.path()).await;

    // The interview: a frequently listening node with S2 Access Control,
    // whose lock command classes are secure only.
    let rec = c.node(node).unwrap();
    assert_eq!(rec.stage, InterviewStage::Complete);
    assert!(rec.protocol.flirs && !rec.protocol.listening);
    assert!(
        !rec.protocol.sleeping(),
        "reached with a beam, not a wake-up"
    );
    assert_eq!(rec.highest_s2(), Some(SecurityClass::S2AccessControl));
    for cc in [0x62, 0x63, 0x80, 0x71] {
        assert!(rec.root().ccs[&cc].secure, "{cc:#x} is secure only");
    }
    assert_eq!(rec.root().version(0x62), 4);
    assert_eq!(rec.root().version(0x63), 2);
    assert_eq!(rec.root().caps.user_codes, Some(30));
    assert_eq!(c.user_code_slots(node), Some(30));
    assert_eq!(rec.root().caps.door_components, Some(0b010));
    assert!(rec.root().caps.notifications[&6].contains(&0x0b));
    assert_eq!(
        h.inspect("lock", |n| n.lifeline.clone()).await.unwrap(),
        vec![1]
    );
    // The interview asked for the number of slots and for no code.
    assert!(
        !h.inspect("lock", |n| n.received.iter().any(|f| f
            .starts_with(&[0x63, 0x02])
            || f.starts_with(&[0x63, 0x0c])))
            .await
            .unwrap(),
        "the interview read no user code"
    );
    assert_eq!(c.status(node), NodeStatus::Alive);

    // Unlock and lock, supervised and encrypted.
    let r = c.set_door_lock(node, 0, LOCK_UNSECURED).await.unwrap();
    assert_eq!((r.mode, r.target_mode), (LOCK_UNSECURED, Some(0)));
    assert_eq!(
        h.inspect("lock", |n| n.lock_mode).await.unwrap(),
        LOCK_UNSECURED
    );
    let v = value(&mut ev, node, "access_control_event").await;
    assert!(
        matches!(v.value, ValueKind::State { id: 4, .. }),
        "RF unlock"
    );
    assert_eq!(v.user_id, None);
    let v = expect(&mut ev, "unlocked", |e| match e {
        Event::Value(u) if u.id.property == "locked" && u.value == ValueKind::Bool(false) => {
            Some(u.clone())
        }
        _ => None,
    })
    .await;
    assert_eq!(v.id.key(), "door_lock/locked");
    let r = c.set_door_lock(node, 0, LOCK_SECURED).await.unwrap();
    assert_eq!(r.mode, LOCK_SECURED);
    assert_eq!(c.door_lock_state(node, 0).await.unwrap().mode, LOCK_SECURED);
    // The Set travelled inside Supervision, never alone.
    assert!(h
        .inspect("lock", |n| n.received.iter().any(|f| f.first()
            == Some(&0x6c)
            && f.ends_with(&[0x62, 0x01, 0xff])))
        .await
        .unwrap());

    // User codes: set, a duplicate, clear, clear all.
    c.set_user_code(node, 1, &code("1234")).await.unwrap();
    c.set_user_code(node, 2, &code("2468135790")).await.unwrap();
    assert_eq!(
        c.user_code_status(node, 1).await.unwrap(),
        UserCodeStatus::Occupied
    );
    assert_eq!(
        c.user_code_status(node, 3).await.unwrap(),
        UserCodeStatus::Available
    );
    assert_eq!(
        c.set_user_code(node, 3, &code("1234")).await,
        Err(Error::Failed(node)),
        "the lock refuses a code another slot holds"
    );
    assert_eq!(
        c.user_code_status(node, 3).await.unwrap(),
        UserCodeStatus::Available
    );
    // Bad arguments never reach the lock, and no error quotes the code.
    for (slot, text) in [(0, "1234"), (31, "1234"), (4, "123"), (4, "12a45")] {
        let e = c.set_user_code(node, slot, &code(text)).await.unwrap_err();
        assert!(matches!(e, Error::Invalid(_)), "{e}");
        assert!(!e.to_string().contains(text), "{e}");
    }

    // The keypad: the right code unlocks and the event names the slot.
    assert_eq!(h.keypad("lock", "2468135790").await, Some(2));
    let v = expect(&mut ev, "keypad unlock", |e| match e {
        Event::Value(u) if u.id.property == "access_control_event" => {
            matches!(u.value, ValueKind::State { id: 6, .. }).then_some(u.clone())
        }
        _ => None,
    })
    .await;
    assert_eq!(v.user_id, Some(2));
    assert!(
        !format!("{v:?}").contains("2468135790"),
        "the event holds no code"
    );
    let v = value(&mut ev, node, "locked").await;
    assert_eq!(v.value, ValueKind::Bool(false));

    // The thumbturn.
    assert!(h.turn("lock", true).await);
    let v = value(&mut ev, node, "access_control_event").await;
    assert!(
        matches!(v.value, ValueKind::State { id: 1, .. }),
        "manual lock"
    );
    assert_eq!(
        value(&mut ev, node, "locked").await.value,
        ValueKind::Bool(true)
    );

    // Clear one slot: its code no longer opens the door.
    c.clear_user_code(node, 2).await.unwrap();
    assert_eq!(
        c.user_code_status(node, 2).await.unwrap(),
        UserCodeStatus::Available
    );
    assert_eq!(h.keypad("lock", "2468135790").await, None);
    assert!(
        received(&h, "lock", vec![0x63, 0x0b, 1, 0, 2, 0, 0]).await,
        "a slot is cleared with status 0 and no code"
    );
    // Clear all.
    c.clear_user_code(node, 0).await.unwrap();
    assert!(h.inspect("lock", |n| n.codes.is_empty()).await.unwrap());
    assert_eq!(
        c.user_code_status(node, 1).await.unwrap(),
        UserCodeStatus::Available
    );

    // Wrong codes disable the keypad.
    assert_eq!(h.keypad("lock", "0000").await, None);
    assert_eq!(h.keypad("lock", "1111").await, None);
    let v = value(&mut ev, node, "access_control_keypad_state").await;
    assert!(matches!(v.value, ValueKind::State { id: 0x10, .. }));

    // A jam: the lock fails the command and reports the jam.
    assert!(h.jam("lock", true).await);
    assert_eq!(
        c.set_door_lock(node, 0, LOCK_UNSECURED).await,
        Err(Error::Failed(node))
    );
    let v = value(&mut ev, node, "access_control_lock_state").await;
    assert!(
        matches!(v.value, ValueKind::State { id: 0x0b, .. }),
        "jammed"
    );
    assert!(h.jam("lock", false).await);
    c.set_door_lock(node, 0, LOCK_SECURED).await.unwrap();

    // The battery, asked for and reported.
    assert_eq!(c.battery_level(node).await.unwrap(), 87);
    assert!(h.set_battery("lock", 15).await);
    let v = expect(&mut ev, "battery", |e| match e {
        Event::Value(u) if u.id.property == "level" && u.value == ValueKind::Number(15.0) => {
            Some(u.clone())
        }
        _ => None,
    })
    .await;
    assert_eq!(v.unit, Some("%"));

    // Tamper.
    assert!(h.act("lock", |n| n.tamper()).await);
    let v = value(&mut ev, node, "home_security_cover_status").await;
    assert!(matches!(v.value, ValueKind::State { id: 3, .. }));

    // Batteries out: the lock is dead; back in: alive again.
    assert!(h.power_off("lock").await);
    assert_eq!(
        c.set_door_lock(node, 0, LOCK_UNSECURED).await,
        Err(Error::NoAck(node))
    );
    assert_eq!(c.status(node), NodeStatus::Dead);
    assert!(h.restore_power("lock").await);
    c.set_door_lock(node, 0, LOCK_UNSECURED).await.unwrap();
    assert_eq!(c.status(node), NodeStatus::Alive);

    // Nothing the stack keeps holds a code: the node store has none.
    c.flush().unwrap();
    let store = std::fs::read_to_string(dir.path().join("nodes.json")).unwrap();
    for secret in ["1234", "2468135790"] {
        assert!(!store.contains(secret));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn older_lock_without_supervision_is_read_back() {
    let dir = tempfile::tempdir().unwrap();
    let (c, mut ev, h, node) = included(NodeSpec::lock_v1("old"), dir.path()).await;
    let rec = c.node(node).unwrap();
    assert!(!rec.root().supports(0x6c));
    assert_eq!(rec.root().version(0x62), 2);
    assert_eq!(rec.root().version(0x63), 1);
    assert_eq!(rec.root().caps.user_codes, Some(30));
    assert_eq!(rec.root().caps.door_components, None);
    // User Code version 1 has no capabilities to ask for: digits only.
    assert_eq!(rec.root().caps.user_code_keys, None);
    assert!(!received(&h, "old", vec![0x63, 0x06]).await);
    assert!(matches!(
        c.set_user_code(node, 5, &code("12*#")).await,
        Err(Error::Invalid(_))
    ));

    let r = c.set_door_lock(node, 0, LOCK_UNSECURED).await.unwrap();
    assert_eq!((r.mode, r.target_mode), (LOCK_UNSECURED, None));
    assert!(
        received(&h, "old", vec![0x62, 0x01, 0x00]).await,
        "a plain Set"
    );

    c.set_user_code(node, 5, &code("13579")).await.unwrap();
    assert!(received(&h, "old", vec![0x63, 0x02, 5]).await, "read back");
    assert_eq!(
        c.set_user_code(node, 6, &code("13579")).await,
        Err(Error::Failed(node)),
        "a duplicate shows when the slot is read back"
    );
    c.clear_user_code(node, 5).await.unwrap();
    assert_eq!(
        c.user_code_status(node, 5).await.unwrap(),
        UserCodeStatus::Available
    );
    assert_eq!(h.keypad("old", "13579").await, None);

    // A jam without Supervision: the bolt never reports the mode.
    c.set_door_lock(node, 0, LOCK_SECURED).await.unwrap();
    assert!(h.jam("old", true).await);
    assert_eq!(
        c.set_door_lock(node, 0, LOCK_UNSECURED).await,
        Err(Error::Failed(node))
    );
    let v = value(&mut ev, node, "access_control_lock_state").await;
    assert!(matches!(v.value, ValueKind::State { id: 0x0b, .. }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_code_may_use_the_keys_the_lock_lists() {
    let dir = tempfile::tempdir().unwrap();
    let (c, mut ev, h, node) = included(NodeSpec::lock("lock"), dir.path()).await;
    let keys = |c: &Controller| c.node(node).unwrap().root().caps.user_code_keys.clone();
    let done =
        |e: &Event| matches!(e, Event::InterviewCompleted { node: n } if *n == node).then_some(());

    // The interview asked a User Code version 2 lock for its keys: this
    // keypad has the digits, and a code with another key never reaches it.
    assert!(received(&h, "lock", vec![0x63, 0x06]).await);
    assert_eq!(keys(&c), Some((b'0'..=b'9').collect()));
    let sets = |n: &zwave_sim::node::SimNode| {
        n.received
            .iter()
            .filter(|f| f.starts_with(&[0x63, 0x0b]))
            .count()
    };
    let e = c.set_user_code(node, 1, &code("12*#")).await.unwrap_err();
    assert!(matches!(e, Error::Invalid(_)), "{e}");
    assert!(!e.to_string().contains("12*#"), "{e}");
    assert_eq!(h.inspect("lock", sets).await, Some(0));

    // A keypad with a star and a hash: its codes may hold them.
    assert!(
        h.act("lock", |n| {
            n.code_keys.extend(*b"*#");
            vec![]
        })
        .await
    );
    c.reinterview(node).unwrap();
    expect(&mut ev, "the second interview", done).await;
    assert!(keys(&c).is_some_and(|k| k.contains(&b'*') && k.contains(&b'#')));
    c.set_user_code(node, 1, &code("12*#")).await.unwrap();
    assert_eq!(h.keypad("lock", "12*#").await, Some(1));
    // A key it still does not have is refused here, without the code.
    let e = c.set_user_code(node, 2, &code("12a4")).await.unwrap_err();
    assert!(matches!(e, Error::Invalid(_)), "{e}");
    assert!(!e.to_string().contains("12a4"), "{e}");
    assert_eq!(h.inspect("lock", sets).await, Some(1));

    // A lock that lists no key at all: back to the digits, not to no code.
    assert!(
        h.act("lock", |n| {
            n.code_keys.clear();
            vec![]
        })
        .await
    );
    c.reinterview(node).unwrap();
    expect(&mut ev, "the third interview", done).await;
    assert_eq!(keys(&c), None);
    assert!(matches!(
        c.set_user_code(node, 2, &code("12*#")).await,
        Err(Error::Invalid(_))
    ));
    // Digits pass the host's check and reach the lock, which has the last
    // word (this one, without keys, refuses).
    assert_eq!(
        c.set_user_code(node, 2, &code("9753")).await,
        Err(Error::Failed(node))
    );
    assert_eq!(h.inspect("lock", sets).await, Some(2));
}
