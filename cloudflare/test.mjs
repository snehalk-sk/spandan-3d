import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createHmac} from 'node:crypto';
import worker from './worker.mjs';
const file=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const {product}=JSON.parse(file('catalogue.json'));
const raw=new DatabaseSync(':memory:');
raw.exec(file('schema.sql'));
raw.prepare('INSERT INTO products VALUES(?,?)').run(product.id,JSON.stringify(product));
const DB={prepare(sql){
    const stmt=raw.prepare(sql);
    return {bind(...values){this.params=values;return this},params:[],
        first(){return stmt.get(...this.params)},all(){return {results:stmt.all(...this.params)}},
        run(){const r=stmt.run(...this.params);return {meta:{changes:r.changes,last_row_id:r.lastInsertRowid}}}};
},batch(stmts){return stmts.map(s=>s.run())}};
const env={DB,ADMIN_PASSWORD:crypto.randomUUID(),RAZORPAY_KEY_ID:'rzp_test_dummy123',RAZORPAY_KEY_SECRET:crypto.randomUUID()};
const origin='https://store.example';
async function call(path,body,admin=false,method=body?'POST':'GET'){
    const headers={Origin:origin};
    if(admin)headers.Authorization='Basic '+btoa('admin:'+env.ADMIN_PASSWORD);
    if(body&&!(body instanceof FormData)){headers['Content-Type']='application/json';body=JSON.stringify(body)}
    return worker.fetch(new Request(origin+'/api/'+path,{method,headers,body}),env);
}
test('catalogue and private data separation',async()=>{
    assert.equal((await call('orders')).status,403);
    assert.equal((await call('products')).status,403);
    assert.equal((await call('products/1',{},false,'PUT')).status,403);
    assert.equal((await (await call('products?public=1&limit=6')).json())[0].name,product.name);
    assert.equal((await (await call('products?public=1&id=1')).json())[0].price,499);
    const res=await call('products',{...product,published:false},true);
    assert.equal(res.status,200);
    assert.equal((await (await call('products?public=1')).json()).length,1);
    assert.equal((await (await call('products',undefined,true)).json()).length,2);
});
test('admin upload and media round trip',async()=>{
    const data=new FormData();
    data.append('mainImage',new File(['test'],'test.png',{type:'image/png'}));
    const {mainImage}=await (await call('products/upload',data,true)).json();
    assert.equal(await (await call(mainImage.slice(5))).text(),'test');
});
const order={customer:{firstName:'Test',address:'Test',city:'Pune',phone:'0000000000',pinCode:'411001'},items:[{id:1,quantity:1,color:product.colors[0]}],total:499};
test('reject stale totals and invalid variants',async()=>{
    assert.equal((await call('orders',{...order,total:1})).status,409);
    assert.equal((await call('orders',{...order,items:[{id:1,quantity:1,color:'invalid'}]})).status,400);
});
test('only a matching captured payment updates stock, once',async t=>{
    const r=await call('orders',order);
    const {order:{id}}=await r.json();
    t.mock.method(globalThis,'fetch',async url=>Response.json(url.endsWith('orders')?
        {id:'order_xyz',amount:49900,currency:'INR'}:{order_id:'order_xyz',amount:49900,currency:'INR',status:'captured'}));
    assert.equal((await call('razorpay/create-order',{orderId:id})).status,200);
    const proof={spandanOrderId:id,razorpay_order_id:'order_xyz',razorpay_payment_id:'pay_abc',razorpay_signature:'0'.repeat(64)};
    assert.equal((await call('razorpay/verify',proof)).status,403);
    proof.razorpay_signature=createHmac('sha256',env.RAZORPAY_KEY_SECRET).update('order_xyz|pay_abc').digest('hex');
    for(let i=0;i<2;i++)assert.equal((await (await call('razorpay/verify',proof)).json()).verified,true);
    assert.equal((await (await call('products?public=1')).json())[0].stock,product.stock-1);
});

