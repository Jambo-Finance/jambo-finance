"""Fixed host reader for the engineering report. Installed explicitly by the owner.

Release code runs only inside a disposable, unprivileged container. Never load
a module, shell command, path or service name from its output on this host.
"""
import datetime, fcntl, hashlib, json, os, re, resource, stat, subprocess as sp, sys, tempfile, time
from pathlib import Path

state = Path('/etc/jambo-finance/deployment')
tools = Path('/usr/local/lib/jambo-finance/deployment')
runtime = Path('/run/jambo-finance-aws')
profiles = Path('/var/lib/jambo-finance-scanner')
units = Path('/etc/systemd/system')
refresh = 'jambo-finance-scanner-refresh'
renew = 'jambo-finance-storage-renew'
docker = ['docker','--host','unix:///var/run/docker.sock']
def need(ok,why):
    if not ok: raise ValueError(why)
def command(*args,data=b'',limit=20):
    if not data:
        return sp.run(args,input=b'',capture_output=True,check=True,timeout=limit).stdout
    # Bound the reporter stream before buffering. Only the Docker client has
    # this file descriptor. The image has neither a host path nor a log sink.
    def cap_output():
        resource.setrlimit(resource.RLIMIT_FSIZE,(16385,16385))
    with tempfile.TemporaryFile() as result:
        sp.run(args,input=data,stdout=result,stderr=sp.DEVNULL,check=True,timeout=limit,preexec_fn=cap_output)
        result.seek(0)
        raw=result.read(16385)
        need(len(raw)<=16384,'response size')
        return raw
def sha(data):
    return hashlib.sha256(data).hexdigest()
def trusted(path,kind=stat.S_ISREG):
    st = path.lstat()
    need(kind(st.st_mode) and st.st_uid==0 and not st.st_mode & 0o022 and
         (kind!=stat.S_ISREG or st.st_nlink==1),'Unexpected ownership, link or mode for '+path.name)
def write(path,content,gid=0,mode=0o600,replace=False):
    if os.path.lexists(path):
        trusted(path)
        need(path.stat().st_gid==gid and stat.S_IMODE(path.stat().st_mode)==mode,'Check '+path.name+' protection')
        if path.read_bytes()==content: return
        need(replace,'Existing '+path.name+' differs. Keep it for review')
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as f:
        tmp=Path(f.name)
        try:
            f.write(content)
            f.flush()
            os.fchown(f.fileno(),0,gid)
            os.fchmod(f.fileno(),mode)
            os.fsync(f.fileno())
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)
def selection():
    target = os.readlink(state/'current')
    need(re.fullmatch('releases/release-[a-z0-9-]+',target),'Check the current release')
    folder=state/target
    trusted(folder,stat.S_ISDIR)
    trusted(folder/'release.env')
    lines=(folder/'release.env').read_text().splitlines()
    meta=dict(row.split('=',1) for row in lines)
    need(len(meta)==len(lines) and not meta.get('UPLOAD_TEST_PREVIOUS'),'Review the saved release or open trial')
    fields=[k for k in ('STAGED_DOCUMENT_WORKER_IMAGE','DOCUMENT_WORKER_IMAGE') if k in meta]
    need(len(fields)==1,'Expected exactly one scanner selection')
    staged=fields[0].startswith('STAGED_')
    ref=meta[fields[0]]
    need(re.fullmatch(r'ghcr\.io/jambo-finance/document-worker@sha256:[0-9a-f]{64}',ref),'Check the saved scanner reference')
    digest=ref.split('@')[1]
    path=state/('scanner-'+digest[7:]+'.json')
    trusted(path)
    record=json.loads(path.read_bytes())
    inv=json.loads(record['inventory'])
    image=inv['imageId']
    fmt='{{.Id}} {{.Os}}/{{.Architecture}} {{.Config.User}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "org.opencontainers.image.source"}}'
    found=command(*docker,'image','inspect','-f',fmt,ref).decode().split()
    need(sha(record['inventory'].encode())==record['inventorySha256'] and inv['registryDigest']==digest
         and re.fullmatch('sha256:[0-9a-f]{64}',image) and image!=digest and found[0] in (image,digest)
         and found[1:]==['linux/amd64','node',meta['REVISION'],'https://github.com/Jambo-Finance/jambo-finance'],
         'Scanner inventory does not match this release')
    return staged,ref,record['inventorySha256']
