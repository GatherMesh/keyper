//! Gateway-only MQTT 3.1.1 broker. A session can receive a non-retained
//! notification on precisely one topic. Lock state never travels over MQTT.
use crate::store::{Store, digest, valid_id};
use anyhow::{Context, Result, ensure};
use mqtt_proto::{
    Pid, Protocol, QoS, QosPid, TopicName,
    v3::{Connack, ConnectReturnCode, Header, Packet, Publish},
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::time::{Duration, interval, timeout};

// Bound the frame before asking the codec to allocate for MQTT fields.
async fn read(reader: &mut (impl AsyncRead + Unpin)) -> Result<Packet> {
    let mut buf = [0u8; 2048];
    reader.read_exact(&mut buf[..2]).await?;
    let mut start = 2;
    if buf[1] & 128 != 0 {
        buf[2] = reader.read_u8().await?;
        ensure!(buf[2] & 128 == 0);
        start = 3;
    }
    let header = Header::decode(&buf[..start])?;
    let size = start + header.remaining_len as usize;
    ensure!(size <= buf.len());
    ensure!(matches!(buf[0], 0x10 | 0x82 | 0x40 | 0xc0 | 0xe0));
    reader.read_exact(&mut buf[start..size]).await?;
    let packet = Packet::decode(&buf[..size])?.context("incomplete MQTT frame")?;
    ensure!(packet.encode_len()? == size);
    Ok(packet)
}

async fn send(writer: &mut (impl AsyncWrite + Unpin), packet: Packet) -> Result<()> {
    let data = packet.encode()?;
    write(writer, data.as_ref()).await
}

async fn write(writer: &mut (impl AsyncWrite + Unpin), data: &[u8]) -> Result<()> {
    timeout(Duration::from_secs(5), async {
        writer.write_all(data).await?;
        writer.flush().await
    })
    .await??;
    Ok(())
}

pub async fn serve(stream: impl AsyncRead + AsyncWrite + Unpin, db: Store) -> Result<()> {
    let (mut rx, mut tx) = tokio::io::split(stream);
    let Packet::Connect(connect) = timeout(Duration::from_secs(10), read(&mut rx)).await?? else {
        anyhow::bail!("expected CONNECT");
    };
    let id = connect.username.as_deref().unwrap_or_default();
    let permitted = connect.protocol == Protocol::V311
        && connect.clean_session
        && connect.last_will.is_none()
        && valid_id(id)
        && connect.password.is_some()
        && db
            .authenticate_broker(
                id.to_owned(),
                digest(connect.password.as_deref().unwrap_or_default()),
                connect.client_id.to_string(),
            )
            .await?;
    if !permitted {
        send(
            &mut tx,
            Packet::Connack(Connack::new(false, ConnectReturnCode::NotAuthorized)),
        )
        .await?;
        return Ok(());
    }
    let topic = format!("keyper/v1/{}/wake", connect.client_id);
    let name = TopicName::try_from(topic.as_str())?;
    let keepalive = Duration::from_millis(u64::from(connect.keep_alive.clamp(10, 120)) * 1500);
    let client = connect.client_id.to_string();
    drop(connect);
    // New clean sessions replace older ones. Ignore wakes sent before CONNECT:
    // the ESP32 already polls on SUBACK and after a reconnect.
    let (session, mut delivered) = db.start_session(client.clone()).await?;
    send(
        &mut tx,
        Packet::Connack(Connack::new(false, ConnectReturnCode::Accepted)),
    )
    .await?;
    let mut tick = interval(Duration::from_millis(500));
    let mut subscribed = false;
    let mut pid = Pid::default();
    let mut outstanding = None;
    loop {
        // Keep the read future alive across wake checks, even for fragmented frames.
        let next = timeout(keepalive, read(&mut rx));
        tokio::pin!(next);
        let packet = loop {
            tokio::select! {
                packet = &mut next => break packet??,
                _ = tick.tick() => {
                    let sequence = db.wake_sequence(client.clone(), session).await?;
                    if subscribed && sequence != delivered && outstanding.is_none() {
                        let wake = Publish::new(QosPid::Level1(pid), name.clone(), b"wake".as_slice().into());
                        send(&mut tx, Packet::Publish(wake)).await?;
                        delivered = sequence;
                        outstanding = Some(tokio::time::Instant::now());
                    }
                    if let Some(sent) = outstanding {
                        // A lost PUBACK forces a clean reconnect and a fresh /jobs poll.
                        ensure!(sent.elapsed() < Duration::from_secs(15));
                    }
                }
            }
        };
        match packet {
            Packet::Subscribe(s) => {
                let allowed =
                    matches!(s.topics.as_slice(), [(filter, QoS::Level1)] if **filter == topic);
                // mqtt-proto 0.4 serialises SUBACK failure as 3. The wire value
                // is 0x80. Only single-topic requests are supported here.
                ensure!(s.topics.len() == 1);
                let [hi, lo] = s.pid.value().to_be_bytes();
                write(&mut tx, &[0x90, 3, hi, lo, if allowed { 1 } else { 0x80 }]).await?;
                if !allowed {
                    return Ok(());
                }
                subscribed = true;
            }
            Packet::Pingreq => send(&mut tx, Packet::Pingresp).await?,
            Packet::Puback(ack) if outstanding.is_some() && ack == pid => {
                outstanding = None;
                pid += 1;
            }
            _ => return Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reads_one_message_at_a_time_and_refuses_publishes_and_oversized_frames() {
        let mut input: &[u8] = &[0xc0, 0, 0xe0, 0];
        assert_eq!(read(&mut input).await.unwrap(), Packet::Pingreq);
        assert_eq!(read(&mut input).await.unwrap(), Packet::Disconnect);
        for mut frame in [&[0x30, 0][..], &[0x10, 0xff, 0x7f], &[0xc0, 1, 0]] {
            assert!(read(&mut frame).await.is_err());
        }
    }
}