test('configuration checks identify missing settings without returning credentials',async()=>{
    const config=(key,secret)=>worker.fetch(new Request(origin+'/api/razorpay/config'),{
        ...env,RAZORPAY_KEY_ID:key,RAZORPAY_KEY_SECRET:secret});
    const key=env.RAZORPAY_KEY_ID, secret=env.RAZORPAY_KEY_SECRET;
    for(const [id,value,issues] of [
        [undefined,undefined,['missing_key_id','missing_key_secret']],
        [' ',secret,['missing_key_id']],
        [key,' ',['missing_key_secret']],
        [secret,key,['invalid_key_id','invalid_key_secret']],
        [key,key,['invalid_key_secret']]
    ]){
        const response=await config(id,value);
        assert.equal(response.status,503);
        assert.deepEqual(await response.json(),{success:false,message:'Payments unavailable',issues});
    }
    assert.deepEqual(await (await config(' '+key+' ',secret+'\n')).json(),{success:true,keyId:key});
});

test('signed payment webhook alerts once, without customer data',async t=>{
    const {order:{id}}=await (await call('orders',order)).json();
    raw.prepare('UPDATE orders SET razor=? WHERE id=?').run('order_hook',id);
    const config={...env,RAZORPAY_WEBHOOK_SECRET:crypto.randomUUID(),TELEGRAM_BOT_TOKEN:'123:dummy',TELEGRAM_CHAT_ID:'456'};
    const sent=[];
    t.mock.method(globalThis,'fetch',async(url,opts)=>{
        sent.push(JSON.parse(opts.body));return Response.json({ok:true});
    });
    const hook=(amount,valid=true)=>{
        const body=JSON.stringify({event:'payment.captured',payload:{payment:{entity:{
            status:'captured',currency:'INR',amount,id:'pay_hook',order_id:'order_hook'}}}});
        const sig=createHmac('sha256',valid?config.RAZORPAY_WEBHOOK_SECRET:'wrong').update(body).digest('hex');
        return worker.fetch(new Request(origin+'/api/razorpay/webhook',{method:'POST',body,headers:{'X-Razorpay-Signature':sig}}),config);
    };
    assert.equal((await hook(49900,false)).status,403);
    assert.equal((await hook(1)).status,400);
    assert.equal(sent.length,0);
    for(let i=0;i<2;i++)assert.equal((await hook(49900)).status,200);
    assert.equal(sent.length,1);
    assert.equal(sent[0].chat_id,'456');
    const link=new URL(sent[0].reply_markup.inline_keyboard[0][0].url);
    assert.equal(link.pathname,'/server/admin/dashboard.html');
    assert.equal(link.searchParams.get('order'),JSON.parse(raw.prepare('SELECT doc FROM orders WHERE id=?').get(id).doc).orderNumber);
    assert.equal((await worker.fetch(new Request(link),env)).status,401);
    assert.match(sent[0].text,/₹499/);
    assert.match(sent[0].text,/Customer: Test\nPhone: 0000000000\nDelivery: Test, Pune, 411001/);
    assert.equal(sent[0].protect_content,true);
});

test('Telegram test requires admin and explicit same-origin POST',async t=>{
    let n=0;
    t.mock.method(globalThis,'fetch',async url=>{if(url.endsWith('getMe'))return Response.json({ok:true,result:{username:'Spandanordersbot',id:123}});n++;return Response.json({ok:true})});
    const url=origin+'/api/telegram-test';
    const config={...env,TELEGRAM_BOT_TOKEN:'123:dummy',TELEGRAM_CHAT_ID:'456'};
    const headers={Authorization:'Basic '+btoa('admin:'+env.ADMIN_PASSWORD)};
    assert.equal((await call('telegram-test',{})).status,401);
    assert.equal((await worker.fetch(new Request(url,{headers}),config)).status,200);
    assert.equal((await worker.fetch(new Request(url,{method:'POST',headers}),config)).status,403);
    assert.equal(n,0);
    const result=await worker.fetch(new Request(url,{method:'POST',headers:{...headers,Origin:origin}}),config);
    assert.match(await result.text(),/Telegram accepted/);
    assert.equal(n,1);
});

