use super::{refresh, Channel};
use kaspa_addresses::{Address, Prefix, Version};
use serde_json::{json, Value};
use std::collections::VecDeque;

const INFO: &str = "getServerInfo";
const DAG: &str = "getBlockDagInfo";
const COINS: &str = "getUtxosByAddresses";
const EXACT: u64 = 9_007_199_254_740_993;

fn dummy(byte: u8) -> String {
    Address::new(Prefix::Testnet, Version::PubKey, &[byte; 32]).to_string()
}

fn question(id: usize, method: &str) -> Value {
    let params = if method == COINS {
        json!({"addresses":[dummy(8)]})
    } else {
        json!({})
    };
    json!({"method":method, "id":id, "params":params})
}

fn reply(method: &str) -> Value {
    match method {
        INFO => json!({"networkId":"testnet-14","serverVersion":"2.3.0-tn14.1",
                    "rpcApiVersion":1,"rpcApiRevision":1,"isSynced":true,"hasUtxoIndex":true,"virtualDaaScore":3234}),
        DAG => json!({"network":"testnet-14","virtualDaaScore":3234,"tipHashes":["irrelevant"]}),
        COINS => {
            json!({"entries":[{"address":dummy(8),"outpoint":{"transactionId":"55".repeat(32),"index":3},
            "utxoEntry":{"amount":EXACT,"blockDaaScore":80,"isCoinbase":false,
                        "scriptPublicKey":format!("000020{}ac","08".repeat(32)),"covenantId":null}}]})
        }
        _ => panic!("unexpected downstream method"),
    }
}

struct Browser {
    asks: VecDeque<String>,
    answers: Vec<Value>,
    reads: Vec<Value>,
}
impl Channel for Browser {
    fn receive(&mut self) -> Option<String> {
        self.asks.pop_front()
    }
    fn send(&mut self, text: String) -> Option<()> {
        self.answers.push(serde_json::from_str(&text).ok()?);
        Some(())
    }
}
impl Browser {
    fn ready() -> Self {
        Self {
            asks: [INFO, DAG, COINS, INFO, DAG]
                .into_iter()
                .enumerate()
                .map(|(i, m)| question(i + 1, m).to_string())
                .collect(),
            answers: vec![],
            reads: vec![],
        }
    }
    fn run(&mut self, mut change: impl FnMut(usize, &mut Value)) -> bool {
        let mut calls = vec![];
        let outcome = refresh(self, |text| {
            let req: Value = serde_json::from_str(&text).ok()?;
            let method = req["method"].as_str().unwrap();
            assert!(matches!(method, INFO | DAG | COINS));
            assert_eq!(req, question(req["id"].as_u64().unwrap() as usize, method));
            let mut answer = json!({"id":req["id"],"method":method,"params":reply(method)});
            change(calls.len(), &mut answer);
            calls.push(req);
            Some(answer.to_string())
        });
        self.reads = calls;
        outcome.is_some()
    }
    fn lookups(&self) -> usize {
        self.reads.iter().filter(|v| v["method"] == COINS).count()
    }
}

#[test]
fn single_balance_exact_integer_and_exclusive_scope() {
    let mut b = Browser::ready();
    b.asks.push_back(question(6, COINS).to_string());
    assert!(b.run(|_, _| {}));
    let methods: Vec<_> = b
        .reads
        .iter()
        .map(|q| q["method"].as_str().unwrap())
        .collect();
    assert_eq!(methods, [INFO, DAG, INFO, DAG, COINS, INFO, DAG, INFO, DAG]);
    assert_eq!(b.lookups(), 1);
    assert_eq!(b.asks.len(), 1);
    assert_eq!(b.answers.len(), 5);
    assert_eq!(
        b.answers[1]["params"],
        json!({"network":"testnet-14","virtualDaaScore":"3234"})
    );
    assert_eq!(
        b.answers[2]["params"]["entries"][0]["utxoEntry"]["amount"],
        EXACT.to_string()
    );
    assert_eq!(
        b.answers[2]["params"]["entries"][0]["utxoEntry"]["blockDaaScore"],
        "80"
    );
}

#[test]
fn empty_is_explicit_only_after_verified_index() {
    let mut b = Browser::ready();
    assert!(b.run(|i, v| if i == 4 {
        v["params"]["entries"] = json!([])
    }));
    assert_eq!(b.answers[2]["params"], json!({"entries":[]}));
}

#[test]
fn exact_first_request_required_before_node_contact() {
    for s in [
        question(2, INFO).to_string(),
        question(1, DAG).to_string(),
        question(1, "unsupported").to_string(),
        r#"{"id":1,"id":1,"method":"getServerInfo","params":{}}"#.to_string(),
        r#"{"id":1,"method":"getServerInfo","params":{"addresses":[]}}"#.to_string(),
        r#"{"id":1,"method":"getServerInfo","params":{},"networkId":"testnet-14"}"#.to_string(),
        r#"{"id":1,"method":"getServerInfo","params":[]}"#.to_string(),
    ] {
        let mut b = Browser::ready();
        b.asks[0] = s;
        assert!(!b.run(|_, _| {}));
        assert!(b.reads.is_empty());
    }
}

#[test]
fn stopped_request_does_not_repeat_or_read_an_address() {
    for at in [0, 1, 2] {
        let mut b = Browser::ready();
        b.asks.truncate(at);
        assert!(!b.run(|_, _| {}));
        assert_eq!(b.reads.len(), at);
        assert_eq!(b.lookups(), 0);
    }
}

