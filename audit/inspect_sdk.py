"""Inspect the public SDK by content. Never log a matched value."""
import json,sys,tarfile,hashlib,io,re,gzip,collections,urllib.parse
from pathlib import Path
if not __debug__:
    sys.exit("Checks require assertions")

def untar(b):
    with tarfile.open(fileobj=io.BytesIO(b)) as f:
        out={}
        for m in f:
            assert m.isfile() and m.name not in out and not m.name.startswith('/') and '..' not in m.name.split('/')
            out[m.name]=f.extractfile(m).read()
        return out
def sha(b): return 'sha256:'+hashlib.sha256(b).hexdigest()
archive=Path(sys.argv[1]).read_bytes()
print('Archive SHA-256',sha(archive))
layout=untar(archive)
def blob(d):
    b=layout.pop('blobs/'+d['digest'].replace(':','/'))
    assert len(b)==d['size'] and sha(b)==d['digest']
    return b
raw={'index':layout.pop('index.json'),'layout':layout.pop('oci-layout')}
desc,=json.loads(raw['index'])['manifests']
raw['manifest']=blob(desc)
m=json.loads(raw['manifest'])
raw['config']=blob(m['config'])
c=json.loads(raw['config'])
rev,version=sys.argv[2:4]
assert re.fullmatch('[a-f0-9]{40}',rev) and version=='0.3.0'
assert c['config']['Labels']['org.opencontainers.image.revision']==rev
assert c['config']['Labels']['org.opencontainers.image.version']==version
assert c['os']=='linux' and c['architecture']=='amd64'
assert len(m['layers'])==len(c['rootfs']['diff_ids'])==1
pkgs={}; counts=collections.Counter()
for i,l in enumerate(m['layers']):
    body=gzip.decompress(blob(l))
    assert sha(body)==c['rootfs']['diff_ids'][i]
    files=untar(body)
    for name,data in files.items():
        if name.endswith('.tgz'):
            nested=untar(data)
            p=json.loads(nested['package/package.json'])
            assert p['version']==version and 'package/LICENSE' in nested
            assert p['name'] not in pkgs and p['license']=='MIT'
            pkgs[p['name']]=len(nested)
            for k,b in nested.items():raw[name+'/'+k]=b
        else: raw[name]=data
assert not layout and len(pkgs)==4
assert json.loads(raw['sdk.json'])=={'revision':rev,'version':version,'extensionApiVersion':1}
patterns={
 'key':r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY|(?:gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|sk-live-|sk-proj-|npm_)[a-zA-Z0-9_-]{12,}|eyJ[a-zA-Z0-9_-]{12,}\.[a-zA-Z0-9_-]{8,}\.',
 'credential':r'''(?ix)(?:password|passwd|api[_-]?key|private[_-]?key|access[_-]?token|secret|auth[_-]?token|client[_-]?secret|oidc[_-]?client[_-]?id)\s*["']?\s*[:=]\s*["'][^"'\s]{3,}["']|(?:bearer|basic)\s+[a-z0-9_./+=-]{8,}|://[^/\s@]+:[^/\s@]+@''',
 'private':r'(?i)\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|169\.254)\.\d{1,3}\.\d{1,3}\b|(?:[a-z0-9-]+\.)+(?:internal|lan|corp|home\.arpa|local|svc|intranet|jp)\b|(?:postgres(?:ql)?|ssh|redis|mysql|amqp)://|(?<![\w./-])/home/[^/\s]+/|/workspaces/|/var/run/secrets|\.kube/config',
 'realContact':r'(?i)[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|株式会社|合同会社|有限会社|[ァ-ヴ一-龥]{2,}御中|住所[:：]|電話番号[:：]',
 'keyFile':r'(?i)(^|/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git|credentials|id_rsa|[^/]+\.(?:pem|p12|pfx|key|kubeconfig|sqlite|map))$'}
patterns.update({
 'credential-extra':r'''(?i)(?:^|[\s"'])((?:secret|clientAssertion|bearer|cookie|apiKey|accessToken|refreshToken|connectionString)\s*["']?\s*[:=]\s*["'][^"']{7,}["']|(?:sv|sig|access_token|token|api_key|password)=[^&#\s"']{7,}|[a-z]{2,10}://[^\s/]{1,240}@)''',
 'private-extra':r'''(?i)(?:\b(?:localhost|host\.docker\.internal|[a-z0-9-]+\.cluster|[a-z0-9-]+\.k8s)\b|https?://(?:\[[^\]]+\]|\d{1,3}(?:\.\d{1,3}){3})|\.[a-z0-9]{6}-[a-z0-9]{4}\.|\.corp\b|\.intra\b|\.private\b|\.home\b|/etc/secrets|/run/credentials)''',
 'case-data':r'''(?i)(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:customer|clientName|projectName|ownerEmail|realName|tenantId)\s*["']?\s*[:=]\s*["'][^"']+["']|(?:案件名|顧客名|取引先名|請求先)\s*[:：])''',
})
for tag,control in [('key','-----BEGIN PRIVATE KEY-----'),('credential','password="synthetic"'),('private','http://example.test.svc'),('realContact','tester@example.invalid'),('case-data','clientName="sample"'),('private-extra','https://[fd00::1]'),('keyFile','unit/.env'),('credential-extra','clientAssertion="synthetic-only"')]:
    assert re.search(patterns[tag],control)