test('Telegram form checks password even when a browser cached Basic credentials',async t=>{
    let n=0;
    t.mock.method(globalThis,'fetch',async url=>{if(url.endsWith('getMe'))return Response.json({ok:true,result:{username:'Spandanordersbot',id:123}});n++;return Response.json({ok:true})});
    const url=origin+'/api/telegram-test';
    const config={...env,telegram:'123:dummy',TELEGRAM_CHAT_ID:'456'};
    const post=password=>worker.fetch(new Request(url,{method:'POST',headers:{Origin:origin,Authorization:'Basic '+btoa('admin:'+env.ADMIN_PASSWORD)},body:new URLSearchParams({password})}),config);
    assert.equal((await worker.fetch(new Request(url),{...config,ADMIN_PASSWORD:'short'})).status,503);
    assert.equal((await post('incorrect-password')).status,403);
    assert.equal(n,0);
    assert.equal((await post(env.ADMIN_PASSWORD)).status,200);
    assert.equal(n,1);
    assert.equal((await worker.fetch(new Request(origin+'/admin'),config)).status,401);
});

test('Telegram setup identifies missing secrets separately after login',async()=>{
    const headers={Origin:origin,Authorization:'Basic '+btoa('admin:'+env.ADMIN_PASSWORD)};
    for(const [settings,expected,absent] of [
        [{telegram:'123:dummy'},'Chat ID missing','Bot token missing'],
        [{TELEGRAM_CHAT_ID:'456'},'Bot token missing','Chat ID missing']
    ]){
        const result=await worker.fetch(new Request(origin+'/api/telegram-test',{method:'POST',headers}),{...env,...settings});
        const html=await result.text();
        assert.ok(html.includes(expected)&&!html.includes(absent));
        assert.doesNotMatch(html,/123:dummy|456/);
    }
});

test('Telegram diagnostics distinguish credentials and destination without exposing private data',async t=>{
    const {checkDelivery}=await import('./alerts.mjs');
    const config={telegram:'123:dummy',TELEGRAM_CHAT_ID:'456'};
    let status=401,bot='OtherBot';
    t.mock.method(globalThis,'fetch',async url=>url.endsWith('getMe')&&status!==401?
        Response.json({ok:true,result:{username:bot,id:123}}):
        Response.json({ok:false,description:'private'},{status}));
    assert.match(await checkDelivery(config),/Token rejected/);
    status=400;
    assert.match(await checkDelivery(config),/Different bot/);
    bot='Spandanordersbot';
    assert.match(await checkDelivery({...config,TELEGRAM_CHAT_ID:'123'}),/bot ID/);
    for(const [code,re] of [[400,/destination/],[403,/blocked/],[429,/rate limit/],[502,/unavailable/]]){
        status=code;
        const result=await checkDelivery(config);
        assert.match(result,re);
        assert.doesNotMatch(result,/private|dummy|456/);
    }
});

test('Telegram uses manual redirects and never forwards the token or prints transport errors',async t=>{
    const {checkDelivery}=await import('./alerts.mjs');
    const config={telegram:'123:dummy',TELEGRAM_CHAT_ID:'456'};
    let calls=0;
    t.mock.method(globalThis,'fetch',async(url,options)=>{
        calls++;
        assert.equal(options.redirect,'manual');
        assert.equal(options.method,'GET');
        if(calls===1)return new Response(null,{status:302});
        throw new TypeError(url);
    });
    assert.match(await checkDelivery(config),/redirect blocked/);
    assert.equal(await checkDelivery(config),'Request error during getMe. No message sent.');
    assert.equal(calls,2);
});

test('closed checkout after failed attempt sends only one private alert and allows later confirmation',async t=>{
    const {order:created}=await (await call('orders',order)).json();
    const proof={orderId:created.id,receipt:created.orderNumber,gatewayOrder:'order_closed'};
    const config={...env,TELEGRAM_BOT_TOKEN:'123:dummy',TELEGRAM_CHAT_ID:'456'};
    raw.prepare('UPDATE orders SET razor=? WHERE id=?').run(proof.gatewayOrder,created.id);
    let status='authorized';
    const sent=[];
    t.mock.method(globalThis,'fetch',async(url,opts)=>{
        if(url.includes('api.telegram.org')){sent.push(JSON.parse(opts.body));return Response.json({ok:true})}
        return Response.json({count:1,items:[{status,order_id:proof.gatewayOrder}]});
    });
    const close=()=>worker.fetch(new Request(origin+'/api/razorpay/dismiss',{method:'POST',
        headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(proof)}),config);
    await close();assert.equal(sent.length,0);
    status='failed';await close();await close();
    assert.equal(sent.length,1);assert.match(sent[0].text,/Closed after a failed payment/);
    assert.match(sent[0].text,/Customer: Test\nPhone: 0000000000\nDelivery: Test, Pune, 411001/);
    assert.equal(sent[0].protect_content,true);
    assert.equal(JSON.parse(raw.prepare('SELECT doc FROM orders WHERE id=?').get(created.id).doc).orderStatus,'Cancelled');
});

