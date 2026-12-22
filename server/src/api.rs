use crate::{
    control, documents as docs, jobs,
    store::{Store, digest, random_hex, valid_id},
};
use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, Query, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone)]
struct App {
    db: Store,
    host: String,
}
#[derive(Clone)]
struct Device {
    id: String,
    client: String,
    org: Option<String>,
    key_id: Option<String>,
    via: Option<String>,
    mesh: Option<String>,
}

async fn authenticate(
    State(app): State<App>,
    mut request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let headers = request.headers();
    let bearer = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|auth| {
            auth.get(7..).filter(|_| {
                auth.get(..7)
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case("Bearer "))
            })
        });
    let key = headers
        .get("x-gateway-key")
        .and_then(|v| v.to_str().ok())
        .or(bearer)
        .or_else(|| request.uri().path().strip_prefix("/api/mcp/"))
        .filter(|key| !key.is_empty())
        .ok_or(StatusCode::UNAUTHORIZED)?
        .to_owned();
    let id = headers
        .get("x-gateway-id")
        .and_then(|v| v.to_str().ok())
        .filter(|id| valid_id(id))
        .map(str::to_owned);
    let via = headers
        .get("x-mesh-relay")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let mesh = headers
        .get("x-keyper-mesh")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let path = request.uri().path().to_owned();
    let gateway_required = !matches!(
        request.uri().path(),
        "/api/codes" | "/api/cards" | "/api/dev/state" | "/api/mcp"
    ) && !request.uri().path().starts_with("/api/mcp/");
    if gateway_required && id.is_none() {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let id = id.unwrap_or_default();
    let key_hash = digest(key.as_bytes());
    let legacy = app
        .db
        .authenticate(id.clone(), key_hash)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let device = if let Some(client) = legacy {
        if via.is_some() {
            return Err(StatusCode::FORBIDDEN);
        }
        Device {
            id,
            client,
            org: None,
            key_id: None,
            via: None,
            mesh: None,
        }
    } else {
        app.db
            .run(move |db| {
                let Some((org, key_id)) = jobs::key_org(db, &key)? else {
                    return Ok(None);
                };
                if let Some(via) = &via
                    && !crate::mesh::allow_relay(db, &org, &id, via, &key_id, &path)?
                {
                    return Err(control::Fault(StatusCode::FORBIDDEN, "Mesh link inactive").into());
                }
                let client = if id.is_empty() || via.is_some() {
                    String::new()
                } else {
                    let tx = db.transaction()?;
                    let client = jobs::bind_gateway(&tx, &org, &key_id, &id, &key)?;
                    tx.commit()?;
                    client
                };
                Ok(Some(Device {
                    id,
                    client,
                    org: Some(org),
                    key_id: Some(key_id),
                    via,
                    mesh,
                }))
            })
            .await
            .map_err(|error| {
                error
                    .downcast_ref::<control::Fault>()
                    .map(|fault| fault.0)
                    .unwrap_or(StatusCode::SERVICE_UNAVAILABLE)
            })?
            .ok_or(StatusCode::UNAUTHORIZED)?
    };
    request.extensions_mut().insert(device);
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    Ok(response)
}

