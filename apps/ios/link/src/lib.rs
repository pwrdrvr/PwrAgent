//! One direct QUIC link for the iPhone app, over `pwr-link`. The other end is
//! `packages/federation/src/pwf3-quic/record-pipe.ts` on the computer.
//!
//! Setup messages follow `link-process.ts`: each side first sends the pin of a
//! certificate made for this one link, and then the messages of `pwr-link`.
//! They cross the encrypted session, which has already proved both devices.
use std::{
    ffi::c_void,
    slice,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use pwr_link::{
    CloseReason, Config, IceServer, Identity, Link, MAX_ICE_SERVERS, MAX_SIGNAL_BYTES, Path,
    PathKind, PathPolicy, Role, Sockets,
};
use quinn::{RecvStream, SendStream};
use ring::{rand::SystemRandom, signature::Ed25519KeyPair};
use serde::Deserialize;
use tokio::{
    runtime::{Builder, Runtime},
    sync::{Semaphore, mpsc, watch},
    time::timeout,
};

const ALPN: &[u8] = b"pwragent-fed/3-exp";
const PIN: u8 = 1;
const SIGNAL: u8 = 2;
/// A PWF3 record: counter, tag and at least one byte, up to one full fragment.
const RECORD: std::ops::RangeInclusive<usize> = 25..=65559;
/// The computer answers an attempt at once, or has no link to offer.
const PIN_WAIT: Duration = Duration::from_secs(10);
const CLOSE_WAIT: Duration = Duration::from_secs(1);

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Signal = 0,
    Up = 1,
    Path = 2,
    Record = 3,
    Sent = 4,
    Ended = 5,
}

type Callback = unsafe extern "C" fn(*mut c_void, u32, *const u8, usize);

struct Listener {
    context: *mut c_void,
    callback: Callback,
}

// SAFETY: the caller's contract allows calls from another thread, one at a time.
unsafe impl Send for Listener {}

/// Holds its lock during a call, so that nothing arrives once `stop` returned.
struct Events(Mutex<Option<Listener>>);

impl Events {
    fn say(&self, kind: Kind, bytes: &[u8]) {
        let mut listener = self.0.lock().unwrap_or_else(|poison| poison.into_inner());
        if let Some(Listener { context, callback }) = &*listener {
            // SAFETY: the context is valid until `stop`, which takes this lock.
            unsafe { callback(*context, kind as u32, bytes.as_ptr(), bytes.len()) };
        }
        if kind == Kind::Ended {
            *listener = None;
        }
    }
}

pub struct PwrLink {
    events: Arc<Events>,
    signals: mpsc::Sender<Vec<u8>>,
    records: mpsc::Sender<Vec<u8>>,
    credit: Arc<Semaphore>,
    stop: watch::Sender<bool>,
}

fn runtime() -> &'static Runtime {
    static RUNTIME: OnceLock<Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        Builder::new_multi_thread()
            .worker_threads(1)
            .thread_name("pwragent-link")
            .enable_all()
            .build()
            .expect("threads for the link")
    })
}

#[derive(Deserialize)]
struct Server {
    urls: Vec<String>,
    #[serde(default)]
    username: String,
    #[serde(default)]
    credential: String,
}

fn path_name(path: Option<Path>) -> &'static [u8] {
    match path.map(|path| path.kind) {
        Some(PathKind::DirectLan) => b"direct-lan",
        Some(PathKind::DirectWan) => b"direct-wan",
        Some(PathKind::TurnUdp | PathKind::Relay) => b"relay",
        None => b"unknown",
    }
}

fn reason_name(reason: CloseReason) -> &'static str {
    match reason {
        CloseReason::Local => "local",
        CloseReason::Peer => "peer",
        CloseReason::Expired => "expired",
        CloseReason::NoPath => "no-path",
        CloseReason::PeerIdentity => "peer-identity",
        CloseReason::PathLost => "path-lost",
        CloseReason::Protocol => "protocol",
        CloseReason::Internal => "internal",
    }
}

