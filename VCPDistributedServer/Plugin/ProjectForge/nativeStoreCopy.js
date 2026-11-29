'use strict';
// One-way copy into a NEW directory only. This is not an in-place upgrade or a switch.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process'),assert=require('node:assert/strict');
const Database=require('better-sqlite3');
const {RECEIPT_SCHEMA,migrateExistingReceipts}=require('./projectAvailability');
const {UPDATE_SCHEMA}=require('./projectUpdate');
const CORE=['projects','blobs','todos','batches','nodes','file_state','captures','capture_files'];
const EXTRA={project_import_receipts:RECEIPT_SCHEMA,project_update_jobs:UPDATE_SCHEMA};
const quoted=s=>'"'+s.replaceAll('"','""')+'"';
async function copyToNative({source,newDirectory,binaryPath=path.join(__dirname,'bin',process.platform+'-'+process.arch,process.platform==='win32'?'projectforge-storage.exe':'projectforge-storage')}) {
    if(!path.isAbsolute(source)||!path.isAbsolute(newDirectory))throw Error('Absolute paths required');
    fs.mkdirSync(newDirectory); // Never open, overwrite, clean or remove an existing destination.
    const out=path.join(newDirectory,'projectforge.db'),temp=fs.mkdtempSync(path.join(os.tmpdir(),'pf-native-copy-'));
    let dst;try {
        const snap=path.join(temp,'source.db'),src=new Database(source,{readonly:true,fileMustExist:true});
        try{await src.backup(snap)}finally{src.close()}
        const q=cp.spawnSync(binaryPath,['--storage-service','--db',out],{input:'{"id":1,"method":"shutdown"}\n',encoding:'utf8',timeout:12000,maxBuffer:1024*1024,windowsHide:true,env:Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('PF_')))});
        if(q.status!==0 || !q.stdout.trim().split(/\r?\n/).map(JSON.parse).some(v=>v.ok&&v.result?.bye))throw Error('Native schema initialization failed');
        dst=new Database(out,{fileMustExist:true});dst.pragma('foreign_keys=ON');dst.pragma('trusted_schema=OFF');dst.prepare('ATTACH DATABASE ? AS src').run(snap);
        const one=q=>dst.prepare(q).pluck().get(),names=q=>dst.prepare(q).pluck().all();
        const tables=names("SELECT name FROM src.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'");
        const meta="key NOT IN ('schema_version','service_schema_version')";
        assert.ok(['4','5','6'].includes(one("SELECT value FROM src.meta WHERE key='schema_version'")),'unsupported source format');
        assert.equal(one("SELECT count(*) FROM src.projects WHERE availability!='ready'"),0,'pending imports');
        assert.equal(one("SELECT count(*) FROM src.captures WHERE status!='finished'"),0,'open captures');
        if(tables.includes('project_update_jobs'))assert.equal(one("SELECT count(*) FROM src.project_update_jobs WHERE state!='complete'"),0,'pending updates');
        assert.ok(tables.every(t=>CORE.includes(t)||Object.hasOwn(EXTRA,t)||t==='meta'),'unknown source table');
        const rows={};dst.transaction(()=>{
            dst.exec("ALTER TABLE projects ADD COLUMN availability TEXT NOT NULL DEFAULT 'ready' CHECK(availability IN ('ready','pending'))");
            for(const [t,sql] of Object.entries(EXTRA))if(tables.includes(t))dst.exec(sql);
            for(const t of [...CORE,...Object.keys(EXTRA).filter(t=>tables.includes(t)),'meta']){
                const cols=names('SELECT name FROM pragma_table_info('+JSON.stringify(t).replaceAll('"',"'")+",'src')").map(quoted).join(',');
                const T=quoted(t),where=t==='meta'?' WHERE '+meta:'',select=ns=>'SELECT '+cols+' FROM '+ns+'.'+T+where;
                dst.exec('INSERT INTO main.'+T+'('+cols+') '+select('src'));
                rows[t]=one('SELECT COUNT(*) FROM src.'+T+where);
                for(const [a,b] of [['src','main'],['main','src']])assert.equal(one('SELECT COUNT(*) FROM ('+select(a)+' EXCEPT '+select(b)+')'),0,t);
            }
            for(const {name,seq} of dst.prepare('SELECT name,seq FROM src.sqlite_sequence').all()){
                dst.prepare('DELETE FROM main.sqlite_sequence WHERE name=?').run(name);
                dst.prepare('INSERT INTO main.sqlite_sequence(name,seq) VALUES(?,?)').run(name,seq);
            }
            migrateExistingReceipts(dst);
            for(const {type,name} of dst.prepare("SELECT type,name FROM src.sqlite_schema WHERE type IN ('trigger','view','index') AND name NOT LIKE 'sqlite_%'").all()){
                assert.ok(dst.prepare('SELECT 1 FROM main.sqlite_schema WHERE type=? AND name=?').get(type,name),'unmapped schema object: '+name);
            }
            assert.equal(dst.prepare('PRAGMA main.foreign_key_check').all().length,0);assert.equal(one('PRAGMA main.integrity_check'),'ok');
        }).immediate();
        dst.exec('DETACH DATABASE src');dst.close();dst=null;
        return {dbPath:out,rows};
    }finally{if(dst)dst.close();fs.rmSync(temp,{recursive:true,force:true})}
}
module.exports={copyToNative};
if(require.main===module){const [source,newDirectory]=process.argv.slice(2);copyToNative({source,newDirectory}).then(v=>console.log(JSON.stringify(v))).catch(e=>{console.error(e.message);process.exitCode=1})}