async fn config(State(app): State<App>, Extension(device): Extension<Device>) -> Response {
    if let Some(org) = device.org {
        control::response(app.db.run(move|db|{
            let tx=db.transaction()?;
            let data=docs::get(&tx,&format!("orgs/{org}/config/gateway"))?.unwrap_or(Value::Null);
            let gateway=docs::get(&tx,&format!("orgs/{org}/gateways/{}",device.id))?.unwrap_or(Value::Null);
            let settings=&gateway["settings"];
            let mut out=json!({"serverProfiles":1,"pollIntervalMs":data["pollIntervalMs"].as_u64().unwrap_or(15000),"bleTxLog":settings["bleTxLog"].as_bool().or(data["bleTxLog"].as_bool()).unwrap_or(false),"mqtt":{"endpoint":app.host,"clientId":device.client},"mesh":{"mode":"wifi"}});
            for field in ["staticIp","staticAfterFirstIp","antenna"]{if let Some(value)=settings.get(field){out[field]=value.clone();}}
            if let Some(target)=gateway.get("fwTarget"){out["fwTarget"]=target.clone();}
            if device.via.is_some(){out.as_object_mut().expect("object").remove("mqtt");}
            if matches!(device.mesh.as_deref(),Some("1"|"2")) || device.via.is_some(){out["mesh"]=crate::mesh::config(&tx,&org,&device.id,device.key_id.as_deref().unwrap_or(""),device.via.as_deref(),device.mesh.as_deref()==Some("2"))?;}else{out.as_object_mut().expect("object").remove("mesh");}
            tx.commit()?;
            Ok(out)
        }).await)
    } else {
        Json(json!({"serverProfiles":1,"pollIntervalMs":15000,"mqtt":{"endpoint":app.host,"clientId":device.client}})).into_response()
    }
}
async fn poll(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Json(body): Json<Value>,
) -> Response {
    if let Some(org) = device.org {
        return control::response(
            app.db
                .run(move |db| {
                    let tx = db.transaction()?;
                    let result = jobs::poll(
                        &tx,
                        &org,
                        &device.id,
                        device.key_id.as_deref().unwrap_or(""),
                        &body,
                        device.via.as_deref(),
                    )?;
                    tx.commit()?;
                    Ok(result)
                })
                .await,
        );
    }
    if body["profileProbe"] == true {
        return Json(json!({"profileProbe":true,"gatewayId":device.id,"jobs":[]})).into_response();
    }
    if body["gateway"]["serverProfile"] != "standalone" {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match app
        .db
        .heartbeat(
            device.client,
            body["gateway"]["mqttConnected"] == true,
            body["wake"] == true,
            body["sightings"].as_array().map(Vec::len).unwrap_or(0),
        )
        .await
    {
        Ok(returning) => {
            let ops: &[&str] = if returning { &["switch_firebase"] } else { &[] };
            Json(json!({"gatewayId":device.id,"jobs":[],"claimed":0,"gatewayOps":ops}))
                .into_response()
        }
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}
async fn report(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Json(body): Json<Value>,
) -> Response {
    let Some(org) = device.org else {
        return StatusCode::NOT_FOUND.into_response();
    };
    control::response(
        app.db
            .run(move |db| {
                let tx = db.transaction()?;
                let result = jobs::report(&tx, &org, &device.id, &body)?;
                tx.commit()?;
                Ok(result)
            })
            .await,
    )
}
async fn renew(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Json(body): Json<Value>,
) -> Response {
    let Some(org) = device.org else {
        return StatusCode::NOT_FOUND.into_response();
    };
    control::response(
        app.db
            .run(move |db| {
                let tx = db.transaction()?;
                let result = jobs::renew(&tx, &org, &device.id, &body)?;
                tx.commit()?;
                Ok(result)
            })
            .await,
    )
}
async fn wifi(State(app): State<App>, Extension(device): Extension<Device>) -> Response {
    if let Some(org) = device.org {
        control::response(app.db.run(move|db|{let networks:Vec<_>=docs::list(db,&format!("orgs/{org}/wifiNetworks"))?.into_iter().filter_map(|row|{let d=row.data;let ssid=d["ssid"].as_str().filter(|value|!value.is_empty())?;let mode=d["bssidMode"].as_str().filter(|mode|matches!(*mode,"allow"|"block")).unwrap_or("all");let bssids:BTreeSet<_>=if mode=="all"{BTreeSet::new()}else{d["bssids"].as_array().into_iter().flatten().filter_map(|b|jobs::normalize_mac(&b["mac"])).collect()};Some(json!({"ssid":ssid,"password":d["password"].as_str().unwrap_or(""),"mode":mode,"bssids":bssids}))}).collect();Ok(json!({"networks":networks}))}).await)
    } else {
        Json(json!({"networks":[]})).into_response()
    }
}
async fn gateway_logs(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Json(body): Json<Value>,
) -> Response {
    if let Some(org) = device.org {
        let lines: Vec<_> = body["lines"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .take(500)
            .filter_map(|line| line.as_str())
            .filter(|line| {
                let lower = line.to_ascii_lowercase();
                !lower.contains("password")
                    && !lower.contains("bearer ")
                    && !lower.contains("kpr_")
                    && !lower.contains("kps_")
                    && !lower.contains("apikey")
                    && !lower.contains("aeskey")
                    && !((lower.contains("[tx]") || lower.contains("[rx]"))
                        && lower.contains("data="))
                    && !(["[oplog]", "[passage]", "[listpc]", "[listic]"]
                        .iter()
                        .any(|prefix| lower.contains(prefix))
                        && lower.contains("raw"))
                    && !(lower.contains("[ensure_passcode]")
                        && (lower.contains("add of ") || lower.contains("retrying ")))
                    && !(lower.contains("[api] post /jobs") && lower.contains(" -> "))
            })
            .map(|line| line.chars().take(300).collect::<String>())
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        control::response(
            app.db
                .run(move |db| {
                    let n = lines.len();
                    if n > 0 {
                        docs::put(
                            db,
                            &format!("orgs/{org}/gateways/{}/logs/{}", device.id, random_hex()?),
                            &json!({"at":docs::stamp(docs::now_ms()),"lines":lines}),
                        )?;
                    }
                    Ok(json!({"gatewayId":device.id,"stored":n}))
                })
                .await,
        )
    } else {
        Json(json!({"ok":true})).into_response()
    }
}
#[derive(Deserialize)]
struct DeviceQuery {
    #[serde(default)]
    lock_id: Option<String>,
    #[serde(default)]
    mac: Option<String>,
}
async fn state_debug(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Query(query): Query<DeviceQuery>,
) -> Response {
    let Some(org) = device.org else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    control::response(app.db.run(move|db|{let mac=query.lock_id.or(query.mac).unwrap_or_default();let path=format!("orgs/{org}");let lock=docs::get(db,&format!("{path}/locks/{mac}"))?;let state=docs::get(db,&format!("{path}/lockState/{mac}"))?;Ok(json!({"lockId":mac,"desired":lock.as_ref().map(|lock|&lock["desired"]),"lockState":state}))}).await)
}
async fn standalone(
    app: App,
    device: Device,
    query: BTreeMap<String, String>,
    collection: &str,
) -> Response {
    let Some(org) = device.org else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let is_card = collection == "accessCards";
    control::response(
        app.db
            .run(move |db| {
                crate::external::entries(
                    db,
                    &org,
                    is_card,
                    query.get("status").map(String::as_str).unwrap_or(""),
                    query.get("lockId").map(String::as_str).unwrap_or(""),
                )
            })
            .await,
    )
}
async fn mcp(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Json(message): Json<Value>,
) -> Response {
    let Some(org) = device.org else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !message["method"].is_string() {
        return (StatusCode::BAD_REQUEST,Json(json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Expected a single JSON-RPC request"}}))).into_response();
    }
    if message["id"].is_null() {
        return StatusCode::ACCEPTED.into_response();
    }
    control::response(
        app.db
            .run(move |db| crate::external::mcp(db, &org, &message))
            .await,
    )
}
async fn codes(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    standalone(app, device, query, "accessCodes").await
}
async fn cards(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    standalone(app, device, query, "accessCards").await
}

async fn server_profile(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Json(body): Json<Value>,
) -> Response {
    let Some(org) = device.org else {
        return StatusCode::FORBIDDEN.into_response();
    };
    if device.via.is_some() {
        return StatusCode::FORBIDDEN.into_response();
    }
    control::response(
        app.db
            .run(move |db| {
                let tx = db.transaction()?;
                let result = jobs::server_profile(
                    &tx,
                    &org,
                    &device.id,
                    device.key_id.as_deref().unwrap_or(""),
                    &body,
                )?;
                tx.commit()?;
                Ok(result)
            })
            .await,
    )
}
async fn mqtt_authorize(Extension(device): Extension<Device>) -> Response {
    Json(json!({"clientId":device.client})).into_response()
}
async fn firmware_check(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Query(q): Query<BTreeMap<String, String>>,
) -> Response {
    if let Some(org) = device.org {
        control::response(
            app.db
                .run(move |db| {
                    crate::firmware::check(
                        db,
                        &org,
                        &device.id,
                        q.get("board").map(String::as_str).unwrap_or(""),
                        q.get("version").map(String::as_str).unwrap_or(""),
                    )
                })
                .await,
        )
    } else {
        Json(json!({"update":false})).into_response()
    }
}
async fn firmware_binary(
    State(app): State<App>,
    Extension(device): Extension<Device>,
    Query(q): Query<BTreeMap<String, String>>,
) -> Response {
    if device.org.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    crate::firmware::binary_response(
        app.db
            .run(move |db| {
                crate::firmware::binary(
                    db,
                    q.get("board").map(String::as_str).unwrap_or(""),
                    q.get("version").map(String::as_str).unwrap_or(""),
                )
            })
            .await,
    )
}
pub fn router(db: Store, host: String) -> Router {
    let app = App { db, host };
    Router::new()
        .route("/api/gateway-config", get(config))
        .route("/api/jobs", post(poll))
        .route("/api/server-profile", post(server_profile))
        .route("/api/mqtt/authorize", post(mqtt_authorize))
        .route("/api/jobs/report", post(report))
        .route("/api/jobs/renew", post(renew))
        .route("/api/wifi", get(wifi))
        .route("/api/firmware", get(firmware_check))
        .route("/api/firmware/binary", get(firmware_binary))
        .route("/api/gateway-logs", post(gateway_logs))
        .route("/api/codes", get(codes))
        .route("/api/cards", get(cards))
        .route("/api/mcp", post(mcp))
        .route("/api/mcp/{key}", post(mcp))
        .route("/api/dev/state", get(state_debug))
        .layer(DefaultBodyLimit::max(128 * 1024))
        .route_layer(middleware::from_fn_with_state(app.clone(), authenticate))
        .route("/api/healthz", get(async || Json(json!({"ok":true}))))
        .with_state(app)
}
