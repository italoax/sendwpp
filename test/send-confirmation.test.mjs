import test from 'node:test';
import assert from 'node:assert/strict';
import { sendWithConfirmation } from '../src/send-confirmation.js';
import { createApp } from '../src/app.js';

test('registers the ACK before sending and keeps the message available for retry receipts while waiting', async () => {
  const calls=[];let acknowledge,id,remembered=false,finished=false;
  const socket={user:{id:'5511999999999@s.whatsapp.net'},
    waitForMessage(messageId,timeout){id=messageId;calls.push('wait');assert.equal(timeout,20000);return new Promise(resolve=>acknowledge=resolve);},
    async sendMessage(jid,payload,options){calls.push('send');assert.equal(options.messageId,id);return {key:{id},message:{conversation:payload.text}};},
  };
  const pending=sendWithConfirmation(socket,'5511888888888@s.whatsapp.net',{text:'Renovado'},()=>remembered=true).then(result=>{finished=true;return result;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(finished,false);assert.equal(remembered,true);assert.deepEqual(calls,['wait','send']);
  acknowledge({tag:'ack',attrs:{class:'message',id}});
  assert.equal((await pending).confirmed,true);assert.deepEqual(calls,['wait','send']);
});
test('pending, failed or mismatched ACKs never become confirmed and are not resent', async () => {
  for(const kind of ['missing','timeout','wrong-id','wrong-class','rejected']) {
    let sends=0;
    const socket={user:{id:'5511999999999@s.whatsapp.net'},
      async waitForMessage(id){
        if(kind==='timeout')throw Error('timeout');
        if(kind==='missing')return undefined;
        return {tag:'ack',attrs:{id:kind==='wrong-id'?'another-message':id,class:kind==='wrong-class'?'receipt':'message',...(kind==='rejected'?{error:'479'}:{})}};
      },
      async sendMessage(_jid,_payload,{messageId}){sends++;return {key:{id:messageId},message:{conversation:'Renovado'}};},
    };
    const result=await sendWithConfirmation(socket,'destination',{text:'Renovado'});
    assert.equal(result.ok,false,kind);assert.equal(result.confirmed,false,kind);assert.equal(sends,1);
    assert.equal(result.pending,kind!=='rejected',kind);
    assert.equal(result.retrySafe,kind==='rejected',kind);
  }
});
test('API distinguishes confirmed, unconfirmed and rejected sends for text, media and audio', async t => {
  let result;
  const manager={sendText:async()=>result,sendMedia:async()=>result};
  const server=createApp({manager,apiToken:'test-only-token'}).listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  for(const [state,status] of [[{ok:true,confirmed:true,messageId:'id'},200],[{ok:false,confirmed:false,pending:true,messageId:'id'},202],[{ok:false,pending:false,error:'Recusado'},422]]) {
    result=state;
    for(const path of ['/api/messages/send','/api/messages/send/media','/api/messages/send/audio-forward']) {
      const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer test-only-token'},body:JSON.stringify({session:'owner',number:'5511999999999',body:'Renovado',mediaUrl:'https://example.test/image.png'})});
      assert.equal(response.status,status);assert.deepEqual(await response.json(),state);
    }
  }
});
