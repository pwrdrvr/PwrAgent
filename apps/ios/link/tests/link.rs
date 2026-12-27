//! The bridge through its C interface, against a computer's end of `pwr-link`.
use std::{
    ffi::c_void,
    sync::mpsc::{Receiver, Sender, channel},
    time::Duration,
};

use pwr_link::{Config, Identity, Link, PathPolicy, Role, Sockets};
use pwragent_link::*;
use ring::{rand::SystemRandom, signature::Ed25519KeyPair};

type Seen = (u32, Vec<u8>);

unsafe extern "C" fn note(context: *mut c_void, kind: u32, bytes: *const u8, length: usize) {
    let bytes = if length == 0 {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(bytes, length) }.to_vec()
    };
    let _ = unsafe { &*context.cast::<Sender<Seen>>() }.send((kind, bytes));
}

struct Phone {
    link: *mut PwrLink,
    seen: Receiver<Seen>,
    _events: Box<Sender<Seen>>,
}

impl Phone {
    fn start() -> Self {
        let (send, seen) = channel();
        let events = Box::new(send);
        let context = (&raw const *events).cast_mut().cast();
        Self {
            link: unsafe { pwr_link_start(b"[]".as_ptr(), 2, true, context, note) },
            seen,
            _events: events,
        }
    }
    fn next(&self) -> Seen {
        self.seen
            .recv_timeout(Duration::from_secs(20))
            .expect("an event")
    }
    fn signal(&self, tag: u8, payload: &[u8]) {
        let message = [&[tag][..], payload].concat();
        unsafe { pwr_link_signal(self.link, message.as_ptr(), message.len()) };
    }
    fn send(&self, record: &[u8]) -> bool {
        unsafe { pwr_link_send(self.link, record.as_ptr(), record.len()) }
    }
    fn stop(self) -> Vec<Seen> {
        unsafe { pwr_link_stop(self.link) };
        let _ = self.seen.try_iter().count();
        std::thread::sleep(Duration::from_millis(100));
        self.seen.try_iter().collect()
    }
}

fn record(byte: u8, size: usize) -> Vec<u8> {
    vec![byte; size]
}

/// The computer's end, up to the point where its stream is open.
async fn computer(phone: &Phone) -> (Link, quinn::SendStream, quinn::RecvStream) {
    let key = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
    let identity = Identity::from_pkcs8(key.as_ref()).unwrap();
    let pin = identity.pin();
    let (kind, first) = phone.next();
    assert_eq!((kind, first[0], first.len()), (0, 1, 33));
    let mut config = Config::new(Role::Listen, identity, first[1..].try_into().unwrap());
    config.alpn = b"pwragent-fed/3-exp".to_vec();
    config.policy = PathPolicy::Direct;
    let (link, mut outbox) = Link::start(config, Sockets::loopback().unwrap()).unwrap();
    phone.signal(1, &pin);
    let connection = loop {
        tokio::select! {
            Some(payload) = outbox.recv() => phone.signal(2, &payload),
            connection = link.connected() => break connection.expect("connected"),
            () = tokio::time::sleep(Duration::from_millis(5)) => for (kind, bytes) in phone.seen.try_iter() {
                // The phone can be up a moment before this end is.
                if kind == 1 { assert_eq!(bytes, b"direct-lan"); continue }
                assert_eq!((kind, bytes[0]), (0, 2));
                link.signal(&bytes[1..]).unwrap();
            },
        }
    };
    let (send, mut receive) = connection.accept_bi().await.unwrap();
    let mut index = [9];
    receive.read_exact(&mut index).await.unwrap();
    assert_eq!(index, [0]);
    (link, send, receive)
}

fn framed(record: &[u8]) -> Vec<u8> {
    [&(record.len() as u32).to_be_bytes()[..], record].concat()
}

/// Skips setup messages, which can still arrive after the link is up.
fn after_setup(phone: &Phone) -> Seen {
    loop {
        let seen = phone.next();
        if ![0, 1, 2].contains(&seen.0) {
            return seen;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn carries_records_both_ways_and_only_as_many_as_were_asked_for() {
    let phone = Phone::start();
    let (link, mut send, mut receive) = computer(&phone).await;
    for size in [25, 1000, 65559] {
        assert!(phone.send(&record(7, size)));
        assert_eq!(after_setup(&phone).0, 4);
        let mut got = vec![0; size + 4];
        receive.read_exact(&mut got).await.unwrap();
        assert_eq!(got, framed(&record(7, size)));
    }
    assert!(!phone.send(&record(7, 24)) && !phone.send(&record(7, 65560)));

    send.write_all(
        &[
            framed(&record(1, 30)),
            framed(&record(2, 65559)),
            framed(&record(3, 25)),
        ]
        .concat(),
    )
    .await
    .unwrap();
    assert!(
        phone.seen.recv_timeout(Duration::from_millis(200)).is_err(),
        "nothing was asked for"
    );
    for (byte, size) in [(1, 30), (2, 65559), (3, 25)] {
        unsafe { pwr_link_read(phone.link) };
        assert_eq!(after_setup(&phone), (3, record(byte, size)));
        assert!(phone.seen.recv_timeout(Duration::from_millis(50)).is_err());
    }

    // Stopping tells the computer, and no event follows.
    send.write_all(&framed(&record(4, 40))).await.unwrap();
    assert_eq!(phone.stop(), []);
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), link.closed())
            .await
            .unwrap(),
        pwr_link::CloseReason::Peer
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn says_once_that_the_link_ended() {
    for bad_length in [false, true] {
        let phone = Phone::start();
        let (link, mut send, _receive) = computer(&phone).await;
        unsafe { pwr_link_read(phone.link) };
        if bad_length {
            send.write_all(&24u32.to_be_bytes()).await.unwrap();
        } else {
            link.close();
        }
        let expected: &[u8] = if bad_length { b"protocol" } else { b"peer" };
        assert_eq!(after_setup(&phone), (5, expected.to_vec()));
        assert_eq!(phone.stop(), []);
    }
}

#[test]
fn refuses_setup_messages_out_of_order() {
    let phone = Phone::start();
    assert_eq!(phone.next().0, 0);
    phone.signal(2, b"too early");
    assert_eq!(phone.next(), (5, b"protocol".to_vec()));
    phone.stop();
}
