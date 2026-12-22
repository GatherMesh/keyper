use crate::{control::fail, documents as docs, jobs, store::random_hex};
use anyhow::{Result, ensure};
use axum::http::StatusCode;
use chrono::{NaiveDateTime, TimeZone, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::BTreeSet;

fn path(org: &str, collection: &str, id: &str) -> String {
    format!("orgs/{org}/{collection}/{id}")
}
fn list(db: &Connection, org: &str, collection: &str) -> Result<Vec<docs::Row>> {
    docs::list(db, &format!("orgs/{org}/{collection}"))
}
fn get(db: &Connection, org: &str, collection: &str, id: &str) -> Result<Value> {
    ensure!(!id.is_empty() && !id.contains('/'), "Invalid document id");
    Ok(docs::get(db, &path(org, collection, id))?.unwrap_or(Value::Null))
}
fn str(value: &Value) -> &str {
    value.as_str().unwrap_or("").trim()
}
fn iso(value: &Value) -> Value {
    docs::millis(value)
        .and_then(|ms| Utc.timestamp_millis_opt(ms).single())
        .map(|date| json!(date.to_rfc3339()))
        .unwrap_or(Value::Null)
}
fn uid_hex(uid: u64) -> String {
    format!("{uid:08X}")
        .as_bytes()
        .chunks(2)
        .map(|bytes| String::from_utf8_lossy(bytes).to_string())
        .collect::<Vec<_>>()
        .join(":")
}
fn array(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}
fn tz(db: &Connection, org: &str) -> Result<chrono_tz::Tz> {
    let doc = docs::get(db, &format!("orgs/{org}"))?.unwrap_or(Value::Null);
    Ok(doc["timezone"]
        .as_str()
        .and_then(|s| s.parse().ok())
        .unwrap_or(chrono_tz::Australia::Brisbane))
}

pub fn entries(
    db: &Connection,
    org: &str,
    is_card: bool,
    status: &str,
    lock_filter: &str,
) -> Result<Value> {
    if !status.is_empty() && !matches!(status, "active" | "upcoming" | "expired") {
        return fail(
            StatusCode::BAD_REQUEST,
            "status must be active, upcoming or expired",
        );
    }
    let timezone = tz(db, org)?;
    let now = Utc::now()
        .with_timezone(&timezone)
        .format("%Y-%m-%dT%H:%M")
        .to_string();
    let (collection, key, prefix, suffix) = if is_card {
        ("accessCards", "cards", "card", "ic")
    } else {
        ("accessCodes", "codes", "code", "pin")
    };
    let mut entries = vec![];
    for row in list(db, org, collection)? {
        let data = row.data;
        let id = docs::id(&row.path);
        let value = if is_card { &data["uid"] } else { &data["code"] };
        if (is_card
            && value
                .as_u64()
                .is_none_or(|value| value == 0 || value > u32::MAX as u64))
            || (!is_card && str(value).is_empty())
        {
            continue;
        }
        let start = str(&data["start"]);
        let end = str(&data["end"]);
        let state = if !start.is_empty() && now.as_str() < start {
            "upcoming"
        } else if !end.is_empty() && now.as_str() >= end {
            "expired"
        } else {
            "active"
        };
        let ids = array(&data["lockIds"]);
        if (!status.is_empty() && status != state)
            || (!lock_filter.is_empty() && !ids.contains(&json!(lock_filter)))
        {
            continue;
        }
        let cred_id = format!(
            "{prefix}{id}:r{}:{suffix}",
            data["rev"].as_i64().unwrap_or(0)
        );
        let mut locks = vec![];
        for lock_id in ids.iter().filter_map(Value::as_str) {
            let lock = get(db, org, "locks", lock_id)?;
            let state = get(db, org, "lockState", lock_id)?;
            locks.push(json!({"id":lock_id,"name":lock["name"].as_str().unwrap_or(lock_id),"applied":lock["static"]==true||state["actual"]["credentials"][&cred_id]["status"]=="active"}));
        }
        let mut entry = json!({"id":id,"name":data["name"],"start":data["start"],"end":data["end"],"status":state,"locks":locks,"appliedLocks":locks.iter().filter(|lock|lock["applied"]==true).count()});
        if is_card {
            entry["uid"] = value.clone();
            entry["uidHex"] = json!(uid_hex(value.as_u64().unwrap_or(0)));
        } else {
            entry["code"] = value.clone();
        }
        entries.push(entry);
    }
    entries.sort_by(|a, b| match (a["start"].as_str(), b["start"].as_str()) {
        (Some(a), Some(b)) => a.cmp(b),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        _ => str(&a["name"]).cmp(str(&b["name"])),
    });
    Ok(json!({"now":now,"timezone":timezone.name(),(key):entries}))
}

fn window(timezone: chrono_tz::Tz, args: &Value) -> Result<(Value, Value, Value, Value)> {
    let parse = |value: &Value| -> Result<(Value, Value)> {
        let text = str(value);
        if text.is_empty() {
            return Ok((Value::Null, Value::Null));
        }
        let local = NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M")?;
        let time = timezone
            .from_local_datetime(&local)
            .single()
            .ok_or_else(|| {
                anyhow::anyhow!("Ambiguous or nonexistent local time; choose another minute")
            })?;
        Ok((json!(text), docs::stamp(time.timestamp_millis())))
    };
    let (start, from) = parse(&args["start"])?;
    let (end, to) = parse(&args["end"])?;
    ensure!(
        from.is_null() || to.is_null() || docs::millis(&to) > docs::millis(&from),
        "End must be after start"
    );
    Ok((start, end, from, to))
}
fn lock_ids(args: &Value) -> Result<Vec<String>> {
    let ids: BTreeSet<_> = array(&args["lockIds"])
        .into_iter()
        .filter_map(|id| id.as_str().map(str::to_owned))
        .filter(|id| !id.is_empty() && !id.contains('/'))
        .collect();
    ensure!(!ids.is_empty(), "lockIds must name at least one lock");
    Ok(ids.into_iter().collect())
}
fn apply(
    db: &Connection,
    org: &str,
    ids: &[String],
    cred_id: &str,
    cred: Value,
) -> Result<Vec<String>> {
    let mut applied = vec![];
    for id in ids {
        let mut lock = get(db, org, "locks", id)?;
        if lock.is_null()
            || lock["static"] == true
            || (cred["present"] == true && lock["adopted"] == false)
        {
            continue;
        }
        let generation = lock["desired"]["generation"].as_i64().unwrap_or(0) + 1;
        docs::assign(&mut lock, "desired.generation", json!(generation));
        docs::assign(
            &mut lock,
            &format!("desired.credentials.{cred_id}"),
            cred.clone(),
        );
        docs::put(db, &path(org, "locks", id), &lock)?;
        jobs::reconcile(db, org, id)?;
        applied.push(id.clone());
    }
    jobs::wake_org(db, org)?;
    Ok(applied)
}
fn card_uid(value: &Value) -> Option<u64> {
    if let Some(number) = value.as_u64() {
        return (number > 0 && number <= u32::MAX as u64).then_some(number);
    }
    let raw = str(value);
    let number = if raw.bytes().all(|b| b.is_ascii_digit()) {
        raw.parse().ok()
    } else {
        let raw = raw
            .strip_prefix("0x")
            .or_else(|| raw.strip_prefix("0X"))
            .unwrap_or(raw);
        if !raw
            .chars()
            .all(|c| c.is_ascii_hexdigit() || matches!(c, ':' | '.' | '-' | ' '))
        {
            return None;
        }
        let hex: String = raw.chars().filter(|c| c.is_ascii_hexdigit()).collect();
        u64::from_str_radix(&hex, 16).ok()
    };
    number.filter(|n| *n > 0 && *n <= u32::MAX as u64)
}

fn tool(db: &Connection, org: &str, name: &str, args: &Value) -> Result<Value> {
    let lock_id = str(&args["lockId"]);
    match name {
        "list_locks" => {
            let mut locks = vec![];
            for row in list(db, org, "locks")? {
                let id = docs::id(&row.path);
                let l = row.data;
                let state = get(db, org, "lockState", id)?;
                locks.push(json!({"id":id,"name":l["name"].as_str().unwrap_or(id),"adopted":l["adopted"]==true,"static":l["static"]==true,"battery":l["battery"],"lastSeen":iso(&state["lastSeen"]),"jobStatus":state["status"],"pendingOps":array(&state["ops"]).iter().filter(|op|op["state"]=="pending").count()}));
            }
            Ok(json!({"locks":locks}))
        }
        "get_lock" | "get_lock_inventory" | "get_lock_ops" => {
            let lock = get(db, org, "locks", lock_id)?;
            ensure!(!lock.is_null(), "Lock not found");
            let state = get(db, org, "lockState", lock_id)?;
            let actual = state["actual"]["credentials"].as_object();
            match name {
                "get_lock" => Ok(
                    json!({"id":lock_id,"name":lock["name"],"adopted":lock["adopted"],"battery":lock["battery"],"settings":lock["settings"],"pinCodes":lock["pinCodes"],"icCards":lock["icCards"],"lastSeen":iso(&state["lastSeen"]),"jobStatus":state["status"],"desiredCredentials":lock["desired"]["credentials"].as_object().map(|m|m.keys().cloned().collect::<Vec<_>>()).unwrap_or_default(),"confirmedCredentials":actual.into_iter().flatten().filter(|(_,cred)|cred["status"]=="active").map(|(id,_)|id).collect::<Vec<_>>(),"pendingOps":array(&state["ops"]).into_iter().filter(|op|op["state"]=="pending").collect::<Vec<_>>()}),
                ),
                "get_lock_inventory" => {
                    let confirmed:Vec<_>=actual.into_iter().flatten().map(|(id,cred)|json!({"credId":id,"status":cred["status"],"type":cred["type"],"value":cred["value"],"validFrom":iso(&cred["validFrom"]),"validTo":iso(&cred["validTo"]),"confirmedBy":cred["confirmedBy"],"confirmedAt":iso(&cred["confirmedAt"])})).collect();
                    Ok(
                        json!({"lockId":lock_id,"confirmed":confirmed,"pinCodes":lock["pinCodes"],"icCards":lock["icCards"]}),
                    )
                }
                _ => Ok(
                    json!({"lockId":lock_id,"jobStatus":state["status"],"lockedBy":state["lockedBy"],"attempt":state["attempt"],"availableAt":iso(&state["availableAt"]),"alertState":state["alertState"],"lastSeen":iso(&state["lastSeen"]),"candidates":state["candidates"],"sightings":state["sightings"],"ops":state["ops"]}),
                ),
            }
        }
        "unlock_lock" => {
            let old = get(db, org, "locks", lock_id)?;
            ensure!(
                old["adopted"] == true && old["static"] != true,
                "Lock is not adopted"
            );
            let p = path(org, "locks", lock_id);
            let lock = docs::patch(
                db,
                &p,
                &json!({"unlockRequested":docs::stamp(docs::now_ms())}),
            )?;
            jobs::on_write(db, &p, Some(&old), Some(&lock))?;
            jobs::wake_org(db, org)?;
            Ok(json!({"queued":true,"lockId":lock_id,"note":"Unlock queued for a nearby gateway."}))
        }
        "list_access_codes" | "list_access_cards" => entries(
            db,
            org,
            name.ends_with("cards"),
            str(&args["status"]),
            lock_id,
        ),
        "create_access_code" => {
            let label = str(&args["name"]);
            let code = str(&args["code"]);
            ensure!(!label.is_empty(), "name is required");
            ensure!(
                (4..=9).contains(&code.len()) && code.bytes().all(|b| b.is_ascii_digit()),
                "code must be 4–9 digits"
            );
            let ids = lock_ids(args)?;
            let (start, end, from, to) = window(tz(db, org)?, args)?;
            let id = random_hex()?;
            docs::put(
                db,
                &path(org, "accessCodes", &id),
                &json!({"id":id,"name":label,"code":code,"start":start,"end":end,"lockIds":ids,"rev":0,"createdAt":docs::stamp(docs::now_ms())}),
            )?;
            let applied = apply(
                db,
                org,
                &ids,
                &format!("code{id}:r0:pin"),
                json!({"type":"passcode","value":code,"present":true,"validFrom":from,"validTo":to}),
            )?;
            let skipped: Vec<_> = ids.iter().filter(|id| !applied.contains(id)).collect();
            Ok(
                json!({"id":id,"name":label,"code":code,"start":start,"end":end,"provisioningTo":applied,"skipped":skipped}),
            )
        }
        "create_access_cards" => {
            let ids = lock_ids(args)?;
            let (start, end, from, to) = window(tz(db, org)?, args)?;
            let mut existing: BTreeSet<_> = list(db, org, "accessCards")?
                .iter()
                .filter_map(|r| r.data["uid"].as_u64())
                .collect();
            let mut created = vec![];
            let mut skipped = vec![];
            let mut applied = vec![];
            let cards = array(&args["cards"]);
            ensure!(!cards.is_empty(), "cards must name at least one card");
            for card in cards {
                let Some(uid) = card_uid(&card["uid"]) else {
                    skipped.push(json!({"uid":card["uid"],"reason":"unparseable UID"}));
                    continue;
                };
                if !existing.insert(uid) {
                    skipped.push(json!({"uid":uid,"reason":"already enrolled"}));
                    continue;
                }
                let name = if str(&card["name"]).is_empty() {
                    uid_hex(uid)
                } else {
                    str(&card["name"]).to_owned()
                };
                let id = random_hex()?;
                docs::put(
                    db,
                    &path(org, "accessCards", &id),
                    &json!({"id":id,"name":name,"uid":uid,"start":start,"end":end,"lockIds":ids,"rev":0,"createdAt":docs::stamp(docs::now_ms())}),
                )?;
                applied = apply(
                    db,
                    org,
                    &ids,
                    &format!("card{id}:r0:ic"),
                    json!({"type":"ic_card","value":uid,"present":true,"validFrom":from,"validTo":to}),
                )?;
                created.push(json!({"id":id,"name":name,"uid":uid,"uidHex":uid_hex(uid)}));
            }
            Ok(
                json!({"created":created,"skipped":skipped,"start":start,"end":end,"provisioningTo":applied}),
            )
        }
        "delete_access_code" => {
            let id = str(&args["id"]);
            let data = get(db, org, "accessCodes", id)?;
            ensure!(!data.is_null(), "Access code not found");
            let ids = lock_ids(&data).unwrap_or_default();
            let applied = apply(
                db,
                org,
                &ids,
                &format!("code{id}:r{}:pin", data["rev"].as_i64().unwrap_or(0)),
                json!({"type":"passcode","value":data["code"],"present":false,"validFrom":null,"validTo":null}),
            )?;
            docs::delete(db, &path(org, "accessCodes", id))?;
            Ok(json!({"deleted":true,"id":id,"name":data["name"],"revokingFrom":applied}))
        }
        "list_gateways" => {
            let rows:Vec<_>=list(db,org,"gateways")?.into_iter().map(|row|{let g=row.data;let id=docs::id(&row.path);json!({"id":id,"name":g["name"],"online":docs::millis(&g["lastSeen"]).is_some_and(|at|docs::now_ms()-at<=150000),"lastSeen":iso(&g["lastSeen"]),"rssi":g["rssi"],"ssid":g["ssid"],"ip":g["ip"],"fw":g["fw"],"board":g["board"],"uptime":g["up"],"locksSeen":g["seenCount"]})}).collect();
            Ok(json!({"gateways":rows}))
        }
        "get_gateway_logs" => {
            let gateway = str(&args["gatewayId"]);
            ensure!(
                !gateway.is_empty() && !gateway.contains('/'),
                "Invalid gateway id"
            );
            let mut rows = list(db, org, &format!("gateways/{gateway}/logs"))?;
            rows.sort_by_key(|row| std::cmp::Reverse(docs::millis(&row.data["at"])));
            rows.truncate(args["batches"].as_u64().unwrap_or(20).clamp(1, 200) as usize);
            let last = rows.first().map(|row| iso(&row.data["at"]));
            let lines: Vec<_> = rows
                .into_iter()
                .rev()
                .flat_map(|row| array(&row.data["lines"]))
                .collect();
            Ok(json!({"gatewayId":gateway,"lastUploadAt":last,"lines":lines}))
        }
        "list_access_logs" => {
            let mut rows = list(db, org, "logs")?;
            let since = if str(&args["since"]).is_empty() {
                0
            } else {
                chrono::DateTime::parse_from_rfc3339(str(&args["since"]))?.timestamp_millis()
            };
            rows.retain(|row| {
                (lock_id.is_empty() || row.data["lockId"] == lock_id)
                    && docs::millis(&row.data["at"]).unwrap_or(0) >= since
            });
            rows.sort_by_key(|row| std::cmp::Reverse(docs::millis(&row.data["at"])));
            rows.truncate(args["limit"].as_u64().unwrap_or(100).clamp(1, 500) as usize);
            let records: Vec<_> = rows
                .into_iter()
                .map(|row| {
                    let mut value = row.data;
                    value["at"] = iso(&value["at"]);
                    value
                })
                .collect();
            Ok(json!({"records":records}))
        }
        _ => anyhow::bail!("Unknown tool"),
    }
}

// Tool schema mirrors the existing stateless MCP endpoint; clients discover all
// operations using the standard tools/list request.
fn schemas() -> Vec<Value> {
    let str_prop = json!({"type":"string"});
    let lock_schema =
        json!({"type":"object","properties":{"lockId":str_prop},"required":["lockId"]});
    let list_schema = json!({"type":"object","properties":{"lockId":str_prop,"status":{"type":"string","enum":["active","upcoming","expired"]}}});
    let empty = json!({"type":"object","properties":{}});
    [("list_locks","List locks",empty.clone()),("get_lock","Lock details and confirmed credentials",lock_schema.clone()),("unlock_lock","Queue remote unlock for an adopted lock",lock_schema.clone()),("list_access_codes","List access codes",list_schema.clone()),("list_access_cards","List RFID cards",list_schema),("create_access_code","Create and provision a PIN",json!({"type":"object","properties":{"name":str_prop,"code":str_prop,"start":str_prop,"end":str_prop,"lockIds":{"type":"array","items":str_prop}},"required":["name","code","lockIds"]})),("create_access_cards","Create and provision RFID cards",json!({"type":"object","properties":{"cards":{"type":"array","items":{"type":"object","properties":{"uid":str_prop,"name":str_prop},"required":["uid"]}},"start":str_prop,"end":str_prop,"lockIds":{"type":"array","items":str_prop}},"required":["cards","lockIds"]})),("delete_access_code","Revoke and delete a PIN",json!({"type":"object","properties":{"id":str_prop},"required":["id"]})),("list_gateways","List gateways",empty),("get_gateway_logs","Read recent gateway serial logs",json!({"type":"object","properties":{"gatewayId":str_prop,"batches":{"type":"number"}},"required":["gatewayId"]})),("get_lock_ops","Read the lock operation queue",lock_schema.clone()),("get_lock_inventory","Read confirmed lock inventory",lock_schema),("list_access_logs","List lock access records",json!({"type":"object","properties":{"lockId":str_prop,"since":str_prop,"limit":{"type":"number"}}}))].into_iter().map(|(name,description,schema)|json!({"name":name,"description":description,"inputSchema":schema})).collect()
}

pub fn mcp(db: &mut Connection, org: &str, message: &Value) -> Result<Value> {
    let id = &message["id"];
    let method = str(&message["method"]);
    let params = &message["params"];
    let result = match method {
        "initialize" => {
            let version = str(&params["protocolVersion"]);
            json!({"protocolVersion":if matches!(version,"2025-06-18"|"2025-03-26"|"2024-11-05"){version}else{"2025-06-18"},"capabilities":{"tools":{}},"serverInfo":{"name":"keyper","title":"Keyper lock control","version":env!("CARGO_PKG_VERSION")}})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":schemas()}),
        "tools/call" => {
            let tx = db.transaction()?;
            match tool(&tx, org, str(&params["name"]), &params["arguments"]) {
                Ok(value) => {
                    tx.commit()?;
                    json!({"content":[{"type":"text","text":serde_json::to_string_pretty(&value)?}]})
                }
                Err(error) => {
                    json!({"isError":true,"content":[{"type":"text","text":error.to_string()}]})
                }
            }
        }
        _ => {
            return Ok(
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
            );
        }
    };
    Ok(json!({"jsonrpc":"2.0","id":id,"result":result}))
}
