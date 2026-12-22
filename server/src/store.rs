use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

#[derive(Clone)]
pub struct Store(Arc<Mutex<Connection>>);

pub fn digest(secret: &[u8]) -> [u8; 32] {
    Sha256::digest(secret).into()
}

pub fn valid_id(id: &str) -> bool {
    (1..=100).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

pub fn random_hex() -> Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("OS randomness unavailable"))?;
    Ok(hex::encode(bytes))
}

impl Store {
    pub fn open(dir: &Path, init: bool) -> Result<Self> {
        let path = dir.join("keyper.db");
        ensure!(init || path.is_file(), "Run keyper init first");
        let db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;",
        )?;
        if init {
            db.execute_batch(include_str!("schema.sql"))?;
        }
        let version: u32 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        ensure!(
            version == 1,
            "Unsupported Keyper database version {version}"
        );
        db.execute_batch(include_str!("control.sql"))?;
        Ok(Self(Arc::new(Mutex::new(db))))
    }

    // Keep SQLite waits and durable commits off the network executor.
    pub async fn run<T, F>(&self, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    {
        let db = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = db
                .lock()
                .map_err(|_| anyhow::anyhow!("Database unavailable"))?;
            f(&mut guard)
        })
        .await?
    }

    pub async fn enroll(&self, id: String) -> Result<String> {
        ensure!(
            valid_id(&id),
            "Expected 1–100 letters, digits, underscores or hyphens"
        );
        let key = format!("kps_{}", random_hex()?);
        let hash = digest(key.as_bytes());
        let client = random_hex()?;
        self.run(move |db| {
            db.execute(
                "INSERT INTO gateways(id, key_hash, client_id) VALUES (?1, ?2, ?3)",
                params![id, hash, client],
            )
            .context("Could not enrol gateway (already enrolled?)")?;
            Ok(())
        })
        .await?;
        Ok(key)
    }

    pub async fn authenticate(&self, id: String, hash: [u8; 32]) -> Result<Option<String>> {
        self.run(move |db| {
            Ok(db
                .query_row(
                    "SELECT client_id FROM gateways WHERE id=?1 AND key_hash=?2",
                    params![id, hash],
                    |row| row.get(0),
                )
                .optional()?)
        })
        .await
    }

    pub async fn authenticate_broker(
        &self,
        id: String,
        hash: [u8; 32],
        client: String,
    ) -> Result<bool> {
        self.run(move |db| {
            let row: Option<(String, Vec<u8>, Option<String>)> = db.query_row(
                "SELECT g.id,g.key_hash,b.gateway_id FROM gateways g LEFT JOIN gateway_bindings b ON g.client_id=b.client_id WHERE g.client_id=?",
                [client], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).optional()?;
            Ok(row.is_some_and(|(stored_id,stored_hash,gateway_id)| {
                if let Some(gateway_id) = gateway_id {
                    let bound = digest(&[hash.as_slice(),stored_id.as_bytes()].concat());
                    gateway_id == id && stored_hash == bound
                } else { stored_id == id && stored_hash == hash }
            }))
        }).await
    }

    pub async fn start_session(&self, client: String) -> Result<(i64, i64)> {
        self.run(move |db| {
            Ok(db.query_row(
                "UPDATE gateways SET session=session+1 WHERE client_id=?
                 RETURNING session,wake_seq",
                [client],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .await
    }

    pub async fn wake_sequence(&self, client: String, session: i64) -> Result<i64> {
        self.run(move |db| {
            // A missing row means the connection was revoked or superseded.
            Ok(db.query_row(
                "SELECT wake_seq FROM gateways WHERE client_id=?1 AND session=?2",
                params![client, session],
                |row| row.get(0),
            )?)
        })
        .await
    }

    pub async fn signal(&self, id: String, returning: bool) -> Result<()> {
        self.run(move |db| {
            let n = db.execute(
                "UPDATE gateways SET wake_seq=wake_seq+1,
                return_until=CASE WHEN ?1 THEN unixepoch()+300 ELSE return_until END WHERE id=?2",
                params![returning, id],
            )?;
            ensure!(n == 1, "Unknown gateway");
            Ok(())
        })
        .await
    }

    pub async fn heartbeat(
        &self,
        client: String,
        mqtt: bool,
        wake: bool,
        count: usize,
    ) -> Result<bool> {
        self.run(move |db| {
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let returning: bool = tx.query_row(
                "SELECT return_until > unixepoch() FROM gateways WHERE client_id=?",
                [&client],
                |row| row.get(0),
            )?;
            tx.execute(
                "UPDATE gateways SET last_seen=unixepoch(), mqtt_reported=?1,
                polls=polls+1, sightings=CASE WHEN ?2 THEN sightings ELSE ?3 END,
                wake_polls=wake_polls+?2, return_until=0 WHERE client_id=?4",
                params![mqtt, wake, count as i64, client],
            )?;
            tx.commit()?;
            Ok(returning)
        })
        .await
    }

    pub async fn status(&self) -> Result<()> {
        self.run(|db| {
            let mut stmt = db.prepare("SELECT id,coalesce(datetime(last_seen,'unixepoch'),'never'),polls,
                mqtt_reported,wake_polls,sightings,return_until>unixepoch() FROM gateways ORDER BY id")?;
            let mut rows = stmt.query([])?;
            println!("Gateway | Last poll (UTC) | Polls | MQTT reported | Wake polls | Sightings | Return queued");
            while let Some(r) = rows.next()? {
                println!("{} | {} | {} | {} | {} | {} | {}",r.get::<_,String>(0)?,r.get::<_,String>(1)?,
                    r.get::<_,i64>(2)?,r.get::<_,bool>(3)?,r.get::<_,i64>(4)?,r.get::<_,i64>(5)?,r.get::<_,bool>(6)?);
            }
            Ok(())
        }).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory() -> Store {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("schema.sql")).unwrap();
        Store(Arc::new(Mutex::new(db)))
    }

    #[tokio::test]
    async fn separate_credentials_and_session_replacement() -> Result<()> {
        let db = memory();
        let id = "gw-a".to_owned();
        let key = db.enroll(id.clone()).await?;
        let hash = digest(key.as_bytes());
        db.enroll("gw-b".into()).await?;
        assert!(db.enroll(id.clone()).await.is_err());
        assert!(db.authenticate("gw-b".into(), hash).await?.is_none());
        let client = db.authenticate(id.clone(), hash).await?.unwrap();
        let (old, _) = db.start_session(client.clone()).await?;
        let (new, before) = db.start_session(client.clone()).await?;
        assert!(db.wake_sequence(client.clone(), old).await.is_err());
        db.signal(id, false).await?;
        assert_eq!(db.wake_sequence(client, new).await?, before + 1);
        Ok(())
    }

    #[tokio::test]
    async fn simultaneous_polls_consume_a_return_only_once_and_expiry_is_enforced() -> Result<()> {
        let db = memory();
        let id = "gw-a".to_owned();
        let key = db.enroll(id.clone()).await?;
        let client = db
            .authenticate(id.clone(), digest(key.as_bytes()))
            .await?
            .unwrap();
        db.signal(id.clone(), true).await?;
        let (a, b) = tokio::try_join!(
            db.heartbeat(client.clone(), false, false, 2),
            db.heartbeat(client.clone(), true, true, 0)
        )?;
        assert_ne!(a, b);
        db.signal(id, true).await?;
        db.run(|db| {
            db.execute("UPDATE gateways SET return_until=unixepoch()-1", [])?;
            Ok(())
        })
        .await?;
        assert!(!db.heartbeat(client, false, false, 0).await?);
        Ok(())
    }
}
