//! Synthetic process for check-browser.sh only. No outbound traffic or persistent data.
use kaspa_addresses::{Address, Prefix, Version};
use serde_json::{json, Value};
use std::net::TcpListener;
use std::time::Duration;

fn main() {
    assert_eq!(
        std::env::args().skip(1).collect::<Vec<_>>(),
        ["--isolated-fixture"]
    );
    let network = std::fs::read_to_string("/proc/net/dev").unwrap();
    let names: Vec<_> = network
        .lines()
        .skip(2)
        .filter_map(|s| s.split_once(':'))
        .map(|(s, _)| s.trim())
        .collect();
    assert_eq!(names, ["lo"]);
    const INFO: &str = "getServerInfo";
    const DAG: &str = "getBlockDagInfo";
    const COINS: &str = "getUtxosByAddresses";
    // A public SDK test vector. This process never accepts arbitrary addresses.
    let bytes = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    let key: Vec<_> = (0..64)
        .step_by(2)
        .map(|p| u8::from_str_radix(&bytes[p..p + 2], 16).unwrap())
        .collect();
    let address = Address::new(Prefix::Testnet, Version::PubKey, &key).to_string();
    let listener = TcpListener::bind("127.0.0.1:18214").expect("node fixture port must be free");
    println!("ready");
    for (index, round) in [
        vec![INFO, DAG, INFO, DAG, COINS, INFO, DAG, INFO, DAG],
        vec![INFO],
        vec![INFO],
        vec![INFO, DAG, INFO, DAG],
    ]
    .iter()
    .enumerate()
    {
        let (stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut ws = tungstenite::accept(stream).unwrap();
        for (i, &method) in round.iter().enumerate() {
            let frame = ws.read().unwrap();
            let req: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            assert!(req["method"] == method && req["id"] == i + 1);
            let params = match method {
                INFO => {
                    json!({"networkId":if index==1{"testnet-10"}else{"testnet-14"},"serverVersion":"2.3.0-tn14.1",
                    "rpcApiVersion":1,"rpcApiRevision":1,"virtualDaaScore":2360,"hasUtxoIndex":true,"isSynced":index!=2})
                }
                DAG => {
                    json!({"network":if index==3 && i==3 {"testnet-10"}else{"testnet-14"},"virtualDaaScore":2360})
                }
                COINS => {
                    assert!(req["params"] == json!({"addresses":[address]}));
                    json!({"entries":[{"address":address,"outpoint":{"transactionId":"ab".repeat(32),"index":3},
                        "utxoEntry":{"scriptPublicKey":format!("000020{bytes}ac"),"amount":9_007_199_254_740_993u64,
                        "blockDaaScore":134,"isCoinbase":false,"covenantId":null}}]})
                }
                _ => unreachable!(),
            };
            let reply = json!({"id":i+1,"method":method,"params":params}).to_string();
            ws.send(tungstenite::Message::Text(reply.into())).unwrap();
        }
        let end = ws.read();
        assert!(matches!(end, Ok(tungstenite::Message::Close(_)) | Err(_)));
    }
    println!("fixture stopped after 4 sessions, 15 reads, 1 exact synthetic address");
}
