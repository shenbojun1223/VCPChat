//! Isolated prototype: a dedicated trusted host owns stdin (never exposed to tool callers).
use crate::storage::{Store,Result};
use rusqlite::{Connection,OptionalExtension};
use serde_json::{Value,json};
use std::{io,time::{Duration,Instant}};
pub struct Session { id:String, hub:String, global:String, holder:String, fence:i64, end:Instant, challenge:Option<(u64,Instant)>, sequence:u64 }
impl Store {
    // One handshake, before readiness. Start the conservative clock BEFORE the host renews.
    // An ordinary RPC cannot install or extend a permit. No bearer/leaseId goes to disk.
    pub fn hub_bootstrap(&mut self, roots: Option<&[std::path::PathBuf]>)->Result<()> {
        // This is before intent recovery, readiness and ordinary lease admission.
        // A half-installed return must not be opened as a normal writable store.
        let pending=crate::checkpoint_receive::advance::pending(&self.db)?.is_some();
        if std::env::var_os("PF_STORAGE_PRIVATE_PIPE").is_none(){
            if pending {return Err("RETURN_RESUME_REQUIRED".into())} return Ok(())
        }
        let began=Instant::now(); let out=io::stdout();
        crate::transport::write_frame(&mut out.lock(),&json!({"type":"leaseChallenge","firstReceiveVersion":1,"advanceVersion":1,"returnPending":pending}))?;
        {use std::io::Write;out.lock().flush()?;}
        let frame=crate::transport::read_frame(&mut io::stdin().lock(),8192)?.ok_or("host pipe closed")?;
        let v:Value=serde_json::from_str(&frame)?;
        if pending && v.get("returnUpdate").is_none(){return Err("RETURN_RESUME_REQUIRED".into())}
        if v==json!({"grant":null}){return Ok(())}
        let st=|k:&str|->Result<String>{Ok(v[k].as_str().filter(|s|!s.is_empty()&&s.len()<=128).ok_or("invalid host grant")?.into())};
        let (id,hub,global,holder)=(st("local")?,st("hub")?,st("global")?,st("holder")?);
        let f=v["fence"].as_i64().filter(|n|*n>0).ok_or("invalid fence")?;
        let ttl=v["ttlMs"].as_u64().filter(|n|(300..=300000).contains(n)).ok_or("invalid ttl")?;
        let end=began+Duration::from_millis(ttl-150);
        if let Some(update)=v.get("returnUpdate"){
            use crate::checkpoint_receive::{advance,private_bundle};
            let stamp=&update["stamp"];let root=std::path::Path::new(stamp["root"].as_str().ok_or("missing return root")?);
            let resolved=crate::project_path::resolve_new_root(root,roots.ok_or("trusted return root required")?)?;
            if !resolved.is_dir() || stamp["localProjectId"]!=id || stamp["globalProjectId"]!=global ||
                stamp["hubId"]!=hub || stamp["revision"]!=v["revision"] || v.get("firstReceive").is_some(){
                return Err("RETURN_SCOPE_MISMATCH".into())
            }
            let base=private_bundle(self.database_path(),update["baseNonce"].as_str().ok_or("missing base nonce")?)?;
            let next=private_bundle(self.database_path(),update["nextNonce"].as_str().ok_or("missing incoming nonce")?)?;
            let fence=|db:&Connection,until:Instant|->Result<()>{
                let changed=db.execute("INSERT INTO compat_fence(project_id,high_water) VALUES(?1,?2)
                    ON CONFLICT(project_id) DO UPDATE SET high_water=excluded.high_water
                    WHERE compat_fence.high_water<=excluded.high_water",rusqlite::params![id,f])?;
                if changed!=1 || Instant::now()>=until{return Err("RETURN_LEASE_EXPIRED".into())} Ok(())
            };
            if format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(&next))!=stamp["nextHash"].as_str().ok_or("missing return digest")?{
                return Err("RETURN_DIGEST_MISMATCH".into())
            }
            let already=match advance::reserve(&mut self.db,stamp,&base,|db|fence(db,end)){
                Ok(())=>false, Err(e) if e.to_string()=="RETURN_ALREADY_COMMITTED"=>true, Err(e)=>return Err(e)
            };
            let began=Instant::now();
            crate::transport::write_frame(&mut out.lock(),&json!({"type":"returnReserved","requestId":stamp["requestId"],
                "planHash":stamp["planHash"],"alreadyCommitted":already}))?;
            {use std::io::Write;out.lock().flush()?}
            let frame=crate::transport::read_frame(&mut io::stdin().lock(),8192)?.ok_or("return owner closed")?;
            let final_grant:Value=serde_json::from_str(&frame)?;
            for k in ["local","global","hub","holder","fence","revision","ttlMs"] {
                if final_grant[k]!=v[k]{return Err("RETURN_GRANT_CHANGED".into())}
            }
            if final_grant["requestId"]!=stamp["requestId"] || final_grant["planHash"]!=stamp["planHash"]{
                return Err("RETURN_JOB_CHANGED".into())
            }
            let end=began+Duration::from_millis(ttl-150);
            if already{let tx=self.db.transaction()?;fence(&tx,end)?;tx.commit()?;}
            else{advance::finish(&mut self.db,stamp,&base,&next,|db|fence(db,end))?;}
            self.hub_session=Some(Session{id,hub,global,holder,fence:f,end,challenge:None,sequence:0});return Ok(())
        }
        if let Some(first)=v.get("firstReceive") {
            // Only the dedicated stdio startup challenge may create the FIRST binding.
            // Never accept a tool RPC, lower an existing fence, or expose an unbound project.
            let record=&first["binding"];
            let root=std::path::Path::new(record["root"].as_str().ok_or("missing receive root")?);
            let authorized=crate::project_path::resolve_new_root(root,roots.ok_or("receive requires trusted roots")?)?;
            if !authorized.is_dir() || record["localProjectId"]!=id || record["hubId"]!=hub ||
                record["globalProjectId"]!=global || record["revision"]!=v["revision"] || Instant::now()>=end {
                return Err("unusable first receive grant".into());
            }
            let bytes=crate::checkpoint_receive::private_bundle(self.database_path(), first["nonce"].as_str().ok_or("missing receive nonce")?)?;
            crate::checkpoint_receive::commit_first_receive(&mut self.db,first["requestId"].as_str().ok_or("missing receive request")?,
                record,first["digest"].as_str().ok_or("missing receive digest")?,&bytes,|db|{
                    let binding=Self::hub_binding(db,&id)?.ok_or("missing received binding")?;
                    if binding["hubId"]!=hub || binding["globalProjectId"]!=global || binding["localProjectId"]!=id ||
                        binding["root"]!=record["root"] || binding["mappingId"]!=record["mappingId"] {
                        return Err("changed receive binding".into())
                    }
                    let advanced=db.execute("INSERT INTO compat_fence(project_id,high_water) VALUES(?1,?2)
                        ON CONFLICT(project_id) DO UPDATE SET high_water=excluded.high_water
                        WHERE compat_fence.high_water<=excluded.high_water",rusqlite::params![id,f])?;
                    if advanced!=1 || Instant::now()>=end {return Err("first receive grant expired or stale".into())}
                    Ok(())
                })?;
            self.hub_session=Some(Session{id,hub,global,holder,fence:f,end,challenge:None,sequence:0});
            return Ok(())
        }
        let tx=self.db.transaction()?;
        let binding=Self::hub_binding(&tx,&id)?.ok_or("unbound grant")?;
        if binding["hubId"]!=hub || binding["globalProjectId"]!=global || binding["localProjectId"]!=id || Instant::now()>=end {return Err("unusable grant".into())}
        let prev:Option<i64>=tx.query_row("SELECT high_water FROM compat_fence WHERE project_id=?",[&id],|r|r.get(0)).optional()?;
        if prev.is_some_and(|n|n>f){return Err("STALE_GRANT".into())}
        tx.execute("INSERT INTO compat_fence(project_id,high_water) VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET high_water=excluded.high_water",rusqlite::params![id,f])?;
        tx.commit()?;self.hub_session=Some(Session{id,hub,global,holder,fence:f,end,challenge:None,sequence:0});Ok(())
    }
    // Only the host adapter owns the private pipe; these methods are not Forge tool commands.
    pub fn hub_renew_start(&mut self)->Result<Value>{
        let s=self.hub_session.as_mut().ok_or("WRITE_LEASE_REQUIRED")?;
        let now=Instant::now();if now>=s.end{return Err("WRITE_LEASE_EXPIRED".into())}
        s.sequence=s.sequence.checked_add(1).ok_or("challenge overflow")?;
        s.challenge=Some((s.sequence,now));Ok(json!({"sequence":s.sequence}))
    }
    pub fn hub_renew_finish(&mut self,v:&Value)->Result<Value>{
        let s=self.hub_session.as_mut().ok_or("WRITE_LEASE_REQUIRED")?;
        let (seq,began)=s.challenge.take().ok_or("NO_RENEW_CHALLENGE")?;
        let ttl=v["ttlMs"].as_u64().filter(|n|(300..=300000).contains(n)).ok_or("invalid ttl")?;
        let now=Instant::now();let end=began+Duration::from_millis(ttl-150);
        if v["sequence"].as_u64()!=Some(seq)||v["fence"].as_i64()!=Some(s.fence)||v["hub"]!=s.hub||v["global"]!=s.global||v["holder"]!=s.holder||v["local"]!=s.id||now>=s.end||now>=end{return Err("STALE_RENEWAL".into())}
        s.end=end;Ok(json!({"renewed":true}))
    }
    fn hub_binding(db:&Connection,id:&str)->Result<Option<Value>> {
        let b:Option<String>=db.query_row("SELECT value FROM meta WHERE key=?", [format!("project_writer:{id}")], |r|r.get(0)).optional()?;
        Ok(b.map(|s|serde_json::from_str(&s)).transpose()?)
    }
    pub fn hub_stamp(&self,id:&str)->Result<Option<String>>{
        let Some(b)=Self::hub_binding(&self.db,id)? else{return Ok(None)};
        let s=self.hub_session.as_ref().ok_or("WRITE_LEASE_REQUIRED")?;
        if s.id!=id || b["globalProjectId"]!=s.global || b["hubId"]!=s.hub || Instant::now()>=s.end{return Err("WRITE_LEASE_REQUIRED".into())}
        Ok(Some(serde_json::to_string(&(&s.hub,&s.global,&s.holder,s.fence))?))
    }
    pub fn hub_durable(&self,id:&str,op:&str)->Result<()>{
        if let Some(now)=self.hub_stamp(id)? {
            let old:Option<String>=self.db.query_row("SELECT stamp FROM compat_op_owner WHERE operation_id=?",[op],|r|r.get(0)).optional()?;
            if old.as_deref()!=Some(now.as_str()){return Err("STALE_PREPARED_OWNER".into())}
        } Ok(())
    }
    pub fn hub_claim_op(&self,id:&str,op:&str)->Result<()>{
        if let Some(s)=self.hub_stamp(id)?{
            self.db.execute("INSERT OR IGNORE INTO compat_op_owner(operation_id,stamp) VALUES(?,?)",rusqlite::params![op,s])?;
            self.hub_durable(id,op)?;
        } Ok(())
    }
    pub fn hub_defer(&self,id:&str)->Result<bool>{Ok(Self::hub_binding(&self.db,id)?.is_some())}
}
#[cfg(feature="compat-fixture")]
pub fn pause(label:&str,op:&str)->Result<()>{
    if std::env::var("PF_FIXTURE_WAIT_OP").ok().as_deref()==Some(op)&&label=="before_replace" {
        let d=std::path::PathBuf::from(std::env::var("PF_FIXTURE_BARRIER")?);
        std::fs::write(d.join("waiting"),b"1")?;let start=Instant::now();
        while !d.join("go").is_file(){if start.elapsed()>Duration::from_secs(20){return Err("fixture timeout".into())}std::thread::sleep(Duration::from_millis(10));}
    }
    if label=="prepared"&&std::env::var("PF_FIXTURE_PREPARED").unwrap_or_default().split(',').any(|x|x==op){return Err("FIXTURE_STOP_AFTER_PREPARE".into())}
    Ok(())
}
#[cfg(not(feature="compat-fixture"))]
pub fn pause(_: &str,_:&str)->Result<()>{Ok(())}

pub(crate) fn check_tx(session:&Option<Session>,db:&Connection,id:&str)->Result<()>{
    let Some(b)=Store::hub_binding(db,id)? else{return Ok(())};
    let s=session.as_ref().ok_or("WRITE_LEASE_REQUIRED")?;
    if s.id!=id||b["localProjectId"]!=id||b["globalProjectId"]!=s.global||b["hubId"]!=s.hub||Instant::now()>=s.end{return Err("WRITE_LEASE_REQUIRED".into())}Ok(())
}
