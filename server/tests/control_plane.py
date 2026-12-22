"""Standalone admin API, persistence and real gateway job contract."""
import http.cookiejar
import json
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

BINARY = Path(__file__).resolve().parent.parent / 'target/release/keyper'


def port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


class Client:
    def __init__(self, base):
        self.base = base
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def request(self, path, body=None, *, headers=None, expected=200):
        request = urllib.request.Request(self.base + path, data=None if body is None else json.dumps(body).encode(), headers={'Content-Type': 'application/json', **(headers or {})})
        try:
            response = self.opener.open(request, timeout=5)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            assert response.status == expected, (path, response.status, response.read())
            if expected != 200:
                return None
            return json.load(response) if response.headers.get_content_type() == 'application/json' else response.read()

    def write(self, path, data, action='set', expected=200):
        return self.request('/admin/write', {'writes': [{'path': path, 'action': action, 'data': data}]}, expected=expected)

    def read(self, path):
        return self.request('/admin/read', {'reads': [{'path': path, 'kind': 'document'}]})[0]

    def signup(self, org, email):
        account = self.request('/admin/auth/register', {'email': email, 'password': 'test-password-42'})
        uid = account['uid']
        self.write(f'orgs/{org}', {'name':org, 'ownerUid':uid, 'timezone':'Australia/Brisbane'})
        self.write(f'admins/{uid}', {'id':uid,'orgId':org,'role':'Owner','admin':True,'superadmin':True})
        return uid


