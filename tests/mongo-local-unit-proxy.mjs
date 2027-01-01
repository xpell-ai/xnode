import net from 'node:net';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

/** Disposable loopback wire fault: lose the exact COMMIT request or its server reply. */
export async function commitProxy(t, primary, mode) {
  assert.match(primary, /^localhost:2717[123]$/);
  const port = Number(primary.split(':')[1]), sockets = new Set();
  let armed = false, commits = 0, replies = 0;
  const server = net.createServer(client => {
    const upstream = net.connect(port, '127.0.0.1'); sockets.add(client); sockets.add(upstream);
    client.on('error', () => {}); upstream.on('error', () => client.destroy());
    client.on('close', () => { sockets.delete(client); upstream.destroy(); });
    upstream.on('close', () => { sockets.delete(upstream); client.destroy(); });
    let requestBuffer = Buffer.alloc(0), responseBuffer = Buffer.alloc(0), commitId;
    client.on('data', chunk => {
      requestBuffer = Buffer.concat([requestBuffer, chunk]);
      while (requestBuffer.length >= 4 && requestBuffer.length >= requestBuffer.readInt32LE(0)) {
        const length = requestBuffer.readInt32LE(0), frame = requestBuffer.subarray(0, length); requestBuffer = requestBuffer.subarray(length);
        if (armed && frame.includes(Buffer.from('commitTransaction\0'))) {
          commits++; commitId = frame.readInt32LE(4);
          if (mode === 'before-server') { client.destroy(); upstream.destroy(); return; }
        }
        upstream.write(frame);
      }
    });
    upstream.on('data', chunk => {
      responseBuffer = Buffer.concat([responseBuffer, chunk]);
      while (responseBuffer.length >= 4 && responseBuffer.length >= responseBuffer.readInt32LE(0)) {
        const length = responseBuffer.readInt32LE(0), frame = responseBuffer.subarray(0, length); responseBuffer = responseBuffer.subarray(length);
        if (armed && mode === 'after-server' && frame.readInt32LE(8) === commitId) {
          replies++; client.destroy(); upstream.destroy(); return;
        }
        if (armed && mode === 'write-concern-error' && frame.readInt32LE(8) === commitId) {
          assert.equal(frame.readInt32LE(12), 2013); assert.equal(frame[20], 0);
          const reply = mongoose.mongo.BSON.deserialize(frame.subarray(21));
          assert.equal(reply.ok, 1); reply.writeConcernError = { code: 64, codeName: 'WriteConcernFailed', errmsg: 'synthetic durability acknowledgement loss' };
          const bson = Buffer.from(mongoose.mongo.BSON.serialize(reply)), altered = Buffer.alloc(21 + bson.length);
          frame.copy(altered, 0, 0, 21); altered.writeInt32LE(altered.length, 0); bson.copy(altered, 21);
          replies++; client.write(altered); continue;
        }
        client.write(frame);
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); });
  return { uri: `mongodb://127.0.0.1:${server.address().port}/?directConnection=true`, arm: () => { armed = true; },
    stats: () => ({ commits, replies }) };
}
