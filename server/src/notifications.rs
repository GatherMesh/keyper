use crate::{
    control::fail,
    documents as docs, external,
    store::{Store, digest},
};
use anyhow::{Result, ensure};
use axum::http::StatusCode;
use chrono::{Duration, Offset, TimeZone, Timelike, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{collections::BTreeSet, time::Duration as StdDuration};

struct SlackPost {
    org: String,
    token: String,
    channel: String,
    body: String,
    text: String,
    date: String,
    count: usize,
    daily: bool,
}
fn tz(org: &Value) -> chrono_tz::Tz {
    org["timezone"]
        .as_str()
        .and_then(|value| value.parse().ok())
        .unwrap_or(chrono_tz::Australia::Brisbane)
}
fn slack_request(db: &Connection, org: &str, test: bool) -> Result<Option<SlackPost>> {
    let config = docs::get(db, &format!("orgs/{org}/config/slack"))?.unwrap_or(Value::Null);
    let token = config["botToken"].as_str().unwrap_or("").trim();
    let channel = config["channel"].as_str().unwrap_or("").trim();
    if token.is_empty() || channel.is_empty() {
        if test {
            return fail(
                StatusCode::BAD_REQUEST,
                "Slack bot token and channel are not configured",
            );
        }
        return Ok(None);
    }
    if !test && config["enabled"] != true {
        return Ok(None);
    }
    let local = Utc::now().with_timezone(&tz(
        &docs::get(db, &format!("orgs/{org}"))?.unwrap_or(Value::Null)
    ));
    let date = local.format("%Y-%m-%d").to_string();
    let daily = config["mode"] != "onchange";
    if !test && daily && (local.hour() < 8 || config["lastPostDate"] == date) {
        return Ok(None);
    }
    let payload = external::entries(db, org, false, "active", "")?;
    let codes = payload["codes"].as_array().cloned().unwrap_or_default();
    let mut lines = vec![];
    for code in &codes {
        let locks = code["locks"]
            .as_array()
            .filter(|locks| !locks.is_empty())
            .cloned()
            .unwrap_or_else(|| vec![json!({"name":code["name"],"applied":true})]);
        for door in locks {
            let name = door["name"].as_str().unwrap_or("Unnamed");
            let mut line = format!("{name}: `{}`", code["code"].as_str().unwrap_or(""));
            if let Some(end) = code["end"].as_str() {
                line.push_str(&format!(" (until {})", end.replace('T', " ")));
            }
            if door["applied"] != true {
                line.push_str(&format!(" :hourglass: _not yet on {name}_"));
            }
            lines.push(line);
        }
    }
    let body = if lines.is_empty() {
        "_No active codes._".to_owned()
    } else {
        lines.join("\n")
    };
    if !test && !daily && config["lastPosted"] == body {
        return Ok(None);
    }
    let text = format!(
        ":key: *Codes Today* — {}{}\n\n{body}",
        local.format("%A %-d %B"),
        if test { " (test)" } else { "" }
    );
    Ok(Some(SlackPost {
        org: org.to_owned(),
        token: token.to_owned(),
        channel: channel.to_owned(),
        body,
        text,
        date,
        count: codes.len(),
        daily: daily && !test,
    }))
}
fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .timeout(StdDuration::from_secs(15))
        .build()?)
}
async fn send_slack(store: &Store, request: SlackPost) -> Result<usize> {
    let response = client()?
        .post("https://slack.com/api/chat.postMessage")
        .bearer_auth(&request.token)
        .json(&json!({"channel":request.channel,"text":request.text,"unfurl_links":false}))
        .send()
        .await?;
    ensure!(
        response.status().is_success(),
        "Slack HTTP {}",
        response.status()
    );
    let result: Value = response.json().await?;
    ensure!(
        result["ok"] == true,
        "Slack rejected the request: {}",
        result["error"].as_str().unwrap_or("unknown error")
    );
    let count = request.count;
    store
        .run(move |db| {
            let mut patch = json!({"lastPosted":request.body});
            if request.daily {
                patch["lastPostDate"] = json!(request.date);
            }
            docs::patch(db, &format!("orgs/{}/config/slack", request.org), &patch)?;
            Ok(())
        })
        .await?;
    Ok(count)
}
pub async fn slack_test(store: Store, org: String) -> Result<Value> {
    let post = store
        .run(move |db| slack_request(db, &org, true))
        .await?
        .ok_or_else(|| anyhow::anyhow!("Slack is not configured"))?;
    let count = send_slack(&store, post).await.map_err(|_| {
        crate::control::Fault(
            StatusCode::BAD_REQUEST,
            "Slack test post failed; check bot token and channel",
        )
    })?;
    Ok(json!({"codes":count}))
}

