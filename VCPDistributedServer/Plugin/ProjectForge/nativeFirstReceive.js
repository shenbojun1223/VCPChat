'use strict';
// Host-only; no tool/GUI dispatch. All filesystem targets come from local workspace policy.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { WorktreeMaterializer } = require('./worktreeMaterializer');
const { NativeLeaseWriter } = require('./nativeLeaseWriter');
const { validateProjectBundle } = require('./projectBundle');
const key = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const overlap = (a,b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
const check = (ok, message) => { if (!ok) throw Error(message); };

async function receiveFirst({hub, lease, localProjectId, mappingId, requestId, ttlMs,
    dbPath, journalPath, configPath, binaryPath, resolver, target}) {
    check(path.isAbsolute(dbPath) && path.isAbsolute(journalPath) && path.isAbsolute(configPath) &&
        path.isAbsolute(target.root) && typeof target.workspaceAlias === 'string', 'RECEIVE_PATH_REQUIRED');
    check(typeof requestId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId) &&
        typeof localProjectId === 'string' && /^p[A-Za-z0-9_-]{1,63}$/.test(localProjectId) &&
        typeof mappingId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(mappingId), 'RECEIVE_ID_REQUIRED');
    check(lease.holder === hub.deviceId && Number.isSafeInteger(lease.revision) && lease.revision >= 1, 'RECEIVE_LEASE_REQUIRED');
    const db = fs.realpathSync(dbPath);
    const journal = path.join(fs.realpathSync(path.dirname(journalPath)),path.basename(journalPath));
    const stem = path.join(path.dirname(db),path.parse(db).name);
    check(![db,db+'-wal',db+'-shm',db+'-journal',stem+'.service.lock',fs.realpathSync(configPath)]
        .some(f=>key(f)===key(journal)), 'RECEIVE_JOURNAL_CONFLICT');
    const authorize = () => {
        const loc=resolver.resolveNewProjectRoot(target.workspaceAlias,target.root);
        check(loc.workspace?.enabled && loc.workspace.alias===target.workspaceAlias && loc.subpath &&
            key(loc.root)===key(target.root) && ![db,journal,configPath].some(f=>overlap(key(loc.root),key(f))),
            'RECEIVE_TARGET_UNAUTHORIZED');
        return {root:path.resolve(loc.root),workspaceId:loc.workspace.id,workspaceAlias:loc.workspace.alias,subpath:loc.subpath};
    };
    const local = authorize();
    const dl = await hub.downloadRevision(lease.projectId,lease.revision);
    const digest=dl.revision.bundleHash;
    validateProjectBundle(dl.bytes,{expectedHash:digest});
    const nonce=crypto.randomBytes(16).toString('hex');
    const spool=path.join(path.dirname(db),'.pf-first-'+nonce+'.bundle');
    let mat,job,spooled=false,replay=false;
    const scope=()=>{check(JSON.stringify(authorize())===JSON.stringify(local),'RECEIVE_TARGET_CHANGED');};
    const firstReceive={
        prepare(confirmed,guard) {
            guard();scope();
            const reader=new Database(db,{readonly:true,fileMustExist:true});
            try {
                const has=reader.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='native_first_receipts'").get();
                const prior=has && reader.prepare('SELECT * FROM native_first_receipts WHERE request_id=?').get(requestId);
                if(prior) {
                    check(prior.live_id===localProjectId && prior.digest===digest, 'RECEIVE_REQUEST_CONFLICT');
                    replay=true;
                }
                for(const proj of reader.prepare('SELECT id,root FROM projects').all()) {
                    if(replay && proj.id===localProjectId) {check(key(proj.root)===key(local.root),'RECEIVE_REQUEST_CONFLICT');continue;}
                    check(proj.id!==localProjectId && !overlap(key(proj.root),key(local.root)), 'RECEIVE_DESTINATION_CONFLICT');
                }
                if(!replay) {
                    check(!reader.prepare("SELECT 1 FROM meta WHERE key GLOB 'project_writer:*' AND json_extract(value,'$.hubId')=? AND json_extract(value,'$.globalProjectId')=?").get(hub.hubId,lease.projectId),'FIRST_RECEIVE_CONFLICT');
                    check(!has || !reader.prepare('SELECT 1 FROM native_first_receipts WHERE (hub_id=? AND global_id=?) OR original_id=?').get(hub.hubId,lease.projectId,localProjectId), 'FIRST_RECEIVE_CONFLICT');
                }
                mat=new WorktreeMaterializer(journal,{beforePublish:()=>{scope();guard();}});
                const jobRequest='native-'+crypto.createHash('sha256').update(JSON.stringify([key(db),requestId,hub.hubId,lease.projectId,localProjectId])).digest('hex');
                job=mat.createJob({requestId:jobRequest,destination:local.root,bundle:dl.bytes,expectedHash:digest});
                const binding={localProjectId,hubId:hub.hubId,globalProjectId:lease.projectId,mappingId,
                    ...local,revision:confirmed.revision,publicationJob:mat.getJournalId()+':'+job.id};
                if(replay) {
                    const stored=JSON.parse(prior.binding);
                    check(Object.keys(stored).length===Object.keys(binding).length &&
                        Object.entries(binding).every(([k,v])=>stored[k]===v) && job.state==='published','RECEIVE_REQUEST_CONFLICT');
                } else {
                    guard();check(mat.resume(job.id,dl.bytes,{expectedHash:digest}).state==='published','RECEIVE_NOT_PUBLISHED');
                }
                guard();
                fs.writeFileSync(spool,dl.bytes,{flag:'wx',mode:0o600});spooled=true;
                return {requestId,nonce,binding,digest};
            } finally {reader.close();}
        },
        verify(guard) {
            scope();guard();
            // A completed receiver may have legitimate newer edits. Never rematerialize a replay.
            if(!replay) check(mat.resume(job.id,dl.bytes,{expectedHash:digest}).state==='published','RECEIVE_NOT_VERIFIED');
            guard();
        },
    };
    const writer=new NativeLeaseWriter({hub,lease,localProjectId,ttlMs,dbPath:db,configPath,binaryPath,firstReceive});
    try {
        // Cleanup is part of startup: if closing the journal or removing the private
        // spool fails after success, do not leave a live writer the caller cannot reach.
        try { await writer.start(); }
        finally { try { mat?.close(); } finally { if(spooled) fs.unlinkSync(spool); } }
        return writer;
    } catch(e) { await writer.close(); throw e; }
}
module.exports={receiveFirst};
