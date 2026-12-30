//! One balance refresh per connection. Never relay an unparsed browser frame or a raw node response.
use kaspa_addresses::{Address, Prefix, Version};
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use std::collections::HashSet;

const NETWORK: &str = "testnet-14";
const VERSION: &str = "2.3.0-tn14.1";
const INFO: &str = "getServerInfo";
const DAG: &str = "getBlockDagInfo";
const COINS: &str = "getUtxosByAddresses";
const MAX_OUTPUTS: usize = 2048;
const MAX_AMOUNT: u64 = 2_100_000_000_000_000_000;

pub(crate) trait Channel {
    fn receive(&mut self) -> Option<String>;
    fn send(&mut self, data: String) -> Option<()>;
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope<'a> {
    id: u8,
    method: &'a str,
    #[serde(borrow)]
    params: &'a RawValue,
}

fn params<'a>(input: &'a str, id: u8, method: &str) -> Option<&'a str> {
    if !input.trim_start().starts_with('{') {
        return None;
    }
    let frame: Envelope = serde_json::from_str(input).ok()?;
    (frame.id == id && frame.method == method && frame.params.get().starts_with('{'))
        .then_some(frame.params.get())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    addresses: [String; 1],
}

fn require_empty(frame: &str, id: u8, method: &str) -> Option<()> {
    serde_json::from_str::<Empty>(params(frame, id, method)?)
        .ok()
        .map(|_| ())
}

fn address(frame: &str) -> Option<Address> {
    let lookup: Lookup = serde_json::from_str(params(frame, 3, COINS)?).ok()?;
    let text = &lookup.addresses[0];
    if text.len() != 71 || !text.starts_with("kaspatest:") || !text.is_ascii() {
        return None;
    }
    let a = Address::try_from(text.as_str()).ok()?;
    (a.prefix == Prefix::Testnet
        && a.version == Version::PubKey
        && a.payload.len() == 32
        && a.to_string() == *text)
        .then_some(a)
}

fn message(id: u8, method: &str, params: Value) -> String {
    json!({"id":id,"method":method,"params":params}).to_string()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Server {
    rpc_api_version: u16,
    rpc_api_revision: u16,
    server_version: String,
    network_id: String,
    has_utxo_index: bool,
    is_synced: bool,
    virtual_daa_score: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Dag {
    network: String,
    virtual_daa_score: u64,
}

pub(crate) struct Session<F: FnMut(String) -> Option<String>> {
    exchange: F,
    score: u64,
    next: u8,
}

impl<F: FnMut(String) -> Option<String>> Session<F> {
    pub(crate) fn new(exchange: F) -> Self {
        Self {
            exchange,
            score: 0,
            next: 0,
        }
    }

    fn call<T: serde::de::DeserializeOwned>(&mut self, method: &str, body: Value) -> Option<T> {
        self.next += 1;
        let reply = (self.exchange)(message(self.next, method, body))?;
        serde_json::from_str(params(&reply, self.next, method)?).ok()
    }

    fn advance(&mut self, n: u64) -> Option<()> {
        if n == 0 || n < self.score || (self.score != 0 && n - self.score > 300) {
            return None;
        }
        self.score = n;
        Some(())
    }

    fn info(&mut self) -> Option<Server> {
        let v: Server = self.call(INFO, json!({}))?;
        if v.network_id != NETWORK
            || !v.is_synced
            || !v.has_utxo_index
            || v.rpc_api_version != 1
            || v.rpc_api_revision != 1
            || v.server_version != VERSION
        {
            return None;
        }
        self.advance(v.virtual_daa_score)?;
        Some(v)
    }

    fn dag(&mut self) -> Option<Dag> {
        let v: Dag = self.call(DAG, json!({}))?;
        if v.network != NETWORK {
            return None;
        }
        self.advance(v.virtual_daa_score)?;
        Some(v)
    }

    pub(crate) fn check(&mut self) -> Option<()> {
        self.info()?;
        self.dag()?;
        Some(())
    }

    fn status(&mut self, browser: &mut impl Channel, start: u8) -> Option<()> {
        require_empty(&browser.receive()?, start, INFO)?;
        let info = self.info()?;
        browser.send(message(
            start,
            INFO,
            json!({
                "networkId":info.network_id, "serverVersion":info.server_version,
                "rpcApiVersion":info.rpc_api_version, "rpcApiRevision":info.rpc_api_revision,
                "isSynced":info.is_synced, "hasUtxoIndex":info.has_utxo_index,
                "virtualDaaScore":info.virtual_daa_score.to_string(),
            }),
        ))?;
        require_empty(&browser.receive()?, start + 1, DAG)?;
        let dag = self.dag()?;
        browser.send(message(
            start + 1,
            DAG,
            json!({"network":dag.network,"virtualDaaScore":dag.virtual_daa_score.to_string()}),
        ))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Outputs {
    entries: Vec<Row>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Row {
    address: String,
    outpoint: Point,
    utxo_entry: Coin,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Point {
    transaction_id: String,
    index: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Coin {
    amount: u64,
    script_public_key: String,
    block_daa_score: u64,
    is_coinbase: bool,
    // Required field. Only a literal null means an unbound coin.
    covenant_id: Value,
}

fn hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}

fn project(rows: Outputs, account: &Address, score: u64) -> Option<Value> {
    if rows.entries.len() > MAX_OUTPUTS {
        return None;
    }
    let expected = account.to_string();
    let script = format!(
        "000020{}ac",
        account
            .payload
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    );
    let mut seen = HashSet::new();
    let mut total = 0u64;
    let mut entries = Vec::with_capacity(rows.entries.len());
    for r in rows.entries {
        let c = r.utxo_entry;
        let p = r.outpoint;
        total = total.checked_add(c.amount)?;
        if r.address != expected
            || c.script_public_key != script
            || !hash(&p.transaction_id)
            || !seen.insert((p.transaction_id.clone(), p.index))
            || c.amount == 0
            || total > MAX_AMOUNT
            || c.block_daa_score == 0
            || c.block_daa_score > score
            || !(c.covenant_id.is_null() || c.covenant_id.as_str().is_some_and(hash))
        {
            return None;
        }
        entries.push(json!({"address":r.address,"outpoint":{"transactionId":p.transaction_id,"index":p.index},
            "utxoEntry":{"amount":c.amount.to_string(),"blockDaaScore":c.block_daa_score.to_string(),
            "isCoinbase":c.is_coinbase,"scriptPublicKey":c.script_public_key,"covenantId":c.covenant_id}}));
    }
    Some(json!({"entries":entries}))
}

pub(crate) fn refresh(
    browser: &mut impl Channel,
    exchange: impl FnMut(String) -> Option<String>,
) -> Option<()> {
    let mut node = Session::new(exchange);
    node.status(browser, 1)?;
    let owner = address(&browser.receive()?)?;
    // The node must still be ready when the address arrives, and afterwards
    // before even an empty balance can leave this process.
    node.check()?;
    let entries: Outputs = node.call(COINS, json!({"addresses":[owner.to_string()]}))?;
    node.check()?;
    let view = project(entries, &owner, node.score)?;
    browser.send(message(3, COINS, view))?;
    node.status(browser, 4)
}

#[cfg(test)]
#[path = "protocol_tests.rs"]
mod tests;
