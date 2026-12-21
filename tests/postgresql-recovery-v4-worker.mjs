import {randomUUID} from 'node:crypto';
import {createPostgreSQLRuntime,_x} from '../dist/index.js';
import {XEntityManager} from '../dist/XEntityManager/XEntityManager.js';
const {config,options,definitions,effect}=JSON.parse(process.env.XPELL_PG75_ACTOR),handle=createPostgreSQLRuntime(config);let owner;
try{const manager=new XEntityManager({_provider_runtime_context:{_work_folder:'/private/tmp',_postgresql:handle}});await _x.loadModuleAsync(manager);
 for(const d of definitions){const r=await _x.execute({_module:'entity-manager',_op:'register',_params:{_app_id:'pg73',_env:'test',_entity:d}});if(!r._ok)throw Error('E_ACTOR_REGISTER');}
 owner=await manager.acquirePostgreSQLStoreOwner(options);const bound=await manager.bindLocalUnit({_app_id:'pg73',_env:'test',_entities:[{_entity:'effects',_write:true}],_durability_contract:'provider-neutral-v1',_owner_context:owner._context});const id=randomUUID(),r=await bound.commit({_unit_id:randomUUID(),_records:[{_entity:'effects',_id:id,_expect:null,_create:{_id:id,key:id,amount:19,...effect}}]});if(!r._ok)throw Error('E_ACTOR_COMMIT');
 process.send({ok:true,epoch:owner._ownership._epoch});
}catch(e){process.send({ok:false,code:e._code??e.message});}finally{await owner?.close();await handle.close();process.disconnect();}
