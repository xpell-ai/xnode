import {createPostgreSQLRuntime,_x,inspectPostgreSQLStore} from '../dist/index.js';
import {XEntityManager} from '../dist/XEntityManager/XEntityManager.js';
const input=JSON.parse(process.env.XPELL_PG75_ACTOR),handle=createPostgreSQLRuntime(input.config);
let owner;
try {
 const manager=new XEntityManager({_provider_runtime_context:{_work_folder:'/private/tmp',_postgresql:handle}});await _x.loadModuleAsync(manager);
 for(const definition of input.definitions){const r=await _x.execute({_module:'entity-manager',_op:'register',_params:{_app_id:input.options._app_id,_env:input.options._env,_entity:definition}});if(!r._ok)throw Error('registration');}
 owner=await manager.acquirePostgreSQLStoreOwner(input.options);const pause=await owner.quiesce();
 const inspecting=inspectPostgreSQLStore({_connection:input.config._connections.primary,_owner:owner,_pause:pause,_entities:input.entities});
 const closing=owner.close();let timer;
 const outcomes=await Promise.race([Promise.allSettled([inspecting,closing]),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('native cancellation deadline')),2000);})]);clearTimeout(timer);
 if(outcomes[0].status!=='rejected'||outcomes[1].status!=='fulfilled')throw Error('incorrect cancellation outcome');
 await handle.close();process.send({ok:true});process.disconnect();
}catch(error){process.send({ok:false,error:error._code??error.message});process.exit(1);}
