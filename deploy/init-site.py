"""Create a new site's private credentials. Run from the repository root."""
from pathlib import Path
import hashlib
import ipaddress
import json
import os
import re
import secrets
import subprocess
import sys

if len(sys.argv) < 4:
    sys.exit('Usage: python3 deploy/init-site.py CUSTOMER HOST OWNER_EMAIL [GATEWAY_ID ...]')
slug, host, email, *gateways = sys.argv[1:]
if not (re.fullmatch('[a-z0-9][a-z0-9-]{0,62}', slug)
        and re.fullmatch('[a-zA-Z0-9.-]+', host)
        and re.fullmatch('[a-zA-Z0-9.+_-]+@[a-zA-Z0-9.-]+', email)
        and all(re.fullmatch('[A-Za-z0-9_-]{1,100}', g) for g in gateways)):
    sys.exit('Invalid customer, host, email or gateway id')
os.umask(0o077)
site = Path('backend/.local/site-' + slug).resolve()
site.mkdir(parents=True, exist_ok=False)
os.chdir(site)

def write(name, value):
    Path(name).write_text(value + '\n')

def openssl(*args):
    subprocess.run(['openssl', *args], check=True, stderr=subprocess.PIPE)

try:
    ipaddress.ip_address(host)
    san = 'IP:' + host
except ValueError:
    san = 'DNS:' + host

openssl('req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '3650', '-subj',
        '/CN=Keyper ' + slug + ' CA', '-addext', 'basicConstraints=critical,CA:TRUE',
        '-keyout', 'ca.key', '-out', 'ca.pem')
for role in ['app', 'broker']:
    write('extensions', 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=' +
          san + (',DNS:mqtt' if role == 'broker' else ''))
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + host,
            '-keyout', role + '.key', '-out', role + '.csr')
    openssl('x509', '-req', '-in', role + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
            '-CAcreateserial', '-days', '365', '-extfile', 'extensions', '-out', role + '.pem')

db = secrets.token_hex(24)
write('postgres', db)
write('database', 'postgresql://keyper:' + db + '@db:5432/keyper')
write('owner', secrets.token_hex(16))
publisher = secrets.token_hex(24)
write('mqtt_url', 'mqtts://publisher:' + publisher + '@mqtt:8883')
credentials = {g: secrets.token_hex(24) for g in gateways}
write('mqtt_gateways', json.dumps(credentials))
users = ['publisher:' + publisher]
for gateway, password in credentials.items():
    client = hashlib.sha256(json.dumps([slug, gateway], separators=(',', ':')).encode()).hexdigest()
    users.append(client + ':' + password)
# Hash the broker password file in an ephemeral container. Keep secrets out of argv.
hashed = subprocess.run(['docker', 'run', '--rm', '-i', 'eclipse-mosquitto:2',
    'sh', '-ec', 'umask 077; cat >/tmp/pw; mosquitto_passwd -U /tmp/pw >&2; cat /tmp/pw'],
    input='\n'.join(users)+'\n', text=True, stdout=subprocess.PIPE, check=True)
write('passwords', hashed.stdout.strip())
write('site.env', f'KEYPER_TENANT={slug}\nCOMPOSE_PROJECT_NAME=site-{slug}\nSITE_HOST={host}\nOWNER_EMAIL={email}\nSITE_DIR="{site}"')
# Compose uses bind mounts for file secrets. The parent stays private (0700)
# while non-root processes can read only files mounted into their container.
for name in ['app.pem','app.key','broker.pem','broker.key','ca.pem','postgres','database',
             'owner','mqtt_url','mqtt_gateways','passwords']:
    Path(name).chmod(0o444)
print(f'Site files in {site}. Back up ca.key securely. Leaf certificates expire in 365 days.')
