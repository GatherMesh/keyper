use crate::{documents as docs, store::valid_id};
use anyhow::Result;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn valid(value: &str) -> bool {
    valid_id(value) && value.len() <= 63
}
fn station(value: &Value) -> Option<String> {
    let mac = value.as_str()?;
    if mac.len() != 17
        || mac.split(':').count() != 6
        || !mac
            .split(':')
            .all(|part| part.len() == 2 && part.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return None;
    }
    Some(mac.replace(':', "").to_lowercase())
}
fn parents(settings: &Value) -> Vec<String> {
    if settings["meshMode"] != "mesh_only" {
        return vec![];
    }
    let Some(parent) = settings["meshParent"].as_str().filter(|id| valid(id)) else {
        return vec![];
    };
    let mut ids = vec![parent.to_owned()];
    if let Some(backups) = settings["meshBackups"].as_array() {
        if backups.len() > 2 {
            return vec![];
        }
        for backup in backups {
            let Some(id) = backup.as_str().filter(|id| valid(id)) else {
                return vec![];
            };
            if ids.iter().any(|old| old == id) {
                return vec![];
            }
            ids.push(id.to_owned());
        }
    } else if !settings["meshBackups"].is_null() {
        return vec![];
    }
    ids
}
fn registered(gateway: &Value) -> Vec<String> {
    if let Some(ids) = gateway["meshLinkParents"].as_array() {
        let values: Vec<_> = ids
            .iter()
            .filter_map(Value::as_str)
            .filter(|id| valid(id))
            .map(str::to_owned)
            .collect();
        if ids.len() == values.len() && ids.len() <= 3 {
            return values;
        }
    }
    gateway["meshLinkParent"]
        .as_str()
        .filter(|id| valid(id))
        .map(|id| vec![id.to_owned()])
        .unwrap_or_default()
}
fn gateway_path(org: &str, id: &str) -> String {
    format!("orgs/{org}/gateways/{id}")
}
fn link_path(org: &str, id: &str, parent: &str, preferred: &str) -> String {
    format!(
        "orgs/{org}/meshLinks/{}",
        if parent == preferred {
            id.to_owned()
        } else {
            format!("{id}~{parent}")
        }
    )
}
fn wifi() -> Value {
    json!({"mode":"wifi"})
}
fn secret(bytes: usize) -> Result<String> {
    let mut random = vec![0; bytes];
    getrandom::fill(&mut random).map_err(|_| anyhow::anyhow!("OS randomness unavailable"))?;
    Ok(hex::encode(random))
}

pub fn allow_relay(
    db: &Connection,
    org: &str,
    id: &str,
    via: &str,
    key_id: &str,
    path: &str,
) -> Result<bool> {
    if !valid(id)
        || !valid(via)
        || id == via
        || !matches!(
            path,
            "/api/jobs"
                | "/api/jobs/report"
                | "/api/jobs/renew"
                | "/api/gateway-logs"
                | "/api/gateway-config"
        )
    {
        return Ok(false);
    }
    let hub = docs::get(db, &gateway_path(org, via))?.unwrap_or(Value::Null);
    let leaf = docs::get(db, &gateway_path(org, id))?.unwrap_or(Value::Null);
    let primary = docs::get(db, &link_path(org, id, via, via))?.unwrap_or(Value::Null);
    let link = if primary["parent"] == via {
        primary
    } else {
        docs::get(db, &link_path(org, id, via, id))?.unwrap_or(Value::Null)
    };
    let permitted = link["child"] == id
        && link["parent"] == via
        && link["keyId"] == key_id
        && registered(&leaf).iter().any(|p| p == via)
        && hub["settings"]["meshMode"] == "mesh_wifi"
        && station(&hub["mac"]).as_deref() == link["hubMac"].as_str()
        && station(&leaf["mac"]).as_deref() == link["mac"].as_str();
    Ok(permitted && (path != "/api/jobs" || parents(&leaf["settings"]).iter().any(|p| p == via)))
}

