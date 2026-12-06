'use strict';
const path=require('node:path'), crypto=require('node:crypto'), Database=require('better-sqlite3');
const {performance}=require('node:perf_hooks');
const {NativeLeaseWriter}=require('./nativeLeaseWriter');
const {ProjectNetworkSync}=require('./projectNetworkSync');
const {receiveFirst}=require('./nativeFirstReceive');
const {advanceNative}=require('./nativeReturnUpdate');
const need=(v,code)=>{if(!v)throw Object.assign(Error(code),{code})};
const key=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
const stable=(...v)=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const alive=pid=>{try{process.kill(pid,0);return true}catch(e){return e.code!=='ESRCH'}};

// One explicitly enrolled project. All lifecycle transitions run in the native host's
// existing queue; individual business requests use the borrowed lease client's gate.
class NativeDailyAuto {
    constructor(state,cfg,hooks){
        this.s=state;this.cfg=cfg;this.hooks=hooks;this.hub=cfg.client;
        this.ttl=cfg.ttlMs??60000;this.poll=cfg.pollMs??250;
        this.phase='starting';this.owner=JSON.stringify({pid:process.pid,nonce:crypto.randomUUID()});
        const db=this.reader=new Database(state.dbPath,{readonly:true,fileMustExist:true});
        try {
            this.sync=new ProjectNetworkSync({db,dbPath:state.dbPath,getProject:id=>db.prepare(
                "SELECT * FROM projects WHERE id=? AND deleted_at IS NULL AND availability='ready'").get(id)},
                cfg.journalPath,cfg.mappingPath,{client:this.hub,native:true,authorizeTarget:t=>this.target(t)});
            this.sync.db.transaction(()=>{
                const old=this.meta('auto_owner');
                need(!old||!alive(JSON.parse(old).pid),'AUTO_ALREADY_RUNNING');
                const wanted=JSON.stringify({localProjectId:cfg.localProjectId||null,globalProjectId:cfg.globalProjectId||null,target:cfg.target||null});
                need(!this.meta('auto_config')||this.meta('auto_config')===wanted,'AUTO_BINDING');
                this.set('auto_config',wanted);this.set('auto_owner',this.owner);
            }).immediate();
            const row=cfg.localProjectId?this.sync.db.prepare('SELECT * FROM sync_mappings WHERE local_project_id=?').get(cfg.localProjectId):null;
            need(!cfg.localProjectId||row?.state==='ready','NATIVE_EXISTING_ORIGIN_REQUIRED');
            this.global=cfg.globalProjectId||row.global_id;this.local=cfg.localProjectId||null;
        }catch(e){this.closeMapping();throw e;}
    }
    meta(k){return this.sync.db.prepare('SELECT value FROM sync_meta WHERE key=?').pluck().get(k)}
    set(k,v){this.sync.db.prepare('INSERT OR REPLACE INTO sync_meta VALUES(?,?)').run(k,v)}
    closeMapping(){
        if(this.sync?.db?.open){this.sync.db.prepare("DELETE FROM sync_meta WHERE key='auto_owner' AND value=?").run(this.owner);this.sync.close()}
        this.reader?.close();
    }
    target(t){
        const loc=this.s.resolver.resolveNewProjectRoot(t.workspaceAlias,t.root);
        need(loc.workspace?.enabled && loc.workspace.alias===t.workspaceAlias && key(loc.root)===key(t.root) &&
            (t.workspaceId==null||t.workspaceId===loc.workspace.id) && (t.subpath===undefined||t.subpath===loc.subpath),'AUTO_TARGET_UNAUTHORIZED');
        return {root:path.resolve(loc.root),workspaceId:loc.workspace.id,workspaceAlias:loc.workspace.alias,subpath:loc.subpath};
    }
    status(){return {phase:this.phase,writable:this.phase==='writer'&&!!this.writer?.status().writable,
        localProjectId:this.local,globalProjectId:this.global,revision:this.revision??null,error:this.error??null}}
    async activate(){
        const sy=this.sync, cfg=this.cfg, global=this.global;
        let row=sy._row(global);
        if(row){
            need(row.state==='ready'||row.state==='pending','MAPPING_DRIFT');
            const target=JSON.parse(row.target_json);this.target(target);
            if(cfg.target)need(JSON.stringify(this.target(cfg.target))===JSON.stringify(this.target(target)),'MAPPING_DRIFT');
            if(row.state==='ready'){
                sy._local(row);
                const binding=JSON.parse(this.reader.prepare('SELECT value FROM meta WHERE key=?').pluck().get('project_writer:'+row.local_project_id)||'null');
                need(binding?.hubId===this.hub.hubId&&binding.globalProjectId===global&&binding.mappingId===sy.mappingId&&
                    binding.localProjectId===row.local_project_id&&key(binding.root)===key(target.root),'MAPPING_DRIFT');
            }
            for(const req of sy.pendingPublications(global)){
                try{await sy.reconcilePublication(req)}catch(e){if(e.code!=='PUBLICATION_NOT_FOUND')throw e}
            }
        }
        const head=await this.hub.getProject(global);
        if((head.lease&&head.lease.holder!==this.hub.deviceId)||(!row&&!head.revision)){this.phase='waiting';return}
        let request=this.meta('auto_lease_request');
        if(!request){request='lease-'+crypto.randomUUID();this.set('auto_lease_request',request)}
        let lease;
        try{lease=await this.hub.acquireLease({projectId:global,requestId:request,ttlMs:this.ttl})}
        catch(e){
            if(e.code==='STALE_REQUEST')this.sync.db.prepare("DELETE FROM sync_meta WHERE key='auto_lease_request'").run();
            if(['STALE_REQUEST','LEASE_BUSY'].includes(e.code)){this.phase='waiting';return}throw e;
        }
        this.lease=await this.hub.renewLease({...lease,ttlMs:this.ttl});
        lease=this.lease;
        for(const req of sy.pendingPublications(global)){
            const a=sy._attempt(req);await sy.publishLocal({globalProjectId:global,lease,requestId:req,expectedRevision:a.base_revision});
        }
        if(lease.revision!==(await this.hub.getProject(global)).revision)
            this.lease=lease=await this.hub.renewLease({...lease,ttlMs:this.ttl});
        row=sy._row(global);
        const opts={hub:this.hub,lease,ttlMs:this.ttl,dbPath:this.s.dbPath,binaryPath:this.s.binaryPath,
            configPath:this.s.configPath,mappingId:sy.mappingId,resolver:this.s.resolver};
        if(!row){
            need(cfg.target,'AUTO_TARGET_REQUIRED');
            await sy.start({globalProjectId:global,revision:lease.revision,requestId:'receive-'+stable(sy.mappingId,global),target:this.target(cfg.target)});
            row=sy._row(global);
        }
        const t=JSON.parse(row.target_json);
        if(row.state==='pending'){
            need(row.import_revision===lease.revision,'RECEIVE_REVISION_CHANGED');
            const lid='p'+stable(sy.mappingId,global).slice(0,20);
            this.writer=await receiveFirst({...opts,localProjectId:lid,target:t,journalPath:cfg.journalPath,requestId:row.request_id});
            sy.db.prepare("UPDATE sync_mappings SET local_project_id=?,state='ready',updated_at=? WHERE global_id=? AND state='pending'").run(lid,new Date().toISOString(),global);
            this.local=lid;
        }else{
            this.local=row.local_project_id;
            if(row.revision<lease.revision){
                this.writer=await advanceNative({...opts,projectId:this.local,target:t,baseRevision:row.revision,
                    baseHash:row.bundle_hash,requestId:'return-'+stable(sy.mappingId,global,row.revision,lease.revision)});
                const rev=await this.hub.getRevision(global,lease.revision);
                sy.db.prepare('UPDATE sync_mappings SET revision=?,bundle_hash=?,updated_at=? WHERE global_id=? AND revision=?')
                    .run(rev.revision,rev.bundleHash,new Date().toISOString(),global,row.revision);
            }else{
                need(row.revision===lease.revision,'LOCAL_REVISION_CONFLICT');
                this.writer=new NativeLeaseWriter({...opts,localProjectId:this.local,daily:true});
                await this.writer.start();
            }
        }
        this.revision=lease.revision;this.mappedTarget=t;this.lastRenew=performance.now();
        this.dirty=this.revision===0;this.lastCheckpoint=performance.now();
        await this.hooks.attach(this.writer);
        this.phase='writer';this.error=null;
    }
    async publish(){
        const row=this.sync._row(this.global);
        this.target(JSON.parse(row.target_json));
        const result=await this.sync.publishLocal({globalProjectId:this.global,lease:this.lease,
            requestId:'checkpoint-'+crypto.randomUUID(),expectedRevision:row.revision});
        this.revision=result.revision;return result;
    }
    hasOpenCapture(){
        return !!this.reader.prepare("SELECT 1 FROM captures WHERE project_id=? AND status='open' LIMIT 1").get(this.local);
    }
    async tick(){
        if(!this.writer){await this.activate();return}
        this.target(this.mappedTarget);
        if(performance.now()-this.lastRenew>=this.ttl/3){await this.writer.renew();this.lastRenew=performance.now();}
        if(this.dirty&&performance.now()-this.lastCheckpoint>=(this.cfg.checkpointMs??1000)){
            if(this.hasOpenCapture())return; // Keep renewing and retain dirty until FinishCapture.
            await this.writer.checkpoint(()=>this.publish());
            this.dirty=false;this.lastCheckpoint=performance.now();
        }
    }
    async step(){
        try{await this.tick()}catch(e){
            this.phase='blocked';this.error=/^[A-Z_]+$/.test(e.code||'')?e.code:'AUTO_START_OR_LEASE_FAILED';
            await this.hooks.detach();
            if(this.writer){await this.writer.close();this.writer=null}
        }
        return this.status();
    }
    schedule(){
        if(!['writer','waiting'].includes(this.phase)||this.closing)return;
        this.timer=setTimeout(()=>{this.hooks.enqueue(async()=>{
            if(!this.closing){await this.step();this.schedule()}
        }).catch(()=>{});},this.poll);this.timer.unref?.();
    }
    async start(){await this.hub.identity();const s=await this.step();this.schedule();return s}
    async handoff(){
        need(this.phase==='writer'&&this.writer,'WRITE_LEASE_REQUIRED');
        need(!this.hasOpenCapture(),'OPEN_CAPTURE'); // Before cancelling renewals or detaching the daily facade.
        this.closing=true;clearTimeout(this.timer);
        this.phase='draining';await this.hooks.detach();
        try{
            const released=await this.writer.handoff(()=>this.publish());
            this.writer=null;this.phase='released';
            this.sync.db.prepare("DELETE FROM sync_meta WHERE key='auto_lease_request'").run();
            return {released:released.released,revision:this.revision,globalProjectId:this.global};
        }catch(e){this.phase='blocked';this.error='HANDOFF_NOT_CONFIRMED';throw e}
    }
    async stop(){
        this.closing=true;clearTimeout(this.timer);
        try{if(this.phase==='writer')await this.handoff()}
        finally{try{if(this.writer)await this.writer.close()}finally{this.closeMapping()}}
    }
}
module.exports={NativeDailyAuto};
