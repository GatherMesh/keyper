use crate::{
    documents as docs,
    store::{Store, digest, random_hex},
};
use anyhow::{Result, anyhow};
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{cmp::Ordering, collections::BTreeSet};

#[derive(Debug)]
pub struct Fault(pub StatusCode, pub &'static str);
impl std::fmt::Display for Fault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.1)
    }
}
impl std::error::Error for Fault {}
pub fn fail<T>(status: StatusCode, text: &'static str) -> Result<T> {
    Err(Fault(status, text).into())
}
fn forbidden<T>() -> Result<T> {
    fail(StatusCode::FORBIDDEN, "Permission denied")
}
fn bad<T>(message: &'static str) -> Result<T> {
    fail(StatusCode::BAD_REQUEST, message)
}

pub fn response(result: Result<Value>) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => {
            if let Some(fault) = error.downcast_ref::<Fault>() {
                return (fault.0, Json(json!({"error":fault.1}))).into_response();
            }
            eprintln!("Control plane error: {error:#}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error":"Server operation failed"})),
            )
                .into_response()
        }
    }
}

pub fn router(store: Store) -> Router {
    Router::new()
        .route("/admin/auth/{action}", post(auth))
        .route("/admin/read", post(read))
        .route("/admin/write", post(write))
        .route("/admin/call/{name}", post(call))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .with_state(store)
}

