'use strict';
// Trusted host entry only; no independent business DB writer, no public tool dispatch.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const Database=require('better-sqlite3');
const {NativeLeaseWriter}=require('./nativeLeaseWriter');
const {inspectNativeAdvance}=require('./nativeAdvancePlan');
const {identity,installPlannedFiles,verifyFiles}=require('./projectUpdate');
const C=require('./projectCheckpoint');
const key=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function need(v,code){if(!v)throw Object.assign(Error(code),{code});}
function safeFile(file){
    let st;try{st=fs.lstatSync(file)}catch(e){if(e.code==='ENOENT')return;throw e}
    need(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1,'RETURN_JOURNAL_UNSAFE');
}
function frozen(ops){return ops.map(({path,before,after,beforeId})=>({path,before,after,beforeId}));}
function planHash(root,ops){return sha(JSON.stringify([root,frozen(ops)]));}
function openJournal(file,mustExist) {
    for(const ext of ['','-journal','-wal','-shm'])safeFile(file+ext);
    const db=new Database(file,{fileMustExist:mustExist,timeout:2000});
    try {
        const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all();
        if(tables.length===0&&!mustExist)db.exec(`CREATE TABLE returns_v1(request TEXT PRIMARY KEY,stamp TEXT NOT NULL,
            local_base BLOB NOT NULL,root_id TEXT NOT NULL,plan TEXT NOT NULL);`);
        else need(tables.length===1&&tables[0]==='returns_v1','RETURN_WRONG_JOURNAL');
        db.pragma('synchronous=FULL');return db;
    } catch(e){db.close();throw e;}
}
async function advanceNative({hub,lease,dbPath,configPath,binaryPath,ttlMs,projectId,mappingId,requestId,
    baseRevision,baseHash,target,resolver,_afterInstalled=null}) {
    need(typeof requestId==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(requestId) &&
        path.isAbsolute(dbPath)&&path.isAbsolute(configPath)&&path.isAbsolute(target.root)&&hash(baseHash) &&
        lease.holder===hub.deviceId&&Number.isSafeInteger(baseRevision)&&baseRevision>0&&
        Number.isSafeInteger(lease.revision)&&lease.revision>baseRevision,'RETURN_BAD_SCOPE');
    const db=fs.realpathSync(dbPath),journal=db+'.return-journal.db',root=path.resolve(target.root);
    const authorize=()=>{
        const w=resolver.resolveNewProjectRoot(target.workspaceAlias,root);
        need(w.workspace?.enabled && w.workspace.alias===target.workspaceAlias && key(w.root)===key(root)
            && ![db,journal,fs.realpathSync(configPath)].some(f=>key(f)===key(root)||key(f).startsWith(key(root)+path.sep)),
            'RETURN_TARGET_UNAUTHORIZED');
        return true;
    };
    authorize();
    const base=await hub.downloadRevision(lease.projectId,baseRevision);
    need(base.revision.bundleHash===baseHash,'RETURN_BASE_PIN_CHANGED');
    const incoming=await hub.downloadRevision(lease.projectId,lease.revision);
    const nextHash=incoming.revision.bundleHash;
    const want={localProjectId:projectId,hubId:hub.hubId,globalProjectId:lease.projectId,mappingId,root,
        baseRevision,baseHash,revision:lease.revision,nextHash,requestId};
    const data=C.decode(incoming.bytes,nextHash);
    const blobs=new Map(data.blobs.map(b=>[b.hash,Buffer.from(b.base64,'base64')]));
    let j,stamp,rootId,ops,localBase;const spools=[];
    const writeSpool=bytes=>{
        const nonce=crypto.randomBytes(16).toString('hex'),file=path.join(path.dirname(db),'.pf-first-'+nonce+'.bundle');
        const fd=fs.openSync(file,'wx',0o600);spools.push(file);
        try{fs.writeFileSync(fd,bytes)}finally{fs.closeSync(fd)}
        return nonce;
    };
    const atRoot=()=>{
        authorize();const actual=identity(root);
        need(actual.dev===rootId.dev&&actual.ino===rootId.ino&&key(rootId.root)===key(root),'RETURN_ROOT_CHANGED');
    };
    const adapter={
        prepare(pending,guard) {
            guard();authorize();
            // The Rust process already holds the ownership lock. Only it can alter business rows.
            const ro=new Database(db,{readonly:true,fileMustExist:true});
            let gate,completed;
            try{
                gate=ro.prepare("SELECT value FROM meta WHERE key='native_return_in_progress:v1'").pluck().get();
                if(ro.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_advance_receipts'").get())
                    completed=ro.prepare('SELECT stamp FROM native_advance_receipts WHERE request=?').pluck().get(requestId);
            }finally{ro.close()}
            need(pending===!!gate,'RETURN_GATE_CHANGED');
            j=openJournal(journal,pending||!!completed);
            const prior=j.prepare('SELECT * FROM returns_v1 WHERE request=?').get(requestId);
            if(prior) {
                stamp=JSON.parse(prior.stamp);localBase=prior.local_base;rootId=JSON.parse(prior.root_id);ops=JSON.parse(prior.plan);
                need(Object.entries(want).every(([k,v])=>stamp[k]===v)&&sha(localBase)===stamp.localHash&&
                    planHash(rootId,ops)===stamp.planHash,'RETURN_JOB_CHANGED');
                // SQLite's Rust JSON serialization sorts keys; compare values rather than serialized object order.
                for(const raw of [gate,completed].filter(Boolean)){
                    const saved=JSON.parse(raw);
                    need(Object.keys(saved).length===Object.keys(stamp).length&&Object.entries(stamp).every(([k,v])=>saved[k]===v),'RETURN_JOB_CHANGED');
                }
                for(const op of ops)if(op.stage){
                    const stage=op.stage.path,dir=path.dirname(path.join(root,...op.path.split('/')));
                    need(path.isAbsolute(stage)&&key(path.dirname(stage))===key(dir)&&
                        /^\.pf-update-[0-9a-f-]{36}$/.test(path.basename(stage)),'RETURN_STAGE_CHANGED');
                }
            }else need(!pending&&!completed,'RETURN_JOURNAL_MISSING');
            if(!pending&&!completed){
                const plan=inspectNativeAdvance({dbPath:db,projectId,hubId:hub.hubId,globalProjectId:lease.projectId,
                    mappingId,root,baseRevision,baseHash,nextRevision:lease.revision,nextHash,
                    baseBytes:base.bytes,nextBytes:incoming.bytes,authorize});
                const freshHash=planHash(plan.root,plan.files),localHash=sha(plan.localBase);
                if(prior)need(stamp.localHash===localHash&&stamp.planHash===freshHash,'RETURN_BASE_CHANGED');
                else {
                    rootId=plan.root;ops=plan.files;localBase=plan.localBase;
                    stamp={...want,localHash,planHash:freshHash,journalId:crypto.randomUUID()};
                    j.prepare('INSERT INTO returns_v1 VALUES(?,?,?,?,?)').run(requestId,JSON.stringify(stamp),localBase,JSON.stringify(rootId),JSON.stringify(ops));
                }
            }
            atRoot();guard();
            return {stamp,baseNonce:writeSpool(localBase),nextNonce:writeSpool(incoming.bytes)};
        },
        install(leaseGuard) {
            const guard=()=>{atRoot();leaseGuard()};
            const save=j.prepare('UPDATE returns_v1 SET plan=? WHERE request=? AND stamp=?');
            const serial=JSON.stringify(stamp);
            installPlannedFiles(root,ops,blobs,{guard,persist:plan=>need(save.run(JSON.stringify(plan),requestId,serial).changes===1,'RETURN_JOURNAL_CHANGED'),
                staged:()=>{},installed:file=>_afterInstalled?.(file)});
        },
        verify(guard) { atRoot();guard();verifyFiles(root,ops);guard(); }
    };
    const writer=new NativeLeaseWriter({hub,lease,localProjectId:projectId,ttlMs,dbPath:db,configPath,binaryPath,returnUpdate:adapter});
    try {
        try {await writer.start();}
        finally { try{j?.close()}finally{for(const f of spools)fs.unlinkSync(f)} }
        return writer;
    } catch(e){await writer.close();throw e;}
}
module.exports={advanceNative};
