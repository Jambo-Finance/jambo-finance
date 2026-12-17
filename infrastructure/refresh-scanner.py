"""Host-side update under the deployment lock. Only FreshClam has a network."""
import base64
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import time

STATE = Path('/etc/jambo-finance/deployment')
ROOT = Path('/var/lib/jambo-finance-scanner')
PREFIX = 'jambo-finance-scanner-'
DOCKER = ['docker', '--host', 'unix:///var/run/docker.sock']
MOUNT = '/run/jambo-scanner-check'
CONFIG = b"""DatabaseDirectory /updates
DatabaseOwner node
DatabaseMirror database.clamav.net
CVDCertsDirectory /usr/local/etc/certs
ScriptedUpdates no
Bytecode yes
TestDatabases yes
MaxAttempts 1
"""


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def docker(*args, data=b'', timeout=15):
    return subprocess.run(DOCKER + list(args), input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          check=True, timeout=timeout).stdout


def container(image, mode, request=None, folder=None):
    name = 'jambo-scanner-' + secrets.token_hex(12)
    args = ['run', '--rm', '-i', '--pull', 'never', '--name', name, '--read-only', '--user', '1000:1000',
            '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--pids-limit', '128',
            '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,mode=0700,uid=1000,gid=1000,size=768m']
    if mode == 'freshclam':
        args += ['--network', 'bridge', '--mount', f'type=bind,src={ROOT}/cache,dst=/updates',
                 '--entrypoint', '/bin/sh', image, '-ec',
                 'umask 077; cat >/tmp/freshclam.conf; exec /usr/local/bin/freshclam --config-file=/tmp/freshclam.conf']
        data = CONFIG
    else:
        require(mode in ('document-smoke', 'document-refresh'), 'unknown scanner operation')
        target = MOUNT + ('/signatures' if mode == 'document-refresh' else '')
        args += ['--network', 'none', '--mount', f'type=bind,src={folder},dst={target},readonly',
                 '--entrypoint', 'node', image, '/app/check-mail-worker.mjs', mode]
        data = json.dumps(request, separators=(',', ':')).encode()
    try:
        response = docker(*args, data=data, timeout=360)
        if mode != 'freshclam':
            return json.loads(response)
    except subprocess.TimeoutExpired:
        subprocess.run(DOCKER + ['rm', '-f', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        raise


def save(path, content, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        part = Path(handle.name)
        handle.write(content)
        handle.flush()
        os.fchmod(handle.fileno(), mode)
        os.fsync(handle.fileno())
    part.replace(path)


def copy_signatures(cache, destination):
    # The publisher can leave older signatures and retry metadata in cache.
    # Only the six files for this exact candidate can enter the offline check.
    destination.mkdir(mode=0o755)
    destination.chmod(0o755)
    remaining = 512 * 1024 * 1024

    def copy(name):
        nonlocal remaining
        with os.fdopen(os.open(cache / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:
            info = os.fstat(source.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= remaining,
                    'unsafe or oversized definition file')
            remaining -= info.st_size
            header = source.read(512)
            with (destination / name).open('xb') as output:
                output.write(header)
                shutil.copyfileobj(source, output)
                require(output.tell() == info.st_size, 'definition size changed')
                os.fchmod(output.fileno(), 0o444)
            return header

    for name in ('main', 'daily', 'bytecode'):
        require(not os.path.lexists(cache / (name + '.cld')), 'full signed archives required')
        header = copy(name + '.cvd')
        match = re.match(rb'ClamAV-VDB:[^:\r\n]+:([1-9][0-9]{0,9}):', header)
        require(match and len(header) == 512, 'invalid archive header')
        copy(name + '-' + match[1].decode() + '.cvd.sign')


def publish_volume(folder, pin):
    volume = PREFIX + pin
    expected = {'device': str(folder), 'type': 'none', 'o': 'bind,ro'}
    docker('volume', 'create', '--driver', 'local', '--label', 'jambo.finance.scanner=' + pin,
           '--opt', 'device=' + str(folder), '--opt', 'type=none', '--opt', 'o=bind,ro', volume)
    info = json.loads(docker('volume', 'inspect', volume))[0]
    require(info['Driver'] == 'local' and info['Labels'].get('jambo.finance.scanner') == pin
            and info['Options'] == expected, 'scanner volume already exists with different settings')


def expiry(receipt, now):
    dates = [datetime.datetime.fromisoformat(receipt[key].replace('Z', '+00:00')).timestamp()
             for key in ('publishedAt', 'verifiedAt')]
    deadline = min(dates) + 86400
    require(max(dates) <= now < deadline, 'scanner definitions expired')
    if deadline - now < 7200:
        print('WARNING: Scanner definitions expire within two hours.', file=sys.stderr)


def verify_installed(folder, pin):
    require(not folder.is_symlink() and folder.is_dir(), 'missing scanner directory')
    profile = (folder / 'profile.json').read_bytes()
    require(digest(profile) == pin, 'installed profile changed')
    signatures = json.loads(profile)['signatures']
    receipt = (folder / 'signature-verification.json').read_bytes()
    require(digest(receipt) == signatures['receiptSha256'], 'installed receipt changed')
    for item in signatures['files']:
        require(re.fullmatch(r'(daily|main|bytecode)(-[1-9][0-9]*\.cvd\.sign|\.cvd)', item['name']),
                'invalid definition name')
        path = folder / 'signatures' / item['name']
        with path.open('rb') as handle:
            fingerprint = hashlib.sha256()
            for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                fingerprint.update(chunk)
            require(fingerprint.hexdigest() == item['sha256'], 'installed definition changed')
    return json.loads(receipt)


def remove_superseded():
    # Never prune unrelated or unlabelled volumes. The image installed for a
    # pending rollback may still be useful even when no container is running.
    if os.path.lexists(STATE / 'pending') or not (ROOT / 'verified.json').is_file():
        return
    keep = {json.loads((ROOT / 'verified.json').read_bytes())['pin']}
    for slot in ('current', 'previous'):
        saved = (STATE / slot / 'release.env').read_text()
        pins = re.findall(r'^DOCUMENT_PROFILE_VOLUME=jambo-finance-scanner-([0-9a-f]{64})$', saved, re.M)
        require(len(pins) == saved.count('DOCUMENT_PROFILE_VOLUME='), 'unknown retained volume')
        keep.update(pins)
    for folder in ROOT.iterdir():
        pin = folder.name
        if pin in keep or not re.fullmatch('[0-9a-f]{64}', pin) or folder.is_symlink() or not folder.is_dir():
            continue
        volume = PREFIX + pin
        info = json.loads(docker('volume', 'inspect', volume))[0]
        if (info.get('Labels') or {}).get('jambo.finance.scanner') != pin or (info.get('Options') or {}).get('device') != str(folder):
            continue
        docker('volume', 'rm', volume)
        shutil.rmtree(folder)


def timer_units(installation):
    name = 'jambo-finance-scanner-refresh'
    service = f"""[Unit]
Description=Verify and apply Jambo Finance scanner definitions
After=docker.service network-online.target
Requires=docker.service
Wants=network-online.target

[Service]
Type=oneshot
UMask=0077
ExecStart=/usr/bin/env -i HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C /bin/bash {installation}/deploy.sh --refresh-scanner
TimeoutStartSec=25min
"""
    timer = """[Unit]
Description=Hourly Jambo Finance scanner update

[Timer]
OnActiveSec=5min
OnUnitInactiveSec=1h
AccuracySec=30s

[Install]
WantedBy=timers.target
"""
    return {name + '.service': service.encode(), name + '.timer': timer.encode()}


def install_timer():
    installation = Path('/usr/local/lib/jambo-finance/deployment')
    require(Path(__file__).resolve() == installation / 'refresh-scanner.py', 'unexpected installation')
    units = timer_units(installation)
    system = Path('/etc/systemd/system')
    for name, data in units.items():
        path = system / name
        require(not os.path.lexists(path) or (not path.is_symlink() and path.stat().st_uid == 0
                and not path.stat().st_mode & 0o022 and path.read_bytes() == data), 'review the previous timer')
    created = False
    for name, data in units.items():
        if not (system / name).exists():
            save(system / name, data, 0o644)
            created = True
    timer = 'jambo-finance-scanner-refresh.timer'
    if created or any(subprocess.run(['systemctl', prop, '--quiet', timer], timeout=10).returncode
                      for prop in ('is-enabled', 'is-active')):
        for args in (['daemon-reload'], ['enable', '--now', timer]):
            subprocess.run(['systemctl'] + args, check=True, timeout=30)
    for args in (['is-active', '--quiet', timer], ['is-enabled', '--quiet', timer]):
        subprocess.run(['systemctl'] + args, check=True, timeout=30)
    print('PASS: Hourly scanner updates enabled and scheduled.')


def refresh(ref):
    require(re.fullmatch(r'ghcr[.]io/jambo-finance/document-worker@sha256:[a-f0-9]{64}', ref), 'wrong scanner image')
    image = docker('image', 'inspect', '--format', '{{.Id}}', ref).decode().strip()
    require(re.fullmatch(r'sha256:[a-f0-9]{64}', image), 'missing scanner image')
    metadata = json.loads((STATE / ('scanner-' + ref.split(':')[-1] + '.json')).read_bytes())
    inventory = metadata['inventory'].encode()
    tools = json.loads(inventory)
    # transfer.py verifies the inventory against the manifest and its config
    # blob separately. Docker's local store can present either identifier.
    identity = {'registryDigest': ref.split('@')[1], 'imageId': tools['imageId']}
    require(digest(inventory) == metadata['inventorySha256'] and tools['registryDigest'] == identity['registryDigest']
            and re.fullmatch(r'sha256:[a-f0-9]{64}', identity['imageId'])
            and identity['imageId'] != identity['registryDigest'] and image in identity.values(),
            'image does not match published inventory')
    ROOT.mkdir(mode=0o700, exist_ok=True)
    require(not ROOT.is_symlink() and ROOT.stat().st_uid == 0 and stat.S_IMODE(ROOT.stat().st_mode) == 0o700,
            'unprotected scanner cache')
    cache = ROOT / 'cache'
    if not cache.exists():
        cache.mkdir(mode=0o700)
        os.chown(cache, 1000, 1000)
    require(not cache.is_symlink() and cache.is_dir() and cache.stat().st_uid == 1000, 'unsafe download cache')
    state = ROOT / 'verified.json'
    last = json.loads(state.read_bytes()) if state.exists() else None
    stamp = ROOT / 'last-attempt'
    def retry_time():
        return time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(stamp.stat().st_mtime + 3601))
    if not stamp.exists() or time.time() - stamp.stat().st_mtime >= 3600:
        save(stamp, b'')
        try:
            container(ref, 'freshclam')
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            reason = 'timed out' if isinstance(error, subprocess.TimeoutExpired) else 'exit ' + str(error.returncode)
            sys.exit('STOP: FreshClam download failed (' + reason + '). Next download after ' + retry_time())
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        folder = Path(tmp)
        folder.chmod(0o755)
        try:
            copy_signatures(cache, folder / 'signatures')
        except FileNotFoundError:
            sys.exit('STOP: Missing signed scanner files. Next download after ' + retry_time())
        result = container(ref, 'document-refresh', dict(identity, inventoryBase64=base64.b64encode(inventory).decode(),
                           inventorySha256=metadata['inventorySha256'], previous=last['accepted'] if last else None),
                           folder / 'signatures')
        if result['status'] == 'unchanged':
            require(last and last['accepted']['inventorySha256'] == metadata['inventorySha256'], 'missing verified profile')
            pin = last['pin']
            require(re.fullmatch('[0-9a-f]{64}', pin), 'invalid saved pin')
            expiry(last['accepted'], time.time())
            verify_installed(ROOT / pin, pin)
            publish_volume(ROOT / pin, pin)
            return pin
        require(result['status'] == 'candidate', 'missing update candidate')
        pin = result['profileSha256']
        require(pin == digest(result['profileJson'].encode()), 'invalid profile digest')
        save(folder / 'profile.json', result['profileJson'].encode(), 0o444)
        save(folder / 'signature-verification.json', result['receiptJson'].encode(), 0o444)
        receipt = verify_installed(folder, pin)
        require(all(receipt[k] == v for k, v in {**identity, **result['accepted']}.items())
                and receipt['inventorySha256'] == metadata['inventorySha256'], 'wrong verification receipt')
        checked = container(ref, 'document-smoke', dict(metadata['samples'], profileSha256=pin), folder)
        require(checked == dict(host='linux/x64', sandbox='ready', cleanPdf=True, cleanPng=True, antivirusTestBlocked=True),
                'native clean and blocked samples failed')
        expiry(receipt, time.time())
        if (ROOT / pin).exists():
            verify_installed(ROOT / pin, pin)
        else:
            folder.rename(ROOT / pin)
        publish_volume(ROOT / pin, pin)
        save(state, json.dumps({'pin': pin, 'accepted': result['accepted']}).encode())
        return pin


if __name__ == '__main__':
    os.umask(0o077)
    try:
        require(os.geteuid() == 0 and len(sys.argv) == 2, 'run through the deployment helper')
        if sys.argv[1] == '--install-timer':
            install_timer()
        elif sys.argv[1] == '--remove-superseded':
            remove_superseded()
        else:
            print(refresh(sys.argv[1]))
    except subprocess.CalledProcessError as error:
        if error.cmd[0] == 'systemctl':
            sys.exit('STOP: Check the automatic scanner update service.')
        operation = error.cmd[-1] if error.cmd[-1] in ('document-refresh', 'document-smoke') else 'download or Docker'
        sys.exit('STOP: Scanner update failed during ' + operation + '. No profile was selected.')
    except Exception:
        sys.exit('STOP: Scanner files, image or freshness could not be verified. No profile was selected.')