#[test]
fn exact_one_test_address_and_order_required() {
    let other = Address::new(Prefix::Simnet, Version::PubKey, &[8; 32]).to_string();
    for q in [
        question(3, INFO),
        question(3, "unknown"),
        question(2, COINS),
        json!({"method":COINS,"id":3,"params":{"addresses":[]}}),
        json!({"method":COINS,"id":3,"params":{"addresses":[dummy(8),dummy(8)]}}),
        json!({"method":COINS,"id":3,"params":{"addresses":[other]}}),
        json!({"method":COINS,"id":3,"params":{"addresses":[dummy(8)],"other":true}}),
        json!({"method":COINS,"id":3,"params":{"addresses":["kaspatest:bad"]}}),
    ] {
        let mut b = Browser::ready();
        b.asks[2] = q.to_string();
        assert!(!b.run(|_, _| {}));
        assert_eq!(b.reads.len(), 2);
        assert_eq!(b.lookups(), 0);
    }
}

#[test]
fn fresh_info_required_before_every_lookup_and_before_releasing_results() {
    for (field, wrong) in [
        ("networkId", json!("testnet-10")),
        ("rpcApiVersion", json!(2)),
        ("rpcApiRevision", json!(0)),
        ("isSynced", json!(false)),
        ("hasUtxoIndex", json!(false)),
        ("serverVersion", json!("unknown")),
        ("virtualDaaScore", json!(0)),
    ] {
        for at in [0, 2, 5, 7] {
            let mut b = Browser::ready();
            assert!(!b.run(|i, v| if i == at {
                v["params"][field] = wrong.clone()
            }));
            assert_eq!(b.reads.len(), at + 1);
            assert_eq!(b.lookups(), usize::from(at > 4));
            if at <= 5 {
                assert!(b.answers.len() < 3)
            }
        }
    }
}
#[test]
fn identity_freshness_and_dag_agreement_required_on_one_connection() {
    for at in [1, 3, 6, 8] {
        for (field, wrong) in [
            ("network", json!("testnet-10")),
            ("virtualDaaScore", json!(3233)),
            ("virtualDaaScore", json!(3535)),
        ] {
            let mut b = Browser::ready();
            assert!(!b.run(|i, v| if i == at {
                v["params"][field] = wrong.clone()
            }));
            assert_eq!(b.reads.len(), at + 1);
            assert_eq!(b.lookups(), usize::from(at > 4));
            if at <= 6 {
                assert!(b.answers.len() < 3)
            }
        }
    }
    for at in [2, 5, 7] {
        let mut b = Browser::ready();
        assert!(!b.run(|i, v| if i == at {
            v["params"]["virtualDaaScore"] = json!(3233)
        }));
        assert_eq!(b.lookups(), usize::from(at > 4));
    }
}
#[test]
fn never_forwards_node_failure_fields_or_impersonates_absence() {
    for at in 0..9 {
        let mut b = Browser::ready();
        assert!(!b.run(|i, v| if i == at {
            v["error"] = json!({"code":1,"message":"synthetic-private-diagnostic"})
        }));
        assert_eq!(b.reads.len(), at + 1);
        assert!(!format!("{:?}", b.answers).contains("diagnostic"));
        assert!(!b
            .answers
            .iter()
            .any(|a| a["params"]["entries"] == json!([])));
    }
}
#[test]
fn stale_or_ambiguous_envelopes_stop() {
    for at in 0..9 {
        for (field, bad) in [
            ("id", json!(32)),
            ("method", json!("other")),
            ("params", Value::Null),
        ] {
            let mut b = Browser::ready();
            assert!(!b.run(|i, v| if i == at {
                v[field] = bad.clone()
            }));
            assert_eq!(b.reads.len(), at + 1);
        }
    }
}
#[test]
fn integrity_of_outputs_is_mandatory() {
    let row = reply(COINS)["entries"][0].clone();
    for (field, value) in [
        ("amount", json!(0)),
        ("amount", json!(-1)),
        ("amount", json!(1.25)),
        ("covenantId", json!("bad")),
        ("blockDaaScore", json!(3235)),
        ("scriptPublicKey", json!("bad")),
        ("isCoinbase", json!("true")),
    ] {
        let mut b = Browser::ready();
        assert!(!b.run(|i, v| if i == 4 {
            v["params"]["entries"][0]["utxoEntry"][field] = value.clone()
        }));
        assert_eq!(b.answers.len(), 2);
    }
    for variant in 0..6 {
        let mut b = Browser::ready();
        assert!(!b.run(|i, v| if i == 4 {
            match variant {
                0 => v["params"]["entries"] = json!([row, row]),
                1 => v["params"]["entries"][0]["address"] = json!(dummy(4)),
                2 => v["params"]["entries"][0]["outpoint"]["transactionId"] = json!("bad"),
                3 => {
                    v["params"]["entries"][0]["utxoEntry"]
                        .as_object_mut()
                        .unwrap()
                        .remove("covenantId");
                }
                4 => v["params"]["entries"] = Value::Array(vec![row.clone(); 2049]),
                _ => v["params"]["entries"] = Value::Null,
            }
        }));
        assert_eq!(b.answers.len(), 2);
    }
}