fn cookie(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .find_map(|part| {
            part.trim()
                .strip_prefix("keyper_session=")
                .map(str::to_owned)
        })
}
fn session_cookie(token: &str, secure: bool) -> String {
    format!(
        "keyper_session={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}{}",
        if token.is_empty() { 0 } else { 30 * 86400 },
        if secure { "; Secure" } else { "" }
    )
}
fn account(db: &Connection, uid: &str) -> Result<Option<Value>> {
    Ok(db.query_row("SELECT uid,email,display_name FROM accounts WHERE uid=?", [uid], |row| {
        Ok(json!({"uid":row.get::<_,String>(0)?, "email":row.get::<_,String>(1)?, "displayName":row.get::<_,Option<String>>(2)?}))
    }).optional()?)
}
fn session(db: &Connection, token: Option<&str>) -> Result<Option<(String, i64)>> {
    let Some(token) = token else {
        return Ok(None);
    };
    Ok(db
        .query_row(
            "SELECT uid,authenticated FROM sessions WHERE token_hash=? AND expires>unixepoch()",
            [digest(token.as_bytes())],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}
fn require_session(db: &Connection, token: Option<&str>) -> Result<(String, i64)> {
    session(db, token)?.ok_or_else(|| Fault(StatusCode::UNAUTHORIZED, "Sign in required").into())
}
fn profile(db: &Connection, uid: &str) -> Result<Value> {
    Ok(docs::get(db, &format!("admins/{uid}"))?.unwrap_or(Value::Null))
}
fn is_admin(profile: &Value) -> bool {
    (profile["admin"] == true
        || profile["superadmin"] == true
        || matches!(
            profile["role"].as_str(),
            Some("Owner" | "Administrator" | "Operator")
        ))
        && profile["orgId"].as_str().is_some_and(|id| !id.is_empty())
}
fn in_org(profile: &Value, org: &str) -> bool {
    is_admin(profile) && (profile["orgId"] == org || profile["platformAdmin"] == true)
}
fn verify_password(db: &Connection, email: &str, password: &str) -> Result<String> {
    let found: Option<(String, String)> = db
        .query_row(
            "SELECT uid,password FROM accounts WHERE email=?",
            [email],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((uid, hash)) = found else {
        return fail(StatusCode::UNAUTHORIZED, "Invalid email or password");
    };
    let parsed = PasswordHash::new(&hash).map_err(|_| anyhow!("Invalid stored password hash"))?;
    if Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_err()
    {
        return fail(StatusCode::UNAUTHORIZED, "Invalid email or password");
    }
    Ok(uid)
}

fn credentials(body: &Value) -> Result<(&str, &str)> {
    let email = body["email"].as_str().unwrap_or("").trim();
    let password = body["password"].as_str().unwrap_or("");
    if email.len() > 254 || !email.contains('@') || password.len() > 1024 {
        return bad("Invalid email or password");
    }
    Ok((email, password))
}
fn create_account(db: &Connection, body: &Value, inviter: Option<&str>) -> Result<String> {
    let (email, password) = credentials(body)?;
    if password.len() < 6 {
        return bad("Password must contain at least six characters");
    }
    if db
        .query_row("SELECT 1 FROM accounts WHERE email=?", [email], |_| Ok(()))
        .optional()?
        .is_some()
    {
        return fail(StatusCode::CONFLICT, "Email already registered");
    }
    let uid = random_hex()?;
    let salt = SaltString::encode_b64(&digest(random_hex()?.as_bytes())[..16])
        .map_err(|_| anyhow!("Salt encoding failed"))?;
    let hash = Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map_err(|_| anyhow!("Password hashing failed"))?
        .to_string();
    db.execute(
        "INSERT INTO accounts(uid,email,password,invited_by) VALUES (?1,?2,?3,?4)",
        params![uid, email, hash, inviter],
    )?;
    Ok(uid)
}
fn new_session(db: &Connection, uid: &str, previous: Option<&str>) -> Result<String> {
    if let Some(previous) = previous {
        db.execute(
            "DELETE FROM sessions WHERE token_hash=?",
            [digest(previous.as_bytes())],
        )?;
    }
    db.execute("DELETE FROM sessions WHERE expires<=unixepoch()", [])?;
    let token = random_hex()?;
    db.execute("INSERT INTO sessions(token_hash,uid,expires,authenticated) VALUES (?1,?2,unixepoch()+2592000,unixepoch())", params![digest(token.as_bytes()),uid])?;
    Ok(token)
}

async fn auth(
    State(store): State<Store>,
    Path(action): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let token = cookie(&headers);
    // HTTP is available only on a loopback listener; the HTTPS listener marks itself.
    let secure = headers.get("x-keyper-tls").is_some();
    let result = store.run(move |db| {
        let tx = db.transaction()?;
        let mut issued = None;
        let value = match action.as_str() {
            "session" => json!({"user":match session(&tx, token.as_deref())? { Some((uid,_)) => account(&tx,&uid)?, None => None }}),
            "register" | "login" => {
                let uid = if action == "register" { create_account(&tx, &body, None)? } else { let (email, password) = credentials(&body)?; verify_password(&tx,email,password)? };
                issued = Some(new_session(&tx,&uid,token.as_deref())?);
                account(&tx,&uid)?.unwrap_or(Value::Null)
            }
            "invite" => {
                let (uid,_) = require_session(&tx,token.as_deref())?;
                if !is_admin(&profile(&tx,&uid)?) { return forbidden(); }
                let invited = create_account(&tx,&body,Some(&uid))?;
                account(&tx,&invited)?.unwrap_or(Value::Null)
            }
            "profile" => {
                let (uid,_) = require_session(&tx,token.as_deref())?;
                let target = body["uid"].as_str().unwrap_or("");
                let name = body["displayName"].as_str().unwrap_or("").trim();
                if name.len() > 200 { return bad("Name too long"); }
                let updated = tx.execute("UPDATE accounts SET display_name=?1 WHERE uid=?2 AND (uid=?3 OR (invited_by=?3 AND NOT EXISTS(SELECT 1 FROM documents WHERE path='admins/' || ?2)))", params![name,target,uid])?;
                if updated == 0 { return forbidden(); }
                json!({"ok":true})
            }
            "reauth" => {
                let (uid,_) = require_session(&tx,token.as_deref())?;
                let (email,password) = credentials(&body)?;
                if verify_password(&tx,email,password)? != uid { return forbidden(); }
                tx.execute("UPDATE sessions SET authenticated=unixepoch() WHERE token_hash=?", [digest(token.as_ref().unwrap().as_bytes())])?;
                json!({"ok":true})
            }
            "logout" => {
                if let Some(token) = token { tx.execute("DELETE FROM sessions WHERE token_hash=?", [digest(token.as_bytes())])?; }
                issued = Some(String::new());
                json!({"ok":true})
            }
            _ => return fail(StatusCode::NOT_FOUND,"Unknown authentication operation"),
        };
        tx.commit()?;
        Ok((value,issued))
    }).await;
    match result {
        Ok((value, issued)) => {
            let mut result = Json(value).into_response();
            if let Some(issued) = issued {
                result.headers_mut().insert(
                    header::SET_COOKIE,
                    HeaderValue::from_str(&session_cookie(&issued, secure))
                        .expect("session cookie"),
                );
            }
            result
        }
        Err(error) => response(Err(error)),
    }
}

const INTENT: &[&str] = &[
    "locks",
    "zones",
    "bookings",
    "users",
    "accessCodes",
    "accessCards",
    "accessHours",
    "passageSchedules",
    "fingerprints",
    "logs",
    "config",
    "wifiNetworks",
    "apiKeys",
    "gateways",
];
const REQUESTS: &[&str] = &["opCancels", "opRetries", "settingsRequests"];
fn can_read(path: &str, uid: &str, admin: &Value, data: &Value) -> bool {
    let parts: Vec<_> = path.split('/').collect();
    match parts.as_slice() {
        ["admins", id] => {
            *id == uid
                || (is_admin(admin)
                    && (data["orgId"] == admin["orgId"] || admin["platformAdmin"] == true))
        }
        ["firmware", _] => is_admin(admin),
        ["orgs", org] => in_org(admin, org),
        ["orgs", org, coll, _] => {
            in_org(admin, org) && (INTENT.contains(coll) || *coll == "lockState")
        }
        ["orgs", org, "locks", _, coll, _] => in_org(admin, org) && REQUESTS.contains(coll),
        ["orgs", org, "gateways", _, "logs", _] | ["orgs", org, "lockState", _, "attempts", _] => {
            in_org(admin, org)
        }
        _ => false,
    }
}
fn authorize_write(
    db: &Connection,
    path: &str,
    uid: &str,
    admin: &Value,
    old: Option<&Value>,
    new: Option<&Value>,
) -> Result<()> {
    let parts: Vec<_> = path.split('/').collect();
    let allowed = match parts.as_slice() {
        ["orgs", org] => match (old, new) {
            (None, Some(data)) => {
                let owns = docs::list(db, "orgs")?
                    .into_iter()
                    .any(|row| row.data["ownerUid"] == uid);
                admin.is_null() && !owns && data["ownerUid"] == uid
            }
            (Some(old), Some(data)) => in_org(admin, org) && old["ownerUid"] == data["ownerUid"],
            _ => false,
        },
        ["admins", target] => {
            let target_account = account(db, target)?.is_some();
            match (old, new) {
                (None, Some(data)) => {
                    let org = data["orgId"].as_str().unwrap_or("");
                    let invited: Option<String> = db
                        .query_row(
                            "SELECT invited_by FROM accounts WHERE uid=?",
                            [target],
                            |r| r.get(0),
                        )
                        .optional()?
                        .flatten();
                    let owner = docs::get(db, &format!("orgs/{org}"))?
                        .is_some_and(|org| org["ownerUid"] == uid);
                    target_account
                        && data["id"] == *target
                        && data["platformAdmin"] != true
                        && ((admin.is_null() && *target == uid && owner && data["role"] == "Owner")
                            || (in_org(admin, org) && invited.as_deref() == Some(uid)))
                }
                (Some(old), Some(data)) => {
                    in_org(admin, old["orgId"].as_str().unwrap_or(""))
                        && old["orgId"] == data["orgId"]
                        && old["platformAdmin"] == data["platformAdmin"]
                        && data["id"] == *target
                }
                (Some(old), None) => {
                    in_org(admin, old["orgId"].as_str().unwrap_or(""))
                        && old["platformAdmin"] != true
                }
                _ => false,
            }
        }
        ["orgs", org, coll, _] => in_org(admin, org) && INTENT.contains(coll),
        ["orgs", org, "locks", _, coll, _] => {
            in_org(admin, org) && REQUESTS.contains(coll) && old.is_none() && new.is_some()
        }
        _ => false,
    };
    if allowed { Ok(()) } else { forbidden() }
}

#[derive(Deserialize)]
struct ReadRequest {
    path: String,
    kind: String,
    #[serde(default)]
    constraints: Vec<Value>,
}
#[derive(Deserialize)]
struct Reads {
    reads: Vec<ReadRequest>,
}
fn compare(a: &Value, b: &Value) -> Ordering {
    if let (Some(a), Some(b)) = (docs::millis(a), docs::millis(b)) {
        return a.cmp(&b);
    }
    if let (Some(a), Some(b)) = (a.as_f64(), b.as_f64()) {
        return a.partial_cmp(&b).unwrap_or(Ordering::Equal);
    }
    if let (Some(a), Some(b)) = (a.as_str(), b.as_str()) {
        return a.cmp(b);
    }
    a.to_string().cmp(&b.to_string())
}
fn read_one(db: &Connection, uid: &str, admin: &Value, req: ReadRequest) -> Result<Value> {
    if !docs::valid_path(&req.path) {
        return bad("Invalid path");
    }
    let mut rows = if req.kind == "document" {
        let data = docs::get(db, &req.path)?;
        if !can_read(&req.path, uid, admin, data.as_ref().unwrap_or(&Value::Null)) {
            return forbidden();
        }
        data.map(|data| {
            vec![docs::Row {
                path: req.path.clone(),
                data,
            }]
        })
        .unwrap_or_default()
    } else if req.kind == "collection" {
        // Allow collection queries only if their document shape is allowed. Admin rows
        // and organisation rows are individually filtered to the caller's own tenant.
        let probe = format!("{}/_", req.path);
        if !matches!(req.path.as_str(), "admins" | "orgs")
            && !can_read(&probe, uid, admin, &Value::Null)
        {
            return forbidden();
        }
        if matches!(req.path.as_str(), "admins" | "orgs") && !is_admin(admin) {
            return forbidden();
        }
        docs::list(db, &req.path)?
            .into_iter()
            .filter(|row| can_read(&row.path, uid, admin, &row.data))
            .collect()
    } else {
        return bad("Invalid reference");
    };
    let mut maximum = None;
    for constraint in &req.constraints {
        if let Some(field) = constraint["field"].as_str() {
            let value = &constraint["value"];
            let operator = constraint["operator"].as_str().unwrap_or("");
            if !matches!(operator, "==" | "array-contains" | "<" | "<=" | ">" | ">=") {
                return bad("Unsupported query operator");
            }
            rows.retain(|row| {
                let current = docs::field(&row.data, field);
                match operator {
                    "==" => current == value,
                    "array-contains" => current
                        .as_array()
                        .is_some_and(|values| values.contains(value)),
                    "<" => compare(current, value).is_lt(),
                    "<=" => !compare(current, value).is_gt(),
                    ">" => compare(current, value).is_gt(),
                    ">=" => !compare(current, value).is_lt(),
                    _ => false,
                }
            });
        } else if let Some(field) = constraint["order"].as_str() {
            rows.sort_by(|a, b| {
                let order = compare(docs::field(&a.data, field), docs::field(&b.data, field));
                if constraint["direction"] == "desc" {
                    order.reverse()
                } else {
                    order
                }
            });
        } else if let Some(limit) = constraint["limit"].as_u64() {
            maximum = Some(limit as usize);
        }
    }
    if let Some(max) = maximum {
        rows.truncate(max);
    }
    Ok(json!({"rows":rows}))
}
async fn read(
    State(store): State<Store>,
    headers: HeaderMap,
    Json(input): Json<Reads>,
) -> Response {
    let token = cookie(&headers);
    response(store.run(move |db| {
        let (uid,_) = require_session(db,token.as_deref())?;
        if input.reads.len() > 100 { return bad("Too many queries"); }
        let admin = profile(db,&uid)?;
        let rows: Vec<_> = input.reads.into_iter().map(|req| read_one(db,&uid,&admin,req).unwrap_or_else(|error| json!({"error":error.downcast_ref::<Fault>().map(|e| e.1).unwrap_or("Read failed")}))).collect();
        Ok(json!(rows))
    }).await)
}

#[derive(Deserialize)]
struct Write {
    path: String,
    action: String,
    #[serde(default)]
    data: Value,
    #[serde(default)]
    merge: bool,
}
#[derive(Deserialize)]
struct Writes {
    writes: Vec<Write>,
}
async fn write(
    State(store): State<Store>,
    headers: HeaderMap,
    Json(input): Json<Writes>,
) -> Response {
    let token = cookie(&headers);
    response(
        store
            .run(move |db| {
                let tx = db.transaction()?;
                let (uid, _) = require_session(&tx, token.as_deref())?;
                if input.writes.len() > 500 {
                    return bad("Too many writes");
                }
                let mut changed = BTreeSet::new();
                for entry in input.writes {
                    if !docs::valid_path(&entry.path) || entry.path.split('/').count() % 2 != 0 {
                        return bad("Invalid document path");
                    }
                    let admin = profile(&tx, &uid)?;
                    let old = docs::get(&tx, &entry.path)?;
                    let new = match entry.action.as_str() {
                        "delete" => None,
                        "update" if old.is_none() => {
                            return fail(StatusCode::NOT_FOUND, "Document does not exist");
                        }
                        "set" | "update" => Some(docs::apply(
                            old.as_ref().unwrap_or(&Value::Null),
                            &entry.data,
                            entry.merge,
                            entry.action == "update",
                        )?),
                        _ => return bad("Invalid write operation"),
                    };
                    authorize_write(&tx, &entry.path, &uid, &admin, old.as_ref(), new.as_ref())?;
                    if let Some(new) = &new {
                        docs::put(&tx, &entry.path, new)?;
                    } else {
                        docs::delete(&tx, &entry.path)?;
                    }
                    crate::jobs::on_write(&tx, &entry.path, old.as_ref(), new.as_ref())?;
                    if let Some(org) = entry
                        .path
                        .strip_prefix("orgs/")
                        .and_then(|path| path.split('/').next())
                    {
                        changed.insert(org.to_owned());
                    }
                }
                for org in changed {
                    crate::jobs::wake_org(&tx, &org)?;
                }
                tx.commit()?;
                Ok(json!({"ok":true}))
            })
            .await,
    )
}

async fn call(
    State(store): State<Store>,
    Path(name): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let token = cookie(&headers);
    if name == "slackTestPost" {
        let org = store
            .run(move |db| {
                let (uid, _) = require_session(db, token.as_deref())?;
                let admin = profile(db, &uid)?;
                let org = body["orgId"]
                    .as_str()
                    .or_else(|| admin["orgId"].as_str())
                    .unwrap_or("");
                if !in_org(&admin, org) {
                    return forbidden();
                }
                Ok(org.to_owned())
            })
            .await;
        return match org {
            Ok(org) => response(crate::notifications::slack_test(store, org).await),
            Err(error) => response(Err(error)),
        };
    }

    response(store.run(move |db| {
        let tx = db.transaction()?;
        let (uid,authenticated) = require_session(&tx,token.as_deref())?;
        let admin = profile(&tx,&uid)?;
        let org = body["orgId"].as_str().or_else(||admin["orgId"].as_str()).unwrap_or("");
        if !in_org(&admin,org) { return forbidden(); }
        let result = match name.as_str() {
            "getUnlockCredentials" => {
                let requested = body["mac"].as_str().filter(|mac|!mac.is_empty()).map(str::to_uppercase);
                let locks: Vec<_> = docs::list(&tx,&format!("orgs/{org}/lockSecrets"))?.into_iter().filter_map(|row| {
                    let mac = docs::id(&row.path);
                    if requested.as_ref().is_some_and(|requested| requested != mac) { return None; }
                    let s = row.data;
                    Some(json!({"mac":mac,"aesKeyHex":s["aesKeyHex"],"adminPs":s["adminPs"],"unlockKey":s["unlockKey"],"version":{"protocolType":s["protocolType"],"subVersion":s["subVersion"],"scene":s["scene"],"groupId":s["groupId"],"orgId":s["orgId"]}}))
                }).collect();
                if requested.is_some() && locks.is_empty() { return fail(StatusCode::NOT_FOUND,"No credentials for lock"); }
                json!({"locks":locks})
            }
            "deleteMyAccount" => {
                if docs::now_ms()/1000-authenticated > 300 || admin["platformAdmin"] == true { return forbidden(); }
                let org = admin["orgId"].as_str().unwrap_or("");
                let roster: Vec<_> = docs::list(&tx,"admins")?.into_iter().filter(|row| row.data["orgId"]==org && row.data["platformAdmin"] != true).collect();
                let owner = |value: &Value| value["role"] == "Owner" || value["superadmin"] == true;
                let org_doc = docs::get(&tx,&format!("orgs/{org}"))?.unwrap_or(Value::Null);
                let last = (owner(&admin) || org_doc["ownerUid"] == uid) && !roster.iter().any(|row| docs::id(&row.path) != uid && owner(&row.data));
                if last {
                    tx.execute("DELETE FROM documents WHERE path=?1 OR substr(path,1,length(?1)+1)=?1||'/'", [format!("orgs/{org}")])?;
                    tx.execute("DELETE FROM gateways WHERE client_id IN (SELECT client_id FROM gateway_bindings WHERE org_id=?)", [org])?;
                    for row in roster { docs::delete(&tx,&row.path)?; tx.execute("DELETE FROM accounts WHERE uid=?", [docs::id(&row.path)])?; }
                } else { docs::delete(&tx,&format!("admins/{uid}"))?; tx.execute("DELETE FROM accounts WHERE uid=?", [&uid])?; }
                json!({"orgDeleted":last})
            }
            "setGatewayServer" => crate::jobs::queue_server_profile(&tx,org,&body)?,
            "firmwareFactoryImage" => crate::firmware::factory(&tx,&body)?,
            _ => return fail(StatusCode::NOT_IMPLEMENTED,"This service is not available on the standalone server"),
        };
        tx.commit()?;
        Ok(result)
    }).await)
}
