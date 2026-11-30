//! Metadata phase only. The coordinating host must pin accepted base/next bytes,
//! authorize the workspace and hold a durable file update gate. No public RPC.
use super::{digest, list, retain_blobs, text};
use crate::storage::Result;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const PROJECT: &str = "id name status report created_by deleted_by report_by created_at updated_at";
const TODO: &str = "id seq title status note updated_by updated_at";
const BATCH: &str = "id kind reason maid summary created_at";
const NODE: &str = "id batch_id file_path op before_hash after_hash todo_id reason summary added removed created_at";
const CAP: &str = "id request_id reason maid todo_id baseline_node status batch_id created_at finished_at";

fn check(ok: bool, why: &'static str) -> Result<()> {
    if ok { Ok(()) } else { Err(why.into()) }
}
fn positive(v: &Value) -> Result<i64> { v.as_i64().filter(|x| *x>0).ok_or_else(|| "expected positive id".into()) }
fn ref_id(map: &HashMap<i64,i64>, v: &Value) -> Result<Value> {
    if v.is_null() {return Ok(Value::Null)}
    Ok(json!(map.get(&positive(v)?).ok_or("unmapped history reference")?))
}
// All SQL identifiers below are private constant call-site strings, never payload keys.
fn records(db: &Connection, columns: &str, source: &str, id: &str) -> Result<Vec<Value>> {
    let pairs=columns.split_whitespace().map(|c|format!("'{c}',r.{c}")).collect::<Vec<_>>().join(",");
    let mut stmt=db.prepare(&format!("SELECT json_object({pairs}) FROM {source}"))?;
    let strings=stmt.query_map([id],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    strings.iter().map(|s|Ok(serde_json::from_str(s)?)).collect()
}
fn assign(cols:&str)->String {
    cols.split_whitespace().map(|c|format!("{c}=json_extract(?2,'$.{c}')")).collect::<Vec<_>>().join(",")
}
fn insert(db:&Connection,table:&str,cols:&str,id:&str,row:&Value)->Result<i64>{
    let keys:Vec<_>=cols.split_whitespace().collect();
    let vals=keys.iter().map(|c|format!("json_extract(?2,'$.{c}')")).collect::<Vec<_>>().join(",");
    db.execute(&format!("INSERT INTO {table}(project_id,{}) VALUES(?1,{vals})",keys.join(",")),
        params![id,row.to_string()])?;
    Ok(db.last_insert_rowid())
}
fn assert_base(db:&Connection,id:&str,base:&Value)->Result<()> {
    let project=records(db,PROJECT,"projects r WHERE r.id=? AND r.deleted_at IS NULL",id)?;
    check(project.as_slice()==std::slice::from_ref(&base["project"]),"LOCAL_CHANGES")?;
    for (k,cols) in [("todos",TODO),("batches",BATCH),("nodes",NODE),("captures",CAP)] {
        let rows=records(db,cols,&format!("{k} r WHERE r.project_id=? ORDER BY r.id"),id)?;
        check(&rows==list(base,k)?,"LOCAL_CHANGES")?;
    }
    let captures=records(db,"capture_id file_path before_hash",
        "capture_files r JOIN captures c ON c.id=r.capture_id WHERE c.project_id=? ORDER BY c.created_at,c.id,r.file_path",id)?;
    check(&captures==list(base,"capture_files")?,"LOCAL_CHANGES")?;
    let current=records(db,"file_path hash","file_state r WHERE r.project_id=? ORDER BY r.file_path",id)?;
    // Export can synthesize file_state for a capture-only file. Mirror precisely:
    // latest capture time wins; equal-time conflicting baselines are not accepted.
    let mut files:HashMap<&str,&Value>=HashMap::new();
    for r in &current {files.insert(text(r,"file_path")?,&r["hash"]);}
    let times:HashMap<_,_>=list(base,"captures")?.iter().map(|c|Ok((text(c,"id")?,text(c,"created_at")?))).collect::<Result<_>>()?;
    let mut only:HashMap<&str,(&str,&Value)>=HashMap::new();
    for row in &captures {
        let file=text(row,"file_path")?;
        if files.contains_key(file){continue}
        let at=*times.get(text(row,"capture_id")?).ok_or("missing capture")?;
        if let Some((prev,old))=only.get(file){
            if *prev==at {check(*old==&row["before_hash"],"AMBIGUOUS_STATE")?}
            if *prev>=at {continue}
        }
        only.insert(file,(at,&row["before_hash"]));
    }
    files.extend(only.into_iter().map(|(f,(_,h))|(f,h)));
    check(files.len()==list(base,"files")?.len(),"LOCAL_CHANGES")?;
    for f in list(base,"files")? {check(files.get(text(f,"file_path")?)==Some(&&f["hash"]),"LOCAL_CHANGES")?}
    Ok(())
}
fn same_ignoring_id(a:&Value,b:&Value)->bool{
    let mut x=a.clone();let mut y=b.clone();
    if let (Some(l),Some(r))=(x.as_object_mut(),y.as_object_mut()){l.remove("id");r.remove("id");x==y}else{false}
}

// The file phase is a maintenance operation under the Rust DB ownership lock.
const GATE: &str = "native_return_in_progress:v1";

pub(crate) fn pending(db: &Connection) -> Result<Option<String>> {
    Ok(db.query_row("SELECT value FROM meta WHERE key=?", [GATE], |r|r.get(0)).optional()?)
}

fn owner_matches(db:&Connection,id:&str,stamp:&Value)->Result<()> {
    let owner:String=db.query_row("SELECT value FROM meta WHERE key=?", [format!("project_writer:{id}")],|r|r.get(0))?;
    let owner:Value=serde_json::from_str(&owner)?;
    for k in ["hubId","globalProjectId","localProjectId","mappingId","root"]{
        check(text(&owner,k)?==text(stamp,k)?,"MAPPING_DRIFT")?;
    }
    let root:String=db.query_row("SELECT root FROM projects WHERE id=? AND deleted_at IS NULL",[id],|r|r.get(0))?;
    check(root==text(stamp,"root")? && text(stamp,"localProjectId")?==id,"MAPPING_DRIFT")
}

// First call must precede ALL live file changes. Resume accepts an identical pinned job;
// it does not recalculate a baseline from files that may already have been replaced.
#[allow(dead_code)]
pub(crate) fn reserve(db:&mut Connection, stamp:&Value, local_bytes:&[u8],
    authorize:impl FnOnce(&Connection)->Result<()>) -> Result<()> {
    let id=text(stamp,"localProjectId")?;
    for k in ["localHash","baseHash","nextHash","planHash"] {
        let s=text(stamp,k)?;
        check(s.len()==64 && s.bytes().all(|b|b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),"CHECKPOINT_PIN_REQUIRED")?;
    }
    let request=text(stamp,"requestId")?;
    check(request.len()<=128 && text(stamp,"journalId")?.len()<=128,"INVALID_RETURN_JOB")?;
    let base=positive(&stamp["baseRevision"])?;
    check(positive(&stamp["revision"])? > base,"REVISION_CONFLICT")?;
    check(local_bytes.len()<=96*1024*1024 && digest(local_bytes)==text(stamp,"localHash")?,"CHECKPOINT_PIN_REQUIRED")?;
    let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    owner_matches(&tx,id,stamp)?;
    let serialized=stamp.to_string();
    if let Some(old)=pending(&tx)? {
        check(old==serialized,"DIFFERENT_RETURN_IN_PROGRESS")?;
    } else {
        // Reject already-applied, stale or conflicting requests BEFORE any file operation.
        let receipts:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='native_advance_receipts')",[],|r|r.get(0))?;
        if receipts {
            let old:Option<String>=tx.query_row("SELECT stamp FROM native_advance_receipts WHERE request=?",[request],|r|r.get(0)).optional()?;
            if let Some(old)=old {
                check(old==serialized,"REQUEST_CONFLICT")?;
                return Err("RETURN_ALREADY_COMMITTED".into())
            }
            let head:Option<(i64,String)>=tx.query_row("SELECT revision,json_extract(stamp,'$.nextHash')
                FROM native_advance_receipts WHERE hub=? AND global_id=? ORDER BY revision DESC LIMIT 1",
                params![text(stamp,"hubId")?,text(stamp,"globalProjectId")?],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
            if let Some((rev,hash))=head {check(rev<base || (rev==base && hash==text(stamp,"baseHash")?),"REVISION_CONFLICT")?;}
        }
        let blocked:bool=tx.query_row("SELECT EXISTS(
            SELECT 1 FROM file_commit_intents WHERE project_id=?1 AND state='prepared' UNION ALL
            SELECT 1 FROM file_commit_plans WHERE project_id=?1 AND state='prepared' UNION ALL
            SELECT 1 FROM meta WHERE key=('project_update:' || ?1) UNION ALL
            SELECT 1 FROM captures WHERE project_id=?1 AND status!='finished')",[id],|r|r.get(0))?;
        check(!blocked,"PROJECT_BUSY")?;
        assert_base(&tx,id,&serde_json::from_slice(local_bytes)?)?;
        tx.execute("INSERT INTO meta(key,value) VALUES(?,?)",params![GATE,serialized])?;
    }
    authorize(&tx)?;
    tx.commit()?;Ok(())
}

#[allow(dead_code)]
pub(crate) fn finish(db:&mut Connection, stamp:&Value, local_bytes:&[u8], incoming:&[u8],
    authorize:impl FnOnce(&Connection)->Result<()>) -> Result<Value> {
    let serialized=stamp.to_string();
    check(pending(db)?.as_deref()==Some(serialized.as_str()),"RETURN_RESERVATION_REQUIRED")?;
    apply(db,text(stamp,"localProjectId")?,stamp,local_bytes,incoming,|tx|{
        check(tx.execute("DELETE FROM meta WHERE key=? AND value=?",params![GATE,serialized])?==1,
            "RETURN_RESERVATION_REQUIRED")?;
        authorize(tx)
    })
}

// Both bytes were bundle-validated by the trusted host. Prefix identity and the local
// snapshot are checked again in the same transaction that updates the original rows.
#[allow(dead_code)]
pub(crate) fn apply(db:&mut Connection,id:&str,binding:&Value,local_bytes:&[u8],incoming:&[u8],
    authorize_commit:impl FnOnce(&Connection)->Result<()>) -> Result<Value> {
    let revision=positive(&binding["revision"])?;let base_rev=positive(&binding["baseRevision"])?;
    check(revision>base_rev && binding["localProjectId"]==id,"REVISION_CONFLICT")?;
    check(local_bytes.len()<=96*1024*1024 && incoming.len()<=96*1024*1024 &&
        digest(local_bytes)==text(binding,"localHash")? && digest(incoming)==text(binding,"nextHash")?,"CHECKPOINT_PIN_REQUIRED")?;
    let base:Value=serde_json::from_slice(local_bytes)?;let next:Value=serde_json::from_slice(incoming)?;
    check(base["project"]["id"]==id && base["project"]["created_at"]==next["project"]["created_at"] &&
        base["project"]["created_by"]==next["project"]["created_by"],"HISTORY_CONFLICT")?;
    let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    owner_matches(&tx,id,binding)?;
    let root=text(binding,"root")?;
    let pending:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM file_commit_intents WHERE project_id=?1 AND state='prepared'
        UNION ALL SELECT 1 FROM file_commit_plans WHERE project_id=?1 AND state='prepared')",[id],|r|r.get(0))?;
    check(!pending,"PREPARED_WRITES")?;
    let request=text(binding,"requestId")?;let stamp=binding.to_string();
    let base_hash=text(binding,"baseHash")?;
    check(request.len()<=128 && base_hash.len()==64 &&
        base_hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),"CHECKPOINT_PIN_REQUIRED")?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS native_advance_receipts(request TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,hub TEXT NOT NULL,global_id TEXT NOT NULL,revision INTEGER NOT NULL,
        stamp TEXT NOT NULL,result TEXT NOT NULL,UNIQUE(hub,global_id,revision))")?;
    if let Some((stored,result))=tx.query_row("SELECT stamp,result FROM native_advance_receipts WHERE request=?",
        [request],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()? {
        check(stored==stamp,"REQUEST_CONFLICT")?;
        let out=serde_json::from_str(&result)?;authorize_commit(&tx)?;tx.commit()?;return Ok(out)
    }
    let head:Option<(i64,String)>=tx.query_row(
        "SELECT revision,json_extract(stamp,'$.nextHash') FROM native_advance_receipts
         WHERE hub=? AND global_id=? ORDER BY revision DESC LIMIT 1",
        params![text(binding,"hubId")?,text(binding,"globalProjectId")?],
        |r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    if let Some((rev,hash))=head {
        check(rev<=base_rev && (rev!=base_rev || hash==base_hash),"REVISION_CONFLICT")?;
    }
    assert_base(&tx,id,&base)?;
    retain_blobs(&tx,&next)?;
    let mut todo=HashMap::new();let mut seen=HashSet::new();
    let mut by_seq=HashMap::new();
    for row in list(&base,"todos")?{by_seq.insert(positive(&row["seq"])?,positive(&row["id"])?);}
    for row in list(&next,"todos")?{
        let seq=positive(&row["seq"])?;check(seen.insert(seq),"duplicate todo seq")?;
        let local=if let Some(old)=by_seq.remove(&seq) {
            let sql=format!("UPDATE todos SET {} WHERE project_id=?1 AND id=?3",assign("title status note updated_by updated_at"));
            check(tx.execute(&sql,params![id,row.to_string(),old])?==1,"LOCAL_CHANGES")?;old
        }else{insert(&tx,"todos","seq title status note updated_by updated_at",id,row)?};
        check(todo.insert(positive(&row["id"])?,local).is_none(),"duplicate todo id")?;
    }
    for old in by_seq.values(){tx.execute("DELETE FROM todos WHERE project_id=? AND id=?",params![id,old])?;}
    let(mut batches,mut nodes)=(HashMap::new(),HashMap::new());
    for table in ["batches","nodes"]{
        let old=list(&base,table)?;let mut rows=list(&next,table)?.iter().collect::<Vec<_>>();
        rows.sort_by_key(|r|r["id"].as_i64());check(rows.len()>=old.len(),"HISTORY_CONFLICT")?;
        for (i,row) in rows.into_iter().enumerate(){
            let mut normalized=row.clone();
            if table=="nodes"{normalized["todo_id"]=ref_id(&todo,&row["todo_id"])?;normalized["batch_id"]=ref_id(&batches,&row["batch_id"])?;}
            let local=if i<old.len(){
                check(same_ignoring_id(&old[i],&normalized),"HISTORY_CONFLICT")?;positive(&old[i]["id"])?
            }else{
                let cols=if table=="nodes" {NODE.strip_prefix("id ").unwrap()} else {BATCH.strip_prefix("id ").unwrap()};
                insert(&tx,table,cols,id,&normalized)?
            };
            let map=if table=="nodes"{&mut nodes}else{&mut batches};
            check(map.insert(positive(&row["id"])?,local).is_none(),"duplicate history id")?;
        }
    }
    let mut old_caps:HashMap<_,_>=list(&base,"captures")?.iter().map(|c|Ok((text(c,"request_id")?,c))).collect::<Result<_>>()?;
    let mut caps=HashMap::new();let mut retained=HashSet::new();
    for row in list(&next,"captures")?{
        let req=text(row,"request_id")?;let mut norm=row.clone();
        for (k,m) in [("todo_id",&todo),("batch_id",&batches)]{norm[k]=ref_id(m,&row[k])?}
        if row["baseline_node"]!=0{norm["baseline_node"]=ref_id(&nodes,&row["baseline_node"])?;}
        check(norm["status"]=="finished","OPEN_CAPTURE")?;
        let cap=if let Some(old)=old_caps.remove(req){
            check(same_ignoring_id(old,&norm),"HISTORY_CONFLICT")?;
            let old_id=text(old,"id")?.to_owned();retained.insert(old_id.clone());old_id
        }else{
            let new_id:String=tx.query_row("SELECT 'c'||lower(hex(randomblob(12)))",[],|r|r.get(0))?;
            norm["id"]=json!(new_id);norm["root"]=json!(root);
            insert(&tx,"captures",&format!("root {CAP}"),id,&norm)?;new_id
        };
        check(caps.insert(text(row,"id")?,cap).is_none(),"duplicate capture")?;
    }
    check(old_caps.is_empty(),"HISTORY_CONFLICT")?;
    let mut old_files=HashMap::new();
    for f in list(&base,"capture_files")?{old_files.insert((text(f,"capture_id")?,text(f,"file_path")?),&f["before_hash"]);}
    for f in list(&next,"capture_files")?{
        let cap=caps.get(text(f,"capture_id")?).ok_or("unmapped capture")?;let file=text(f,"file_path")?;
        if retained.contains(cap){check(old_files.remove(&(cap.as_str(),file))==Some(&f["before_hash"]),"HISTORY_CONFLICT")?}
        else{tx.execute("INSERT INTO capture_files(capture_id,file_path,before_hash) VALUES(?,?,?)",params![cap,file,f["before_hash"].as_str()])?;}
    }
    check(old_files.is_empty(),"HISTORY_CONFLICT")?;
    tx.execute("DELETE FROM file_state WHERE project_id=?",[id])?;
    for f in list(&next,"files")?{insert(&tx,"file_state","file_path hash",id,f)?;}
    let cols=PROJECT.strip_prefix("id ").unwrap();
    tx.execute(&format!("UPDATE projects SET {} WHERE id=?1",assign(cols)),params![id,next["project"].to_string()])?;
    let out=json!({"projectId":id,"revision":revision,"sha256":binding["nextHash"]});
    tx.execute("INSERT INTO native_advance_receipts VALUES(?,?,?,?,?,?,?)",
        params![request,id,text(binding,"hubId")?,text(binding,"globalProjectId")?,revision,stamp,out.to_string()])?;
    authorize_commit(&tx)?;
    tx.commit()?;Ok(out)
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Store;
    fn rows(db:&Connection,table:&str,cols:&str)->Vec<Value>{
        records(db,cols,&format!("{table} r WHERE r.project_id=? ORDER BY r.id"),"pA").unwrap()
    }
    struct Case { _tmp:tempfile::TempDir, store:Store, base:Value, next:Value, stamp:Value }
    fn case()->Case{
        let tmp=tempfile::tempdir().unwrap();
        let store=Store::open(&tmp.path().join("A.db")).unwrap();
        let db=&store.db;let root=tmp.path().join("a");let root=root.to_str().unwrap();
        db.execute("INSERT INTO projects(id,name,root,status,created_by,created_at,updated_at) VALUES('pA','same',?,'active','A','t','t')",[root]).unwrap();
        db.execute_batch("INSERT INTO projects(id,name,root,created_at,updated_at) VALUES('other','sentinel','other','t','t');
          INSERT INTO todos(id,project_id,seq,title,status,updated_at) VALUES(31,'pA',1,'old','pending','t'),(32,'other',1,'keep','done','t');
          INSERT INTO batches(id,project_id,kind,created_at) VALUES(41,'pA','create','t');
          INSERT INTO nodes(id,project_id,batch_id,todo_id,file_path,op,added,removed,created_at) VALUES(51,'pA',41,31,'a.txt','create',1,0,'t');
          INSERT INTO captures VALUES('cLocal','pA','capture-A','root','capture',NULL,31,51,'finished',41,'t','t');
          INSERT INTO capture_files VALUES('cLocal','a.txt',NULL);").unwrap();
        let hash=digest(b"old");let h2=digest(b"new");
        db.execute("UPDATE nodes SET after_hash=? WHERE id=51",[&hash]).unwrap();
        db.execute("INSERT INTO file_state VALUES('pA','a.txt',?)",[&hash]).unwrap();
        let blob=json!({"hash":hash,"size":3,"base64":"b2xk"});
        retain_blobs(db,&json!({"blobs":[blob]})).unwrap();
        let owner=json!({"localProjectId":"pA","hubId":"hub","globalProjectId":"global","mappingId":"deviceA","root":root});
        db.execute("INSERT INTO meta VALUES('project_writer:pA',?)",[owner.to_string()]).unwrap();
        let base=json!({"format":"projectforge-records","version":1,"schema":3,
          "project":records(db,PROJECT,"projects r WHERE r.id=?","pA").unwrap()[0],
          "todos":rows(db,"todos",TODO),"batches":rows(db,"batches",BATCH),"nodes":rows(db,"nodes",NODE),
          "captures":rows(db,"captures",CAP),"capture_files":[{"capture_id":"cLocal","file_path":"a.txt","before_hash":null}],
          "files":[{"file_path":"a.txt","hash":hash}],"blobs":[blob]});
        let mut next=base.clone();next["project"]["id"]=json!("pB");next["project"]["updated_at"]=json!("t2");
        next["todos"][0]["id"]=json!(2);next["todos"][0]["status"]=json!("done");
        next["todos"].as_array_mut().unwrap().push(json!({"id":3,"seq":2,"title":"B task","status":"doing","note":null,"updated_by":"B","updated_at":"t2"}));
        next["batches"][0]["id"]=json!(4);
        next["batches"].as_array_mut().unwrap().push(json!({"id":5,"kind":"edit","reason":"from B","maid":"B","summary":null,"created_at":"t2"}));
        next["nodes"][0]["id"]=json!(6);next["nodes"][0]["batch_id"]=json!(4);next["nodes"][0]["todo_id"]=json!(2);
        let mut new_node=next["nodes"][0].clone();
        for(k,v)in [("id",json!(7)),("batch_id",json!(5)),("todo_id",json!(3)),("op",json!("edit")),
            ("before_hash",json!(hash)),("after_hash",json!(h2))]{new_node[k]=v;}
        next["nodes"].as_array_mut().unwrap().push(new_node);
        let c=&mut next["captures"][0];c["id"]=json!("cRemote");c["batch_id"]=json!(4);c["baseline_node"]=json!(6);c["todo_id"]=json!(2);
        next["capture_files"][0]["capture_id"]=json!("cRemote");
        let mut new_cap=next["captures"][0].clone();new_cap["id"]=json!("cRemote2");new_cap["request_id"]=json!("capture-B");
        new_cap["batch_id"]=json!(5);new_cap["baseline_node"]=json!(7);new_cap["todo_id"]=json!(3);
        next["captures"].as_array_mut().unwrap().push(new_cap);
        next["capture_files"].as_array_mut().unwrap().push(json!({"capture_id":"cRemote2","file_path":"a.txt","before_hash":hash}));
        next["files"][0]["hash"]=json!(h2);
        next["blobs"].as_array_mut().unwrap().push(json!({"hash":h2,"size":3,"base64":"bmV3"}));
        let mut stamp=owner;
        stamp["requestId"]=json!("return-2");stamp["baseRevision"]=json!(1);stamp["revision"]=json!(2);
        stamp["baseHash"]=json!(digest(&serde_json::to_vec(&base).unwrap()));
        Case{_tmp:tmp,store,base,next,stamp}
    }
    fn run(c:&mut Case, final_check:impl FnOnce(&Connection)->Result<()>)->Result<Value>{
        let base=serde_json::to_vec(&c.base)?;let next=serde_json::to_vec(&c.next)?;
        c.stamp["localHash"]=json!(digest(&base));c.stamp["nextHash"]=json!(digest(&next));
        apply(&mut c.store.db,"pA",&c.stamp,&base,&next,final_check)
    }
    fn n(db:&Connection,sql:&str)->i64{db.query_row(sql,[],|r|r.get(0)).unwrap()}
    #[test]
    fn original_ids_and_incoming_references_survive_return_and_replay(){
        let mut c=case();let got=run(&mut c,|_|Ok(())).unwrap();let db=&c.store.db;
        assert_eq!(got["projectId"],"pA");assert_eq!(got["revision"],2);
        assert_eq!(n(db,"SELECT count(*) FROM projects WHERE id='pB'"),0);
        assert_eq!(n(db,"SELECT count(*) FROM todos WHERE id=31 AND title='old' AND status='done'"),1);
        assert_eq!(n(db,"SELECT count(*) FROM todos WHERE id=32 AND project_id='other' AND title='keep'"),1);
        assert_eq!(n(db,"SELECT count(*) FROM nodes WHERE id=51 AND batch_id=41 AND todo_id=31"),1);
        assert_eq!(n(db,"SELECT count(*) FROM captures WHERE id='cLocal' AND baseline_node=51 AND batch_id=41"),1);
        assert_eq!(n(db,"SELECT count(*) FROM captures c JOIN nodes n ON n.id=c.baseline_node AND n.todo_id=c.todo_id AND n.batch_id=c.batch_id
            JOIN todos t ON t.id=c.todo_id JOIN capture_files f ON f.capture_id=c.id WHERE c.request_id='capture-B' AND t.title='B task' AND n.op='edit'"),1);
        assert_eq!(db.query_row("SELECT hash FROM file_state WHERE project_id='pA'",[],|r|r.get::<_,String>(0)).unwrap(),digest(b"new"));
        assert_eq!(n(db,"SELECT count(*) FROM pragma_foreign_key_check"),0);
        db.execute("UPDATE todos SET note='later local note' WHERE id=31",[]).unwrap();
        assert_eq!(run(&mut c,|_|Ok(())).unwrap(),got);
        assert_eq!(n(&c.store.db,"SELECT count(*) FROM todos WHERE note='later local note'"),1);
        assert_eq!(n(&c.store.db,"SELECT count(*) FROM nodes WHERE project_id='pA'"),2);
    }
    #[test]
    fn different_hash_at_same_accepted_revision_is_not_a_baseline(){
        let mut c=case();run(&mut c,|_|Ok(())).unwrap();
        c.stamp["baseRevision"]=json!(2);c.stamp["revision"]=json!(3);
        c.stamp["baseHash"]=json!("0".repeat(64));c.stamp["requestId"]=json!("return-3");
        assert_eq!(run(&mut c,|_|Ok(())).unwrap_err().to_string(),"REVISION_CONFLICT");
        assert_eq!(n(&c.store.db,"SELECT count(*) FROM native_advance_receipts"),1);
    }
    #[test]
    fn pending_return_survives_restart_and_only_clears_with_the_metadata_commit(){
        let mut c=case();
        let local=serde_json::to_vec(&c.base).unwrap();let next=serde_json::to_vec(&c.next).unwrap();
        c.stamp["localHash"]=json!(digest(&local));c.stamp["nextHash"]=json!(digest(&next));
        c.stamp["journalId"]=json!("job-A");c.stamp["planHash"]=json!(digest(b"immutable file plan"));
        reserve(&mut c.store.db,&c.stamp,&local,|_|Ok(())).unwrap();
        let file=c._tmp.path().join("A.db");drop(c.store);
        let mut reopened=Store::open(&file).unwrap();
        assert_eq!(reopened.hub_bootstrap(None).unwrap_err().to_string(),"RETURN_RESUME_REQUIRED");
        let mut wrong=c.stamp.clone();wrong["journalId"]=json!("other-job");
        assert_eq!(reserve(&mut reopened.db,&wrong,&local,|_|Ok(())).unwrap_err().to_string(),"DIFFERENT_RETURN_IN_PROGRESS");
        reserve(&mut reopened.db,&c.stamp,&local,|_|Ok(())).unwrap();
        let err=finish(&mut reopened.db,&c.stamp,&local,&next,|_|Err("LEASE_EXPIRED".into())).unwrap_err();
        assert_eq!(err.to_string(),"LEASE_EXPIRED");
        assert!(pending(&reopened.db).unwrap().is_some());assert_base(&reopened.db,"pA",&c.base).unwrap();
        finish(&mut reopened.db,&c.stamp,&local,&next,|_|Ok(())).unwrap();
        assert!(pending(&reopened.db).unwrap().is_none());
        assert_eq!(n(&reopened.db,"SELECT count(*) FROM native_advance_receipts"),1);
        assert_eq!(reserve(&mut reopened.db,&c.stamp,&local,|_|Ok(())).unwrap_err().to_string(),"RETURN_ALREADY_COMMITTED");
        assert!(pending(&reopened.db).unwrap().is_none());
    }
    #[test]
    fn rollback_includes_blobs_todos_history_and_receipt(){
        let mut c=case();
        let err=run(&mut c,|db|{
            assert_eq!(n(db,"SELECT count(*) FROM native_advance_receipts"),1);
            Err("LEASE_EXPIRED".into())
        }).unwrap_err();
        assert_eq!(err.to_string(),"LEASE_EXPIRED");
        assert_base(&c.store.db,"pA",&c.base).unwrap();
        assert_eq!(n(&c.store.db,"SELECT count(*) FROM blobs"),1);
        assert_eq!(n(&c.store.db,"SELECT count(*) FROM sqlite_master WHERE name='native_advance_receipts'"),0);
        assert!(run(&mut c,|_|Ok(())).is_ok());
    }
    #[test]
    fn refuses_live_metadata_drift_and_rewritten_history_prefix(){
        let mut c=case();c.store.db.execute("UPDATE todos SET note='mine' WHERE id=31",[]).unwrap();
        assert_eq!(run(&mut c,|_|Ok(())).unwrap_err().to_string(),"LOCAL_CHANGES");
        c.store.db.execute("UPDATE todos SET note=NULL WHERE id=31",[]).unwrap();
        c.next["nodes"][0]["reason"]=json!("changed old history");
        assert_eq!(run(&mut c,|_|Ok(())).unwrap_err().to_string(),"HISTORY_CONFLICT");
        assert_base(&c.store.db,"pA",&c.base).unwrap();
    }
}