def ctl(*args,limit=35):
    return command('systemctl','--no-pager',*args,limit=limit).decode().strip()
def expires(value):
    stamp=datetime.datetime.fromisoformat(value.replace('Z','+00:00'))
    need(stamp.tzinfo is not None,'Missing time zone')
    return stamp.timestamp()
def session_path(role):
    return runtime/role/'credentials.json'
def protected_session(role):
    for path,gid,mode in ((runtime,0,0o700),(runtime/role,1000,0o750),(session_path(role),1000,0o440)):
        if not os.path.lexists(path): return False
        trusted(path,stat.S_ISREG if mode==0o440 else stat.S_ISDIR)
        need(path.stat().st_gid==gid and stat.S_IMODE(path.stat().st_mode)==mode,'Check '+role+' login protection')
    return True
def saved_expiry(role):
    if not protected_session(role): return 0
    try:
        data=session_path(role).read_bytes()
        session=json.loads(data)
        need(type(session) is dict and len(data)<16384,'session')
        # Keep a root-only marker for the exact role-verified bytes. A crash
        # between the two replacements simply requests a new login next time.
        marker=runtime/(role+'.receipt')
        trusted(marker)
        if marker.read_text()!=sha(data): return 0
        return expires(session['Expiration'])
    except (FileNotFoundError,ValueError,TypeError,AttributeError,OverflowError):
        return 0
# Reuse the read-only scanner preflight helpers. Do not serialize console
# output, container inspect objects, credential fields or service messages.
def observed(make):
    try:
        values=make()
        if values is not None: return dict(at=millis(time.time()),**values)
    except Exception: pass
    return None

def millis(value):
    return int(value*1000) if value is not None else None

