import {notify,checkDelivery,botToken} from './alerts.mjs';
const json=(body,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
function check(ok,message='Invalid request',status=400){
    if(!ok) throw Object.assign(new Error(message),{status});
}
const now=()=>new Date().toISOString();
const encoder=new TextEncoder();
const uuid=()=>crypto.randomUUID();
const slots=['home-hero','home-idols','home-custom','about-main'];

function configured(env){
    return env.ADMIN_PASSWORD?.length>=16 && /^[ -~]+$/.test(env.ADMIN_PASSWORD);
}
async function isAdmin(request,env){
    if(!env.ADMIN_PASSWORD||env.ADMIN_PASSWORD.length<16)return false;
    const given=request.headers.get('Authorization')||'';
    if(/[^\x00-\xff]/.test(env.ADMIN_PASSWORD))return false;
    const expected='Basic '+btoa('admin:'+env.ADMIN_PASSWORD);
    const digest=async s=>new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(s)));
    const [a,b]=await Promise.all([digest(given),digest(expected)]);
    let diff=0;
    for(let i=0;i<a.length;i++)diff|=a[i]^b[i];
    return diff===0;
}
async function payload(req){
    check(req.headers.get('content-type')?.includes('application/json'));
    const raw=await req.text();
    check(raw.length<100000,'Request too large',413);
    try{return JSON.parse(raw)}catch{check(false)}
}
async function upload(db,file){
    check(file?.size>0 && file.size<=20*1024*1024 && /^((image\/(png|webp|jpeg))|video\/(mp4|webm))$/.test(file.type),'Choose a JPG, PNG, WebP, MP4 or WebM under 20 MB');
    const key=uuid(), parts=[],size=512*1024;
    for(let i=0;i<file.size;i+=size){
        parts.push(db.prepare('INSERT INTO media VALUES(?,?,?,?)').bind(key,i/size,file.type,await file.slice(i,i+size).arrayBuffer()));
    }
    await db.batch(parts);
    return '/api/media/'+key;
}
function clean(value){
    check(typeof value==='string'&&value.length<=500&&!/[<>\x00-\x1f]/.test(value),'Please check your contact details');
    return value.trim();
}
// Never send an unexpected value in the public checkout key field.
function razorpayConfig(env) {
    const key = typeof env.RAZORPAY_KEY_ID === 'string' ? env.RAZORPAY_KEY_ID.trim() : '';
    const secret = typeof env.RAZORPAY_KEY_SECRET === 'string' ? env.RAZORPAY_KEY_SECRET.trim() : '';
    const issues = [];
    if (!key) issues.push('missing_key_id');
    else if (!/^rzp_(test|live)_[a-zA-Z0-9]+$/.test(key)) issues.push('invalid_key_id');
    if (!secret) issues.push('missing_key_secret');
    else if (/^rzp_(test|live)_/.test(secret) || /\s/.test(secret)) issues.push('invalid_key_secret');
    return {key,secret,issues};
}
async function submit(req,db,env){
    check(!razorpayConfig(env).issues.length,'Online payment is not enabled. Please contact the store.',503);
    const input=await payload(req),customer={};
    check(input.paymentMethod!=='COD50','COD is paused. Refresh checkout to pay online.',409);
    for(const key of ['firstName','lastName','phone','email','address','city','pinCode','state','country']){
        customer[key]=clean(String(input.customer?.[key]??'').replace(/[\r\n]/g,' '));
    }
    customer.name=(customer.firstName+' '+customer.lastName).trim();
    check(customer.name&&customer.address&&customer.city&&customer.phone&&customer.pinCode,'Please complete your delivery details');
    check(Array.isArray(input.items)&&input.items.length>0&&input.items.length<=30);
    const items=[],counts=new Map();
    let amount=0;
    for(const line of input.items){
        const id=Number(line.id),quantity=line.quantity;
        check(Number.isSafeInteger(id)&&Number.isInteger(quantity)&&quantity>0&&quantity<=99);
        const row=await db.prepare('SELECT doc FROM products WHERE id=?').bind(id).first();
        check(row,'Product unavailable',409);
        const p=JSON.parse(row.doc),color=clean(line.color||'');
        counts.set(id,(counts.get(id)||0)+quantity);
        check(p.published!==false && p.stock>=counts.get(id),'Product unavailable or insufficient stock',409);
        const choices=(p.colors||[]).map(c=>{
            if(typeof c!=='string')return c.name;
            try{return JSON.parse(c).name||c}catch{return c}
        });
        check(choices.length?choices.includes(color):!color,'Check your selected colour');
        const subtotal=Math.round(p.price*100)*quantity;
        amount+=subtotal;
        items.push({id,quantity,name:p.name,price:p.price,color,subtotal:subtotal/100});
    }
    const shipping=0;
    check(Number.isSafeInteger(amount)&&amount>0&&amount===Math.round(input.total*100),'Prices changed. Refresh your cart.',409);
    const id=uuid(), orderNumber='SP-'+id.slice(0,18);
    const order={id,orderNumber,customer,items,subtotal:amount/100,shipping,total:amount/100,
        paymentMethod:input.paymentMethod==='COD50'?'COD50':'Razorpay',paymentStatus:'Pending',orderStatus:'Pending',orderType:'Product',createdAt:now()};
    await db.prepare('INSERT INTO orders(id,doc) VALUES(?,?)').bind(id,JSON.stringify(order)).run();
    return json({success:true,order:{id,orderNumber}});
}
function charge(order){
    const paise=Math.round(order.total*100);
    return order.paymentMethod==='COD50'?Math.ceil(paise/2):paise;
}
async function payment(req,db,env,action,ctx){
    const {key,secret,issues}=razorpayConfig(env);
    if(issues.length) {
        return json({success:false,message:'Payments unavailable',...(action==='config'?{issues}:{})},503);
    }
    if(action==='config')return json({success:true,keyId:key});
    check(req.method==='POST');
    const data=await payload(req),id=data.orderId||data.spandanOrderId;
    const row=await db.prepare('SELECT * FROM orders WHERE id=?').bind(id||'').first();
    check(row,'Unknown order',404);
    const order=JSON.parse(row.doc), amount=charge(order);
    const call=async(path,body)=>{
        const response=await fetch('https://api.razorpay.com/v1/'+path,{
            headers:{Authorization:'Basic '+btoa(key+':'+secret),'Content-Type':'application/json'},
            method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,redirect:'manual'});
        check(response.ok,'Payment provider unavailable. Please contact the store.',502);
        return response.json();
    };
    if(action==='dismiss'){
        check(row.razor && row.razor===data.gatewayOrder && order.orderNumber===data.receipt);
        if(row.paid||order.orderStatus!=='Pending'||order.paymentStatus!=='Pending')return json({ignored:true});
        const {items,count}=await call('orders/'+row.razor+'/payments');
        if(!Array.isArray(items)||count!==items.length||
            items.some(p=>p.order_id!==row.razor||p.status!=='failed'||p.captured))return json({ignored:true});
        const changed=await db.prepare(`UPDATE orders SET doc=json_set(doc,'$.orderStatus','Cancelled','$.paymentStatus',?)
            WHERE id=? AND paid IS NULL AND json_extract(doc,'$.orderStatus')='Pending'
            AND json_extract(doc,'$.paymentStatus')='Pending'`).bind(items.length?'Failed':'Pending',id).run();
        if(changed.meta.changes===1 && !order.reminded){
            const task=notify(env,order,items.length?'failed':'unpaid').catch(()=>console.error('Checkout alert failed'));
            if(ctx)ctx.waitUntil(task);else await task;
        }
        return json({success:true});
    }
    if(action==='create-order'){
        check(!row.paid&&!row.razor,'Payment already started',409);
        const remote=await call('orders',{amount,currency:'INR',receipt:order.orderNumber});
        check(remote.id&&remote.amount===amount&&remote.currency==='INR');
        const saved=await db.prepare("UPDATE orders SET razor=?,doc=json_set(doc,'$.remindAt',?) WHERE id=? AND razor IS NULL").bind(remote.id,Date.now()+900000,id).run();
        check(saved.meta.changes===1,'Payment already started',409);
        return json({success:true,order:{id:remote.id,amount,currency:'INR'}});
    }
    const {razorpay_order_id:remoteId,razorpay_payment_id:pid,razorpay_signature:sig}=data;
    check(action==='verify'&&row.razor&&row.razor===remoteId&&/^pay_[a-zA-Z0-9]+$/.test(pid)&&/^[a-f0-9]{64}$/i.test(sig));
    const signingKey=await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
    const bytes=Uint8Array.from(sig.match(/../g),v=>parseInt(v,16));
    check(await crypto.subtle.verify('HMAC',signingKey,bytes,encoder.encode(row.razor+'|'+pid)),'Invalid signature',403);
    if(row.paid===pid)return json({verified:true});
    const captured=await call('payments/'+pid);
    check(captured.order_id===row.razor&&captured.amount===amount&&captured.currency==='INR'&&captured.status==='captured','Payment not confirmed',409);
    return confirmPayment(env,ctx,id,pid,order);
}

