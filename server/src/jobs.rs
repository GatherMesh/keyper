use crate::{
    control::fail,
    documents as docs,
    store::{digest, random_hex},
};
use anyhow::Result;
use axum::http::StatusCode;
use chrono::{Offset, TimeZone, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const LEASE_MS: i64 = 150_000;
const CANDIDATE_MS: i64 = 240_000;
const PARK_MS: i64 = 600_000;
const REQUEST_MARKERS: &[(&str, &str, &str)] = &[
    ("adoptRequested", "adopt", "__adopt__"),
    ("unlockRequested", "unlock", "__unlock__"),
    ("batteryRequested", "read_battery", "__battery__"),
    ("listCardsRequested", "list_ic_cards", "__ic_cards__"),
    ("listPasscodesRequested", "list_passcodes", "__passcodes__"),
    (
        "passageReadRequested",
        "read_passage_mode",
        "__passage_mode__",
    ),
    ("accessLogsRequested", "read_access_logs", "__access_logs__"),
    (
        "clearCredentialsRequested",
        "clear_credentials",
        "__clear_credentials__",
    ),
];
const SETTING_ACTIONS: &[&str] = &[
    "set_auto_lock",
    "set_passage_mode",
    "set_sound",
    "set_switch",
    "set_lamp",
    "set_sensitivity",
    "set_param",
    "read_features",
];

fn path(org: &str, coll: &str, id: &str) -> String {
    format!("orgs/{org}/{coll}/{id}")
}
fn collection(org: &str, coll: &str) -> String {
    format!("orgs/{org}/{coll}")
}
fn array(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}
fn map(value: &Value) -> BTreeMap<String, Value> {
    value
        .as_object()
        .map(|object| object.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default()
}
fn live(state: &Value, now: i64) -> bool {
    !state["lockedBy"].is_null() && docs::millis(&state["availableAt"]).unwrap_or(0) > now
}
fn pending(op: &Value) -> bool {
    op["state"] == "pending"
}
fn credential_action(action: &str) -> bool {
    action.starts_with("ensure_") || action.starts_with("remove_")
}
fn op_type(action: &str) -> &str {
    if action.ends_with("card") {
        "ic_card"
    } else if action.ends_with("fingerprint") {
        "fingerprint"
    } else {
        "passcode"
    }
}
fn type_suffix(kind: &str) -> &str {
    if kind == "ic_card" {
        "card"
    } else if kind == "fingerprint" {
        "fingerprint"
    } else {
        "passcode"
    }
}
fn op(op_id: &str, cred_id: &str, action: &str, payload: Value, mac: Value) -> Value {
    json!({"opId":op_id,"credId":cred_id,"action":action,"payload":payload,"ttlockId":mac,"state":"pending","attempts":0,"lastError":null,"result":null})
}
fn set_status(state: &mut Value, ops: &[Value]) {
    state["status"] = json!(if ops.iter().any(pending) {
        "pending"
    } else if ops.iter().any(|op| op["state"] == "parked") {
        "parked"
    } else {
        "done"
    });
    state["ops"] = json!(ops);
    state["updatedAt"] = docs::stamp(docs::now_ms());
}
fn base_state(mac: &str) -> Value {
    json!({"lockId":mac,"lockedBy":null,"attempt":0,"alertState":"ok","status":"done","actual":{"credentials":{}},"ops":[]})
}
fn read_state(db: &Connection, org: &str, mac: &str) -> Result<Value> {
    Ok(docs::get(db, &path(org, "lockState", mac))?.unwrap_or_else(|| base_state(mac)))
}
fn lapsed(cred: &Value, now: i64) -> bool {
    cred["type"] != "ic_card"
        && cred["type"] != "fingerprint"
        && docs::millis(&cred["validTo"]).is_some_and(|end| end <= now)
}
fn active(cred: &Value) -> bool {
    cred["status"] == "active"
}

pub fn reconcile(db: &Connection, org: &str, mac: &str) -> Result<()> {
    let Some(lock) = docs::get(db, &path(org, "locks", mac))? else {
        return Ok(());
    };
    if lock["static"] == true || lock["adopted"] == false {
        return Ok(());
    }
    let state_path = path(org, "lockState", mac);
    let previous = docs::get(db, &state_path)?;
    let mut state = previous.clone().unwrap_or_else(|| base_state(mac));
    let now = docs::now_ms();
    if live(&state, now) {
        return Ok(());
    }
    let mut old_ops = array(&state["ops"]);
    let rank: BTreeMap<_, _> = old_ops
        .iter()
        .enumerate()
        .filter_map(|(index, op)| op["opId"].as_str().map(|id| (id.to_owned(), index)))
        .collect();
    let mut deferred = array(&state["deferredOps"]);
    for op in deferred.drain(..) {
        old_ops.retain(|old| old["opId"] != op["opId"]);
        old_ops.push(op);
    }
    state["deferredOps"] = json!([]);
    let desired = map(&lock["desired"]["credentials"]);
    let mut actual = map(&state["actual"]["credentials"]);
    let mut removes = vec![];
    let mut ensures = vec![];
    for (id, cred) in &desired {
        let current = actual.get(id).cloned().unwrap_or(Value::Null);
        let present = cred["present"] == true
            && !docs::millis(&cred["validTo"]).is_some_and(|end| end <= now);
        let kind = cred["type"].as_str().unwrap_or("passcode");
        if present && !active(&current) {
            if kind == "fingerprint" {
                actual.insert(id.clone(),json!({"status":"active","type":kind,"value":cred["value"],"ttlockId":null,"confirmedBy":"reconciler:enrolled-at-lock","confirmedAt":docs::stamp(now)}));
            } else {
                ensures.push(op(&format!("{id}:ensure"),id,&format!("ensure_{}",type_suffix(kind)),json!({"value":cred["value"],"validFrom":cred["validFrom"],"validTo":cred["validTo"],"cycle":cred["cycle"]}),current["ttlockId"].clone()));
            }
        } else if !present && active(&current) {
            if lapsed(&current, now) {
                actual.insert(id.clone(),json!({"status":"absent","confirmedBy":"reconciler:lapsed","confirmedAt":docs::stamp(now)}));
            } else {
                removes.push(op(
                    &format!("{id}:remove"),
                    id,
                    &format!("remove_{}", type_suffix(kind)),
                    json!({"value":current.get("value").unwrap_or(&cred["value"])}),
                    current["ttlockId"].clone(),
                ));
            }
        }
    }
    for (id, current) in actual.clone() {
        if !active(&current) || desired.contains_key(&id) {
            continue;
        }
        if lapsed(&current, now) {
            actual.insert(id,json!({"status":"absent","confirmedBy":"reconciler:lapsed","confirmedAt":docs::stamp(now)}));
        } else {
            removes.push(op(
                &format!("{id}:remove"),
                &id,
                &format!(
                    "remove_{}",
                    type_suffix(current["type"].as_str().unwrap_or("passcode"))
                ),
                json!({"value":current["value"]}),
                current["ttlockId"].clone(),
            ));
        }
    }
    let mut ops: Vec<_> = old_ops
        .iter()
        .filter(|old| {
            !credential_action(old["action"].as_str().unwrap_or(""))
                && (pending(old) || old["state"] == "parked")
        })
        .cloned()
        .collect();
    for mut fresh in removes.into_iter().chain(ensures) {
        if let Some(old) = old_ops
            .iter()
            .find(|old| old["opId"] == fresh["opId"] && old["payload"] == fresh["payload"])
        {
            let hold = old["state"] == "parked"
                && (old["cancelled"] == true
                    || now - docs::millis(&old["parkedAt"]).unwrap_or(0) < PARK_MS);
            if hold || pending(old) {
                fresh = old.clone();
            }
        }
        ops.push(fresh);
    }
    for park in old_ops
        .into_iter()
        .filter(|o| o["state"] == "parked" && o["cancelled"] == true)
    {
        if !ops.iter().any(|o| o["opId"] == park["opId"]) {
            ops.push(park);
        }
    }
    // Keep retries behind other work within the same priority group, as the
    // previous report ordered them, and prioritise credential removals.
    ops.sort_by_key(|op| {
        let action = op["action"].as_str().unwrap_or("");
        let group = if action.starts_with("remove_") {
            1
        } else if action.starts_with("ensure_") {
            2
        } else {
            0
        };
        (
            group,
            rank.get(op["opId"].as_str().unwrap_or(""))
                .copied()
                .unwrap_or(usize::MAX),
        )
    });
    if ops.iter().any(pending)
        && (state["status"] != "pending"
            || !state["lockedBy"].is_null()
            || state["availableAt"].is_null())
    {
        state["availableAt"] = docs::stamp(now);
    }
    state["lockedBy"] = Value::Null;
    state["actual"]["credentials"] = json!(actual);
    set_status(&mut state, &ops);
    if let Some(previous) = previous {
        let changed_at = state["updatedAt"].clone();
        if let Some(previous_at) = previous.get("updatedAt") {
            state["updatedAt"] = previous_at.clone();
        } else {
            state
                .as_object_mut()
                .expect("state object")
                .remove("updatedAt");
        }
        if state == previous {
            return Ok(());
        }
        state["updatedAt"] = changed_at;
    } else if ops.is_empty()
        && state["actual"]["credentials"]
            .as_object()
            .is_none_or(|actual| actual.is_empty())
    {
        return Ok(());
    }
    docs::put(db, &state_path, &state)
}

fn queue_op(db: &Connection, org: &str, mac: &str, value: Value) -> Result<()> {
    let mut state = read_state(db, org, mac)?;
    let now = docs::now_ms();
    if live(&state, now) {
        let mut deferred = array(&state["deferredOps"]);
        deferred.retain(|old| old["opId"] != value["opId"]);
        deferred.push(value);
        state["deferredOps"] = json!(deferred);
    } else {
        let mut ops = array(&state["ops"]);
        ops.retain(|old| old["opId"] != value["opId"] && old["state"] != "done");
        ops.push(value);
        state["availableAt"] = docs::stamp(now);
        state["lockedBy"] = Value::Null;
        set_status(&mut state, &ops);
    }
    docs::put(db, &path(org, "lockState", mac), &state)
}

pub fn on_write(
    db: &Connection,
    written: &str,
    old: Option<&Value>,
    new: Option<&Value>,
) -> Result<()> {
    let parts: Vec<_> = written.split('/').collect();
    match parts.as_slice() {
        ["orgs", org, "locks", mac] => {
            let Some(lock) = new else {
                docs::delete(db, &path(org, "lockState", mac))?;
                docs::delete(db, &path(org, "lockSecrets", mac))?;
                return Ok(());
            };
            for (marker, action, cred_id) in REQUEST_MARKERS {
                if lock[*marker].is_null()
                    || old.is_some_and(|old| old[*marker] == lock[*marker])
                    || lock["static"] == true
                {
                    continue;
                }
                if (*action == "adopt" && lock["adopted"] == true)
                    || (*action != "adopt" && lock["adopted"] == false)
                {
                    continue;
                }
                queue_op(
                    db,
                    org,
                    mac,
                    op(action, cred_id, action, Value::Null, json!(mac)),
                )?;
            }
            reconcile(db, org, mac)?;
        }
        ["orgs", org, "locks", mac, request, _] => {
            let Some(new) = new else {
                return Ok(());
            };
            let mut outcome = json!({"processedAt":docs::stamp(docs::now_ms()),"resolved":true});
            let lock_path = path(org, "locks", mac);
            let lock = docs::get(db, &lock_path)?.unwrap_or(Value::Null);
            if *request == "settingsRequests" {
                let action = new["action"].as_str().unwrap_or("");
                let value = new["value"].as_str();
                if !SETTING_ACTIONS.contains(&action)
                    || value.is_none()
                    || lock.is_null()
                    || lock["adopted"] == false
                    || lock["static"] == true
                {
                    outcome["error"] = json!("invalid action/value or lock not adopted");
                } else {
                    let value = value.unwrap_or("");
                    let op_id = if action == "set_param" {
                        format!("{action}:{}", value.split(':').next().unwrap_or(""))
                    } else {
                        action.to_owned()
                    };
                    queue_op(
                        db,
                        org,
                        mac,
                        op(
                            &op_id,
                            "__settings__",
                            action,
                            json!({"value":value}),
                            json!(mac),
                        ),
                    )?;
                }
            } else {
                let mut state = read_state(db, org, mac)?;
                let mut ops = array(&state["ops"]);
                let current = ops.iter_mut().find(|op| op["opId"] == new["opId"]);
                if live(&state, docs::now_ms()) {
                    outcome["error"] = json!("Lock job is in flight; try again after the lease");
                } else if let Some(op) = current {
                    let cred_id = op["credId"].as_str().unwrap_or("").to_owned();
                    let action = op["action"].as_str().unwrap_or("").to_owned();
                    if *request == "opCancels" {
                        op["state"] = json!("parked");
                        op["cancelled"] = json!(true);
                        op["cancelledAt"] = docs::stamp(docs::now_ms());
                        op["lastError"] = json!(
                            new["reason"]
                                .as_str()
                                .unwrap_or("Cancelled by administrator")
                        );
                        if credential_action(&action) {
                            // Keep known physical state for failed removals. Cancelling an
                            // ensure revokes intent but must not forget a still-active credential.
                            let mut lock = lock.clone();
                            docs::assign(
                                &mut lock,
                                &format!("desired.credentials.{cred_id}"),
                                json!({"$transform":"delete"}),
                            );
                            docs::put(db, &lock_path, &lock)?;
                        }
                    } else if *request == "opRetries" {
                        op["state"] = json!("pending");
                        op["attempts"] = json!(0);
                        op["cancelled"] = json!(false);
                        op["lastError"] = Value::Null;
                        if action.starts_with("ensure_") {
                            let mut lock = lock.clone();
                            let mut desired = op["payload"].clone();
                            desired["type"] = json!(op_type(&action));
                            desired["present"] = json!(true);
                            docs::assign(
                                &mut lock,
                                &format!("desired.credentials.{cred_id}"),
                                desired,
                            );
                            docs::put(db, &lock_path, &lock)?;
                        }
                    }
                    set_status(&mut state, &ops);
                    state["availableAt"] = docs::stamp(docs::now_ms());
                    state["lockedBy"] = Value::Null;
                    docs::put(db, &path(org, "lockState", mac), &state)?;
                } else {
                    outcome["error"] = json!("op not found");
                }
            }
            if outcome["error"].is_string() {
                outcome["resolved"] = json!(false);
            }
            docs::patch(db, written, &outcome)?;
        }
        ["orgs", org, "apiKeys", key]
            if old.and_then(|old| old["key"].as_str())
                != new.and_then(|new| new["key"].as_str()) =>
        {
            db.execute("DELETE FROM gateways WHERE client_id IN (SELECT client_id FROM gateway_bindings WHERE org_id=?1 AND key_id=?2)",params![org,key])?;
        }
        _ => {}
    }
    Ok(())
}

pub fn wake_org(db: &Connection, org: &str) -> Result<()> {
    db.execute("UPDATE gateways SET wake_seq=wake_seq+1 WHERE client_id IN (SELECT client_id FROM gateway_bindings WHERE org_id=?)", [org])?;
    Ok(())
}

pub fn normalize_mac(value: &Value) -> Option<String> {
    let raw = value.as_str()?;
    let letters: String = raw.chars().filter(|c| *c != ':' && *c != '-').collect();
    if letters.len() != 12 || !letters.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(
        letters
            .as_bytes()
            .chunks(2)
            .map(|part| String::from_utf8_lossy(part).to_uppercase())
            .collect::<Vec<_>>()
            .join(":"),
    )
}

pub fn key_org(db: &Connection, key: &str) -> Result<Option<(String, String)>> {
    let row: Option<String> = db.query_row("SELECT path FROM documents WHERE parent LIKE 'orgs/%/apiKeys' AND json_extract(data,'$.key')=? LIMIT 1", [key], |r|r.get(0)).optional()?;
    Ok(row.and_then(|path| {
        let parts: Vec<_> = path.split('/').collect();
        if parts.len() == 4 {
            Some((parts[1].to_owned(), parts[3].to_owned()))
        } else {
            None
        }
    }))
}

pub fn bind_gateway(
    db: &Connection,
    org: &str,
    key_id: &str,
    gateway_id: &str,
    key: &str,
) -> Result<String> {
    let found: Option<(String, String)> = db
        .query_row(
            "SELECT client_id,key_id FROM gateway_bindings WHERE org_id=?1 AND gateway_id=?2",
            params![org, gateway_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((client, prior_key)) = found {
        if prior_key == key_id {
            return Ok(client);
        }
        db.execute("DELETE FROM gateways WHERE client_id=?", [client])?;
    }
    let client = random_hex()?;
    // The legacy broker authenticates by gateway id + key hash. Use a per-device
    // internal id; the public gateway id remains tenant-scoped in the binding.
    let internal = format!("{}:{}", org, gateway_id);
    let hash = digest(key.as_bytes());
    // Multiple gateways may share one organisation key. Store a digest bound to
    // the gateway so the unique legacy key column remains valid.
    let bound = digest([hash.as_slice(), internal.as_bytes()].concat().as_slice());
    db.execute(
        "INSERT INTO gateways(id,key_hash,client_id) VALUES(?1,?2,?3)",
        params![internal, bound, client],
    )?;
    db.execute(
        "INSERT INTO gateway_bindings(client_id,org_id,gateway_id,key_id) VALUES(?1,?2,?3,?4)",
        params![client, org, gateway_id, key_id],
    )?;
    Ok(client)
}

fn timezone(db: &Connection, org: &str) -> Result<chrono_tz::Tz> {
    let doc = docs::get(db, &format!("orgs/{org}"))?.unwrap_or(Value::Null);
    Ok(doc["timezone"]
        .as_str()
        .and_then(|tz| tz.parse().ok())
        .unwrap_or(chrono_tz::Australia::Brisbane))
}
fn offset(tz: chrono_tz::Tz, ms: i64) -> i32 {
    tz.timestamp_millis_opt(ms)
        .single()
        .map(|date| date.offset().fix().local_minus_utc() / 60)
        .unwrap_or(0)
}
fn creds(db: &Connection, org: &str, mac: &str) -> Result<Value> {
    let Some(secret) = docs::get(db, &path(org, "lockSecrets", mac))? else {
        return Ok(Value::Null);
    };
    Ok(
        json!({"aesKeyHex":secret["aesKeyHex"],"adminPs":secret["adminPs"],"unlockKey":secret["unlockKey"],"protocolType":secret["protocolType"],"subVersion":secret["subVersion"],"scene":secret["scene"],"groupId":secret["groupId"],"orgId":secret["orgId"]}),
    )
}

pub fn poll(
    db: &Connection,
    org: &str,
    gateway: &str,
    key_id: &str,
    body: &Value,
    via: Option<&str>,
) -> Result<Value> {
    if body["profileProbe"] == true {
        return Ok(json!({"profileProbe":true,"gatewayId":gateway,"jobs":[]}));
    }
    let now = docs::now_ms();
    let stamp = docs::stamp(now);
    let config = docs::get(db, &path(org, "config", "gateway"))?.unwrap_or(Value::Null);
    let floor = config["claimRssiFloor"]
        .as_i64()
        .unwrap_or(-90)
        .clamp(-127, 0);
    let max_ops = config["opsPerJob"].as_u64().unwrap_or(10).clamp(1, 100) as usize;
    let tz = timezone(db, org)?;
    let scans = array(&body["sightings"]);
    let gw_path = path(org, "gateways", gateway);
    let mut gw = docs::get(db, &gw_path)?.unwrap_or_else(|| json!({"id":gateway,"name":gateway}));
    let tele = &body["gateway"];
    for field in [
        "rssi",
        "ssid",
        "bssid",
        "ip",
        "fw",
        "board",
        "heap",
        "heapBlock",
        "heapMin",
        "resetReason",
        "staticIp",
        "mac",
        "serverProfile",
        "standaloneBase",
        "meshMode",
        "meshChannel",
        "meshFailover",
    ] {
        if let Some(value) = tele.get(field) {
            gw[field] = value.clone();
        }
    }
    if let Some(up) = tele.get("uptime") {
        gw["up"] = up.clone();
    }
    if let Some(via) = via {
        gw["meshMode"] = json!("mesh_only");
        gw["meshVia"] = json!(via);
        let parents = array(&gw["meshLinkParents"]);
        let mut paths = vec![];
        for entry in array(&tele["meshPaths"]).into_iter().take(3) {
            if parents.contains(&entry["id"])
                && entry["channel"]
                    .as_u64()
                    .is_some_and(|value| (1..=13).contains(&value))
            {
                paths.push(entry);
            }
        }
        gw["meshPaths"] = json!(paths);
        gw.as_object_mut().expect("object").remove("bssid");
    } else {
        gw.as_object_mut().expect("object").remove("meshVia");
        gw.as_object_mut().expect("object").remove("meshPaths");
    }
    gw["lastSeen"] = stamp.clone();
    gw["lastSeenAt"] = stamp.clone();
    gw["mqttConnected"] = json!(tele["mqttConnected"] == true);
    gw["profileKeyId"] = json!(key_id);
    if body["wake"] != true {
        gw["seenCount"] = json!(scans.len());
    }
    let gateway_ops = array(&gw["pendingOps"]);
    gw["pendingOps"] = json!([]);
    docs::put(db, &gw_path, &gw)?;
    for sighting in scans {
        let Some(mac) = normalize_mac(&sighting["mac"]) else {
            continue;
        };
        let Some(rssi) = sighting["rssi"].as_i64() else {
            continue;
        };
        if !(-127..=0).contains(&rssi) {
            continue;
        }
        let lock_path = path(org, "locks", &mac);
        let mut lock = docs::get(db, &lock_path)?.unwrap_or_else(
            || json!({"id":mac,"name":mac,"mac":mac,"adopted":false,"discoveredAt":stamp}),
        );
        if let Some(name) = sighting["name"].as_str().filter(|name| !name.is_empty()) {
            lock["bleName"] = json!(name);
        }
        if lock["adopted"] == false && sighting["settingMode"].is_boolean() {
            lock["settingMode"] = sighting["settingMode"].clone();
        }
        docs::put(db, &lock_path, &lock)?;
        let mut state = read_state(db, org, &mac)?;
        state["lastSeen"] = stamp.clone();
        state["alertState"] = json!("ok");
        docs::assign(
            &mut state,
            &format!("sightings.{gateway}"),
            json!({"at":stamp,"rssi":rssi}),
        );
        let mut candidates = array(&state["candidates"]);
        candidates.retain(|candidate| candidate != gateway);
        if rssi >= floor {
            candidates.push(json!(gateway));
        }
        state["candidates"] = json!(candidates);
        docs::put(db, &path(org, "lockState", &mac), &state)?;
        reconcile(db, org, &mac)?;
    }
    let mut states = docs::list(db, &collection(org, "lockState"))?;
    states.sort_by_key(|row| docs::millis(&row.data["availableAt"]).unwrap_or(now));
    let mut jobs = vec![];
    // One outstanding lease per gateway. An interrupted poll can expire normally.
    if !states
        .iter()
        .any(|row| row.data["lockedBy"] == gateway && live(&row.data, now))
    {
        for row in states {
            let mut state = row.data;
            if state["status"] != "pending"
                || live(&state, now)
                || docs::millis(&state["availableAt"]).unwrap_or(0) > now
            {
                continue;
            }
            let sighting = &state["sightings"][gateway];
            if docs::millis(&sighting["at"]).unwrap_or(0) < now - CANDIDATE_MS
                || sighting["rssi"].as_i64().unwrap_or(-128) < floor
            {
                continue;
            }
            let mac = docs::id(&row.path);
            let secrets = creds(db, org, mac)?;
            let mut ops: Vec<_> = array(&state["ops"]).into_iter().filter(pending).collect();
            if secrets.is_null() {
                ops.retain(|op| op["action"] == "adopt");
            }
            if ops.is_empty() {
                continue;
            }
            ops.truncate(max_ops);
            state["lockedBy"] = json!(gateway);
            state["availableAt"] = docs::stamp(now + LEASE_MS);
            state["attempt"] = json!(state["attempt"].as_i64().unwrap_or(0) + 1);
            state["leasedOps"] = json!(ops.iter().map(|op| op["opId"].clone()).collect::<Vec<_>>());
            docs::put(db, &row.path, &state)?;
            for op in &mut ops {
                for (field, offset_field) in [
                    ("validFrom", "validFromOffsetMinutes"),
                    ("validTo", "validToOffsetMinutes"),
                ] {
                    if let Some(ms) = docs::millis(&op["payload"][field]) {
                        op["payload"][offset_field] = json!(offset(tz, ms));
                    }
                }
            }
            jobs.push(json!({"lockId":mac,"mac":mac,"attempt":state["attempt"],"utcOffsetMinutes":offset(tz,now),"leaseExpiresAt":Utc.timestamp_millis_opt(now+LEASE_MS).single().unwrap().to_rfc3339(),"creds":secrets,"ops":ops}));
            break;
        }
    }
    Ok(
        json!({"gatewayId":gateway,"leaseTtlSeconds":LEASE_MS/1000,"claimed":jobs.len(),"utcOffsetMinutes":offset(tz,now),"gatewayOps":gateway_ops,"jobs":jobs}),
    )
}

pub fn renew(db: &Connection, org: &str, gateway: &str, body: &Value) -> Result<Value> {
    let mac = body["lockId"].as_str().unwrap_or("");
    let p = path(org, "lockState", mac);
    let mut state = docs::get(db, &p)?.unwrap_or(Value::Null);
    let now = docs::now_ms();
    if state["lockedBy"] != gateway || !live(&state, now) {
        return fail(StatusCode::CONFLICT, "Not the lease holder");
    }
    state["availableAt"] = docs::stamp(now + LEASE_MS);
    docs::put(db, &p, &state)?;
    Ok(
        json!({"ok":true,"leaseExpiresAt":Utc.timestamp_millis_opt(now+LEASE_MS).single().unwrap().to_rfc3339()}),
    )
}

fn feature_value(raw: &str) -> String {
    if raw.len() < 10
        || !(raw.len() - 2).is_multiple_of(8)
        || !raw.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return String::new();
    }
    let value = raw.as_bytes()[2..]
        .chunks(8)
        .rev()
        .map(|word| String::from_utf8_lossy(word).to_string())
        .collect::<String>();
    let value = value.trim_start_matches('0').to_uppercase();
    if value.is_empty() { "0".into() } else { value }
}
fn apply_setting(lock: &mut Value, action: &str, value: &Value, stamp: &Value) {
    let text = value.as_str().unwrap_or("");
    let numeric = text.parse::<i64>().unwrap_or(0);
    let change = match action {
        "set_auto_lock" => json!({"autoLockSeconds":numeric}),
        "set_passage_mode" => json!({"passageMode":text!="0","passageWindows":text}),
        "set_sound" => json!({"soundVolume":numeric}),
        "set_switch" => {
            json!({"privacyLock":text.starts_with('1'),"resetButton":text.as_bytes().get(1)==Some(&b'1')})
        }
        "set_lamp" => json!({"lampSeconds":numeric}),
        "set_sensitivity" => json!({"sensitivity":numeric}),
        "set_param" => {
            if let Some((id, values)) = text.split_once(':') {
                json!({"params":{(id):values}})
            } else {
                json!({})
            }
        }
        _ => json!({}),
    };
    let mut settings = docs::apply(&lock["settings"], &change, true, false).unwrap_or(change);
    settings["updatedAt"] = stamp.clone();
    lock["settings"] = settings;
}

pub fn report(db: &Connection, org: &str, gateway: &str, body: &Value) -> Result<Value> {
    let mac = body["lockId"].as_str().unwrap_or("");
    let state_path = path(org, "lockState", mac);
    let mut state = docs::get(db, &state_path)?.unwrap_or(Value::Null);
    let now = docs::now_ms();
    let stamp = docs::stamp(now);
    if state["lockedBy"] != gateway || !live(&state, now) {
        return fail(StatusCode::CONFLICT, "Not the lease holder");
    }
    let lock_path = path(org, "locks", mac);
    let mut lock = docs::get(db, &lock_path)?.unwrap_or(Value::Null);
    if lock.is_null() {
        return fail(StatusCode::NOT_FOUND, "Lock not found");
    }
    let mut actual = map(&state["actual"]["credentials"]);
    let mut ops = array(&state["ops"]);
    let leased = array(&state["leasedOps"]);
    let mut handled = BTreeSet::new();
    let mut failed = BTreeSet::new();
    let mut log = vec![];
    let mut more_logs = false;
    let unreachable = body["unreachable"] == true;
    for result in array(&body["results"]) {
        let Some(id) = result["opId"].as_str() else {
            continue;
        };
        if !leased.contains(&json!(id)) || !handled.insert(id.to_owned()) {
            continue;
        }
        let Some(op) = ops.iter_mut().find(|op| op["opId"] == id && pending(op)) else {
            continue;
        };
        let action = op["action"].as_str().unwrap_or("").to_owned();
        let cred_id = op["credId"].as_str().unwrap_or("").to_owned();
        let data = &result["result"];
        let mut ok = result["ok"] == true && !unreachable;
        let mut last_error = result["error"]
            .as_str()
            .unwrap_or("Operation failed")
            .to_owned();
        if ok {
            match action.as_str() {
                "adopt" => {
                    if !data["aesKeyHex"]
                        .as_str()
                        .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                        || data["adminPs"].as_u64().is_none_or(|v| v > u32::MAX as u64)
                        || data["unlockKey"]
                            .as_u64()
                            .is_none_or(|v| v > u32::MAX as u64)
                    {
                        ok = false;
                        last_error = "Adopt result missing valid credentials".into();
                    } else {
                        let mut secret = json!({"aesKeyHex":data["aesKeyHex"],"adminPs":data["adminPs"],"unlockKey":data["unlockKey"],"protocolType":5,"subVersion":3,"scene":1,"groupId":1,"orgId":1,"adoptedBy":gateway,"adoptedAt":stamp});
                        for field in [
                            "protocolType",
                            "subVersion",
                            "scene",
                            "groupId",
                            "orgId",
                            "features",
                        ] {
                            if let Some(value) = data.get(field) {
                                secret[field] = value.clone();
                            }
                        }
                        docs::put(db, &path(org, "lockSecrets", mac), &secret)?;
                        lock["adopted"] = json!(true);
                        lock["adoptedAt"] = stamp.clone();
                        lock["featureValue"] =
                            json!(feature_value(data["features"].as_str().unwrap_or("")));
                        if let Some(map) = lock.as_object_mut() {
                            map.remove("adoptRequested");
                            map.remove("deletedAt");
                        }
                        actual.clear();
                    }
                }
                "read_features" => {
                    let features = data["features"].as_str().unwrap_or("");
                    let value = feature_value(features);
                    if value.is_empty() {
                        ok = false;
                        last_error = "Invalid feature bytes".into();
                    } else {
                        lock["featureValue"] = json!(value);
                        lock["featuresAt"] = stamp.clone();
                        docs::patch(
                            db,
                            &path(org, "lockSecrets", mac),
                            &json!({"features":features}),
                        )?;
                    }
                }
                "read_battery" => {
                    if let Some(battery) =
                        data["battery"].as_i64().filter(|b| (0..=100).contains(b))
                    {
                        lock["battery"] = json!(battery);
                        lock["batteryAt"] = stamp.clone();
                        let mut history = array(&lock["batteryHistory"]);
                        history.push(json!({"at":stamp,"level":battery}));
                        if history.len() > 180 {
                            history.drain(..history.len() - 180);
                        }
                        lock["batteryHistory"] = json!(history);
                    }
                }
                "list_ic_cards" => {
                    lock["icCards"] = json!(array(&data["cards"]));
                    lock["icCardsAt"] = stamp.clone();
                }
                "list_passcodes" => {
                    lock["pinCodes"] = json!(array(&data["passcodes"]));
                    lock["pinCodesAt"] = stamp.clone();
                }
                "read_passage_mode" => {
                    lock["passageActual"] = json!({"raw":data["passageRaw"].as_str().unwrap_or(""),"windows":array(&data["passage"]),"at":stamp});
                }
                "read_access_logs" => {
                    let records = array(&data["records"]);
                    more_logs = data["more"] == true;
                    let count = write_access_logs(db, org, mac, &lock, &records)?;
                    lock["accessLogsAt"] = stamp.clone();
                    lock["accessLogsLastCount"] = json!(count);
                }
                "clear_credentials" => actual.clear(),
                "unlock" => {}
                action if action.starts_with("set_") => {
                    apply_setting(&mut lock, action, &op["payload"]["value"], &stamp)
                }
                action if credential_action(action) => {
                    let kind = op_type(action);
                    let mut confirmed = json!({"status":if action.starts_with("remove_"){"absent"}else{"active"},"type":kind,"ttlockId":mac,"confirmedBy":gateway,"confirmedAt":stamp});
                    if action.starts_with("ensure_") {
                        confirmed["value"] = op["payload"]["value"].clone();
                        if kind == "passcode" {
                            confirmed["validFrom"] = op["payload"]["validFrom"].clone();
                            confirmed["validTo"] = op["payload"]["validTo"].clone();
                        }
                    }
                    actual.insert(cred_id, confirmed);
                }
                _ => {
                    ok = false;
                    last_error = "Unknown operation".into();
                }
            }
        }
        if ok {
            op["state"] = json!("done");
            op["lastError"] = Value::Null;
            op["result"] = if action == "adopt" {
                json!({"ok":true})
            } else {
                data.clone()
            };
        } else {
            failed.insert(id.to_owned());
            op["lastError"] = json!(last_error);
            if !unreachable {
                let attempts = op["attempts"].as_i64().unwrap_or(0) + 1;
                op["attempts"] = json!(attempts);
                if attempts >= 5 || result["code"] == 0 {
                    op["state"] = json!("parked");
                    op["parkedAt"] = stamp.clone();
                }
            }
        }
        log.push(json!({"opId":id,"ok":ok,"state":op["state"],"attempts":op["attempts"],"error":op["lastError"],"code":result["code"]}));
    }
    // A partial response or transport failure must back off, while untried work
    // can progress promptly after a successful session.
    let unreported = leased
        .iter()
        .any(|id| id.as_str().is_some_and(|id| !handled.contains(id)));
    let attempt = state["attempt"].as_i64().unwrap_or(1);
    ops.sort_by_key(|op| pending(op) && failed.contains(op["opId"].as_str().unwrap_or("")));
    state["actual"]["credentials"] = json!(actual);
    state["lockedBy"] = Value::Null;
    state["leasedOps"] = json!([]);
    let delay = if unreachable
        || unreported
        || (!failed.is_empty()
            && !ops
                .iter()
                .any(|op| pending(op) && !failed.contains(op["opId"].as_str().unwrap_or(""))))
    {
        30_000 * (1_i64 << attempt.clamp(0, 5)).min(20)
    } else {
        0
    };
    state["availableAt"] = docs::stamp(now + delay);
    if delay == 0 {
        state["attempt"] = json!(0);
    }
    set_status(&mut state, &ops);
    docs::put(db, &lock_path, &lock)?;
    docs::put(db, &state_path, &state)?;
    docs::put(
        db,
        &format!("{state_path}/attempts/{}", random_hex()?),
        &json!({"at":stamp,"gatewayId":gateway,"attempt":attempt,"jobStatusAfter":state["status"],"ops":log}),
    )?;
    if more_logs {
        queue_op(
            db,
            org,
            mac,
            op(
                "read_access_logs",
                "__access_logs__",
                "read_access_logs",
                Value::Null,
                json!(mac),
            ),
        )?;
    }
    reconcile(db, org, mac)?;
    Ok(
        json!({"ok":true,"status":state["status"],"ops":ops.iter().map(|op|json!({"opId":op["opId"],"state":op["state"],"attempts":op["attempts"]})).collect::<Vec<_>>()}),
    )
}

fn write_access_logs(
    db: &Connection,
    org: &str,
    mac: &str,
    lock: &Value,
    records: &[Value],
) -> Result<usize> {
    let types: Value = serde_json::from_str(include_str!("record_types.json"))?;
    let mut names = BTreeMap::new();
    for row in docs::list(db, &collection(org, "accessCodes"))? {
        if let (Some(code), Some(name)) = (row.data["code"].as_str(), row.data["name"].as_str()) {
            names.insert(code.to_owned(), name.to_owned());
        }
    }
    for row in docs::list(db, &collection(org, "accessCards"))? {
        if let (Some(uid), Some(name)) = (row.data["uid"].as_u64(), row.data["name"].as_str()) {
            names.insert(uid.to_string(), name.to_owned());
        }
    }
    let mut count = 0;
    for record in records {
        let (Some(at), Some(kind)) = (record["at"].as_i64(), record["type"].as_i64()) else {
            continue;
        };
        let who = record["who"].as_str().unwrap_or("");
        let key = hex::encode(digest(format!("{mac}:{at}:{kind}:{who}").as_bytes()));
        let kind_info = &types[kind.to_string()];
        let default = format!("Unknown event (type {kind})");
        let mut data = json!({"id":key,"lockId":mac,"lock":lock["name"].as_str().unwrap_or(mac),"zone":lock["zone"].as_str().unwrap_or("—"),"at":docs::stamp(at.saturating_mul(1000)),"credential":who,"recordType":kind,"method":kind_info["method"].as_str().unwrap_or("system"),"result":kind_info["result"].as_str().unwrap_or("info"),"action":kind_info["action"].as_str().unwrap_or(&default),"user":names.get(who).map(String::as_str).unwrap_or(if who.is_empty(){"—"}else{who})});
        for field in ["battery", "recordId"] {
            if record[field].is_number() {
                data[field] = record[field].clone();
            }
        }
        docs::put(db, &path(org, "logs", &key), &data)?;
        count += 1;
    }
    Ok(count)
}

pub fn queue_server_profile(db: &Connection, org: &str, body: &Value) -> Result<Value> {
    let gateway = body["gatewayId"].as_str().unwrap_or("");
    let key_id = body["keyId"].as_str().unwrap_or("");
    let action = body["action"].as_str().unwrap_or("");
    let base = body["base"].as_str().unwrap_or("");
    if !crate::store::valid_id(gateway)
        || !crate::store::valid_id(key_id)
        || !matches!(action, "test" | "switch")
        || !valid_base(base)
    {
        return fail(
            StatusCode::BAD_REQUEST,
            "Choose a gateway, source key and HTTPS API base",
        );
    }
    let key = body["key"].as_str().unwrap_or("");
    let ca = body["ca"].as_str().unwrap_or("");
    if action == "test"
        && (key.is_empty()
            || key.len() > 256
            || !key.bytes().all(|b| (33..=126).contains(&b))
            || key_org(db, key)?.is_some()
            || (!ca.is_empty()
                && (ca.len() > 3072
                    || !ca.starts_with("-----BEGIN CERTIFICATE-----")
                    || !ca.trim_end().ends_with("-----END CERTIFICATE-----"))))
    {
        return fail(
            StatusCode::BAD_REQUEST,
            "Supply a separate target key and an optional PEM CA certificate",
        );
    }
    let gateway_path = path(org, "gateways", gateway);
    let data = docs::get(db, &gateway_path)?.unwrap_or(Value::Null);
    if data["serverProfile"] != "firebase"
        || data["profileKeyId"] != key_id
        || data["meshMode"] != "wifi"
        || data["settings"]["meshMode"]
            .as_str()
            .is_some_and(|mode| mode != "wifi")
        || (action == "switch" && data["standaloneBase"] != base)
    {
        return fail(
            StatusCode::CONFLICT,
            "Check the gateway profile, direct WiFi and installed API key",
        );
    }
    let prior = &data["profileRequest"];
    if matches!(prior["status"].as_str(), Some("queued" | "checking"))
        && docs::millis(&prior["expiresAt"]).unwrap_or(0) > docs::now_ms()
    {
        return fail(
            StatusCode::CONFLICT,
            "A server request is already in progress",
        );
    }
    let id = random_hex()?;
    let expires = docs::stamp(docs::now_ms() + 300000);
    let mut transfer =
        json!({"id":id,"keyId":key_id,"action":action,"base":base,"expiresAt":expires});
    if action == "test" {
        transfer["key"] = json!(key);
        transfer["ca"] = json!(ca);
    }
    docs::put(db, &path(org, "serverTransfers", gateway), &transfer)?;
    docs::patch(
        db,
        &gateway_path,
        &json!({"pendingOps":{"$transform":"union","values":["server_profile"]},"profileRequest":{"id":id,"action":action,"base":base,"expiresAt":expires,"status":"queued"}}),
    )?;
    wake_org(db, org)?;
    Ok(json!({"id":id}))
}
fn valid_base(base: &str) -> bool {
    if base.len() > 256 {
        return false;
    }
    let Some(rest) = base.strip_prefix("https://") else {
        return false;
    };
    let mut parts = rest.split('/');
    let authority = parts.next().unwrap_or("");
    let (host, port) = authority
        .split_once(':')
        .map(|(h, p)| (h, Some(p)))
        .unwrap_or((authority, None));
    !host.is_empty()
        && !host.starts_with('.')
        && !host.ends_with('.')
        && !host.contains("..")
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        && port.is_none_or(|p| p.parse::<u16>().is_ok_and(|p| p != 0))
        && parts.all(|p| {
            !p.is_empty()
                && p != "."
                && p != ".."
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'~'))
        })
}
pub fn server_profile(
    db: &Connection,
    org: &str,
    gateway: &str,
    key_id: &str,
    body: &Value,
) -> Result<Value> {
    let gateway_path = path(org, "gateways", gateway);
    let mut data = docs::get(db, &gateway_path)?.unwrap_or(Value::Null);
    let request = data["profileRequest"].clone();
    let transfer_path = path(org, "serverTransfers", gateway);
    if data["profileKeyId"] != key_id
        || data["meshMode"] != "wifi"
        || data["serverProfile"] != "firebase"
    {
        return fail(StatusCode::FORBIDDEN, "Direct gateway required");
    }
    if !body["id"].is_null() {
        if body["id"] != request["id"]
            || request["status"] != "checking"
            || !body["ok"].is_boolean()
        {
            return fail(StatusCode::CONFLICT, "Obsolete profile result");
        }
        let ok = body["ok"] == true;
        data["profileRequest"]["status"] = json!(if !ok {
            "failed"
        } else if request["action"] == "test" {
            "saved"
        } else {
            "switching"
        });
        if ok && request["action"] == "test" {
            data["standaloneBase"] = request["base"].clone();
        }
        docs::put(db, &gateway_path, &data)?;
        return Ok(json!({"ok":true}));
    }
    let transfer = docs::get(db, &transfer_path)?.unwrap_or(Value::Null);
    if transfer["keyId"] != key_id
        || transfer["id"] != request["id"]
        || docs::millis(&transfer["expiresAt"]).unwrap_or(0) <= docs::now_ms()
    {
        return fail(StatusCode::FORBIDDEN, "Profile request unavailable");
    }
    docs::delete(db, &transfer_path)?;
    data["profileRequest"]["status"] = json!("checking");
    docs::put(db, &gateway_path, &data)?;
    let mut out = json!({"id":transfer["id"],"action":transfer["action"],"base":transfer["base"]});
    if transfer["action"] == "test" {
        out["key"] = transfer["key"].clone();
        out["ca"] = transfer["ca"].clone();
    }
    Ok(out)
}

pub fn sweep(db: &Connection) -> Result<()> {
    use chrono::Timelike;
    let now = docs::now_ms();
    let stamp = docs::stamp(now);
    for org in docs::list(db, "orgs")? {
        let id = docs::id(&org.path);
        let local = Utc::now().with_timezone(&timezone(db, id)?);
        let date = local.format("%Y-%m-%d").to_string();
        let daily_path = path(id, "maintenance", "dailySync");
        let daily = docs::get(db, &daily_path)?.unwrap_or(Value::Null);
        let battery_due = local.hour() >= 3 && daily["date"] != date;
        let log_path = path(id, "config", "accessLogs");
        let log_config = docs::get(db, &log_path)?.unwrap_or(Value::Null);
        let hours = log_config["intervalHours"].as_f64().unwrap_or(0.0);
        let logs_due = hours > 0.0
            && now - docs::millis(&log_config["lastSweepAt"]).unwrap_or(0)
                >= (hours * 3600000.0) as i64;
        for lock in docs::list(db, &collection(id, "locks"))? {
            let mac = docs::id(&lock.path);
            let state_path = path(id, "lockState", mac);
            let mut state = read_state(db, id, mac)?;
            if lock.data["adopted"] == false
                && lock.data["deletedAt"].is_null()
                && !live(&state, now)
                && docs::millis(&state["lastSeen"])
                    .or(docs::millis(&lock.data["discoveredAt"]))
                    .unwrap_or(now)
                    < now - 300000
            {
                docs::delete(db, &lock.path)?;
                docs::delete(db, &state_path)?;
                continue;
            }
            if lock.data["static"] == true {
                continue;
            }
            let stale = docs::millis(&state["lastSeen"])
                .or(docs::millis(&state["updatedAt"]))
                .is_some_and(|at| now - at > 3600000);
            if stale && state["alertState"] != "unreachable" {
                let pending = array(&state["ops"])
                    .iter()
                    .filter(|op| op["state"] == "pending")
                    .count();
                state["alertState"] = json!("unreachable");
                state["alertSeverity"] = json!(if pending > 0 { "critical" } else { "warning" });
                state["alertAt"] = stamp.clone();
                state["alertPendingOps"] = json!(pending);
                docs::put(db, &state_path, &state)?;
            }
            if lock.data["adopted"] == true
                && docs::get(db, &path(id, "lockSecrets", mac))?.is_some()
            {
                if battery_due {
                    queue_op(
                        db,
                        id,
                        mac,
                        op(
                            "read_battery",
                            "__battery__",
                            "read_battery",
                            Value::Null,
                            json!(mac),
                        ),
                    )?;
                }
                if logs_due {
                    queue_op(
                        db,
                        id,
                        mac,
                        op(
                            "read_access_logs",
                            "__access_logs__",
                            "read_access_logs",
                            Value::Null,
                            json!(mac),
                        ),
                    )?;
                }
            }
            reconcile(db, id, mac)?;
        }
        if battery_due {
            docs::put(db, &daily_path, &json!({"date":date,"queuedAt":stamp}))?;
        }
        if logs_due {
            docs::patch(db, &log_path, &json!({"lastSweepAt":stamp}))?;
        }
        if battery_due || logs_due {
            wake_org(db, id)?;
        }
        for gateway in docs::list(db, &collection(id, "gateways"))? {
            for batch in docs::list(db, &format!("{}/logs", gateway.path))? {
                if docs::millis(&batch.data["at"]).unwrap_or(now) < now - 172800000 {
                    docs::delete(db, &batch.path)?;
                }
            }
        }
        for transfer in docs::list(db, &collection(id, "serverTransfers"))? {
            if docs::millis(&transfer.data["expiresAt"]).unwrap_or(0) < now {
                docs::delete(db, &transfer.path)?;
            }
        }
    }
    Ok(())
}