css_or_examples={
 'packages/core-web/home/home.css':('private-extra','bd85dcf0b49b7b70375c89ba94616dde696bd64cd22da2a6a0e96a3681f60581'),
 'packages/core-web/work/work.css':('private-extra','90bf4965a3d7957cd6b2fdfb4688812679886b2a34723255e2e03a2da8fc84c6'),
 'spec/v1/examples/contracts/response.json':('case-data','32ab5168a3b0c6b56973bdebab59511e7db305218153109025aba38a83b85c6b'),
 'spec/v1/examples/contracts/states.json':('case-data','397a58bcfe447d0fbbc7b4f9cbe8427894b56571f8bf058521222471b6e8e22d')
}
reviewed=set()
hosts=collections.Counter(); alerts=[]; fixture_names=set(); client_ids=set()
def fixtures(j):
    if isinstance(j,list):
        for v in j: fixtures(v)
    if isinstance(j,dict):
        for k,v in j.items():
            if k in ('clientName','name') and isinstance(v,str): fixture_names.add(v)
            if k in ('clientId','organizationId','memberId','connectionId') and isinstance(v,str): client_ids.add(v)
            fixtures(v)
for path,data in raw.items():
    v=data.decode('utf-8')
    if path.endswith('.json'):
        obj=json.loads(v)
        if '/examples/' in path: fixtures(obj)
        v=json.dumps(obj,ensure_ascii=False)
    for tag,pat in patterns.items():
        subpath=path.removeprefix(f'packages/core-web-{version}.tgz/package/')
        if path!=subpath and css_or_examples.get(subpath)==(tag,hashlib.sha256(data).hexdigest()):
            hit=[m.group(0) for m in re.finditer(pat,v)]
            if tag=='private-extra' and hit and set(hit)=={'.home'} and v.count('.home-')==len(hit):
                reviewed.add(subpath); continue
            if tag=='case-data' and hit==['clientName": "A社"','clientName": "B社"']:
                reviewed.add(subpath); continue
        if re.search(pat,path if tag=='keyFile' else v):
            alerts.append((tag,path,[hashlib.sha256(x.group(0).encode()).hexdigest()[:12] for x in re.finditer(pat,path if tag=='keyFile' else v)][:5]))
    for u in re.findall(r'''https?://[^\s"'<>\x60]+''',v):
        if u.startswith('http://$'+'{hostname}:$'+'{info.port}'): counts['runtime-template']+=1;continue
        parsed=urllib.parse.urlsplit(u)
        if parsed.username or parsed.password or parsed.hostname not in ('registry.npmjs.org','github.com','opencollective.com','www.npmjs.com','www.patreon.com','feross.org','tidelift.com','paypal.me','www.paypal.com','ko-fi.com','sindresorhus.com','opencollective.org','patreon.com','dotenvx.com','www.typescriptlang.org','eslint.org'):
            alerts.append(('url',path,hashlib.sha256(u.encode()).hexdigest()[:10]))
        else: hosts[parsed.hostname]+=1
    checked=v
    if path==f'packages/core-web-{version}.tgz/package/packages/core-web/projects/ProjectDirectory.tsx':
        literal='import { sameScope } from "@project-management/core-server/projects/history";'
        assert v.count(literal)==1
        checked=checked.replace(literal,'')
    if path==f'packages/extension-api-{version}.tgz/package/README.md':
        for link in ['extension-example.ts','examples/monthly-extension.ts']:
            literal='https://github.com/kurotch-homelab/project-management-core/blob/b16f3c57ef4748e0752392beee963ff44c790c5f/apps/server/src/'+link
            assert v.count(literal)==1
            checked=checked.replace(literal,'')
    if re.search(r'''(?<![\w/+=-])[A-Za-z0-9_+/=-]{46,}(?![\w/+=-])''',checked) and path not in ('package-lock.json','index','config','manifest','sdk.json'):
        alerts.append(('long-literal',path))
    counts['texts']+=1;counts['bytes']+=len(data)
print('Layers inspected',len(m['layers']), 'root files',len(files)-len(pkgs))
print('Package members',dict(sorted(pkgs.items())), 'total',sum(pkgs.values()))
generated=collections.Counter('declarations' if path.endswith('.d.ts') else 'javascript' for path in raw if '/package/dist/' in path)
assert generated['declarations'] == generated['javascript'] > 0
print('Generated files',dict(generated))
print('OCI',desc['digest'],'layer',m['layers'][0]['digest'],'config',m['config']['digest'])
print('members',len(files),'packages',len(pkgs),'counts',dict(counts),'known hosts',dict(hosts))
print('example names',len(fixture_names),'other names',len(fixture_names-{'A社','B社','開発','保守','技術支援'}),'other ids',len(client_ids-{'a','b','member-self','member-other','demo-org','demo-source'}))
print('categories',dict(collections.Counter(x[0] for x in alerts)))
print('Positive control patterns', len(patterns))
print('REVIEW',len(alerts),[(a[0],hashlib.sha256(a[1].encode()).hexdigest()[:12]) for a in alerts[:45]])
assert client_ids=={'a','b','member-self','member-other','demo-org','demo-source'}
assert fixture_names=={'A社','B社','開発','保守','技術支援'}
assert set(pkgs)=={'@project-management/'+k for k in ('core-web','core-server','extension-api','domain')}
print('Reviewed example and selector files',len(reviewed))
assert reviewed==set(css_or_examples)
groups={
    'credentials':{'key','credential','credential-extra','keyFile','long-literal'},
    'internal-endpoints':{'private','private-extra','url'},
    'project-data':{'realContact','case-data'},
}
assert set.union(*groups.values()) == set(patterns) | {'url','long-literal'}
totals={category:sum(alert[0] in detector for alert in alerts) for category,detector in groups.items()}
assert sum(totals.values())==len(alerts)
print('Unresolved findings',totals)
print('Manually classified files',dict(collections.Counter(css_or_examples[p][0] for p in reviewed)))
if alerts:sys.exit(2)
print('PASS full archive and nested packages')
