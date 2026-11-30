//! First receipt of an already authenticated, bundle-validated and materialized checkpoint.
//! Internal writer primitive; intentionally NOT a public RPC. The caller must authorize the
//! lease, workspace/root and publication job before entry, including on replay.
use std::{collections::HashMap, io::{Read, Write}};
use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::storage::Result;

fn text<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str().filter(|x| !x.is_empty()).ok_or_else(|| format!("missing {k}").into())
}
fn list<'a>(v: &'a Value, k: &str) -> Result<&'a Vec<Value>> {
    v[k].as_array().ok_or_else(|| format!("missing array {k}").into())
}
fn mapped(map: &HashMap<i64, i64>, source: &Value) -> Result<Option<i64>> {
    if source.is_null() { return Ok(None); }
    Ok(Some(*map.get(&source.as_i64().ok_or("invalid reference")?).ok_or("unmapped reference")?))
}
fn remember(map: &mut HashMap<i64, i64>, row: &Value, dest: i64) -> Result<()> {
    let id = row["id"].as_i64().filter(|n| *n > 0).ok_or("invalid source id")?;
    if map.insert(id, dest).is_some() {return Err("duplicate source id".into())} Ok(())
}
fn digest(v: &[u8]) -> String {format!("{:x}", Sha256::digest(v))}

#[path = "checkpoint_advance.rs"]
pub(crate) mod advance;