async function confirmPayment(env,ctx,id,pid,order){
    const saved=await env.DB.prepare("UPDATE orders SET paid=?,doc=json_set(doc,'$.paymentStatus',?,'$.orderStatus','Confirmed','$.paymentId',?) WHERE id=? AND paid IS NULL").bind(pid,order.paymentMethod==='COD50'?'Part paid':'Paid',pid,id).run();
    if(saved.meta.changes===1){
        const delivery=notify(env,order).catch(()=>console.error('Telegram alert failed'));
        if(ctx)ctx.waitUntil(delivery);
        else await delivery;
    }
    return json({success:true,verified:true});
}

async function webhook(req,env,ctx){
    const secret=env.RAZORPAY_WEBHOOK_SECRET;
    check(secret&&req.method==='POST','Unavailable',404);
    const sig=req.headers.get('X-Razorpay-Signature')||'';
    check(/^[a-f0-9]{64}$/i.test(sig),'Invalid signature',403);
    const raw=await req.arrayBuffer();
    const key=await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
    const bytes=Uint8Array.from(sig.match(/../g),v=>parseInt(v,16));
    check(await crypto.subtle.verify('HMAC',key,bytes,raw),'Invalid signature',403);
    const event=JSON.parse(new TextDecoder().decode(raw));
    const p=event.payload?.payment?.entity;
    if(event.event!=='payment.captured'||!p?.order_id)return json({ignored:true});
    const row=await env.DB.prepare('SELECT id,doc,paid FROM orders WHERE razor=?').bind(p.order_id).first();
    if(!row||row.paid)return json({ignored:true});
    const order=JSON.parse(row.doc);
    check(p.status==='captured'&&p.currency==='INR'&&p.amount===charge(order)&&/^pay_[a-zA-Z0-9]+$/.test(p.id));
    return confirmPayment(env,ctx,row.id,p.id,order);
}

