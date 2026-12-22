use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Map, Value, json};

#[derive(Clone, Serialize)]
pub struct Row {
    pub path: String,
    pub data: Value,
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn stamp(ms: i64) -> Value {
    json!({"$timestamp": ms, "seconds": ms.div_euclid(1000), "nanoseconds": ms.rem_euclid(1000) * 1000000})
}

pub fn millis(value: &Value) -> Option<i64> {
    value["$timestamp"]
        .as_i64()
        .or_else(|| value["seconds"].as_i64().map(|s| s * 1000))
}

pub fn valid_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1200
        && path.split('/').all(|part| {
            !part.is_empty()
                && part.len() <= 200
                && part != "."
                && part != ".."
                && !part.chars().any(char::is_control)
        })
}

pub fn get(db: &Connection, path: &str) -> Result<Option<Value>> {
    let raw: Option<String> = db
        .query_row("SELECT data FROM documents WHERE path=?", [path], |row| {
            row.get(0)
        })
        .optional()?;
    raw.map(|value| Ok(serde_json::from_str(&value)?))
        .transpose()
}

pub fn list(db: &Connection, parent: &str) -> Result<Vec<Row>> {
    let mut query = db.prepare("SELECT path, data FROM documents WHERE parent=? ORDER BY path")?;
    let rows = query.query_map([parent], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    rows.map(|row| {
        let (path, data) = row?;
        Ok(Row {
            path,
            data: serde_json::from_str(&data)?,
        })
    })
    .collect()
}

pub fn id(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

pub fn put(db: &Connection, path: &str, data: &Value) -> Result<()> {
    ensure!(valid_path(path) && data.is_object(), "Invalid document");
    let parent = path
        .rsplit_once('/')
        .map(|(parent, _)| parent)
        .unwrap_or("");
    db.execute("INSERT INTO documents(path,parent,data) VALUES (?1,?2,?3) ON CONFLICT(path) DO UPDATE SET data=excluded.data", params![path, parent, data.to_string()])?;
    Ok(())
}

pub fn delete(db: &Connection, path: &str) -> Result<()> {
    db.execute("DELETE FROM documents WHERE path=?", [path])?;
    Ok(())
}

pub fn field<'a>(value: &'a Value, path: &str) -> &'a Value {
    path.split('.')
        .fold(value, |value, segment| &value[segment])
}

pub fn assign(value: &mut Value, path: &str, replacement: Value) {
    let mut current = value;
    let mut parts = path.split('.').peekable();
    while let Some(part) = parts.next() {
        if !current.is_object() {
            *current = json!({});
        }
        let map = current.as_object_mut().expect("object");
        if parts.peek().is_none() {
            if replacement["$transform"] == "delete" {
                map.remove(part);
            } else {
                map.insert(part.to_owned(), replacement);
            }
            return;
        }
        current = map.entry(part.to_owned()).or_insert_with(|| json!({}));
    }
}

fn materialize(previous: &Value, incoming: &Value, merge: bool) -> Value {
    if let Some(action) = incoming["$transform"].as_str() {
        return match action {
            "timestamp" => stamp(now_ms()),
            "increment" => {
                if let (Some(a), Some(b)) = (previous.as_i64(), incoming["value"].as_i64()) {
                    json!(a.saturating_add(b))
                } else {
                    json!(
                        previous.as_f64().unwrap_or(0.0)
                            + incoming["value"].as_f64().unwrap_or(0.0)
                    )
                }
            }
            "union" | "remove" => {
                let mut values = previous.as_array().cloned().unwrap_or_default();
                for item in incoming["values"].as_array().into_iter().flatten() {
                    if action == "remove" {
                        values.retain(|value| value != item);
                    } else if !values.contains(item) {
                        values.push(item.clone());
                    }
                }
                json!(values)
            }
            _ => Value::Null,
        };
    }
    if incoming["$timestamp"].is_number() {
        return incoming.clone();
    }
    if let Some(fields) = incoming.as_object() {
        let mut map = if merge {
            previous.as_object().cloned().unwrap_or_default()
        } else {
            Map::new()
        };
        for (key, value) in fields {
            if value["$transform"] == "delete" {
                map.remove(key);
            } else {
                map.insert(key.clone(), materialize(&previous[key], value, merge));
            }
        }
        return Value::Object(map);
    }
    incoming.clone()
}

pub fn apply(old: &Value, incoming: &Value, merge: bool, dotted: bool) -> Result<Value> {
    ensure!(incoming.is_object(), "Expected document object");
    if !dotted {
        return Ok(materialize(old, incoming, merge));
    }
    let mut result = old.clone();
    for (key, value) in incoming.as_object().expect("object") {
        let replacement = if value["$transform"] == "delete" {
            value.clone()
        } else {
            materialize(field(&result, key), value, false)
        };
        assign(&mut result, key, replacement);
    }
    Ok(result)
}

pub fn patch(db: &Connection, path: &str, incoming: &Value) -> Result<Value> {
    let current = get(db, path)?.unwrap_or_else(|| json!({}));
    let data = apply(&current, incoming, true, false)?;
    put(db, path, &data)?;
    Ok(data)
}
