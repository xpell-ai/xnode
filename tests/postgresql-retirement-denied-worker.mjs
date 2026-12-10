import net from 'node:net';
import {verifyPostgreSQLSourceRetirement} from '../dist/index.js';
const original=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(){throw Error('SYNTHETIC_NATIVE_NETWORK_POLICY_DENIAL');};
try {
 let code;
 try{await verifyPostgreSQLSourceRetirement(JSON.parse(process.env.XPELL_PG75_RETIREMENT));}
 catch(error){code=error._code;}
 // Observe asynchronous cleanup errors before reporting the API outcome.
 await new Promise(resolve=>setTimeout(resolve,100));
 process.send({ok:code==='E_ENTITY_POSTGRESQL_SOURCE_RETIREMENT',code});
}finally{net.Socket.prototype.connect=original;process.disconnect();}
