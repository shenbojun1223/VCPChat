'use strict';
// Host-only preview. A plan is neither a write grant nor durable evidence of installed files.
const path = require('node:path');
const Database = require('better-sqlite3');
const { exportNativeCheckpoint } = require('./projectBundle');
const C = require('./projectCheckpoint');
const { planWorktree, identity } = require('./projectUpdate');
const key = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
function check(ok, code) { if (!ok) throw Object.assign(Error(code),{code}); }

function inspectNativeAdvance({dbPath, projectId, hubId, globalProjectId, mappingId, root,
    baseRevision, baseHash, nextRevision, nextHash, baseBytes, nextBytes, authorize}) {
    check(typeof authorize === 'function' && path.isAbsolute(dbPath) && path.isAbsolute(root), 'ADVANCE_SCOPE_REQUIRED');
    check([projectId,hubId,globalProjectId,mappingId].every(x=>typeof x==='string' && x.length>0),'ADVANCE_SCOPE_REQUIRED');
    check(Number.isSafeInteger(baseRevision) && baseRevision>=1 &&
        Number.isSafeInteger(nextRevision) && nextRevision>baseRevision,'LOCAL_REVISION_CONFLICT');
    check([baseHash,nextHash].every(x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x)),'CHECKPOINT_PIN_REQUIRED');
    check(authorize() === true,'ADVANCE_UNAUTHORIZED');
    const read=new Database(dbPath,{readonly:true,fileMustExist:true});
    try {
        const row=read.prepare('SELECT p.root,m.value FROM projects p JOIN meta m ON m.key=? WHERE p.id=? AND p.deleted_at IS NULL')
            .get('project_writer:'+projectId,projectId);
        check(row && key(row.root)===key(root),'MAPPING_DRIFT');
        const b=JSON.parse(row.value);
        check(b.localProjectId===projectId && b.hubId===hubId && b.globalProjectId===globalProjectId &&
            b.mappingId===mappingId && typeof b.root==='string' && key(b.root)===key(root),'MAPPING_DRIFT');
    } finally { read.close(); }
    // The domain hashes are authoritative even when local numeric IDs differ across machines.
    const old=C.decode(baseBytes,baseHash), incoming=C.decode(nextBytes,nextHash);
    const local=exportNativeCheckpoint(dbPath,projectId);
    const original=JSON.parse(local.bytes.toString('utf8'));
    check(JSON.stringify(C.normalize(original))===JSON.stringify(C.normalize(old)),'LOCAL_CHANGES');
    C.assertForward(baseBytes,nextBytes);
    const pinnedRoot=identity(root);
    const files=planWorktree(pinnedRoot,original,incoming);
    check(authorize() === true,'ADVANCE_UNAUTHORIZED');
    return {projectId,root:pinnedRoot,baseRevision,baseHash,nextRevision,nextHash,localBase:local.bytes,files};
}
module.exports={inspectNativeAdvance};