async fn write(
    mut stream: SendStream,
    mut records: mpsc::Receiver<Vec<u8>>,
    events: &Events,
) -> CloseReason {
    while let Some(record) = records.recv().await {
        let size = (record.len() as u32).to_be_bytes();
        if stream.write_all(&size).await.is_err() || stream.write_all(&record).await.is_err() {
            return CloseReason::Peer;
        }
        events.say(Kind::Sent, &[]);
    }
    CloseReason::Local
}

async fn read(mut stream: RecvStream, credit: &Semaphore, events: &Events) -> CloseReason {
    loop {
        // The page takes records one by one, and the relay may still have older ones.
        match credit.acquire().await {
            Ok(permit) => permit.forget(),
            Err(_) => return CloseReason::Local,
        }
        let mut size = [0; 4];
        if stream.read_exact(&mut size).await.is_err() {
            return CloseReason::Peer;
        }
        let size = u32::from_be_bytes(size) as usize;
        if !RECORD.contains(&size) {
            return CloseReason::Protocol;
        }
        let mut record = vec![0; size];
        if stream.read_exact(&mut record).await.is_err() {
            return CloseReason::Peer;
        }
        events.say(Kind::Record, &record);
    }
}

async fn run(
    servers: Vec<Server>,
    loopback: bool,
    events: Arc<Events>,
    mut incoming: mpsc::Receiver<Vec<u8>>,
    records: mpsc::Receiver<Vec<u8>>,
    credit: Arc<Semaphore>,
) -> CloseReason {
    let Ok(key) = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()) else {
        return CloseReason::Internal;
    };
    let Ok(identity) = Identity::from_pkcs8(key.as_ref()) else {
        return CloseReason::Internal;
    };
    events.say(Kind::Signal, &[&[PIN][..], &identity.pin()].concat());
    let peer = match timeout(PIN_WAIT, incoming.recv()).await {
        Ok(Some(first)) if first.first() == Some(&PIN) => match first[1..].try_into() {
            Ok(pin) => pin,
            Err(_) => return CloseReason::Protocol,
        },
        Ok(Some(_)) => return CloseReason::Protocol,
        Ok(None) => return CloseReason::Local,
        Err(_) => return CloseReason::NoPath,
    };

    let mut config = Config::new(Role::Dial, identity, peer);
    config.alpn = ALPN.to_vec();
    // The relay already works where UDP needs a server in between.
    config.policy = PathPolicy::Direct;
    config.transport = Some(Config::transport(1));
    let mut urls = Vec::new();
    for server in servers.iter().take(MAX_ICE_SERVERS) {
        // One address that cannot be read must not cost the others.
        if let Ok(found) = IceServer::parse(&server.urls, &server.username, &server.credential) {
            urls.extend(found);
        }
    }
    config.servers = IceServer::resolve(urls).await;
    let sockets = if loopback {
        Sockets::loopback()
    } else {
        Sockets::bind()
    };
    let Ok(sockets) = sockets else {
        return CloseReason::NoPath;
    };
    let Ok((link, mut outbox)) = Link::start(config, sockets) else {
        return CloseReason::NoPath;
    };

    let exchange = async {
        loop {
            tokio::select! {
                Some(payload) = outbox.recv() => events.say(Kind::Signal, &[&[SIGNAL][..], &payload].concat()),
                message = incoming.recv() => {
                    let Some(message) = message else { return CloseReason::Local };
                    if message.first() != Some(&SIGNAL) || message.len() > MAX_SIGNAL_BYTES + 1 {
                        return CloseReason::Protocol;
                    }
                    // A signal that is late or repeated leaves the link as it was.
                    let _ = link.signal(&message[1..]);
                }
            }
        }
    };
    let carry = async {
        let connection = match link.connected().await {
            Ok(connection) => connection,
            Err(reason) => return reason,
        };
        // The stream exists for the computer once something was sent on it.
        let Ok((mut send, receive)) = connection.open_bi().await else {
            return CloseReason::Peer;
        };
        if send.write_all(&[0]).await.is_err() {
            return CloseReason::Peer;
        }
        let mut path = link.path();
        let mut told = path_name(*path.borrow_and_update());
        events.say(Kind::Up, told);
        let watch = async {
            while path.changed().await.is_ok() {
                let now = path_name(*path.borrow_and_update());
                if now != told {
                    told = now;
                    events.say(Kind::Path, now);
                }
            }
            link.closed().await
        };
        tokio::select! {
            reason = write(send, records, &events) => reason,
            reason = read(receive, &credit, &events) => reason,
            reason = watch => reason,
            reason = link.closed() => reason,
        }
    };
    let reason = tokio::select! {
        reason = exchange => reason,
        reason = carry => reason,
    };
    // Say why the link itself ended, if it knows.
    let reason = match timeout(Duration::ZERO, link.closed()).await {
        Ok(known) => known,
        Err(_) => reason,
    };
    link.close();
    let _ = timeout(CLOSE_WAIT, link.closed()).await;
    reason
}

