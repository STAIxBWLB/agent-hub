#!/usr/bin/env python3
"""task801 controller, kept in the repository. Requires explicit owned invocation with a scratch copy of the binary; never installs or admits a real machine version."""
import argparse,hashlib,json,os,pathlib,pwd,re,selectors,shutil,stat,subprocess,tempfile,time
p=argparse.ArgumentParser();p.add_argument('--leg',choices=['cli','hooks','permission','helper','tui','launcher'],required=True);p.add_argument('--bun',required=True);p.add_argument('--agy',required=True);p.add_argument('--expected-sha256',required=True);p.add_argument('--version',required=True,help='exact native version, for example 1.5.21');p.add_argument('--results-dir',required=True,help='existing directory outside the repository for producer JSON');p.add_argument('--execute',action='store_true');a=p.parse_args()
if not a.execute:raise SystemExit('Preparation only: root must review the wrapper and explicitly pass --execute in its owned Mac slot')
if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+',a.version):raise SystemExit('--version must be an exact version')
if a.leg not in ['cli','hooks','permission','helper','launcher']:raise SystemExit('Only CLI/hooks/helper producers are enabled; Direct TUI producer remains preparation-only')
base=pathlib.Path(__file__).resolve().parent
realhome_typed=pwd.getpwuid(os.getuid()).pw_dir
realhome=pathlib.Path(realhome_typed).resolve()
wt=base.parents[2].resolve()
results=pathlib.Path(a.results_dir).resolve(strict=True)
if wt in results.parents or results==wt:raise SystemExit('--results-dir must be outside the repository')
bun=pathlib.Path(a.bun).resolve(strict=True);agy=pathlib.Path(a.agy).absolute()
info=agy.lstat()
if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_size>512*1024*1024 or hashlib.sha256(agy.read_bytes()).hexdigest()!=a.expected_sha256:raise SystemExit('Native binary fence refused before execution')
usertmp=subprocess.check_output(['/usr/bin/getconf','DARWIN_USER_TEMP_DIR'],text=True).strip()
root=pathlib.Path(tempfile.mkdtemp(prefix='ahub-801-controller-',dir=usertmp)).resolve(strict=True);root.chmod(0o700)
if realhome in root.parents:raise SystemExit('Owned controller root must be outside the real home')
for name in ['home','project','tmp','state','hub','amem','cache','data','xdg-state','bin']:(root/name).mkdir(mode=0o700)
(root/'bin/bun').symlink_to(bun)
(root/'bin/agy').write_text('#!/bin/sh\nexit 125\n');(root/'bin/agy').chmod(0o700)
env={'PATH':str(root/'bin')+':/usr/bin:/bin:/usr/sbin:/sbin','HOME':str(root/'home'),'XDG_CONFIG_HOME':str(root/'home/.config'),'XDG_CACHE_HOME':str(root/'cache'),'XDG_DATA_HOME':str(root/'data'),'XDG_STATE_HOME':str(root/'xdg-state'),'TMPDIR':str(root/'tmp')+'/','AGENTHUB_HOME':str(root/'hub'),'AMEM_HOME':str(root/'amem'),'AGENTHUB_STATE_DIR':str(root/'state'),'AGENTHUB_PROJECT_DIR':str(root/'project'),'AGY_CLI_DISABLE_AUTO_UPDATE':'1','LANG':'en_US.UTF-8','TERM':'xterm-256color','TASK801_ROOT':str(root),'TASK801_REAL_HOME':str(realhome),'TASK801_REAL_HOME_TYPED':realhome_typed,'TASK801_BUN':str(bun),'TASK801_AGY':str(agy),'TASK801_WT':str(wt),'TASK801_OUTPUT':str(base),'TASK801_VERSION':a.version,'TASK801_RESULTS':str(results),'TASK801_ORIGINALS':str(base/'originals'),'TASK801_PATH_BIN':str(root/'bin'),'TASK801_EXPECTED_SHA256':a.expected_sha256,'TASK801_EXECUTE':'root-approved'}
script={'cli':'cli-surface.ts','hooks':'native-hooks.ts','permission':'permission-new-functions.ts','helper':'tmux-helper-control.ts','launcher':'launcher-nonce.ts'}[a.leg]
def digest_file(file,limit):
 st=file.lstat()
 if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode) or st.st_size>limit:raise RuntimeError('Inventory source is not a bounded regular file')
 h=hashlib.sha256()
 with file.open('rb') as reader:
  for block in iter(lambda:reader.read(1024*1024),b''):h.update(block)
 after=file.lstat()
 if (st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns,st.st_ctime_ns)!=(after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns):raise RuntimeError('Inventory source changed')
 return h.hexdigest()
def inventory():
 configs={}
 for name in ['antigravity-cli/settings.json','config/config.json','config/mcp_config.json','config/import_manifest.json','settings.json']:
  file=realhome/'.gemini'/name
  try:configs[name]={'present':True,'sha256':digest_file(file,524288)}
  except FileNotFoundError:configs[name]={'present':False}
 entries=[]
 for file in sorted(agy.parent.iterdir()):
  if file.name.startswith('agy'):
   st=file.lstat();entries.append([file.name,st.st_mode,st.st_size,st.st_mtime_ns,st.st_ctime_ns])
 return {'config':configs,'binarySha256':digest_file(agy,512*1024*1024),'binaryDirectoryCount':len(entries),'binaryDirectoryDigest':hashlib.sha256(json.dumps(entries,separators=(',',':')).encode()).hexdigest()}
