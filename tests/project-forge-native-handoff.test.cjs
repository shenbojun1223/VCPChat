'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),p=require('node:path'),os=require('node:os'),cr=require('node:crypto'),cp=require('node:child_process');
const {createRequire}=require('node:module');
const base=p.resolve(__dirname,'../VCPDistributedServer/Plugin/ProjectForge'),load=createRequire(p.join(base,'nativeLeaseWriter.js'));
const {NativeLeaseWriter}=load('./nativeLeaseWriter'),{HubNetworkClient}=load('./hubNetworkClient'),{HubNetworkServer}=load('./hubNetworkServer'),{HubStore}=load('./hubStore'),{HubContentStore}=load('./hubContentStore'),{exportNativeCheckpoint}=load('./projectBundle'),{ProjectTakeover}=load('./projectTakeover'),{ProjectStore}=load('./store');
const binaryPath=process.env.PF_CANDIDATE_TEST_BINARY || p.join(base,'bin',`${process.platform}-${process.arch}`,'projectforge-storage.exe'),ttlMs=3200,delay=ms=>new Promise(ok=>setTimeout(ok,ms));
async function exerciseHandoff(t,{direct=false}={}){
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
 if(direct){
   const {receiveFirst}=load('./nativeFirstReceive'),{ProjectServiceClient}=load('./serviceClient'),{WorkspaceResolver}=load('./workspace');
   const dbPath=files('B-existing.db'), ws=files('B-workspace'), rootB=p.join(ws,'received'), own=p.join(ws,'ordinary');
   fs.mkdirSync(own,{recursive:true});
   const cfg=files('B-native.json');
   fs.writeFileSync(cfg,JSON.stringify({version:1,allowedRoots:[ws],nodeExecutable:process.execPath,
       validationWorker:p.join(base,'validationWorker.cjs'),validationCwd:tmp,validationTimeoutMs:4000}));
   const seed=new ProjectServiceClient({dbPath,configPath:cfg,binaryPath});
   try {
     await seed.request('store.createProject',{operationId:'original',projectId:'pOriginal',root:own,name:'B original'});
     await seed.request('store.addTodos',{operationId:'original-todo',projectId:'pOriginal',titles:['keep local']});
     await seed.request('file.execute',{operationId:'original-file',projectId:'pOriginal',kind:'create',
         filePath:'keep.txt',content:'local only',reason:'fixture',maid:'Kerr'});
   } finally {await seed.close()}
   const opts={hub:B,lease:lb,localProjectId:'pReceived',mappingId:'B',requestId:'receiveA',ttlMs,
       dbPath,journalPath:files('materialize.db'),configPath:cfg,binaryPath,
       resolver:new WorkspaceResolver({staticWorkspaces:[{id:'B',alias:'B',path:ws,enabled:true}]}),
       target:{workspaceAlias:'B',root:rootB}};
   assert.equal(fs.existsSync(rootB),false);
   const busy=new ProjectServiceClient({dbPath,configPath:cfg,binaryPath});
   try {
     await busy.start();
     await assert.rejects(receiveFirst(opts),/already owned/i);
     assert.equal(fs.existsSync(rootB),false);
     assert.equal(fs.existsSync(opts.journalPath),false);
   } finally {await busy.close()}
   const first=await receiveFirst(opts);writers.push(first);
   assert.equal(fs.readFileSync(p.join(rootB,'handoff.txt'),'utf8'),'from A\n');
   await first.write('edit.execute',{projectId:'pReceived',operationId:'edit-received',filePath:'handoff.txt',
       reason:'B continues',maid:'Kerr',steps:[{step:1,op:'target',target:'from A',replace:'from B'}]});
   await first.close();
   // Same request after real edits verifies its receipt and does not restore A's old bytes.
   const replay=await receiveFirst(opts);writers.push(replay);
   assert.equal(fs.readFileSync(p.join(rootB,'handoff.txt'),'utf8'),'from B\n');
   assert.equal(fs.readFileSync(p.join(own,'keep.txt'),'utf8'),'local only');
   await replay.write('store.addTodos',{projectId:'pReceived',operationId:'B-return-todo',titles:['B review task']});
   await replay.write('file.execute',{projectId:'pReceived',operationId:'B-return-file',kind:'create',
       filePath:'z-return.txt',content:'B added this file\n',reason:'real return',maid:'Kerr'});
   let next;
   await replay.handoff(async()=>{
     const checkpoint=exportNativeCheckpoint(dbPath,'pReceived');
     await B.uploadBundle({projectId:global,bundle:checkpoint.bytes,expectedHash:checkpoint.sha256,lease:lb});
     next=await B.publishRevision({...lb,requestId:'checkpointB',expectedRevision:1,bundleHash:checkpoint.sha256});
   });
   assert.equal(next.revision,2);
   const returning=await A.acquireLease({projectId:global,requestId:'ownerA-again',ttlMs});
   try {
     assert.ok(returning.fence>lb.fence);assert.equal(returning.revision,2);
     const fresh=await A.downloadRevision(global,next.revision);
     const {inspectNativeAdvance}=load('./nativeAdvancePlan');
     const scope={dbPath:files('A.db'),projectId:local,root:rootA,hubId:hub.getHubId(),globalProjectId:global,
       mappingId:'A',baseRevision:1,baseHash:rev.bundleHash,nextRevision:2,nextHash:next.bundleHash,
       baseBytes:download.bytes,nextBytes:fresh.bytes,authorize:()=>true};
     const plan=inspectNativeAdvance(scope);
     assert.equal(plan.projectId,local);
     assert.equal(plan.root.root,rootA);
     assert.deepEqual(plan.files.filter(op=>op.before!==op.after).map(op=>op.path),['handoff.txt','z-return.txt']);
     assert.equal(plan.files[0].after,cr.createHash('sha256').update('from B\n').digest('hex'));
     const file=p.join(rootA,'handoff.txt');
     assert.equal(fs.readFileSync(file,'utf8'),'from A\n'); // preview, not a live update
     fs.writeFileSync(file,'private local edit\n');
     assert.throws(()=>inspectNativeAdvance(scope),e=>e.code==='DRIFT'||e.code==='LOCAL_CHANGES');
     assert.equal(fs.readFileSync(file,'utf8'),'private local edit\n');
     assert.throws(()=>inspectNativeAdvance({...scope,mappingId:'wrong'}),{code:'MAPPING_DRIFT'});
     assert.throws(()=>inspectNativeAdvance({...scope,authorize:()=>false}),{code:'ADVANCE_UNAUTHORIZED'});
     const {advanceNative}=load('./nativeReturnUpdate');
     const optsA={hub:A,lease:returning,dbPath:files('A.db'),configPath:files('A.json'),binaryPath,ttlMs,
       projectId:local,mappingId:'A',requestId:'return-B2',baseRevision:1,baseHash:rev.bundleHash,
       target:{workspaceAlias:'A',root:rootA},
       resolver:new WorkspaceResolver({staticWorkspaces:[{id:'A',alias:'A',path:rootA,enabled:true}]})};
     await assert.rejects(advanceNative(optsA),/handshake rejected/i);
     assert.equal(fs.readFileSync(file,'utf8'),'private local edit\n');
     fs.writeFileSync(file,'from A\n'); // fixture operator resolves the deliberate local conflict
     const sql=fn=>{const d=new(load('better-sqlite3'))(optsA.dbPath,{readonly:true,fileMustExist:true});
       try{return fn(d)}finally{d.close()}};
     const before=sql(d=>d.prepare('SELECT id,batch_id FROM nodes WHERE project_id=? ORDER BY id').get(local));
     const added=p.join(rootA,'z-return.txt');
     fs.writeFileSync(added,'B added this file\n');
     await assert.rejects(advanceNative(optsA),/handshake rejected/i);
     assert.equal(fs.readFileSync(file,'utf8'),'from A\n');
     assert.equal(fs.readFileSync(added,'utf8'),'B added this file\n');
     fs.unlinkSync(added); // resolve only the untracked collision intentionally created in the fixture
     await assert.rejects(advanceNative({...optsA,_afterInstalled:()=>{throw Error('fixture: interruption after rename')}}),
       /Return phase not confirmed/i);
     assert.equal(fs.readFileSync(file,'utf8'),'from B\n');
     assert.equal(sql(d=>d.prepare('SELECT count(*) FROM nodes WHERE project_id=?').pluck().get(local)),1);
     assert.equal(fs.existsSync(added),false);
     assert.throws(()=>exportNativeCheckpoint(optsA.dbPath,local),{code:'RETURN_RESUME_REQUIRED'});
     const denied=new ProjectServiceClient({dbPath:optsA.dbPath,binaryPath});
     try {await assert.rejects(denied.start(),/RETURN_RESUME_REQUIRED/)}finally{await denied.close()}
     const resumed=await advanceNative(optsA);writers.push(resumed);
     const after=sql(d=>d.prepare('SELECT id,batch_id FROM nodes WHERE project_id=? ORDER BY id').all(local));
     assert.equal(after.length,3);assert.deepEqual(after[0],before);
     assert.equal(sql(d=>d.prepare('SELECT count(*) FROM projects').pluck().get()),1);
     assert.equal(sql(d=>d.prepare('SELECT revision FROM native_advance_receipts WHERE project_id=?').pluck().get(local)),2);
     assert.equal(sql(d=>d.prepare('SELECT hash FROM file_state WHERE project_id=? AND file_path=?').pluck().get(local,'handoff.txt')),plan.files[0].after);
     assert.equal(fs.readFileSync(added,'utf8'),'B added this file\n');
     assert.deepEqual(sql(d=>d.prepare('SELECT title FROM todos WHERE project_id=? ORDER BY seq').pluck().all(local)),
       ['survived renewal','B review task']);
     await resumed.close(); // export contract: shutdown the sole Rust writer before checkpointing
     const C=load('./projectCheckpoint');
     assert.equal(C.fingerprint(exportNativeCheckpoint(optsA.dbPath,local).bytes),C.fingerprint(fresh.bytes));
     const continued=await advanceNative(optsA);writers.push(continued);
     await continued.write('store.addTodos',{operationId:'A-return-work',projectId:local,titles:['after B']});
     await continued.close();
     const again=await advanceNative(optsA);writers.push(again);await again.close();
     assert.deepEqual(sql(d=>d.prepare('SELECT title FROM todos WHERE project_id=? ORDER BY seq').pluck().all(local)),['survived renewal','B review task','after B']);
     assert.equal(sql(d=>d.prepare('SELECT count(*) FROM native_advance_receipts').pluck().get()),1);
   } finally { await A.releaseLease(returning); }
   const read=new(load('better-sqlite3'))(dbPath,{readonly:true,fileMustExist:true});
   try{
     assert.deepEqual(read.prepare('SELECT id FROM projects ORDER BY id').pluck().all(),['pOriginal','pReceived']);
     assert.equal(read.prepare('SELECT title FROM todos WHERE project_id=?').pluck().get('pReceived'),'survived renewal');
     assert.equal(read.prepare('SELECT title FROM todos WHERE project_id=?').pluck().get('pOriginal'),'keep local');
     assert.equal(read.prepare('SELECT count(*) FROM native_first_receipts').pluck().get(),1);
     assert.equal(read.prepare('SELECT count(*) FROM nodes WHERE project_id=?').pluck().get('pReceived'),3);
     assert.equal(read.prepare('SELECT hash FROM file_state WHERE project_id=? AND file_path=?').pluck().get('pReceived','handoff.txt'),
         cr.createHash('sha256').update('from B\n').digest('hex'));
     assert.equal(read.pragma('foreign_key_check').length,0);
   }finally{read.close()}
   assert.equal(fs.existsSync(files('receiver.db')),false);
   assert.deepEqual(fs.readdirSync(tmp).filter(n=>n.startsWith('.pf-first-')),[]);
   return;
 }
 const receiver=new ProjectStore(files('receiver.db'));const take=new ProjectTakeover(receiver,files('publication.db'));const rootB=files('workB');let lidB;
 try{const imported=take.takeover({requestId:'importB',bundle:download.bytes,expectedHash:rev.bundleHash,target:{root:rootB,workspaceAlias:'B'}});lidB=imported.projectId;assert.equal(receiver.listTodos(lidB)[0].title,'survived renewal')}finally{take.close();receiver.close()}
 assert.equal(fs.readFileSync(p.join(rootB,'handoff.txt'),'utf8'),'from A\n');
 const migrated=await load('./nativeStoreCopy').copyToNative({source:files('receiver.db'),newDirectory:files('native-B'),binaryPath});
 assert.equal(migrated.rows.todos,1);assert.equal(migrated.rows.nodes,1);assert.equal(migrated.rows.project_import_receipts,1);
 const b=writer('B',rootB,lidB,lb,migrated.dbPath);await b.start();await b.write('edit.execute',{projectId:lidB,operationId:'writeB',filePath:'handoff.txt',reason:'resume',maid:'Kerr',steps:[{step:1,op:'target',target:'from A',replace:'from B'}]});assert.equal(fs.readFileSync(p.join(rootB,'handoff.txt'),'utf8'),'from B\n');await b.close();await B.releaseLease(lb);
 const final=new (load('better-sqlite3'))(migrated.dbPath,{readonly:true});try{assert.equal(final.prepare('SELECT count(*) n FROM nodes').get().n,2);assert.equal(final.prepare('SELECT title FROM todos').get().title,'survived renewal');assert.equal(final.prepare('SELECT hash FROM file_state').get().hash,cr.createHash('sha256').update('from B\n').digest('hex'));}finally{final.close()}
}

test('native writer survives renewal; drained checkpoint reaches B before its first edit',
    {skip:!fs.existsSync(binaryPath),timeout:22000},t=>exerciseHandoff(t));

// First-receive is not in the deployed v1 binary. Run this build-gated integration
// with PF_CANDIDATE_TEST_BINARY pointing to the newly built storage-candidate executable.
if(process.env.PF_CANDIDATE_TEST_BINARY) test('native A -> B -> original A: pinned return, file conflict, interrupted install, complete checkpoint and replay',
    {timeout:25000},t=>exerciseHandoff(t,{direct:true}));