def utc_ms(value):
    return datetime.datetime.fromtimestamp(value,datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')

def counter(n):
    return n if type(n) is int and 0<=n<=9007199254740991 else None

def query_timer(name):
    need(name in (renew,refresh),'schedule')
    target=name+'.timer'
    def fields(unit,keys):
        result=ctl('show',unit,'-p',keys,limit=3)
        values=dict(line.split('=',1) for line in result.splitlines())
        need(values.get('LoadState')=='loaded','unit')
        return values
    def stamp(kind,key):
        try:
            path='/org/freedesktop/systemd1/unit/'+name.replace('-','_2d')+'_2e'+kind.lower()
            answer=command('busctl','get-property','org.freedesktop.systemd1',path,
                           'org.freedesktop.systemd1.'+kind,key,limit=2)
            need(re.fullmatch(rb't [0-9]{1,20}\s*',answer),'timestamp')
            value=int(answer.split()[1])
            if 0<value<2**64-1: return value/1e6
        except Exception: pass
        return None
    timer=fields(target,'LoadState,ActiveState,UnitFileState')
    service=fields(name+'.service','LoadState,ActiveState,Result')
    need(timer['UnitFileState'] in ('enabled','disabled','enabled-runtime','masked','static') and
         timer['ActiveState'] in ('active','inactive','activating','deactivating','failed'),'timer state')
    active=timer['ActiveState']=='active'
    enabled=timer['UnitFileState']=='enabled'
    last=stamp('Timer','LastTriggerUSec')
    end=stamp('Service','ExecMainExitTimestamp')
    phase=service['ActiveState']
    if phase in ('activating','active','deactivating','reloading'): status='running'
    elif phase=='failed' or service.get('Result') in ('timeout','exit-code','signal','core-dump','watchdog','oom-kill','resources','start-limit-hit'): status='failed'
    elif phase=='inactive' and end and (not last or end>=last) and service.get('Result')=='success': status='success'
    else: status='unknown'
    next_at=None
    if active and status!='running':
        # Both fixed schedules use monotonic time, including the initial run.
        due=stamp('Timer','NextElapseUSecMonotonic')
        remaining=due-time.monotonic() if due else None
        if remaining and 0<remaining<86400: next_at=millis(time.time()+remaining)
    need(fields(target,'LoadState,ActiveState,UnitFileState')==timer and
         fields(name+'.service','LoadState,ActiveState,Result')==service and
         stamp('Timer','LastTriggerUSec')==last and stamp('Service','ExecMainExitTimestamp')==end,'timer changed')
    return dict(enabled=enabled,active=active,triggered=millis(last),finished=millis(end),result=status,next=next_at)

def expiry_data(role):
    expiry=saved_expiry(role)
    if expiry and expiry<=time.time()+3660:
        return dict(expires=millis(expiry))

def host_sample():
    fields=[int(n) for n in Path('/proc/stat').read_text().splitlines()[0].split()[1:9]]
    need(len(fields)==8 and min(fields)>=0,'host counters')
    return sum(fields),fields[3]+fields[4]

def resources(before):
    busy=elapsed=available=total=free=None
    try:
        after=host_sample()
        elapsed,idle=[a-b for a,b in zip(after,before)]
        if elapsed>0 and 0<=idle<=elapsed: busy=elapsed-idle
    except Exception: pass
    try:
        data=dict(re.findall(r'^(MemAvailable|MemTotal): +([0-9]+) kB$',Path('/proc/meminfo').read_text(),re.M))
        total=counter(1024*int(data['MemTotal']))
        available=counter(1024*int(data['MemAvailable']))
        if total is None or available>total: available=None
    except Exception: pass
    try:
        disk=os.statvfs('/')
        free=counter(disk.f_frsize*disk.f_bavail)
    except Exception: pass
    if any(n is not None for n in (busy,available,total,free)):
        return dict(busy=busy,elapsed=elapsed,available=available,total=total,free=free)

def docker_text(*args):
    return command(*docker,*args,limit=4).decode().strip()

def container(name,ref):
    project='web' if name=='document-worker' else name
    identifier=docker_text('ps','-aq','--no-trunc','--filter','label=com.docker.compose.project=jambo-finance-'+project,
        '--filter','label=com.docker.compose.service='+name,'--filter','label=com.docker.compose.oneoff=False')
    need(re.fullmatch('[0-9a-f]{64}',identifier),'one container')
    template=('{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|'
        '{{.RestartCount}}|{{.State.OOMKilled}}|{{.State.Pid}}|{{.Config.Image}}|{{.Image}}|'
        '{{range .Mounts}}{{if eq .Destination "/run/jambo-scanner-check"}}{{.Name}}:{{.RW}}{{end}}{{end}}')
    state_name,health,count,oom,pid,image,digest,mount=docker_text('inspect','-f',template,identifier).split('|')
    need(image==ref and digest==docker_text('image','inspect','-f','{{.Id}}',ref),'image')
    need(state_name in ('created','running','paused','restarting','removing','exited','dead') and
        health in ('none','starting','healthy','unhealthy') and oom in ('true','false') and
        re.fullmatch('[0-9]{1,10}',count) and int(count)<=2147483647 and re.fullmatch('[0-9]{1,10}',pid),'state')
    return (identifier,int(pid),mount,dict(state=state_name,health=health,restartCount=int(count),outOfMemory=oom=='true'))

def usage(item):
    identifier,pid,_,info=item
    need(pid>1 and info['state']=='running','running')
    line=Path('/proc',str(pid),'cgroup').read_text().strip()
    need(re.fullmatch(r'0::/(system.slice/docker-'+identifier+r'\.scope|docker/'+identifier+')',line),'group')
    root=Path('/sys/fs/cgroup'+line[3:])
    def amount(file):
        value=(root/file).read_text().strip()
        return counter(int(value)) if re.fullmatch('[0-9]{1,20}',value) else None
    cpu=dict(line.split() for line in (root/'cpu.stat').read_text().splitlines())
    return time.monotonic(),int(cpu['usage_usec']),amount('memory.current'),amount('memory.max')

def container_metrics(item,initial):
    busy=elapsed=used=limit=None
    try:
        now,cpu,used,limit=usage(item)
        if initial and now>initial[0] and cpu>=initial[1]:
            busy=counter(cpu-initial[1])
            elapsed=counter(round(1000000*(now-initial[0])))
    except Exception: pass
    return dict(item[3],busy=busy,elapsed=elapsed,used=used,limit=limit)

def definitions(meta,web,scanner):
    staged,ref,inventory=selection()
    vol=meta['DOCUMENT_PROFILE_VOLUME']
    pin=vol.removeprefix('jambo-finance-scanner-')
    need(not staged and vol=='jambo-finance-scanner-'+pin and re.fullmatch('[a-f0-9]{64}',pin),'profile')
    folder=profiles/pin
    trusted(folder,stat.S_ISDIR)
    for file in (folder/'profile.json',folder/'signature-verification.json',profiles/'verified.json'): trusted(file)
    profile=(folder/'profile.json').read_bytes()
    receipt=(folder/'signature-verification.json').read_bytes()
    need(sha(profile)==pin and sha(receipt)==json.loads(profile)['signatures']['receiptSha256'],'receipt')
    accepted=json.loads(receipt)
    latest=json.loads((profiles/'verified.json').read_bytes())
    published,verified=[expires(accepted[k]) for k in ('publishedAt','verifiedAt')]
    match=(latest['pin']==pin and ref==meta['DOCUMENT_WORKER_IMAGE'] and accepted['registryDigest']==ref.split('@')[1]
           and inventory==accepted['inventorySha256'] and web[2]==scanner[2]==vol+':false'
           and all(accepted[k]==latest['accepted'][k] for k in ('publishedAt','verifiedAt','inventorySha256')))
    return dict(published=millis(published),verified=millis(verified),matches=match)

def worker_probe(web,worker):
    if any(c[3]['state']!='running' for c in (web,worker)): return {'ready':False}
    try:
        docker_text('exec',web[0],'node','/app/check-mail-worker.mjs','document-ready')
        return {'ready':True}
    except sp.CalledProcessError as e:
        if e.returncode==1: return {'ready':False}
        return None

def release_now():
    need(not os.path.lexists(state/'pending'),'pending')
    pointer=os.readlink(state/'current')
    need(re.fullmatch('releases/release-[a-z0-9-]+',pointer),'release')
    folder=state/pointer
    trusted(folder,stat.S_ISDIR)
    trusted(folder/'release.env')
    return pointer,(folder/'release.env').read_bytes()

def web_reference(meta):
    ref=meta['WEB_IMAGE']
    need(re.fullmatch(r'ghcr\.io/jambo-finance/web@sha256:[a-f0-9]{64}',ref),'Web reference')
    return ref

def released_report(ref,facts):
    # Always use the accepted immutable image, never a tag or a local image
    # pulled by this service. No Compose defaults, live mounts, env or ports.
    raw=json.dumps(facts,allow_nan=False,separators=(',',':')).encode()
    need(0<len(raw)<=16384,'measurement size')
    result=command(*docker,'run','--rm','--pull=never','--network=none','--read-only',
        '--user=1000:1000','--cap-drop=ALL','--security-opt=no-new-privileges',
        '--memory=128m','--pids-limit=32','--cpus=0.5','--log-driver=none','-i',
        '--entrypoint=/usr/bin/timeout',ref,'-k','1','8','/usr/local/bin/node',
        '/app/engineering-health.mjs',data=raw,limit=14)
    need(0<len(result)<=16384,'response size')
    report=json.loads(result)
    need(set(report)=={'schemaVersion','generatedAt','sections'} and report['schemaVersion']==1
         and report['generatedAt']==utc_ms(facts['generated']/1000),'response')
    sections=report['sections']
    need(set(sections)=={'app','containers','hostResources','documentWorker','scanner','credentials',
         'schedules','providers','suppression','archives'} and sections['app'] is None and
         sections['providers']==dict(mail=None,storage=None) and sections['suppression'] is None and
         sections['archives'] is None and sections['credentials']['mailProvider'] is None,'scope')
    return report

def health_snapshot():
    binding=release_now()
    lines=binding[1].decode().splitlines()
    meta=dict(row.split('=',1) for row in lines)
    need(len(lines)==len(meta) and re.fullmatch('[a-f0-9]{40}',meta['REVISION']) and 'UPLOAD_TEST_PREVIOUS' not in meta,'revision')
    services={'web':('web','WEB_IMAGE'),'mailWorker':('worker','WORKER_IMAGE'),
              'documentWorker':('document-worker','DOCUMENT_WORKER_IMAGE')}
    def reading(key):
        role,field=services[key]
        ref=meta[field]
        need(re.fullmatch(r'ghcr\.io/jambo-finance/'+role+'@sha256:[a-f0-9]{64}',ref),'package')
        return container(role,ref)
    items={}
    start={}
    for k in services:
        try:
            items[k]=reading(k)
            start[k]=usage(items[k])
        except Exception: pass
    try: initial=host_sample()
    except Exception: initial=None
    time.sleep(0.25)
    host=observed(lambda:resources(initial))
    boxes={k:observed(lambda:container_metrics(items[k],start.get(k))) for k in services}
    scanner=observed(lambda:definitions(meta,items['web'],items['documentWorker']))
    document=observed(lambda:worker_probe(items['web'],items['documentWorker']))
    facts=dict(version=1,containers=boxes,host=host,connection=document,scanner=scanner,
        webStorage=observed(lambda:expiry_data('web')),scannerStorage=observed(lambda:expiry_data('scanner')),
        refresh=observed(lambda:query_timer(refresh)),renew=observed(lambda:query_timer(renew)),generated=millis(time.time()))
    need(release_now()==binding,'release changed')
    report=released_report(web_reference(meta),facts)
    for k in items:
        need(reading(k)==items[k],'container changed')
    need(release_now()==binding,'release changed')
    return report

def publish_health(folder):
    # The owner supplies a fixed directory. The application receives only
    # a read-only directory mount and cannot request an update.
    need(folder.is_absolute() and folder.resolve(strict=True)==folder,'report path')
    for path in (*folder.parents,folder): trusted(path,stat.S_ISDIR)
    info=folder.stat()
    need(info.st_gid==1000 and stat.S_IMODE(info.st_mode)==0o750,'report directory')
    target=folder/'health.json'
    if os.path.lexists(target): trusted(target)
    before=release_now()
    data=json.dumps(health_snapshot(),separators=(',',':'),allow_nan=False).encode()+b'\n'
    need(0<len(data)<=256*1024,'report size')
    need(before==release_now(),'release changed')
    write(target,data,gid=1000,mode=0o640,replace=True)
reports=runtime/'web'/'reports'

# The owner executes these installation steps once from a checked Git object.
label='jambo-finance-engineering-health'
timer=label+'.timer'
service=label+'.service'
collector=tools.parent/'engineering-health.py'
startup=Path('/etc/tmpfiles.d')/(label+'.conf')
unit_service=b"""[Unit]
Description=Publish Jambo Finance engineering health
After=docker.service systemd-tmpfiles-setup.service

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -IB /usr/local/lib/jambo-finance/engineering-health.py
Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/nonexistent DOCKER_CONFIG=/nonexistent
UMask=0077
NoNewPrivileges=true
ProtectHome=true
ProtectSystem=strict
PrivateTmp=true
RestrictAddressFamilies=AF_UNIX AF_NETLINK
ReadWritePaths=/run/jambo-finance-aws/web/reports
LimitCORE=0
MemoryMax=160M
TasksMax=64
StandardOutput=null
StandardError=null
TimeoutStartSec=45s
TimeoutStopSec=4s
"""
unit_timer=b"""[Unit]
Description=Update Jambo Finance engineering health every minute

[Timer]
OnActiveSec=3s
OnUnitActiveSec=60s
AccuracySec=2s

[Install]
WantedBy=timers.target
"""

def guarded(path,gid,mode,kind=stat.S_ISREG):
    trusted(path,kind)
    s=path.stat()
    need(s.st_gid==gid and stat.S_IMODE(s.st_mode)==mode,'permissions')

def web_mount():
    fmt='{{range .Mounts}}{{if eq .Destination "/run/jambo-finance-aws"}}{{.Type}}|{{.Source}}|{{.RW}}{{end}}{{end}}'
    need(docker_text('inspect','-f',fmt,'jambo-finance-web')=='bind|/run/jambo-finance-aws/web|false','read-only mount')

def system_unit(unit,allow_missing=False):
    keys='LoadState,ActiveState,UnitFileState,Result,FragmentPath,DropInPaths,NeedDaemonReload'
    try: raw=ctl('show',unit,'-p',keys,'--all',limit=4)
    except sp.CalledProcessError as e:
        if e.returncode!=4: raise
        raw=e.output.decode()
    fields=dict(row.split('=',1) for row in raw.splitlines())
    need(not fields.get('DropInPaths'),'overrides')
    if allow_missing and fields['LoadState']=='not-found': return {}
    need(fields['LoadState']=='loaded' and fields['FragmentPath']==str(units/unit) and
         (allow_missing or fields.get('NeedDaemonReload')=='no'),'unexpected unit')
    return fields

def installed_files():
    return [(collector,publisher,0o700),(startup,b'd /run/jambo-finance-aws/web/reports 0750 root 1000 -\n',0o644),
            (units/service,unit_service,0o644),(units/timer,unit_timer,0o644)]

def prepare_health():
    for path in (state,state/'releases',units,collector.parent,startup.parent,runtime/'web'):
        for parent in (*path.parents,path): trusted(parent,stat.S_ISDIR)
    # The storage setup owns both parents. Never create or change their permissions.
    parents=startup.with_name('jambo-finance-aws.conf')
    guarded(parents,0,0o644)
    need(parents.read_bytes()==b'd /run/jambo-finance-aws 0700 root root -\nd /run/jambo-finance-aws/web 0750 root 1000 -\nd /run/jambo-finance-aws/scanner 0750 root 1000 -\n','boot folders')
    guarded(runtime,0,0o700,stat.S_ISDIR)
    guarded(runtime/'web',1000,0o750,stat.S_ISDIR)
    need(not selection()[0],'active release')
    active=release_now()
    meta=dict(row.split('=',1) for row in active[1].decode().splitlines())
    need(meta['REVISION']==expected_revision,'unexpected deployment')
    expected=web_reference(meta)
    container('web',expected)
    need(docker_text('run','--rm','--pull=never','--network=none','--read-only',
         '--user=1000:1000','--cap-drop=ALL','--security-opt=no-new-privileges','--log-driver=none',
         '--entrypoint=/usr/bin/sha256sum',expected,'/app/engineering-health.mjs')==
         expected_report+'  /app/engineering-health.mjs','unexpected reporter')
    need(release_now()==active,'release changed')
    web_mount()
    for path,data,mode in installed_files():
        if os.path.lexists(path):
            guarded(path,0,mode)
            need(path.read_bytes()==data,'different installation')
    for unit in (service,timer):
        if system_unit(unit,True): need((units/unit).is_file(),'missing unit')
    if not os.path.lexists(reports):
        reports.mkdir(mode=0o700)
        os.chown(reports,0,1000)
        reports.chmod(0o750)
    guarded(reports,1000,0o750,stat.S_ISDIR)
    if os.path.lexists(reports/'health.json'):
        guarded(reports/'health.json',1000,0o640)
        need(collector.exists(),'unmanaged report')
    print('Installing the report script and schedule. Existing files must match exactly.')
    for path,data,mode in installed_files(): write(path,data,mode=mode)
    ctl('daemon-reload',limit=20)
    system_unit(service)
    old=system_unit(timer)
    need((old['UnitFileState'],old['ActiveState']) in (('enabled','active'),('disabled','inactive')),'timer')
    return old

def verify_publication():
    # Require a fresh automatic start and successful write, including on rerun.
    start=time.monotonic()
    since=time.time()
    while time.monotonic()-start<112:
        time.sleep(2)
        unit=system_unit(timer)
        need(unit.get('UnitFileState')=='enabled' and unit['ActiveState']=='active','schedule')
        def stamp(kind,field):
            path='/org/freedesktop/systemd1/unit/'+label.replace('-','_2d')+'_2e'+kind.lower()
            value=command('busctl','get-property','org.freedesktop.systemd1',path,
                          'org.freedesktop.systemd1.'+kind,field,limit=3)
            need(re.fullmatch(rb't [0-9]{1,20}\s*',value),'clock')
            return int(value.split()[1])/1e6
        at=stamp('Timer','LastTriggerUSecMonotonic')
        if not start<=at<=time.monotonic(): continue
        job=system_unit(service)
        if job['ActiveState']=='activating': continue
        begun=stamp('Service','ExecMainStartTimestampMonotonic')
        if begun<at: continue
        need(job['ActiveState']=='inactive' and job['Result']=='success','collection')
        report=reports/'health.json'
        if not os.path.lexists(report): continue
        guarded(report,1000,0o640)
        info=report.stat()
        if info.st_mtime<since: continue
        need(0<info.st_size<=256*1024 and info.st_mtime<=time.time(),'report')
        raw=report.read_bytes()
        envelope=json.loads(raw)
        need(envelope['schemaVersion']==1 and utc_ms(since)<=envelope['generatedAt']<=utc_ms(time.time()) and
             envelope['sections']['hostResources'] is not None,'observation')
        print('PASS: Leaseweb published a new health report automatically. The one-minute schedule is enabled.')
        web_mount()
        # Return a digest only. Do not read environment settings, other files or a public URL.
        read="""const f=require('node:fs'),c=require('node:crypto'),p='/run/jambo-finance-aws/reports/health.json';
        const h=f.openSync(p,f.constants.O_RDONLY|f.constants.O_NOFOLLOW|f.constants.O_NONBLOCK),s=f.fstatSync(h);
        if(!s.isFile()||s.uid!==0||s.nlink!==1||s.size<1||s.size>262144)process.exit(1);
        console.log(c.createHash('sha256').update(f.readFileSync(h)).digest('hex'))"""
        need(docker_text('exec','--user','1000:1000','jambo-finance-web','node','-e',read)==sha(raw),'Web read')
        print('PASS: The website user read that same report through the read-only folder.')
        for name,group in (('containers','containers'),('update schedules','schedules'),('storage expirations','credentials')):
            if any(v is None for k,v in envelope['sections'][group].items() if k!='mailProvider'):
                print('REVIEW: Some observations are unavailable for',name)
        if envelope['sections']['scanner'] is None or envelope['sections']['documentWorker'] is None:
            print('REVIEW: Some scanner checks are unavailable.')
        print('Check the timestamp on the signed-in Engineering page once its website release is live.')
        return
    raise ValueError('automatic run')

def install_health():
    print('Checking the existing scanner, read-only Web folder and startup permissions.')
    baseline=release_now()
    old=prepare_health()
    need(baseline==release_now(),'deployment')
    try:
        if old['UnitFileState']=='disabled': ctl('enable','--now',timer,limit=20)
        print('Waiting for a scheduled report. Keep this tab open for up to two minutes.')
        verify_publication()
        need(baseline==release_now(),'deployment')
    except Exception:
        if old['UnitFileState']=='disabled':
            ctl('disable','--now',timer,limit=15)
            print('HOLD: The new report schedule was disabled. Its files remain in place. No website or scanner restart.')
        raise

if __name__=='__main__':
    try:
        need(os.geteuid()==0,'host')
        if 'publisher' not in globals():
            publish_health(reports)
            sys.exit(0)
        trusted(collector.parent,stat.S_ISDIR)
        fd=os.open(collector.parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        install_health()
    except Exception:
        if 'publisher' not in globals(): sys.exit(1)
        print('HOLD: Could not confirm Leaseweb report setup and website access. Share only PASS, REVIEW and HOLD lines.')
        sys.exit(1)