test('COD charges half and only an admin can settle the remaining cash after capture',async t=>{
 assert.equal((await call('orders',{...order,paymentMethod:'COD50'})).status,409);
 // A pre-existing COD order can still complete.
 const {order:{id}}=await (await call('orders',order)).json();
 raw.prepare("UPDATE orders SET doc=json_set(doc,'$.paymentMethod','COD50') WHERE id=?").run(id);
 const settle=admin=>call('orders/'+id+'/payment',{paymentStatus:'Paid'},admin,'PATCH');
 const status=()=>JSON.parse(raw.prepare('SELECT doc FROM orders WHERE id=?').get(id).doc).paymentStatus;
 assert.equal((await settle(true)).status,409);
 let amount=1;
 t.mock.method(globalThis,'fetch',async(url,opts)=>{
   if(url.endsWith('/orders')){
     assert.equal(JSON.parse(opts.body).amount,24950);
     return Response.json({id:'order_cod',amount:24950,currency:'INR'});
   }
   return Response.json({order_id:'order_cod',amount,currency:'INR',status:'captured'});
 });
 assert.equal((await call('razorpay/create-order',{orderId:id,amount:1})).status,200);
 const proof={spandanOrderId:id,razorpay_order_id:'order_cod',razorpay_payment_id:'pay_cod',razorpay_signature:createHmac('sha256',env.RAZORPAY_KEY_SECRET).update('order_cod|pay_cod').digest('hex')};
 assert.equal((await call('razorpay/verify',proof)).status,409);
 amount=24950;
 assert.equal((await call('razorpay/verify',proof)).status,200);
 assert.equal(status(),'Part paid');
 assert.equal((await settle(false)).status,403);
 assert.equal((await settle(true)).status,200);
 assert.equal(status(),'Paid');
 assert.equal((await settle(true)).status,409);
});

test('track requires matching phone and returns only status, shipping is free',async()=>{
 const {order:created}=await (await call('orders',order)).json();
 const saved=JSON.parse(raw.prepare('SELECT doc FROM orders WHERE id=?').get(created.id).doc);
 assert.deepEqual([saved.subtotal,saved.shipping,saved.total],[499,0,499]);
 const data={orderNumber:created.orderNumber,phone:'+91 00000 00000'};
 assert.equal((await call('track',{...data,phone:'1111111111'})).status,404);
 assert.deepEqual(await (await call('track',data)).json(),{paymentStatus:'Pending',orderStatus:'Pending'});
 assert.equal((await call('orders',{...order,total:598})).status,409);
});
test('mobile exit fallback verifies unpaid checkout once and preserves pending status',async()=>{
 const old=global.fetch,alerts=[];
 try{
  for(const id of ['left','payment','early','done']){
   raw.prepare('INSERT INTO orders VALUES(?,?,?,?)').run(id,JSON.stringify({items:[],orderNumber:id,total:499,orderStatus:'Pending',paymentStatus:'Pending',remindAt:Date.now()+(id==='early'?900000:-10000)}),id,id==='done'?'paid':null);
  }
  global.fetch=async(url,opt)=>{
   if(url.includes('telegram.org')){alerts.push(JSON.parse(opt.body).text);return Response.json({ok:true})}
   const items=url.includes('/payment/')?[{order_id:'payment',status:'authorized'}]:[];
   return Response.json({items,count:items.length});
  };
  const config={...env,TELEGRAM_CHAT_ID:'1234',TELEGRAM_BOT_TOKEN:'123:dummy'};
  await worker.scheduled({},config);await worker.scheduled({},config);
  assert.equal(alerts.length,1);assert.match(alerts[0],/Payment pending.*\nleft/);
  assert.equal(JSON.parse(raw.prepare("SELECT doc FROM orders WHERE id='left'").get().doc).orderStatus,'Pending');
 }finally{global.fetch=old}
});
