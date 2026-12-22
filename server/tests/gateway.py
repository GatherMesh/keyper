# /// script
# requires-python = ">=3.10"
# dependencies = ["paho-mqtt==2.1.0"]
# ///
"""Local gateway simulator and end-to-end test. Never contacts Firebase."""
import argparse
import http.client
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import time

import paho.mqtt.client as mqtt

ID = 'gw-sim'
HOST = '127.0.0.1'
BIN = Path(__file__).resolve().parents[1] / 'target/release/keyper'


class Gateway:
    def __init__(self, data, port, key):
        self.port = port
        self.ca = str(data / 'ca.pem')
        self.key = key
        self.http_tls = ssl.create_default_context(cafile=self.ca)
        self.http_tls.verify_flags |= ssl.VERIFY_X509_STRICT
        self.http_tls.maximum_version = ssl.TLSVersion.TLSv1_2
        self.wake = threading.Event()
        self.connected = threading.Event()

    def request(self, route, body=None, status=200, key=None, probe=False):
        headers = {'Authorization': 'Bearer ' + (key or self.key), 'X-Gateway-Id': ID,
                   'Content-Type': 'application/json'}
        if probe:
            headers['X-Keyper-Probe'] = '1'
        conn = http.client.HTTPSConnection(HOST, self.port, context=self.http_tls, timeout=5)
        try:
            conn.request('GET' if body is None else 'POST', '/api/' + route,
                         None if body is None else json.dumps(body), headers)
            result = conn.getresponse()
            assert result.status == status, (route, result.status)
            return json.loads(result.read()) if status == 200 else None
        finally:
            conn.close()

    def probe(self):
        config = self.request('gateway-config', probe=True)
        assert config['serverProfiles'] == 1 and config['pollIntervalMs'] > 0
        assert config['mqtt']['endpoint'] == HOST
        self.client_id = config['mqtt']['clientId']
        self.topic = 'keyper/v1/' + self.client_id + '/wake'
        assert self.request('jobs', {'profileProbe': True, 'sightings': []}, probe=True) == {
            'gatewayId': ID, 'profileProbe': True, 'jobs': []}

    def poll(self, wake=False):
        result = self.request('jobs', {'wake': wake, 'sightings': [],
            'gateway': {'mqttConnected': self.connected.is_set(), 'serverProfile': 'standalone'}})
        assert not result['jobs'] and result['gatewayId'] == ID
        return result['gatewayOps']

    def connect(self, key=None, topic=None):
        result = threading.Event()
        outcome = []
        conn = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=self.client_id,
                           protocol=mqtt.MQTTv311, clean_session=True)
        conn.username_pw_set(ID, key or self.key)
        ctx = ssl.create_default_context(cafile=self.ca)
        ctx.verify_flags |= ssl.VERIFY_X509_STRICT
        ctx.maximum_version = ssl.TLSVersion.TLSv1_2
        ctx.set_alpn_protocols(['mqtt'])
        conn.tls_set_context(ctx)

        def on_connect(client, userdata, flags, reason, props):
            if reason.is_failure:
                outcome.append('refused')
                result.set()
            else:
                assert client.socket().selected_alpn_protocol() == 'mqtt'
                client.subscribe(topic or self.topic, qos=1)

        def on_subscribe(client, userdata, mid, codes, props):
            if codes[0].is_failure:
                outcome.append('denied')
            else:
                assert codes[0].value == 1
                self.connected.set()
                outcome.append('ready')
            result.set()

        def on_message(client, userdata, message):
            assert message.topic == self.topic and message.payload == b'wake'
            assert message.qos == 1 and not message.retain
            self.wake.set()

        conn.on_connect = on_connect
        conn.on_subscribe = on_subscribe
        conn.on_message = on_message
        conn.on_disconnect = lambda *_: self.connected.clear()
        conn.connect(HOST, self.port, keepalive=30)
        conn.loop_start()
        self.conn = conn
        assert result.wait(6), 'MQTT connection or subscription timed out'
        return outcome[0]

    def close(self):
        self.conn.disconnect()
        self.conn.loop_stop()


def verify(data):
    def cli(*args):
        return subprocess.check_output([BIN, '--data', data, *args], text=True).strip()

    def start():
        proc = subprocess.Popen([BIN, '--data', data, 'serve', '--bind', HOST + ':0'],
                                stdout=subprocess.PIPE, text=True)
        url = proc.stdout.readline().split()[2]
        return proc, Gateway(data, int(url.split(':')[-1].split('/')[0]), key)

    cli('init', '--host', HOST)
    key = cli('enroll', ID)
    other = cli('enroll', 'other')
    proc, g = start()
    try:
        g.request('gateway-config', key=other, status=401)
        g.probe()
        assert 'never' in cli('status').splitlines()[1]
        assert g.request('wifi') == {'networks': []}
        assert g.request('firmware?board=test') == {'update': False}
        g.request('gateway-logs', {'lines': ['test']})
        assert g.connect(key=other) == 'refused'
        g.close()
        assert g.connect(topic='keyper/#') == 'denied'
        g.close()
        assert g.connect() == 'ready'
        assert g.poll() == []
        assert "never" not in cli("status").splitlines()[1]
        cli('wake', 'other')
        assert not g.wake.wait(0.8)
        cli('wake', ID)
        assert g.wake.wait(4)
        g.wake.clear()
        assert g.poll(wake=True) == []
        cli('return', ID)
        assert g.wake.wait(4)
        g.close()
    finally:
        proc.kill()
        proc.wait()
    proc, g = start()
    try:
        g.probe()
        assert g.poll() == ['switch_firebase']
        assert g.poll() == []
        assert "never" not in cli("status").splitlines()[1]
        assert ' | 4 | false | 1 | 0 | false' in cli('status')
        assert g.connect() == 'ready'
        cli('revoke', ID)
        g.request('gateway-config', status=401)
        for _ in range(20):
            if not g.connected.is_set():
                break
            time.sleep(0.1)
        assert not g.connected.is_set()
        g.close()
    finally:
        proc.terminate()
        proc.wait()
    print('PASS: HTTPS probes, TLS 1.2, MQTT ALPN, topic isolation, QoS 1, wake, crash recovery, return and revocation')


def simulate(data, port):
    keyfile = data / 'sim.key'
    if not keyfile.exists():
        key = subprocess.check_output([BIN, '--data', data, 'enroll', ID])
        with open(keyfile, 'xb', opener=lambda p, f: os.open(p, f, 0o600)) as f:
            f.write(key)
    g = Gateway(data, port, keyfile.read_text().strip())
    g.probe()
    assert g.connect() == 'ready'
    try:
        wake = False
        while True:
            ops = g.poll(wake)
            print('Wake poll' if wake else 'Heartbeat', 'MQTT subscribed' if g.connected.is_set() else 'polling', flush=True)
            if 'switch_firebase' in ops:
                print('Return received. Stopping simulation without contacting Firebase.')
                return
            wake = g.wake.wait(15)
            g.wake.clear()
    finally:
        g.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--simulate', action='store_true')
    parser.add_argument('--port', type=int, default=8443)
    parser.add_argument('--data', type=Path, default=Path('data'))
    args = parser.parse_args()
    if args.simulate:
        simulate(args.data, args.port)
    else:
        with tempfile.TemporaryDirectory() as tmp:
            verify(Path(tmp))
