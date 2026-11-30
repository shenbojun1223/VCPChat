'use strict';
// Trusted host only. Never forward raw method names from MCP, UI or tool arguments.
// Explicit pilot DB + workspace; no registration with the running JS store.
const { ProjectServiceClient } = require('./serviceClient');
const { WriterGate } = require('./projectWriteGate');
const { performance } = require('node:perf_hooks');
const FILE = new Set(['edit.execute','file.execute','store.addTodos','store.updateTodo','store.removeTodo']);
class NativeLeaseWriter {
    #gate; #wire; #hub; #lease; #ttl; #local; #sealed = false; #renewing = null;
    constructor({ hub, lease, localProjectId, ttlMs, dbPath, configPath, binaryPath, firstReceive = null, returnUpdate = null }) {
        if (!hub || !lease || lease.holder !== hub.deviceId || !localProjectId ||
            !Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 300000) throw Error('INVALID_LEASE_BINDING');
        if (firstReceive && returnUpdate) throw Error('CONFLICTING_RECEIVE_MODES');
        let update;
        this.#hub = hub; this.#lease = lease; this.#ttl = ttlMs; this.#local = localProjectId;
        this.#gate = new WriterGate({safetyMs:200});
        this.#wire = new ProjectServiceClient({dbPath, configPath, binaryPath, onChallenge: async (challenge, alive) => {
            const checkOpen = () => { if (this.#sealed || !alive()) throw Error('WRITER_CLOSING'); };
            let began = performance.now(), confirmed = await this.#confirmed();
            checkOpen();
            if (returnUpdate) {
                if (challenge.advanceVersion !== 1 || confirmed.revision!==lease.revision) throw Error('RETURN_GRANT_OR_VERSION');
                update=returnUpdate.prepare(challenge.returnPending===true,()=>{checkOpen();
                    if(performance.now()>=began+this.#ttl-200)throw Error('RETURN_LEASE_EXPIRED');});
                return {...this.#grant(confirmed),revision:confirmed.revision,returnUpdate:update};
            }
            let received;
            if (firstReceive) {
                if (challenge.firstReceiveVersion !== 1) throw Error('NATIVE_RECEIVER_UPGRADE_REQUIRED');
                if (confirmed.revision !== lease.revision) throw Error('RECEIVE_REVISION_CHANGED');
                const guard = () => {
                    checkOpen();
                    if (performance.now() >= began + this.#ttl - 200) throw Error('RECEIVE_LEASE_EXPIRED');
                };
                received = firstReceive.prepare(confirmed, guard);
                began = performance.now(); confirmed = await this.#confirmed();
                guard();
                if (confirmed.revision !== lease.revision) throw Error('RECEIVE_REVISION_CHANGED');
                firstReceive.verify(guard);
            }
            this.#gate.grant(confirmed,began,this.#ttl);
            return { ...this.#grant(confirmed), ...(received ? {revision:confirmed.revision,firstReceive:received} : {}) };
        }, onReturnReserved: returnUpdate ? async (msg,alive) => {
            if (!update || msg.requestId!==update.stamp.requestId || msg.planHash!==update.stamp.planHash ||
                typeof msg.alreadyCommitted!=='boolean') throw Error('RETURN_JOB_CHANGED');
            let began=performance.now();
            const guard=()=>{
                if (this.#sealed || !alive() || performance.now()>=began+this.#ttl-200) throw Error('RETURN_LEASE_EXPIRED');
            };
            const refresh=async()=>{
                const confirmed=await this.#confirmed();guard();
                if (confirmed.revision!==lease.revision) throw Error('RETURN_REVISION_CHANGED');
                return confirmed;
            };
            await refresh();
            if(!msg.alreadyCommitted) returnUpdate.install(guard);
            guard();began=performance.now();const confirmed=await refresh();
            if(!msg.alreadyCommitted) returnUpdate.verify(guard);
            guard();this.#gate.grant(confirmed,began,this.#ttl);
            return {...this.#grant(confirmed),revision:confirmed.revision,requestId:msg.requestId,planHash:msg.planHash};
        } : null });
    }
    #grant(l) { return {local:this.#local,hub:this.#hub.hubId,global:l.projectId,holder:l.holder,fence:l.fence,ttlMs:this.#ttl}; }
    async #confirmed() {
        const prev=this.#lease, next=await this.#hub.renewLease({...prev,ttlMs:this.#ttl});
        if(next.projectId!==prev.projectId || next.fence!==prev.fence || next.leaseId!==prev.leaseId || next.holder!==prev.holder) throw Error('STALE_RENEWAL');
        return next;
    }
    start(){return this.#wire.start();}
    get pid(){return this.#wire.child?.pid ?? null;}
    write(method,params){
        if(this.#sealed || !FILE.has(method) || params?.projectId!==this.#local) return Promise.reject(Error('WRITE_SCOPE'));
        return this.#gate.run(()=>this.#wire.request(method,params));
    }
    // Called by the host's existing renewal schedule; never start a competing timer.
    renew(){
        if(this.#sealed) return Promise.reject(Error('WRITER_CLOSING'));
        if(this.#renewing) return this.#renewing;
        this.#renewing=this.#gate.run(async()=>{
            const {sequence}=await this.#wire.request('host.renewStart');
            const began=performance.now(), confirmed=await this.#confirmed();
            this.#gate.assert();
            await this.#wire.request('host.renewFinish',{...this.#grant(confirmed),sequence});
            this.#gate.assert();this.#gate.grant(confirmed,began,this.#ttl);this.#lease=confirmed;
        }).catch(e=>{this.#gate.lose();throw e}).finally(()=>{this.#renewing=null});
        return this.#renewing;
    }
    async handoff(checkpoint) {
        if(this.#sealed || typeof checkpoint!=='function') throw Error('INVALID_HANDOFF');
        this.#sealed=true;
        try {
            await this.#gate.drain();
            await this.#wire.close(); await this.#wire.exitPromise;
            // An uncertain write may still have durable work. Caller must reconcile and
            // publish a consistent revision here; a failed checkpoint must NOT release.
            await checkpoint();
            const released=await this.#hub.releaseLease(this.#lease);
            this.#gate.close();return released;
        } catch(e){this.#gate.lose();throw e;}
    }
    async close(){this.#sealed=true;this.#gate.close();await this.#wire.close();await this.#wire.exitPromise;}
}
module.exports={NativeLeaseWriter};