fn retain_blobs(tx: &Connection, data: &Value) -> Result<()> {
    let mut total=0usize;
    for b in list(data,"blobs")?{
        let h=text(b,"hash")?;let n=b["size"].as_u64().filter(|n|*n<=8*1024*1024).ok_or("blob limit")? as usize;
        total+=n;if total>64*1024*1024{return Err("blob total".into())}
        let enc=b["base64"].as_str().ok_or("blob bytes")?;
        if enc.len()!=4*n.div_ceil(3){return Err("blob length".into())}
        let raw=STANDARD.decode(enc)?;if raw.len()!=n||digest(&raw)!=h{return Err("blob digest".into())}
        let existing:Option<(i64,usize)>=tx.query_row("SELECT size,length(data) FROM blobs WHERE hash=?",[h],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((size,compressed))=existing{
            if size!=n as i64||compressed>9*1024*1024{return Err("destination blob mismatch".into())}
            let packed:Vec<u8>=tx.query_row("SELECT data FROM blobs WHERE hash=?",[h],|r|r.get(0))?;
            let mut out=Vec::new();GzDecoder::new(packed.as_slice()).take(n as u64+1).read_to_end(&mut out)?;
            if out!=raw{return Err("destination blob mismatch".into())}
        }else{
            let mut z=GzEncoder::new(Vec::new(),Compression::default());z.write_all(&raw)?;
            tx.execute("INSERT INTO blobs(hash,size,data) VALUES(?,?,?)",params![h,n as i64,z.finish()?])?;
        }
    }
    Ok(())
}

// binding is a trusted host record (NOT bundle input). Receipt identity is independent of
// current mutable history: a replay never rolls back legitimate later work on the receiver.
pub(crate) fn commit_first_receive(db: &mut Connection, request: &str, binding: &Value,
    expected_hash: &str, bytes: &[u8], authorize_commit: impl FnOnce(&Connection) -> Result<()>) -> Result<Value> {
    if bytes.len() > 96*1024*1024 || digest(bytes) != expected_hash {return Err("invalid bundle digest or size".into())}
    let id = text(binding,"localProjectId")?;
    let root = text(binding,"root")?;
    if request.is_empty() || request.len()>128 || !std::path::Path::new(root).is_absolute() ||
       !id.starts_with('p') || id.len()>64 || !id.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-') {
        return Err("invalid receive identity".into());
    }
    let hub=text(binding,"hubId")?; let global=text(binding,"globalProjectId")?;
    let mapping=text(binding,"mappingId")?; let workspace=text(binding,"workspaceAlias")?;
    if binding["revision"].as_u64().filter(|n| *n>0).is_none() {return Err("missing published revision".into())}
    text(binding,"publicationJob")?;
    let stamp=serde_json::to_string(binding)?;
    let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS native_first_receipts(
        request_id TEXT PRIMARY KEY, binding TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL,
        original_id TEXT NOT NULL UNIQUE, live_id TEXT UNIQUE REFERENCES projects(id) ON DELETE SET NULL,
        hub_id TEXT NOT NULL, global_id TEXT NOT NULL, UNIQUE(hub_id,global_id))")?;
    let old:Option<(String,String,String,Option<String>)>=tx.query_row(
        "SELECT binding,digest,result,live_id FROM native_first_receipts WHERE request_id=?",[request],
        |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
    if let Some((old_stamp,old_hash,result,live))=old{
        if old_stamp!=stamp || old_hash!=expected_hash {return Err("REQUEST_CONFLICT".into())}
        if live.as_deref()!=Some(id) {return Err("IMPORT_PURGED".into())}
        let saved:Value=serde_json::from_str(&result)?;
        authorize_commit(&tx)?;
        tx.commit()?;
        return Ok(saved)
    }
    // No upsert: this path never replaces or updates an existing local project.
    let data:Value=serde_json::from_slice(bytes)?;
    if data["format"]!="projectforge-records" || data["version"]!=1 || data["schema"]!=3 {return Err("bundle format".into())}
    let mut row_count=0usize;
    for k in ["todos","batches","nodes","captures","capture_files","files","blobs"] {
        row_count+=list(&data,k)?.len(); if row_count>50000{return Err("row budget".into())}
    }
    let pr=&data["project"]; let source=text(pr,"id")?;
    let conflict:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE id=? OR root=? COLLATE NOCASE)
        OR EXISTS(SELECT 1 FROM meta WHERE key=?3)
        OR EXISTS(SELECT 1 FROM native_first_receipts WHERE hub_id=?4 AND global_id=?5)
        OR EXISTS(SELECT 1 FROM meta WHERE key GLOB 'project_writer:*'
          AND json_extract(value,'$.hubId')=?4 AND json_extract(value,'$.globalProjectId')=?5)",
        params![id,root,format!("project_writer:{id}"),hub,global],|r|r.get(0))?;
    if conflict{return Err("FIRST_RECEIVE_CONFLICT".into())}
    let project=pr.to_string();
    tx.execute("INSERT INTO projects(id,root,workspace_alias,workspace_id,subpath,name,status,report,created_by,
        deleted_by,report_by,created_at,updated_at) SELECT ?1,?2,?3,?4,?5,
        json_extract(?6,'$.name'),json_extract(?6,'$.status'),json_extract(?6,'$.report'),json_extract(?6,'$.created_by'),
        json_extract(?6,'$.deleted_by'),json_extract(?6,'$.report_by'),json_extract(?6,'$.created_at'),json_extract(?6,'$.updated_at')",
        params![id,root,workspace,binding["workspaceId"].as_str(),binding["subpath"].as_str().unwrap_or(""),project])?;
    retain_blobs(&tx,&data)?;
    let(mut todos,mut batches,mut nodes)=(HashMap::new(),HashMap::new(),HashMap::new());
    for row in list(&data,"todos")?{
        tx.execute("INSERT INTO todos(project_id,seq,title,status,note,updated_by,updated_at)
            SELECT ?1,json_extract(?2,'$.seq'),json_extract(?2,'$.title'),json_extract(?2,'$.status'),
            json_extract(?2,'$.note'),json_extract(?2,'$.updated_by'),json_extract(?2,'$.updated_at')",params![id,row.to_string()])?;
        remember(&mut todos,row,tx.last_insert_rowid())?;
    }
    let mut ordered=list(&data,"batches")?.iter().collect::<Vec<_>>();
    ordered.sort_by_key(|row|row["id"].as_i64());
    for row in ordered{
        tx.execute("INSERT INTO batches(project_id,kind,reason,maid,summary,created_at)
            SELECT ?1,json_extract(?2,'$.kind'),json_extract(?2,'$.reason'),json_extract(?2,'$.maid'),
            json_extract(?2,'$.summary'),json_extract(?2,'$.created_at')",params![id,row.to_string()])?;
        remember(&mut batches,row,tx.last_insert_rowid())?;
    }
    for row in list(&data,"nodes")?{
        tx.execute("INSERT INTO nodes(project_id,batch_id,todo_id,file_path,op,before_hash,after_hash,reason,
            summary,added,removed,created_at) SELECT ?1,?2,?3,json_extract(?4,'$.file_path'),json_extract(?4,'$.op'),
            json_extract(?4,'$.before_hash'),json_extract(?4,'$.after_hash'),json_extract(?4,'$.reason'),
            json_extract(?4,'$.summary'),json_extract(?4,'$.added'),json_extract(?4,'$.removed'),json_extract(?4,'$.created_at')",
            params![id,mapped(&batches,&row["batch_id"])?,mapped(&todos,&row["todo_id"])?,row.to_string()])?;
        remember(&mut nodes,row,tx.last_insert_rowid())?;
    }
    let mut caps=HashMap::new();
    for row in list(&data,"captures")?{
        if row["status"]!="finished"{return Err("OPEN_CAPTURE".into())}
        let src=text(row,"id")?;
        let cap:String=tx.query_row("SELECT 'c'||lower(hex(randomblob(12)))",[],|r|r.get(0))?;
        let baseline=if row["baseline_node"]==0{0}else{mapped(&nodes,&row["baseline_node"])?.ok_or("capture baseline")?};
        tx.execute("INSERT INTO captures(id,project_id,root,todo_id,batch_id,baseline_node,status,request_id,reason,maid,created_at,finished_at)
            SELECT ?1,?2,?3,?4,?5,?6,'finished',json_extract(?7,'$.request_id'),json_extract(?7,'$.reason'),
            json_extract(?7,'$.maid'),json_extract(?7,'$.created_at'),json_extract(?7,'$.finished_at')",
            params![cap,id,root,mapped(&todos,&row["todo_id"])?,mapped(&batches,&row["batch_id"])?,baseline,row.to_string()])?;
        if caps.insert(src,cap).is_some(){return Err("duplicate capture".into())}
    }
    for row in list(&data,"capture_files")?{
        tx.execute("INSERT INTO capture_files(capture_id,file_path,before_hash) VALUES(?,?,?)",
            params![caps.get(text(row,"capture_id")?).ok_or("capture reference")?,text(row,"file_path")?,row["before_hash"].as_str()])?;
    }
    for row in list(&data,"files")?{
        tx.execute("INSERT INTO file_state(project_id,file_path,hash) VALUES(?,?,?)",
            params![id,text(row,"file_path")?,row["hash"].as_str()])?;
    }
    let owner=json!({"localProjectId":id,"hubId":hub,"globalProjectId":global,"mappingId":mapping,"root":root});
    tx.execute("INSERT INTO meta(key,value) VALUES(?,?)",params![format!("project_writer:{id}"),owner.to_string()])?;
    let result=json!({"projectId":id,"sourceProjectId":source,"sha256":expected_hash,"revision":binding["revision"],
        "idMap":{"todos":todos,"batches":batches,"nodes":nodes,"captures":caps}});
    tx.execute("INSERT INTO native_first_receipts(request_id,binding,digest,result,original_id,live_id,hub_id,global_id)
        VALUES(?1,?2,?3,?4,?5,?5,?6,?7)",params![request,stamp,expected_hash,result.to_string(),id,hub,global])?;
    authorize_commit(&tx)?;
    tx.commit()?;Ok(result)
}


/// Read only a host-created, bounded side file in the selected database directory.
pub(crate) fn private_bundle(db: &std::path::Path, nonce: &str) -> Result<Vec<u8>> {
    if nonce.len()!=32 || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {return Err("invalid receive nonce".into())}
    let file=db.parent().ok_or("missing database parent")?.join(format!(".pf-first-{nonce}.bundle"));
    let meta=std::fs::symlink_metadata(&file)?;
    if !meta.is_file() || meta.len()>96*1024*1024 {return Err("invalid receive side file".into())}
    let mut out=Vec::new();
    std::fs::File::open(file)?.take(96*1024*1024+1).read_to_end(&mut out)?;
    if out.len()>96*1024*1024 {return Err("receive size limit".into())}
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Store;

    fn sample() -> Value {
        let h=digest(b"hi");
        json!({"format":"projectforge-records","version":1,"schema":3,
            "project":{"id":"pA","name":"incoming","status":"review","created_by":"A","created_at":"t1","updated_at":"t2"},
            "todos":[{"id":1,"seq":1,"title":"from A","status":"done","updated_at":"t2"}],
            "batches":[{"id":1,"kind":"create","created_at":"t2"}],
            "nodes":[{"id":1,"batch_id":1,"todo_id":1,"file_path":"a","op":"create","before_hash":null,
                "after_hash":h,"added":1,"removed":0,"created_at":"t2"}],
            "captures":[{"id":"cA","request_id":"snapshot","reason":"test","todo_id":1,"baseline_node":1,
                "status":"finished","batch_id":1,"created_at":"t1","finished_at":"t2"}],
            "capture_files":[{"capture_id":"cA","file_path":"a","before_hash":null}],
            "files":[{"file_path":"a","hash":h}],"blobs":[{"hash":h,"size":2,"base64":"aGk="}]})
    }
    fn setup()->(tempfile::TempDir,Store,Value){
        let d=tempfile::tempdir().unwrap();
        let store=Store::open(&d.path().join("receiver.db")).unwrap();
        let local=d.path().join("original");let receive=d.path().join("receive");
        store.db.execute("INSERT INTO projects(id,name,root,created_at,updated_at) VALUES('pLocal','untouched',?,'t','t')",
            [local.to_str().unwrap()]).unwrap();
        store.db.execute_batch("INSERT INTO todos(project_id,seq,title,updated_at) VALUES('pLocal',1,'local todo','t');
            INSERT INTO batches(project_id,kind,created_at) VALUES('pLocal','create','t');
            INSERT INTO nodes(project_id,batch_id,todo_id,file_path,op,created_at) VALUES('pLocal',1,1,'local','create','t');").unwrap();
        let bind=json!({"hubId":"hub-test","globalProjectId":"global-A","revision":2,"publicationJob":"job-A",
            "mappingId":"B","localProjectId":"pB","workspaceAlias":"scratch","root":receive});
        (d,store,bind)
    }
    fn apply(store:&mut Store,bind:&Value,data:&Value)->Result<Value>{
        let bytes=serde_json::to_vec(data)?; commit_first_receive(&mut store.db,"receive-1",bind,&digest(&bytes),&bytes, |_| Ok(()))
    }
    fn n(store:&Store,sql:&str)->i64{store.db.query_row(sql,[],|r|r.get(0)).unwrap()}

    #[test]
    fn preserves_local_history_remaps_refs_and_replays_after_restart(){
        let(d,mut store,bind)=setup();let data=sample();let got=apply(&mut store,&bind,&data).unwrap();
        for table in ["todos","batches","nodes"]{assert_eq!(got["idMap"][table]["1"],2);}
        assert_eq!(n(&store,"SELECT count(*) FROM nodes WHERE id=2 AND todo_id=2 AND batch_id=2 AND project_id='pB'"),1);
        assert_eq!(n(&store,"SELECT count(*) FROM capture_files f JOIN captures c ON c.id=f.capture_id
            WHERE c.project_id='pB' AND c.baseline_node=2 AND c.todo_id=2 AND c.batch_id=2"),1);
        assert_eq!(n(&store,"SELECT count(*) FROM nodes WHERE id=1 AND project_id='pLocal' AND todo_id=1 AND batch_id=1"),1);
        assert_eq!(n(&store,"SELECT count(*) FROM todos WHERE project_id='pLocal' AND title='local todo'"),1);
        assert_eq!(n(&store,"SELECT count(*) FROM meta WHERE key='project_writer:pB' AND json_extract(value,'$.globalProjectId')='global-A'"),1);
        assert!(store.mutate("store.addTodos",&json!({"projectId":"pB","operationId":"no-lease","titles":["no"]})).unwrap_err().to_string().contains("WRITE_LEASE_REQUIRED"));
        drop(store);let mut store=Store::open(&d.path().join("receiver.db")).unwrap();
        assert_eq!(apply(&mut store,&bind,&data).unwrap(),got);
        assert_eq!(n(&store,"SELECT count(*) FROM native_first_receipts"),1);
        assert_eq!(n(&store,"SELECT count(*) FROM nodes"),2);
        let mut other=bind.clone();other["revision"]=json!(3);
        assert_eq!(apply(&mut store,&other,&data).unwrap_err().to_string(),"REQUEST_CONFLICT");
    }

    #[test]
    fn late_failure_leaves_no_partial_project_binding_receipt_or_blobs(){
        let(_d,mut store,bind)=setup();let mut bad=sample();
        bad["capture_files"][0]["capture_id"]=json!("missing");
        assert!(apply(&mut store,&bind,&bad).is_err());
        assert_eq!(n(&store,"SELECT count(*) FROM projects"),1);
        assert_eq!(n(&store,"SELECT count(*) FROM nodes"),1);
        assert_eq!(n(&store,"SELECT count(*) FROM blobs"),0);
        assert_eq!(n(&store,"SELECT count(*) FROM meta WHERE key='project_writer:pB'"),0);
        assert!(apply(&mut store,&bind,&sample()).is_ok());
        assert_eq!(n(&store,"SELECT count(*) FROM native_first_receipts"),1);
    }

    #[test]
    fn revoked_at_final_commit_rolls_back_all_imported_state(){
        let(_d,mut store,bind)=setup();
        let bytes=serde_json::to_vec(&sample()).unwrap();
        let denied=commit_first_receive(&mut store.db,"receive-1",&bind,&digest(&bytes),&bytes,|db|{
            assert_eq!(db.query_row("SELECT COUNT(*) FROM projects WHERE id='pB'",[],|r|r.get::<_,i64>(0))?,1);
            Err("test: lease expired".into())
        });
        assert_eq!(denied.unwrap_err().to_string(),"test: lease expired");
        assert_eq!(n(&store,"SELECT count(*) FROM projects"),1);
        assert_eq!(n(&store,"SELECT count(*) FROM meta WHERE key='project_writer:pB'"),0);
        assert_eq!(n(&store,"SELECT count(*) FROM nodes"),1);
        assert_eq!(n(&store,"SELECT count(*) FROM blobs"),0);
        assert!(apply(&mut store,&bind,&sample()).is_ok());
    }

    #[test]
    fn older_hub_binding_blocks_second_import_without_native_receipt(){
        let(_d,mut store,bind)=setup();
        store.db.execute("INSERT INTO meta VALUES('project_writer:pLocal',?)",
            [json!({"hubId":"hub-test","globalProjectId":"global-A"}).to_string()]).unwrap();
        assert_eq!(apply(&mut store,&bind,&sample()).unwrap_err().to_string(),"FIRST_RECEIVE_CONFLICT");
        assert_eq!(n(&store,"SELECT count(*) FROM projects"),1);
    }
}
