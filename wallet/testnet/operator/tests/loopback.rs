//! This acceptance test requires its own empty Linux network namespace.
//! It owns both listeners and runs the normal executable. No wallet or remote node.
use kaspa_addresses::{Address, Prefix, Version};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tungstenite::{client::IntoClientRequest, Message, WebSocket};

const URL: &str = "wss://test-wallet.covex.studio/kaspa/testnet-14/wrpc/json";
const ORIGIN: &str = "https://test-wallet.covex.studio";
const BIN: &str = env!("CARGO_BIN_EXE_covex-testnet14-read");
const INFO: &str = "getServerInfo";
const DAG: &str = "getBlockDagInfo";
const INDEX: &str = "getUtxosByAddresses";
const WAIT: Duration = Duration::from_secs(3);

struct Service(Child);
impl Drop for Service {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn command(mode: &str) -> Command {
    let mut command = Command::new(BIN);
    command
        .env_clear()
        .env("COVEX_TEST_OPERATOR_TN14", "1")
        .env("COVEX_TEST_OPERATOR_ROUTE", URL)
        .arg(mode)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}
fn status(server: &mut Service) -> bool {
    let until = Instant::now() + WAIT;
    while Instant::now() < until {
        if let Some(code) = server.0.try_wait().unwrap() {
            return code.success();
        }
        thread::sleep(Duration::from_millis(5));
    }
    panic!("process did not complete")
}
fn origin(url: &str, origin: &str) -> Option<WebSocket<TcpStream>> {
    let mut req = url.into_client_request().ok()?;
    req.headers_mut().insert("origin", origin.parse().ok()?);
    // The pinned URI is HTTP metadata only. The transport is the reserved loopback socket.
    let stream = TcpStream::connect("127.0.0.1:18944").ok()?;
    bound(&stream);
    tungstenite::client(req, stream)
        .ok()
        .map(|(socket, _)| socket)
}
fn bound(stream: &TcpStream) {
    stream.set_read_timeout(Some(WAIT)).unwrap();
    stream.set_write_timeout(Some(WAIT)).unwrap();
}

fn node(peer: &TcpListener) -> WebSocket<TcpStream> {
    let until = Instant::now() + WAIT;
    while Instant::now() < until {
        if let Ok((stream, _)) = peer.accept() {
            bound(&stream);
            return tungstenite::accept(stream).unwrap();
        }
        thread::sleep(Duration::from_millis(2));
    }
    panic!("test node not contacted")
}

fn request(id: u8, method: &str) -> Value {
    let params = if method == INDEX {
        json!({"addresses":[Address::new(Prefix::Testnet,Version::PubKey,&[8;32]).to_string()]})
    } else {
        json!({})
    };
    json!({"method":method,"id":id,"params":params})
}
fn answer(socket: &mut WebSocket<TcpStream>, id: u8, method: &str, network: &str) {
    let read: Value = serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(read, request(id, method));
    let params = match method {
        INFO => {
            json!({"serverVersion":"2.3.0-tn14.1","networkId":network,"rpcApiVersion":1,"rpcApiRevision":1,
                     "virtualDaaScore":1100,"isSynced":true,"hasUtxoIndex":true})
        }
        DAG => json!({"virtualDaaScore":1100,"network":network}),
        INDEX => json!({"entries":[]}),
        _ => panic!("unsupported method"),
    };
    socket
        .send(Message::Text(
            json!({"method":method,"id":id,"params":params})
                .to_string()
                .into(),
        ))
        .unwrap()
}
fn closed(socket: &mut WebSocket<TcpStream>) {
    assert!(matches!(socket.read(), Err(_) | Ok(Message::Close(_))));
}
fn send(browser: &mut WebSocket<TcpStream>, id: u8, method: &str) {
    browser
        .send(Message::Text(request(id, method).to_string().into()))
        .unwrap();
}
fn receive(browser: &mut WebSocket<TcpStream>, id: u8, method: &str) {
    let v: Value = serde_json::from_str(browser.read().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(v["id"], id);
    assert_eq!(v["method"], method);
    if method == INDEX {
        assert_eq!(v["params"], json!({"entries":[]}));
    } else {
        assert_eq!(v["params"]["virtualDaaScore"], "1100");
    }
}

#[test]
fn operator_confined_to_one_verified_refresh_with_complete_teardown() {
    let interfaces = std::fs::read_to_string("/proc/net/dev")
        .expect("requires isolated Linux network namespace");
    let names: Vec<_> = interfaces
        .lines()
        .skip(2)
        .filter_map(|s| s.split_once(':'))
        .map(|(s, _)| s.trim())
        .collect();
    assert_eq!(names, ["lo"], "use a private namespace with only loopback");
    let peer = TcpListener::bind("127.0.0.1:18214").expect("fixture port must be free");
    peer.set_nonblocking(true).unwrap();
    let occupied = TcpListener::bind("127.0.0.1:18944").expect("reader port must be free");
    assert!(!status(&mut Service(command("--serve").spawn().unwrap())));
    drop(occupied);
    for cmd in [
        command("--serve").env_clear(),
        command("--serve").env("COVEX_TEST_OPERATOR_TN14", "0"),
        command("--check").env("COVEX_TEST_OPERATOR_ROUTE", format!("{URL}/")),
        command("--serve").arg("unused"),
    ] {
        assert!(!status(&mut Service(cmd.spawn().unwrap())));
    }
    assert!(peer.accept().is_err());

    let mut check = Service(command("--check").spawn().unwrap());
    let mut local = node(&peer);
    answer(&mut local, 1, INFO, "testnet-14");
    answer(&mut local, 2, DAG, "testnet-14");
    assert!(status(&mut check));
    closed(&mut local);
    drop(local);

    let mut serve = Service(command("--serve").spawn().unwrap());
    let mut line = String::new();
    BufReader::new(serve.0.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert!(line.starts_with("Testnet 14 reader listening"));
    assert!(origin(URL, "https://example.invalid").is_none());
    assert!(origin(&URL.replace("testnet-14", "testnet-10"), ORIGIN).is_none());
    {
        let mut b = origin(URL, ORIGIN).unwrap();
        send(&mut b, 1, "unsupported");
        closed(&mut b);
    }
    assert!(peer.accept().is_err());
    {
        let mut b = origin(URL, ORIGIN).unwrap();
        send(&mut b, 1, INFO);
        let mut upstream = node(&peer);
        answer(&mut upstream, 1, INFO, "testnet-10");
        closed(&mut upstream);
        closed(&mut b);
    }
    {
        let mut b = origin(URL, ORIGIN).unwrap();
        send(&mut b, 1, INFO);
        let mut upstream = node(&peer);
        answer(&mut upstream, 1, INFO, "testnet-14");
        receive(&mut b, 1, INFO);
        send(&mut b, 2, DAG);
        answer(&mut upstream, 2, DAG, "testnet-14");
        receive(&mut b, 2, DAG);
        send(&mut b, 3, INDEX);
        answer(&mut upstream, 3, INFO, "testnet-14");
        answer(&mut upstream, 4, DAG, "testnet-10");
        closed(&mut upstream);
        closed(&mut b);
    }
    {
        let mut b = origin(URL, ORIGIN).unwrap();
        send(&mut b, 1, INFO);
        let mut upstream = node(&peer);
        answer(&mut upstream, 1, INFO, "testnet-14");
        receive(&mut b, 1, INFO);
        send(&mut b, 2, DAG);
        answer(&mut upstream, 2, DAG, "testnet-14");
        receive(&mut b, 2, DAG);
        send(&mut b, 3, INDEX);
        for (i, method) in [INFO, DAG, INDEX, INFO, DAG].into_iter().enumerate() {
            answer(&mut upstream, i as u8 + 3, method, "testnet-14");
        }
        receive(&mut b, 3, INDEX);
        for (id, method) in [(4, INFO), (5, DAG)] {
            send(&mut b, id, method);
            answer(&mut upstream, id + 4, method, "testnet-14");
            receive(&mut b, id, method)
        }
        closed(&mut upstream);
        closed(&mut b);
    }
    assert!(peer.accept().is_err());
    drop(peer);
    drop(serve);
    let _a = TcpListener::bind("127.0.0.1:18214").expect("node listener released");
    let _b = TcpListener::bind("127.0.0.1:18944").expect("operator listener released");
}
