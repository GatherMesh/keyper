mod api;
mod broker;
mod control;
mod documents;
mod external;
mod firmware;
mod jobs;
mod mesh;
mod notifications;
mod store;
mod tls;
mod web;

use anyhow::Result;
use clap::{Parser, Subcommand};
use hyper::server::conn::http1;
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use std::{
    fs,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use store::Store;
use tokio::{net::TcpListener, sync::Semaphore, time::timeout};

#[derive(Parser)]
#[command(version, about = "Standalone Keyper access control server")]
struct Options {
    #[arg(long, global = true, env = "KEYPER_DATA", default_value = "data")]
    data: PathBuf,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Create the database and a private TLS certificate for this host.
    Init {
        #[arg(long)]
        host: String,
    },
    /// Generate a dedicated gateway key. Copy stdout now, only a hash is stored.
    Enroll { id: String },
    /// Remove the gateway and disconnect any active session.
    Revoke { id: String },
    /// Publish firmware and an optional USB factory image to the local catalogue.
    PublishFirmware {
        board: String,
        version: String,
        image: PathBuf,
        #[arg(long)]
        factory: Option<PathBuf>,
    },
    /// Run HTTPS and MQTT on a shared TLS port.
    Serve {
        #[arg(long, default_value = "127.0.0.1:8443")]
        bind: SocketAddr,
        /// Limit a wildcard listener to connections to one local IP.
        #[arg(long)]
        local_ip: Option<IpAddr>,
        /// Optional loopback HTTP listener for browser testing.
        #[arg(long)]
        web_bind: Option<SocketAddr>,
    },
    /// Show the last real heartbeat from each enrolled gateway.
    Status,
    /// Send a wake hint to a subscribed gateway.
    Wake { id: String },
    /// Ask a gateway to return to Firebase on its next poll within five minutes.
    Return { id: String },
}

#[tokio::main]
async fn main() -> Result<()> {
    // Both the embedded TLS listener and the outbound HTTPS client use rustls.
    // Select a provider explicitly when dependencies enable multiple providers.
    let _ = tokio_rustls::rustls::crypto::aws_lc_rs::default_provider().install_default();
    let Options { data, command } = Options::parse();
    if let Command::Init { host } = command {
        tls::init(&data, &host)?;
        Store::open(&data, true)?;
        println!(
            "Initialised {} for {host}. Gateway CA: {}",
            data.display(),
            data.join("ca.pem").display()
        );
        return Ok(());
    }
    let db = Store::open(&data, false)?;
    match command {
        Command::Init { .. } => unreachable!(),
        Command::Enroll { id } => println!("{}", db.enroll(id).await?),
        Command::Revoke { id } => {
            db.run(move |db| {
                anyhow::ensure!(
                    db.execute("DELETE FROM gateways WHERE id=?", [id])? == 1,
                    "Unknown gateway"
                );
                Ok(())
            })
            .await?
        }
        Command::PublishFirmware {
            board,
            version,
            image,
            factory,
        } => {
            let published = db
                .run(move |db| firmware::publish(db, &board, &version, &image, factory.as_deref()))
                .await?;
            println!("{}", serde_json::to_string_pretty(&published)?);
        }
        Command::Status => db.status().await?,
        Command::Wake { id } => db.signal(id, false).await?,
        Command::Return { id } => db.signal(id, true).await?,
        Command::Serve {
            bind,
            local_ip,
            web_bind,
        } => serve(&data, db, bind, local_ip, web_bind).await?,
    }
    Ok(())
}

async fn serve(
    dir: &Path,
    db: Store,
    bind: SocketAddr,
    local_ip: Option<IpAddr>,
    web_bind: Option<SocketAddr>,
) -> Result<()> {
    let tls = tls::acceptor(dir)?;
    let host = fs::read_to_string(dir.join("host"))?;
    let app = api::router(db.clone(), host.clone())
        .merge(control::router(db.clone()))
        .fallback(web::asset);
    if let Some(web_bind) = web_bind {
        anyhow::ensure!(
            web_bind.ip().is_loopback(),
            "HTTP browser listener must be loopback-only"
        );
        let web_listener = TcpListener::bind(web_bind).await?;
        println!("Keyper web app at http://{}", web_listener.local_addr()?);
        let browser_app = app.clone();
        tokio::spawn(async move {
            if let Err(error) = axum::serve(web_listener, browser_app).await {
                eprintln!("Browser listener failed: {error}");
            }
        });
    }
    let app = app.layer(axum::middleware::from_fn(
        |mut request: axum::extract::Request, next: axum::middleware::Next| async move {
            request
                .headers_mut()
                .insert("x-keyper-tls", axum::http::HeaderValue::from_static("1"));
            next.run(request).await
        },
    ));
    let sweep_db = db.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        loop {
            interval.tick().await;
            if let Err(error) = sweep_db
                .run(|db| {
                    let tx = db.transaction()?;
                    jobs::sweep(&tx)?;
                    tx.commit()?;
                    Ok(())
                })
                .await
            {
                eprintln!("Reconcile sweep failed: {error:#}");
            }
            if notifications::sweep(&sweep_db).await.is_err() {
                eprintln!("Notification sweep failed");
            }
        }
    });
    let listener = TcpListener::bind(bind).await?;
    let port = listener.local_addr()?.port();
    println!("Keyper at https://{host}:{port}/api (HTTPS + MQTT over TLS)");
    if port != 443 {
        eprintln!("Current ESP32 firmware requires MQTT on port 443.");
    }
    let slots = Arc::new(Semaphore::new(128));
    loop {
        let (socket, _) = tokio::select! {
            _ = tokio::signal::ctrl_c() => return Ok(()),
            result = listener.accept() => result?,
        };
        if local_ip.is_some_and(|ip| socket.local_addr().map(|a| a.ip()).ok() != Some(ip)) {
            continue;
        }
        let Ok(permit) = slots.clone().try_acquire_owned() else {
            continue;
        };
        let (tls, db, app) = (tls.clone(), db.clone(), app.clone());
        tokio::spawn(async move {
            let _permit = permit;
            let Ok(Ok(stream)) = timeout(Duration::from_secs(10), tls.accept(socket)).await else {
                return;
            };
            if stream.get_ref().1.alpn_protocol() == Some(b"mqtt") {
                let _ = broker::serve(stream, db).await;
            } else {
                let connection = http1::Builder::new()
                    .timer(TokioTimer::new())
                    .header_read_timeout(Duration::from_secs(90))
                    .serve_connection(TokioIo::new(stream), TowerToHyperService::new(app));
                let _ = timeout(Duration::from_secs(600), connection).await;
            }
        });
    }
}
