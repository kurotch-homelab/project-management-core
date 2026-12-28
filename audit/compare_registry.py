"""Compare a checked, local SDK with both anonymous registry references. Never use stored credentials."""
import hashlib,io,json,pathlib,re,sys,tarfile,urllib.error,urllib.parse,urllib.request
repo='kurotch-homelab/project-management-core-sdk'
base='https://ghcr.io/v2/'+repo+'/'
class PublicDownload(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,req,fp,code,msg,headers,newurl):
        if urllib.parse.urlparse(newurl).scheme!='https':
            raise RuntimeError("Unexpected non-TLS download")
        out=super().redirect_request(req,fp,code,msg,headers,newurl)
        out.remove_header("Authorization")
        return out
def fetch(url,limit,token=None,accept=None):
    request=urllib.request.Request(url)
    if token: request.add_unredirected_header('Authorization','Bearer '+token)
    if accept: request.add_header('Accept',accept)
    with urllib.request.build_opener(PublicDownload).open(request,timeout=30) as response:
        assert response.status==200
        data=response.read(limit+1)
        assert len(data)<=limit
        return data,response.headers.get('Docker-Content-Digest')
def verify():
    local,tag,sha,manifest=sys.argv[1:]
    assert tag=='0.3.0' and re.fullmatch('[a-f0-9]{40}',sha) and re.fullmatch('sha256:[a-f0-9]{64}',manifest)
    with tarfile.open(local,'r:') as t:
        inventory={x.name:t.extractfile(x).read() for x in t if x.isfile()}
    def checked(d):
        b=inventory['blobs/'+d['digest'].replace(':','/')]
        assert len(b)==d['size'] and d['digest']=='sha256:'+hashlib.sha256(b).hexdigest()
        return b
    index=json.loads(inventory['index.json'])
    d,=index['manifests']
    assert d['digest']==manifest
    src=checked(d)
    m=json.loads(src)
    config=json.loads(checked(m['config']))
    assert config['config']['Labels']['org.opencontainers.image.revision']==sha
    assert config['config']['Labels']['org.opencontainers.image.version']==tag
    q=urllib.parse.urlencode({'service':'ghcr.io','scope':'repository:'+repo+':pull'})
    token=json.loads(fetch('https://ghcr.io/token?'+q,65536)[0])['token']
    assert token
    for ref in (tag,manifest):
        data,digest=fetch(base+'manifests/'+ref,len(src),token,d['mediaType'])
        assert digest==manifest and data==src
    for b in [m['config']]+m['layers']:
        data,digest=fetch(base+'blobs/'+b['digest'],b['size'],token)
        assert data==checked(b)
    print('Anonymous registry match',repo,tag,sha,manifest,'refs=2','layers='+str(len(m['layers'])))
try:
    verify()
except urllib.error.HTTPError as exc:
    print('registry status',exc.code)
    sys.exit(2)
except BaseException as exc:
    print('comparison failed',type(exc).__name__)
    sys.exit(3)