def bounded_output(child,timeout):
 selector=selectors.DefaultSelector();chunks={'stdout':bytearray(),'stderr':bytearray()};total=0;deadline=time.monotonic()+timeout
 selector.register(child.stdout,selectors.EVENT_READ,'stdout');selector.register(child.stderr,selectors.EVENT_READ,'stderr')
 try:
  while selector.get_map():
   remaining=deadline-time.monotonic()
   if remaining<=0:raise subprocess.TimeoutExpired('owned-controller',timeout)
   for key,_ in selector.select(min(remaining,1)):
    data=os.read(key.fd,65536)
    if not data:selector.unregister(key.fileobj);continue
    total+=len(data)
    if total>131072:raise RuntimeError('Controller output exceeded its bound; raw output withheld')
    chunks[key.data].extend(data)
  child.wait(timeout=max(0.001,deadline-time.monotonic()))
  return bytes(chunks['stdout']),bytes(chunks['stderr'])
 finally:selector.close()
def no_owned_survivors(receipt):
 import re
 output=subprocess.check_output(['/bin/ps','-axo','pid=,pgid=,stat=,lstart=,command='],env={'LC_ALL':'C','TZ':'UTC','PATH':'/usr/bin:/bin'},text=True,timeout=10)
 rows=[]
 for line in output.splitlines():
  match=re.match(r'^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.*)$',line)
  if match and not match[3].startswith('Z') and str(root) in match[5]:return False
  if match and not match[3].startswith('Z'):rows.append((int(match[1]),int(match[2]),match[4],hashlib.sha256(match[5].encode()).hexdigest()))
 if not any(row[0]==os.getpid() for row in rows):raise RuntimeError('Final ownership inventory is unavailable')
 for original in receipt.get('ownedBirths',[]):
  if (original['pid'],original['pgid'],original['started'],original['commandHash']) in rows:return False
 return True
child=None;clean=False;before=None;stage='inventory';out=b'';err=b''
source_sha=subprocess.check_output(['/usr/bin/git','-C',str(wt),'rev-parse','HEAD'],text=True).strip()
if not re.fullmatch(r'[0-9a-f]{40}',source_sha):raise SystemExit('Source head is unknown; run from a git checkout')
try:
 before=inventory()
 stage='producer';child=subprocess.Popen([str(bun),"--no-install",str(base/script)],cwd=root,env=env,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
 try:out,err=bounded_output(child,90)
 except subprocess.TimeoutExpired:
  child.terminate()
  try:out,err=bounded_output(child,5)
  except subprocess.TimeoutExpired:raise RuntimeError('Owned controller stop unconfirmed; retain its private root')
  raise RuntimeError('Owned controller exceeded its bound; no native pass recorded')
 rows=[]
 for line in out.splitlines():
  try:
   value=json.loads(line)
   if isinstance(value,dict) and 'cleanupConfirmed' in value:rows.append(value)
  except (ValueError,UnicodeDecodeError):pass
 if len(rows)!=1:raise RuntimeError('Closed producer receipt unavailable; raw output withheld')
 stage='verification';result=rows[0];after=inventory();unchanged=before==after;gone=no_owned_survivors(result)
 clean=result.get('cleanupConfirmed') is True and unchanged and gone
 result.pop('ownedBirths',None)
 print(json.dumps({'leg':a.leg,'controllerExit':child.returncode,'sourceSha':source_sha,'receipt':result,'stderrBytes':len(err),'inventoryBefore':before,'inventoryAfter':after,'inventoryUnchanged':unchanged,'ownedProcessesGone':gone}))
 if not clean:raise RuntimeError('Producer/inventory/cleanup not confirmed; retain its private root')
 if child.returncode!=0:
  print(json.dumps({'leg':a.leg,'passed':False,'cause':'producer_requirements_failed','cleanupConfirmed':True}));raise SystemExit(1)
except Exception as failure:
 if a.leg=='helper':
  diagnostic=base/('tmux-helper-stderr-'+str(time.time_ns())+'.txt')
  fd=os.open(diagnostic,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600);os.write(fd,err);os.close(fd);print(json.dumps({"helperDiagnosticFile":diagnostic.name}))
 diagnostics={'stage':stage,'failureClass':type(failure).__name__,'failureSha256':hashlib.sha256(str(failure).encode()).hexdigest(),'stdoutBytes':len(out),'stderrBytes':len(err),'stderrSha256':hashlib.sha256(err).hexdigest(),'pathRefusal':b'task801 command was not admitted' in err,'isolationRefusal':b'task801 isolated controller environment is required' in err,'syntaxFailure':b'SyntaxError' in err}
 print(json.dumps({'leg':a.leg,'passed':False,'cause':'controller_or_producer_unconfirmed','rawOutputWithheld':True,'diagnostics':diagnostics}));raise SystemExit(1)
finally:
 if child is not None and child.poll() is None:child.terminate()
 if clean:shutil.rmtree(root)
 else:print(json.dumps({'cleanupConfirmed':False,'ownedFixtureRetained':True}))