def main():
    with tempfile.TemporaryDirectory(prefix='keyper-control-test-') as data:
        web_port, tls_port = port(), port()
        base = f'http://127.0.0.1:{web_port}'
        subprocess.run([BINARY, '--data', data, 'init', '--host', '127.0.0.1'], check=True, stdout=subprocess.DEVNULL)
        proc = subprocess.Popen([BINARY, '--data', data, 'serve', '--bind', f'127.0.0.1:{tls_port}', '--web-bind', f'127.0.0.1:{web_port}'], stdout=subprocess.DEVNULL)
        try:
            admin = Client(base)
            for _ in range(100):
                try:
                    assert admin.request('/api/healthz') == {'ok': True}
                    break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError('Server did not start')
            assert b'Keyper' in admin.request('/')
            admin.request('/admin/read', {'reads': []}, expected=401)
            admin.signup('one', 'owner@example.invalid')
            outsider = Client(base)
            outsider.signup('two', 'other@example.invalid')
            assert outsider.read('orgs/one')['error'] == 'Permission denied'
            outsider.write('orgs/one/users/no', {'id':'no'}, expected=403)
            # Admin cannot read or forge protected state.
            assert admin.read('orgs/one/lockSecrets/AA:BB:CC:DD:EE:FF')['error'] == 'Permission denied'
            admin.write('orgs/one/lockState/AA:BB:CC:DD:EE:FF', {}, expected=403)
            key = 'kpr_integration_key'
            admin.write('orgs/one/apiKeys/key', {'id':'key','key':key})
            gateway = Client(base)
            headers = {'Authorization':f'Bearer {key}', 'X-Gateway-Id':'test-gateway'}
            assert gateway.request('/api/gateway-config', headers=headers)['mqtt']['clientId']
            mac = 'AA:BB:CC:DD:EE:FF'
            poll = {'gateway':{'serverProfile':'standalone','mqttConnected':True}, 'sightings':[{'mac':mac,'name':'Test lock','rssi':-50,'settingMode':True}]}
            assert gateway.request('/api/jobs', poll, headers=headers)['claimed'] == 0
            lock_path = f'orgs/one/locks/{mac}'
            assert admin.read(lock_path)['rows'][0]['data']['adopted'] is False
            admin.write(lock_path, {'adoptRequested':{'$transform':'timestamp'}}, 'update')
            job = gateway.request('/api/jobs', poll, headers=headers)['jobs'][0]
            assert job['ops'][0]['action'] == 'adopt' and job['creds'] is None
            gateway.request('/api/jobs/report', {'lockId':mac,'results':[{'opId':'adopt','ok':True,'result':{'aesKeyHex':'12'*16,'adminPs':123,'unlockKey':456}}]}, headers=headers)
            assert admin.read(lock_path)['rows'][0]['data']['adopted'] is True
            assert admin.request('/admin/call/getUnlockCredentials', {})['locks'][0]['mac'] == mac
            admin.write(lock_path, {'desired.credentials.codeabc:r0:pin':{'type':'passcode','value':'123456','present':True}}, 'update')
            job = gateway.request('/api/jobs', poll, headers=headers)['jobs'][0]
            operation = job['ops'][0]
            assert operation['action'] == 'ensure_passcode'
            assert job['creds']['unlockKey'] == 456
            gateway.request('/api/jobs/report', {'lockId':mac,'results':[{'opId':operation['opId'],'ok':True}]}, headers={**headers,'X-Gateway-Id':'other-gateway'}, expected=409)
            gateway.request('/api/jobs/report', {'lockId':mac,'results':[{'opId':operation['opId'],'ok':True}]}, headers=headers)
            assert admin.read(f'orgs/one/lockState/{mac}')['rows'][0]['data']['actual']['credentials']['codeabc:r0:pin']['status']=='active'
            admin.write(lock_path, {'desired.credentials.codeabc:r0:pin':{'$transform':'delete'}}, 'update')
            job = gateway.request('/api/jobs', poll, headers=headers)['jobs'][0]
            assert job['ops'][0]['action']=='remove_passcode'
            gateway.request('/api/jobs/report', {'lockId':mac,'results':[{'opId':job['ops'][0]['opId'],'ok':True}]}, headers=headers)
            rpc = gateway.request('/api/mcp', {'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'create_access_code','arguments':{'name':'Guest PIN','code':'123456','lockIds':[mac]}}}, headers=headers)
            created = json.loads(rpc['result']['content'][0]['text'])
            assert created['provisioningTo'] == [mac]
            listing = gateway.request('/api/codes?status=active', headers=headers)
            assert listing['codes'][0]['id'] == created['id'] and listing['codes'][0]['appliedLocks'] == 0
            job = gateway.request('/api/jobs', poll, headers=headers)['jobs'][0]
            gateway.request('/api/jobs/report', {'lockId':mac,'results':[{'opId':job['ops'][0]['opId'],'ok':True}]}, headers=headers)
            assert gateway.request('/api/codes', headers=headers)['codes'][0]['appliedLocks'] == 1
            # A dedicated hub can configure and serve a mesh satellite.
            hub_headers = {**headers, 'X-Gateway-Id':'hub', 'X-Keyper-Mesh':'2'}
            leaf_headers = {**headers, 'X-Gateway-Id':'leaf', 'X-Keyper-Mesh':'2'}
            gateway.request('/api/jobs', {'gateway':{'mac':'01:00:00:00:00:01','meshMode':'mesh_wifi','meshChannel':6,'meshFailover':True}}, headers=hub_headers)
            gateway.request('/api/jobs', {'gateway':{'mac':'01:00:00:00:00:02','meshMode':'wifi','meshFailover':True}}, headers=leaf_headers)
            admin.write('orgs/one/gateways/hub', {'settings':{'meshMode':'mesh_wifi'}}, 'update')
            admin.write('orgs/one/gateways/leaf', {'settings':{'meshMode':'mesh_only','meshParent':'hub'}}, 'update')
            leaf = gateway.request('/api/gateway-config', headers=leaf_headers)['mesh']
            assert leaf['mode'] == 'mesh_only' and leaf['peers'][0]['id'] == 'hub'
            hub = gateway.request('/api/gateway-config', headers=hub_headers)['mesh']
            assert hub['peers'][0]['id'] == 'leaf' and hub['peers'][0]['secret'] == leaf['peers'][0]['secret']
            relay = gateway.request('/api/gateway-config', headers={**leaf_headers,'X-Mesh-Relay':'hub'})
            assert relay['mesh'] == {'mode':'mesh_only'} and 'mqtt' not in relay
            gateway.request('/api/gateway-config', headers={**leaf_headers,'X-Mesh-Relay':'other-hub'}, expected=403)
            # Local OTA catalogue is private and serves exactly the published bytes.
            image=Path(data)/'test.bin'
            image.write_bytes(b'keyper-test-firmware')
            subprocess.run([BINARY,'--data',data,'publish-firmware','board','v1',image,'--factory',image],check=True,stdout=subprocess.DEVNULL)
            admin.write('orgs/one/gateways/test-gateway', {'fwTarget':'v1'}, 'update')
            assert gateway.request('/api/firmware?board=board&version=old', headers=headers)['update'] is True
            assert gateway.request('/api/firmware/binary?board=board&version=v1', headers=headers)==image.read_bytes()
            assert admin.request('/admin/call/firmwareFactoryImage', {'board':'board','version':'v1'})['base64']
            admin.write('orgs/one/apiKeys/key', {}, 'delete')
            gateway.request('/api/gateway-config', headers=headers, expected=401)
            print('PASS: embedded UI, accounts, tenant isolation, key management, discovery, adoption, protected credentials, leased jobs, REST/MCP, mesh, OTA, revocation')
        finally:
            proc.terminate()
            proc.wait(timeout=10)


if __name__ == '__main__':
    main()
