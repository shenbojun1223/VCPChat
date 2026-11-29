'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),p=require('node:path'),os=require('node:os'),cr=require('node:crypto'),cp=require('node:child_process');
const {createRequire}=require('node:module');
const base=p.resolve(__dirname,'../VCPDistributedServer/Plugin/ProjectForge'),load=createRequire(p.join(base,'nativeLeaseWriter.js'));
const {NativeLeaseWriter}=load('./nativeLeaseWriter'),{HubNetworkClient}=load('./hubNetworkClient'),{HubNetworkServer}=load('./hubNetworkServer'),{HubStore}=load('./hubStore'),{HubContentStore}=load('./hubContentStore'),{exportNativeCheckpoint}=load('./projectBundle'),{ProjectTakeover}=load('./projectTakeover'),{ProjectStore}=load('./store');
const binaryPath=process.env.PF_CANDIDATE_TEST_BINARY || p.join(base,'bin',`${process.platform}-${process.arch}`,'projectforge-storage.exe'),ttlMs=3200,delay=ms=>new Promise(ok=>setTimeout(ok,ms));
test('native writer survives renewal; drained checkpoint reaches B before its first edit',{skip:!fs.existsSync(binaryPath),timeout:22000},async t=>{
 const tmp=fs.mkdtempSync(p.join(os.tmpdir(),'pf-native-handoff-'));const files=n=>p.join(tmp,n);
 const content=new HubContentStore(files('content.db')),hub=new HubStore(files('hub.db'),{contentStore:content});const ids=['A','B'],secrets=ids.map(()=>cr.randomBytes(32).toString('base64url'));
 const server=new HubNetworkServer(hub,files('receipts.db'),{principals:ids.map((deviceId,i)=>({deviceId,token:secrets[i],originIds:['origin-A'],projectIds:[],permissions:['read','write',...(i===0?['register']:[])]}))});
 const clients=[],writers=[];t.after(async()=>{for(const w of writers)await w.close().catch(()=>{});await server.close();hub.close();content.close();fs.rmSync(tmp,{recursive:true,force:true})});
 const ep=await server.listen();for(let i=0;i<2;i++)clients.push(new HubNetworkClient(ep.baseUrl,{deviceId:ids[i],token:secrets[i],hubId:hub.getHubId()}));
 const [A,B]=clients,local='phome',global=(await A.registerProject({originId:'origin-A',localProjectId:local,name:'native handoff'})).id;
 function writer(device,root,lid,lease,migrated=null){
   const dbPath=migrated||files(device+'.db'),configPath=files(device+'.json');
   if(!migrated){const init=cp.spawnSync(binaryPath,['--storage-service','--db',dbPath],{env:Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('PF_'))),encoding:'utf8',timeout:8000,input:JSON.stringify({id:1,method:'store.createProject',params:{operationId:'create-root',projectId:lid,name:'native handoff',root}})+'\n'+JSON.stringify({id:2,method:'shutdown'})+'\n'});
   assert.equal(init.status,0);assert.ok(init.stdout.trim().split(/\r?\n/).map(JSON.parse).some(x=>x.id===1&&x.ok));}
   const db=new (load('better-sqlite3'))(dbPath);
   try{db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('project_writer:'+lid,JSON.stringify({localProjectId:lid,hubId:hub.getHubId(),globalProjectId:global,root,mappingId:device}))}finally{db.close()}
   fs.writeFileSync(configPath,JSON.stringify({version:1,allowedRoots:[root],nodeExecutable:process.execPath,validationWorker:p.join(base,'validationWorker.cjs'),validationCwd:tmp,validationTimeoutMs:4000}));
   const w=new NativeLeaseWriter({hub:device==='A'?A:B,lease,localProjectId:lid,ttlMs,dbPath,configPath,binaryPath});writers.push(w);return w;
 }
 const rootA=files('workA');fs.mkdirSync(rootA);const la=await A.acquireLease({projectId:global,requestId:'ownerA',ttlMs});const a=writer('A',rootA,local,la);await a.start();const pid=a.pid;
 const create=(file,op)=>({projectId:local,operationId:op,kind:'create',filePath:file,content:'from A\n',reason:'test',maid:'Kerr'});
 await delay(1300);await a.renew();await delay(2050);assert.equal(a.pid,pid);
 await a.write('store.addTodos',{projectId:local,operationId:'todoA',titles:['survived renewal']});
 await a.renew();const writing=a.write('file.execute',create('handoff.txt','writeA'));let rev;
 const released=a.handoff(async()=>{
   assert.equal(a.pid,null);const bundle=exportNativeCheckpoint(files('A.db'),local);
   await A.uploadBundle({projectId:global,bundle:bundle.bytes,expectedHash:bundle.sha256,lease:la});
   rev=await A.publishRevision({...la,requestId:'checkpointA',expectedRevision:0,bundleHash:bundle.sha256});
 });
 await assert.rejects(a.write('file.execute',create('late.txt','lateA')),/WRITE_SCOPE/);
 await Promise.all([writing,released]);assert.equal(rev.revision,1);assert.equal(fs.existsSync(p.join(rootA,'late.txt')),false);
 const lb=await B.acquireLease({projectId:global,requestId:'ownerB',ttlMs});assert.ok(lb.fence>la.fence);assert.equal(lb.revision,1);
 const download=await B.downloadRevision(global,1);assert.equal(download.revision.bundleHash,rev.bundleHash);
 const receiver=new ProjectStore(files('receiver.db'));const take=new ProjectTakeover(receiver,files('publication.db'));const rootB=files('workB');let lidB;
 try{const imported=take.takeover({requestId:'importB',bundle:download.bytes,expectedHash:rev.bundleHash,target:{root:rootB,workspaceAlias:'B'}});lidB=imported.projectId;assert.equal(receiver.listTodos(lidB)[0].title,'survived renewal')}finally{take.close();receiver.close()}
 assert.equal(fs.readFileSync(p.join(rootB,'handoff.txt'),'utf8'),'from A\n');
 const migrated=await load('./nativeStoreCopy').copyToNative({source:files('receiver.db'),newDirectory:files('native-B'),binaryPath});
 assert.equal(migrated.rows.todos,1);assert.equal(migrated.rows.nodes,1);assert.equal(migrated.rows.project_import_receipts,1);
 const b=writer('B',rootB,lidB,lb,migrated.dbPath);await b.start();await b.write('edit.execute',{projectId:lidB,operationId:'writeB',filePath:'handoff.txt',reason:'resume',maid:'Kerr',steps:[{step:1,op:'target',target:'from A',replace:'from B'}]});assert.equal(fs.readFileSync(p.join(rootB,'handoff.txt'),'utf8'),'from B\n');await b.close();await B.releaseLease(lb);
 const final=new (load('better-sqlite3'))(migrated.dbPath,{readonly:true});try{assert.equal(final.prepare('SELECT count(*) n FROM nodes').get().n,2);assert.equal(final.prepare('SELECT title FROM todos').get().title,'survived renewal');assert.equal(final.prepare('SELECT hash FROM file_state').get().hash,cr.createHash('sha256').update('from B\n').digest('hex'));}finally{final.close()}
});