struct DstPost {
    org: String,
    key: String,
    token: String,
    body: Value,
}
fn dst_requests(db: &Connection, org: &str) -> Result<Vec<DstPost>> {
    let org_doc = docs::get(db, &format!("orgs/{org}"))?.unwrap_or(Value::Null);
    let zone = tz(&org_doc);
    let now = Utc::now();
    let local = now.with_timezone(&zone);
    if local.hour() < 8 {
        return Ok(vec![]);
    }
    let before = local.offset().fix().local_minus_utc();
    let after = (now + Duration::days(4))
        .with_timezone(&zone)
        .offset()
        .fix()
        .local_minus_utc();
    if before == after {
        return Ok(vec![]);
    }
    let mut low = now.timestamp() / 60;
    let mut high = low + 4 * 24 * 60;
    while high - low > 1 {
        let middle = (low + high) / 2;
        let offset = zone
            .timestamp_opt(middle * 60, 0)
            .single()
            .map(|date| date.offset().fix().local_minus_utc())
            .unwrap_or(before);
        if offset == before {
            low = middle;
        } else {
            high = middle;
        }
    }
    let transition = Utc
        .timestamp_opt(high * 60, 0)
        .single()
        .expect("transition");
    let date = transition.with_timezone(&zone).date_naive();
    if (date - local.date_naive()).num_days() != 3 {
        return Ok(vec![]);
    }
    let config = docs::get(db, &format!("orgs/{org}/config/resend"))?.unwrap_or(Value::Null);
    let token = config["apiKey"].as_str().unwrap_or("").trim();
    let from = config["fromAddress"].as_str().unwrap_or("").trim();
    if token.is_empty() || from.is_empty() {
        return Ok(vec![]);
    }
    let mut recipients = BTreeSet::new();
    for row in docs::list(db, "admins")? {
        let admin = row.data;
        if admin["orgId"] == org
            && (admin["admin"] == true
                || admin["superadmin"] == true
                || matches!(
                    admin["role"].as_str(),
                    Some("Owner" | "Administrator" | "Operator")
                ))
            && let Some(email) = admin["email"].as_str().filter(|email| email.contains('@'))
        {
            recipients.insert(email.trim().to_lowercase());
        }
    }
    let site = org_doc["name"].as_str().unwrap_or("Your site");
    let direction = if after > before { "forward" } else { "back" };
    let minutes = (after - before).abs() / 60;
    let mut requests = vec![];
    for recipient in recipients {
        let key = hex::encode(digest(
            format!("{org}:{zone}:{transition}:{recipient}").as_bytes(),
        ));
        let path = format!("orgs/{org}/dstWarnings/{key}");
        let saved = docs::get(db, &path)?.unwrap_or(Value::Null);
        if saved["sentAt"].is_number() || saved["sentAt"].is_object() {
            continue;
        }
        let body = if saved["body"].is_object() {
            saved["body"].clone()
        } else {
            let body = json!({"from":from,"to":[recipient],"subject":format!("{site}: daylight saving changes in 3 days ({date})"),"text":format!("{site}'s clocks move {direction} {minutes} minutes on {date} ({zone}).\n\nKeyper will update lock clocks during the daily sync from 03:00 site time, once a gateway reaches each lock. Passage-mode schedules stay at their configured local hours. Please check the Gateways page and ensure that each gateway is powered, online and within Bluetooth range before the transition. Confirm the daily sync afterwards.")});
            docs::put(
                db,
                &path,
                &json!({"body":body,"createdAt":docs::stamp(docs::now_ms()),"transitionAt":docs::stamp(transition.timestamp_millis())}),
            )?;
            body
        };
        requests.push(DstPost {
            org: org.to_owned(),
            key,
            token: token.to_owned(),
            body,
        });
    }
    Ok(requests)
}
async fn send_dst(store: &Store, request: DstPost) -> Result<()> {
    let response = client()?
        .post("https://api.resend.com/emails")
        .bearer_auth(&request.token)
        .header("Idempotency-Key", format!("dst-{}", request.key))
        .json(&request.body)
        .send()
        .await?;
    ensure!(
        response.status().is_success(),
        "Resend HTTP {}",
        response.status()
    );
    let data: Value = response.json().await?;
    ensure!(data["id"].is_string(), "Resend returned no email ID");
    store
        .run(move |db| {
            docs::patch(
                db,
                &format!("orgs/{}/dstWarnings/{}", request.org, request.key),
                &json!({"sentAt":docs::stamp(docs::now_ms()),"emailId":data["id"]}),
            )?;
            Ok(())
        })
        .await
}

pub async fn sweep(store: &Store) -> Result<()> {
    let orgs = store
        .run(|db| {
            Ok(docs::list(db, "orgs")?
                .into_iter()
                .map(|row| docs::id(&row.path).to_owned())
                .collect::<Vec<_>>())
        })
        .await?;
    for org in orgs {
        let org_id = org.clone();
        if let Some(request) = store
            .run(move |db| slack_request(db, &org_id, false))
            .await?
            && send_slack(store, request).await.is_err()
        {
            eprintln!("Slack post failed for org {org}");
        }
        let org_id = org.clone();
        for request in store.run(move |db| dst_requests(db, &org_id)).await? {
            if send_dst(store, request).await.is_err() {
                eprintln!("DST warning failed for org {org}");
            }
            tokio::time::sleep(StdDuration::from_millis(600)).await;
        }
    }
    Ok(())
}
