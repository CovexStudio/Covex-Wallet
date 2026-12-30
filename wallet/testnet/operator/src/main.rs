//! Optional local, read-only Testnet 14 bridge. The static package never starts this service.
mod protocol;

use protocol::{Channel, Session};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tungstenite::client::client_with_config;
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{accept_hdr_with_config, Message, WebSocket};

const EDGE: &str = "wss://test-wallet.covex.studio/kaspa/testnet-14/wrpc/json";
const PATH: &str = "/kaspa/testnet-14/wrpc/json";
const LISTENER: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 18944);
const UPSTREAM: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 18214);
const MAX_MESSAGE: usize = 2 * 1024 * 1024;
const MAX_REQUEST: usize = 512;
const LIFETIME: Duration = Duration::from_secs(15);
const IO_TIME: Duration = Duration::from_secs(3);
const CONNECTIONS: usize = 8;
static IN_USE: AtomicUsize = AtomicUsize::new(0);

/// Every IO has the original connection deadline. Partial frames cannot extend it.
struct Bound {
    stream: TcpStream,
    deadline: Instant,
    remaining: usize,
}
impl Bound {
    fn new(stream: TcpStream, deadline: Instant, remaining: usize) -> Self {
        Self {
            stream,
            deadline,
            remaining,
        }
    }
    fn timeout(&self) -> io::Result<Option<Duration>> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok(Some(left.min(IO_TIME)))
    }
}
impl Read for Bound {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.stream.set_read_timeout(self.timeout()?)?;
        let limit = buf.len().min(self.remaining);
        let got = self.stream.read(&mut buf[..limit])?;
        self.remaining -= got;
        Ok(got)
    }
}
impl Write for Bound {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.stream.set_write_timeout(self.timeout()?)?;
        self.stream.write(data)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.stream.set_write_timeout(self.timeout()?)?;
        self.stream.flush()
    }
}

fn settings(max_length: usize) -> WebSocketConfig {
    WebSocketConfig::default()
        .read_buffer_size(4096)
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_MESSAGE + 256)
        .max_message_size(Some(max_length))
        .max_frame_size(Some(max_length))
}

struct Socket(WebSocket<Bound>);
impl Channel for Socket {
    fn receive(&mut self) -> Option<String> {
        match self.0.read().ok()? {
            Message::Text(s) => Some(s.to_string()),
            _ => None,
        }
    }
    fn send(&mut self, data: String) -> Option<()> {
        if data.len() > MAX_MESSAGE {
            return None;
        }
        self.0.send(Message::Text(data.into())).ok()
    }
}
impl Drop for Socket {
    fn drop(&mut self) {
        let _ = self.0.close(None);
    }
}

/// The address and port here never come from the incoming request or environment.
/// No DNS, TLS redirects, credentials or automatic reconnects.
fn exchange(deadline: Instant) -> impl FnMut(String) -> Option<String> {
    let mut node: Option<Socket> = None;
    move |request| {
        if node.is_none() {
            let stream =
                TcpStream::connect_timeout(&UPSTREAM.into(), Duration::from_secs(1)).ok()?;
            let io = Bound::new(stream, deadline, MAX_MESSAGE + 512 * 1024);
            let (socket, _) = client_with_config(
                format!("ws://{UPSTREAM}/").as_str(),
                io,
                Some(settings(MAX_MESSAGE)),
            )
            .ok()?;
            node = Some(Socket(socket));
        }
        let peer = node.as_mut()?;
        peer.send(request)?;
        peer.receive()
    }
}

fn permitted(req: &Request) -> bool {
    let headers = req.headers();
    let expected = |name: &str, value: &str| {
        headers.get_all(name).iter().count() == 1
            && headers
                .get(name)
                .is_some_and(|s| s.as_bytes() == value.as_bytes())
    };
    req.uri().scheme().is_none()
        && req.uri().authority().is_none()
        && req.uri() == PATH
        && expected("host", "test-wallet.covex.studio")
        && expected("origin", "https://test-wallet.covex.studio")
        && headers.len() == 6
        && headers.keys().all(|n| {
            matches!(
                n.as_str(),
                "host"
                    | "origin"
                    | "connection"
                    | "upgrade"
                    | "sec-websocket-key"
                    | "sec-websocket-version"
            )
        })
}

struct Permit;
impl Permit {
    fn reserve() -> Option<Self> {
        IN_USE
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < CONNECTIONS).then_some(n + 1)
            })
            .ok()?;
        Some(Self)
    }
}
impl Drop for Permit {
    fn drop(&mut self) {
        IN_USE.fetch_sub(1, Ordering::AcqRel);
    }
}

struct Edge;
impl tungstenite::handshake::server::Callback for Edge {
    fn on_request(
        self,
        request: &Request,
        mut response: Response,
    ) -> Result<Response, ErrorResponse> {
        if !permitted(request) {
            let mut denied = ErrorResponse::new(None);
            *denied.status_mut() = tungstenite::http::StatusCode::FORBIDDEN;
            return Err(denied);
        }
        response.headers_mut().insert(
            "cache-control",
            tungstenite::http::HeaderValue::from_static("no-store"),
        );
        Ok(response)
    }
}

fn serve(stream: TcpStream, _permit: Permit) {
    let deadline = Instant::now() + LIFETIME;
    let io = Bound::new(stream, deadline, 16 * 1024);
    if let Ok(browser) = accept_hdr_with_config(io, Edge, Some(settings(MAX_REQUEST))) {
        let _ = protocol::refresh(&mut Socket(browser), exchange(deadline));
    }
}

fn run() -> Option<()> {
    if std::env::var("COVEX_TEST_OPERATOR_TN14").as_deref() != Ok("1")
        || std::env::var("COVEX_TEST_OPERATOR_ROUTE").as_deref() != Ok(EDGE)
    {
        return None;
    }
    let mut args = std::env::args_os().skip(1);
    let mode = args.next()?;
    if args.next().is_some() {
        return None;
    }
    if mode == "--check" {
        Session::new(exchange(Instant::now() + LIFETIME)).check()?;
        println!("Testnet 14 reader confirmed a synchronized indexed source.");
        return Some(());
    }
    if mode != "--serve" {
        return None;
    }
    let listener = TcpListener::bind(LISTENER).ok()?;
    println!("Testnet 14 reader listening on loopback. Node readiness unverified.");
    for incoming in listener.incoming() {
        let stream = incoming.ok()?;
        if !stream.peer_addr().ok()?.ip().is_loopback() {
            continue;
        }
        let Some(token) = Permit::reserve() else {
            continue;
        };
        std::thread::Builder::new()
            .name("test-read".into())
            .spawn(move || serve(stream, token))
            .ok()?;
    }
    None
}

fn main() -> ExitCode {
    if run().is_some() {
        return ExitCode::SUCCESS;
    }
    eprintln!("Testnet 14 reader unavailable. Check the operator profile, node and local ports.");
    ExitCode::FAILURE
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn permission_is_bounded_and_released() {
        let mut tokens = Vec::new();
        for _ in 0..CONNECTIONS {
            tokens.push(Permit::reserve().unwrap())
        }
        assert!(Permit::reserve().is_none());
        tokens.pop();
        assert!(Permit::reserve().is_some());
        drop(tokens);
        assert_eq!(IN_USE.load(Ordering::Acquire), 0);
    }
}