const trackingPhone=value=>String(value??'').replace(/[ ()-]/g,'').replace(/^\+?91(?=\d{10}$)/,'');
async function route(req,env,ctx){
    const url=new URL(req.url), db=env.DB, path=url.pathname, method=req.method;
    if(path==='/api/razorpay/webhook')return webhook(req,env,ctx);
    const get=method==='GET';
    if(!get)check(req.headers.get('Origin')===url.origin,'Invalid origin',403);
    if(path==='/api/track'&&method==='POST'){
        const input=await payload(req);
        const number=String(input.orderNumber||'').trim(),phone=trackingPhone(input.phone);
        const missing='Check the order number and checkout phone number.';
        check(/^SP-[a-f0-9-]{18}$/.test(number)&&/^\d{10}$/.test(phone),missing,404);
        const row=await db.prepare("SELECT json_extract(doc,'$.customer.phone') phone,json_extract(doc,'$.paymentStatus') paymentStatus,json_extract(doc,'$.orderStatus') orderStatus FROM orders WHERE json_extract(doc,'$.orderNumber')=? LIMIT 1").bind(number).first();
        check(row&&trackingPhone(row.phone)===phone,missing,404);
        return json({orderStatus:row.orderStatus,paymentStatus:row.paymentStatus});
    }
    if(path==='/')return env.ASSETS.fetch(new Request(new URL('/index.html',url),req));
    const [,,resource,id,action]=path.split('/');
    const admin=await isAdmin(req,env);
    if(path==='/api/telegram-test'||path==='/admin'||path.startsWith('/server/admin/')){
        if(path==='/api/telegram-test'){
            const page=(body,status=200)=>new Response('<!doctype html><meta name="viewport" content="width=device-width"><title>Spandan alerts</title><h2>Spandan · Telegram connection check</h2>'+body,{status,headers:{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; form-action 'self'"}});
            const form='<form method="post"><label>Admin password<br><input name="password" type="password" autocomplete="current-password" required minlength="16"></label><p><button>Send test alert</button></p></form><p>No order or payment will be created.</p>';
            if(get){
                if(!configured(env))return page('Reset ADMIN_PASSWORD in Cloudflare Production. Use at least 16 English letters, numbers or symbols and click Deploy.',503);
                return page(form);
            }
            check(method==='POST');
            if(req.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')){
                const password=(await req.formData()).get('password');
                if(typeof password!=='string'||!/^[ -~]{16,}$/.test(password)||
                   !await isAdmin({headers:new Headers({Authorization:'Basic '+btoa('admin:'+password)})},env))
                    return page('<p>Password did not match. Check the deployed ADMIN_PASSWORD.</p>'+form,403);
            }else if(!admin)return new Response('Admin sign-in required',{status:401});
            const token=botToken(env),chat=env.TELEGRAM_CHAT_ID?.trim();
            const issues=[];
            if(!token)issues.push('Bot token missing. Add TELEGRAM_BOT_TOKEN in Cloudflare Production.');
            else if(!/^\d+:[\w-]+$/.test(token))issues.push('Bot token format incorrect. Copy only the full token from BotFather into TELEGRAM_BOT_TOKEN.');
            if(!chat)issues.push('Chat ID missing. Add TELEGRAM_CHAT_ID in Cloudflare Production.');
            else if(!/^\d+$/.test(chat))issues.push('Chat ID format incorrect. Enter only the digits of your personal Telegram ID.');
            if(issues.length)return page(issues.map(issue=>'<p>'+issue+'</p>').join(''));
            return page(await checkDelivery(env));
        }
        if(!admin)return new Response('Admin sign-in required',{status:401,headers:{'WWW-Authenticate':'Basic realm="Spandan"','Cache-Control':'no-store'}});
        if(path==='/admin')return Response.redirect(new URL('/server/admin/dashboard.html',url),302);
        return env.ASSETS.fetch(req);
    }
    if(!path.startsWith('/api/'))return env.ASSETS.fetch(req);
    if(get&&resource==='media'&&id){
        const {results}=await db.prepare('SELECT mime,bytes FROM media WHERE key=? ORDER BY part').bind(id).all();
        check(results.length,'Missing media',404);
        return new Response(new Blob(results.map(r=>new Uint8Array(r.bytes))),{headers:{
            'Content-Type':results[0].mime,'X-Content-Type-Options':'nosniff','Cache-Control':'public,max-age=31536000,immutable'}});
    }
    if(get&&resource==='site-images'){
        const {results}=await db.prepare('SELECT * FROM settings').all();
        return json(Object.fromEntries(results.map(r=>[r.slot,JSON.parse(r.doc)])));
    }
    if(get&&resource==='products'&&(url.searchParams.get('public')==='1'||admin)){
        const publicOnly=url.searchParams.get('public')==='1';
        const selected=id||url.searchParams.get('id')||'';
        let sql='SELECT id,doc FROM products WHERE (? = \'\' OR id=?)';
        if(publicOnly)sql+=" AND coalesce(json_extract(doc,'$.published'),1)=1";
        sql+=' ORDER BY id DESC LIMIT ?';
        const limit=Math.min(100,Math.max(1,Number(url.searchParams.get('limit'))||100));
        const {results}=await db.prepare(sql).bind(selected,selected,url.searchParams.has('limit')?limit:-1).all();
        if(url.searchParams.get('summary')==='1')return json([{count:results.length}]);
        const rows=results.map(r=>({...JSON.parse(r.doc),id:r.id}));
        return json(id?rows[0]||null:rows);
    }
    if(resource==='orders'&&!id&&method==='POST')return submit(req,db,env);
    if(resource==='razorpay')return payment(req,db,env,id,ctx);
    // The checkout can report dismissal or failure for its random order ID.
    // Neither callback can mark an order paid or change a confirmed payment.
    if(!admin && resource==='orders' && method==='PATCH' && id && ['status','payment'].includes(action)){
        const update=await payload(req);
        const field=action==='status'?'orderStatus':'paymentStatus';
        const value=action==='status'?'Cancelled':'Failed';
        check(update[field]===value,'Admin access required',403);
        await db.prepare("UPDATE orders SET doc=json_set(doc,?,?) WHERE id=? AND paid IS NULL AND json_extract(doc,?)='Pending'").bind('$.'+field,value,id,'$.'+field).run();
        return json({success:true});
    }
    check(admin,'Admin access required',403);
    if(resource==='site-images'&&slots.includes(id)){
        if(method==='DELETE'){
            await db.prepare('DELETE FROM settings WHERE slot=?').bind(id).run();
            return json({success:true});
        }
        if(method==='POST'){
            const form=await req.formData();
            const image={url:await upload(db,form.get('image')),alt:clean(form.get('alt')||'')};
            await db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').bind(id,JSON.stringify(image)).run();
            return json(image);
        }
    }
    if(resource==='products'){
        if(id==='upload'&&method==='POST'){
            const form=await req.formData(),result={success:true,galleryImages:[]};
            for(const field of ['mainImage','productVideo']){
                if(form.get(field))result[field]=await upload(db,form.get(field));
            }
            for(const file of form.getAll('galleryImages'))result.galleryImages.push(await upload(db,file));
            return json(result);
        }
        if(method==='DELETE'&&id){
            await db.prepare('DELETE FROM products WHERE id=?').bind(id).run();
            return json({success:true});
        }
        if((method==='POST'&&!id)||(method==='PUT'&&id)){
            const product=await payload(req);
            check(product.name&&Number.isFinite(product.price)&&product.price>0&&Number.isSafeInteger(product.stock)&&product.stock>=0);
            product.updatedAt=now();
            if(!id)product.createdAt=now();
            const saved=id?await db.prepare('UPDATE products SET doc=? WHERE id=?').bind(JSON.stringify(product),id).run():
                await db.prepare('INSERT INTO products(doc) VALUES(?)').bind(JSON.stringify(product)).run();
            check(saved.meta.changes===1,'Unknown product',404);
            return json({success:true,product:{...product,id:Number(id||saved.meta.last_row_id)}});
        }
    }
    if(resource==='custom-prints'&&get)return json([]); // The current form opens WhatsApp.
    if(resource==='orders'){
        if(get){
            const {results}=await db.prepare('SELECT doc FROM orders ORDER BY rowid DESC').all();
            return json(results.map(r=>JSON.parse(r.doc)));
        }
        if(method==='PATCH'&&id&&['payment','status'].includes(action)){
            const data=await payload(req);
            if(action==='payment'){
                const row=await db.prepare('SELECT doc,paid FROM orders WHERE id=?').bind(id).first();
                check(row,'Order unavailable',404);
                const order=JSON.parse(row.doc);
                if(order.paymentMethod==='COD50'){
                    check(row.paid&&order.paymentStatus==='Part paid'&&data.paymentStatus==='Paid','Verify the advance first',409);
                    const result=await db.prepare("UPDATE orders SET doc=json_set(doc,'$.paymentStatus','Paid') WHERE id=? AND paid IS NOT NULL AND json_extract(doc,'$.paymentStatus')='Part paid'").bind(id).run();
                    check(result.meta.changes===1,'Reload the order',409);
                    return json({success:true});
                }
            }
            const field=action==='payment'?'paymentStatus':'orderStatus';
            await db.prepare('UPDATE orders SET doc=json_set(doc,?,?) WHERE id=?').bind('$.'+field,clean(data[field]),id).run();
            return json({success:true});
        }
        if(method==='DELETE'&&id){
            await db.prepare('DELETE FROM orders WHERE id=?').bind(id).run();
            return json({success:true});
        }
    }
    return json({message:'Not found'},404);
}
async function scheduled(event,env){
    const {key,secret,issues}=razorpayConfig(env);
    if(issues.length)return;
    const due=Date.now(),db=env.DB;
    const pending=`paid IS NULL AND razor IS NOT NULL AND json_extract(doc,'$.paymentStatus')='Pending'
        AND json_extract(doc,'$.orderStatus')='Pending' AND json_extract(doc,'$.reminded') IS NULL
        AND json_extract(doc,'$.remindAt') BETWEEN ? AND ?`;
    const {results}=await db.prepare('SELECT id,razor,doc FROM orders WHERE '+pending+' ORDER BY rowid LIMIT 5')
        .bind(due-86400000,due).all();
    for(const row of results){
        try{
            const response=await fetch('https://api.razorpay.com/v1/orders/'+encodeURIComponent(row.razor)+'/payments',{
                headers:{Authorization:'Basic '+btoa(key+':'+secret)},redirect:'manual',signal:AbortSignal.timeout(7000)});
            if(!response.ok)continue;
            const {items,count}=await response.json();
            if(!Array.isArray(items)||count!==items.length||
                items.some(p=>p.order_id!==row.razor||p.status!=='failed'||p.captured))continue;
            const claim=await db.prepare("UPDATE orders SET doc=json_set(doc,'$.reminded',1) WHERE id=? AND "+pending)
                .bind(row.id,due-86400000,due).run();
            if(!claim.meta.changes)continue;
            if(!await notify(env,JSON.parse(row.doc),'pending')){
                await db.prepare("UPDATE orders SET doc=json_remove(doc,'$.reminded') WHERE id=?").bind(row.id).run();
            }
        }catch{console.error('Pending checkout check failed')}
    }
}
export default {scheduled,async fetch(req,env,ctx){
    try{return await route(req,env,ctx)}
    catch(err){
        if(!err.status)console.error('Store operation failed',err.name);
        return json({success:false,message:err.status?err.message:'Store temporarily unavailable'},err.status||500);
    }
}};