pub fn config(
    db: &Connection,
    org: &str,
    id: &str,
    key_id: &str,
    via: Option<&str>,
    multi: bool,
) -> Result<Value> {
    if !valid(id) {
        return Ok(wifi());
    }
    let gw_path = gateway_path(org, id);
    let gateway = docs::get(db, &gw_path)?.unwrap_or(Value::Null);
    let settings = &gateway["settings"];
    let mut wanted = parents(settings);
    let previous = registered(&gateway);
    if let Some(via) = via {
        if gateway["meshFailover"] != true && previous.len() <= 1 {
            wanted.truncate(1);
        }
        return Ok(if wanted.iter().any(|id| id == via) && wanted == previous {
            json!({"mode":"mesh_only"})
        } else {
            wifi()
        });
    }
    let mac = station(&gateway["mac"]);
    let links = docs::list(db, &format!("orgs/{org}/meshLinks"))?;
    if settings["meshMode"] == "mesh_only" || !previous.is_empty() {
        if !multi {
            wanted.truncate(1);
        }
        if settings["meshMode"] == "mesh_only"
            && (wanted.is_empty() || wanted.iter().any(|parent| parent == id) || mac.is_none())
        {
            return Ok(wifi());
        }
        let mut seen = BTreeSet::new();
        if let Some(mac) = &mac {
            seen.insert(mac.clone());
        }
        let mut peers = vec![];
        let mut changes = BTreeMap::new();
        let mut refresh = BTreeSet::new();
        for parent in &wanted {
            let hub = docs::get(db, &gateway_path(org, parent))?.unwrap_or(Value::Null);
            let channel = hub["meshChannel"].as_u64().unwrap_or(0);
            let Some(hub_mac) = station(&hub["mac"]) else {
                return Ok(wifi());
            };
            if hub["settings"]["meshMode"] != "mesh_wifi"
                || hub["meshMode"] != "mesh_wifi"
                || (wanted.len() > 1 && hub["meshFailover"] != true)
                || !seen.insert(hub_mac.clone())
                || !(1..=13).contains(&channel)
            {
                return Ok(wifi());
            }
            let members: Vec<_> = links
                .iter()
                .filter(|link| link.data["parent"] == *parent)
                .collect();
            let current = members.iter().find(|link| link.data["child"] == id);
            let others: Vec<_> = members
                .iter()
                .filter(|link| link.data["child"] != id)
                .collect();
            if others.len() >= 4
                || others
                    .iter()
                    .any(|link| link.data["mac"].as_str() == mac.as_deref())
            {
                return Ok(wifi());
            }
            let pmk = members
                .iter()
                .find_map(|link| {
                    if link.data["hubMac"] == hub_mac {
                        link.data["pmk"].as_str().map(str::to_owned)
                    } else {
                        None
                    }
                })
                .unwrap_or(secret(16)?);
            let unchanged = current.is_some_and(|link| {
                link.data["keyId"] == key_id
                    && link.data["mac"].as_str() == mac.as_deref()
                    && link.data["hubMac"] == hub_mac
                    && link.data["pmk"] == pmk
                    && link.data["secret"].is_string()
            });
            let link_secret = if unchanged {
                current.unwrap().data["secret"].as_str().unwrap().to_owned()
            } else {
                secret(48)?
            };
            let name = link_path(org, id, parent, &wanted[0]);
            if !unchanged || current.is_some_and(|link| link.path != name) {
                changes.insert(name,json!({"child":id,"parent":parent,"mac":mac,"hubMac":hub_mac,"keyId":key_id,"secret":link_secret,"pmk":pmk}));
                refresh.insert(parent.clone());
            }
            peers.push(
                json!({"id":parent,"mac":hub_mac,"secret":link_secret,"channel":channel,"pmk":pmk}),
            );
        }
        for old in &previous {
            let name = link_path(org, id, old, &previous[0]);
            if !wanted.contains(old) || link_path(org, id, old, &wanted[0]) != name {
                if !changes.contains_key(&name) {
                    docs::delete(db, &name)?;
                }
                refresh.insert(old.clone());
            }
        }
        for (path, data) in &changes {
            docs::put(db, path, data)?;
        }
        if previous != wanted || !changes.is_empty() {
            let mut gateway = gateway.clone();
            gateway["meshLinkParents"] = json!(wanted);
            gateway["meshLinkParent"] = json!(wanted.first());
            docs::put(db, &gw_path, &gateway)?;
        }
        for hub in refresh {
            let path = gateway_path(org, &hub);
            if docs::get(db, &path)?.is_some() {
                docs::patch(
                    db,
                    &path,
                    &json!({"pendingOps":{"$transform":"union","values":["check_config"]}}),
                )?;
            }
        }
        if settings["meshMode"] != "mesh_wifi" {
            return Ok(if let Some(first) = peers.first() {
                json!({"mode":"mesh_only","channel":first["channel"],"pmk":first["pmk"],"peers":peers})
            } else {
                wifi()
            });
        }
    }
    if settings["meshMode"] != "mesh_wifi" || mac.is_none() {
        return Ok(wifi());
    }
    let links = docs::list(db, &format!("orgs/{org}/meshLinks"))?;
    let members: Vec<_> = links
        .iter()
        .filter(|link| link.data["parent"] == id && link.data["hubMac"].as_str() == mac.as_deref())
        .take(4)
        .collect();
    let pmk = members.iter().find_map(|link| link.data["pmk"].as_str());
    let peers:Vec<_>=members.iter().filter(|link|pmk.is_some()&&link.data["pmk"].as_str()==pmk).map(|link|json!({"id":link.data["child"],"mac":link.data["mac"],"secret":link.data["secret"]})).collect();
    Ok(json!({"mode":"mesh_wifi","pmk":pmk,"peers":peers}))
}