unsafe fn copy(bytes: *const u8, length: usize) -> Vec<u8> {
    if bytes.is_null() || length == 0 {
        return Vec::new();
    }
    // SAFETY: the caller passes a buffer of this length.
    unsafe { slice::from_raw_parts(bytes, length) }.to_vec()
}

/// # Safety
/// `servers` holds `length` bytes. `context` stays valid until `pwr_link_stop` returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pwr_link_start(
    servers: *const u8,
    length: usize,
    loopback: bool,
    context: *mut c_void,
    callback: Callback,
) -> *mut PwrLink {
    // SAFETY: as this function's own contract.
    let servers = serde_json::from_slice(&unsafe { copy(servers, length) }).unwrap_or_default();
    let events = Arc::new(Events(Mutex::new(Some(Listener { context, callback }))));
    let (signals, incoming) = mpsc::channel(64);
    let (records, outgoing) = mpsc::channel(4);
    let credit = Arc::new(Semaphore::new(0));
    let (stop, mut stopped) = watch::channel(false);
    let link = PwrLink {
        events: Arc::clone(&events),
        signals,
        records,
        credit: Arc::clone(&credit),
        stop,
    };
    runtime().spawn(async move {
        let work = run(
            servers,
            loopback,
            Arc::clone(&events),
            incoming,
            outgoing,
            credit,
        );
        tokio::pin!(work);
        let reason = tokio::select! {
            reason = &mut work => reason,
            _ = stopped.wait_for(|stop| *stop) => return,
        };
        events.say(Kind::Ended, reason_name(reason).as_bytes());
    });
    Box::into_raw(Box::new(link))
}

/// # Safety
/// `link` came from `pwr_link_start` and was not stopped. `bytes` holds `length` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pwr_link_signal(link: *mut PwrLink, bytes: *const u8, length: usize) {
    // SAFETY: as this function's own contract.
    let (link, message) = unsafe { (&*link, copy(bytes, length)) };
    // A computer that floods setup messages loses some, and with them the link.
    let _ = link.signals.try_send(message);
}

/// # Safety
/// As `pwr_link_signal`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pwr_link_send(
    link: *mut PwrLink,
    bytes: *const u8,
    length: usize,
) -> bool {
    // SAFETY: as this function's own contract.
    let (link, record) = unsafe { (&*link, copy(bytes, length)) };
    RECORD.contains(&length) && link.records.try_send(record).is_ok()
}

/// # Safety
/// `link` came from `pwr_link_start` and was not stopped.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pwr_link_read(link: *mut PwrLink) {
    // SAFETY: as this function's own contract.
    unsafe { &*link }.credit.add_permits(1);
}

/// # Safety
/// `link` came from `pwr_link_start`, and nothing uses it after this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pwr_link_stop(link: *mut PwrLink) {
    // SAFETY: as this function's own contract.
    let link = unsafe { Box::from_raw(link) };
    *link
        .events
        .0
        .lock()
        .unwrap_or_else(|poison| poison.into_inner()) = None;
    link.stop.send_replace(true);
}
