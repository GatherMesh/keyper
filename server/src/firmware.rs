use crate::{
    control::{fail, response},
    documents as docs,
    store::valid_id,
};
use anyhow::{Result, ensure};
use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{fs, path::Path};

fn id(board: &str, version: &str) -> Result<String> {
    ensure!(
        valid_id(board)
            && !version.is_empty()
            && version.len() <= 100
            && version
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')),
        "Invalid firmware board/version"
    );
    Ok(format!("{board}__{version}"))
}
pub fn publish(
    db: &mut Connection,
    board: &str,
    version: &str,
    image: &Path,
    factory: Option<&Path>,
) -> Result<Value> {
    let id = id(board, version)?;
    let bytes = fs::read(image)?;
    let factory = factory.map(fs::read).transpose()?;
    ensure!(
        !bytes.is_empty() && bytes.len() <= 8 * 1024 * 1024,
        "Invalid firmware image size"
    );
    ensure!(
        factory
            .as_ref()
            .is_none_or(|bytes| !bytes.is_empty() && bytes.len() <= 32 * 1024 * 1024),
        "Invalid factory image size"
    );
    let tx = db.transaction()?;
    ensure!(
        docs::get(&tx, &format!("firmware/{id}"))?.is_none(),
        "Firmware version already published"
    );
    let mut catalog = json!({"id":id,"board":board,"version":version,"object":id,"md5":format!("{:x}",md5::compute(&bytes)),"size":bytes.len(),"createdAt":docs::stamp(docs::now_ms())});
    if factory.is_some() {
        catalog["factoryObject"] = json!(id);
    }
    tx.execute(
        "INSERT INTO firmware_images(id,payload,factory) VALUES(?1,?2,?3)",
        params![id, bytes, factory],
    )?;
    docs::put(&tx, &format!("firmware/{id}"), &catalog)?;
    tx.commit()?;
    Ok(catalog)
}
pub fn check(
    db: &Connection,
    org: &str,
    gateway: &str,
    board: &str,
    current: &str,
) -> Result<Value> {
    let Some(gateway) = docs::get(db, &format!("orgs/{org}/gateways/{gateway}"))? else {
        return Ok(json!({"update":false}));
    };
    let target = gateway["fwTarget"].as_str().unwrap_or("");
    if target.is_empty() || target == current {
        return Ok(json!({"update":false}));
    }
    let id = id(board, target)?;
    let catalog = docs::get(db, &format!("firmware/{id}"))?;
    Ok(catalog.map(|entry|json!({"update":true,"version":entry["version"],"md5":entry["md5"],"size":entry["size"]})).unwrap_or(json!({"update":false})))
}
pub fn binary(db: &Connection, board: &str, version: &str) -> Result<Vec<u8>> {
    let id = id(board, version)?;
    let bytes = db
        .query_row(
            "SELECT payload FROM firmware_images WHERE id=?",
            [id],
            |row| row.get::<_, Vec<u8>>(0),
        )
        .optional()?;
    bytes.ok_or_else(|| {
        crate::control::Fault(StatusCode::NOT_FOUND, "Firmware image not published").into()
    })
}
pub fn binary_response(result: Result<Vec<u8>>) -> Response {
    match result {
        Ok(bytes) => (
            [
                (header::CONTENT_TYPE, "application/octet-stream"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            bytes,
        )
            .into_response(),
        Err(error) => response(Err(error)),
    }
}
pub fn factory(db: &Connection, body: &Value) -> Result<Value> {
    let id = id(
        body["board"].as_str().unwrap_or(""),
        body["version"].as_str().unwrap_or(""),
    )?;
    let bytes: Option<Vec<u8>> = db
        .query_row(
            "SELECT factory FROM firmware_images WHERE id=?",
            [id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let Some(bytes) = bytes else {
        return fail(StatusCode::NOT_FOUND, "Factory image not published");
    };
    Ok(json!({"base64":STANDARD.encode(bytes)}))
}
