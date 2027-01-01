const {createHmac,timingSafeEqual,randomUUID}=require('node:crypto');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{storeStatus:status})};
const trackingPhone=value=>String(value??'').replace(/[ ()-]/g,'').replace(/^\+?91(?=\d{10}$)/,'');
function shippingFor(amount){return amount>99900?0:99;}
function priceItems(items,products,total){
    const count=new Map();
    const lines=items.map(item=>{
        const p=products.find(p=>String(p.id)===String(item.id));
        const qty=item.quantity;
        if(!p||p.published===false||!Number.isSafeInteger(qty)||qty<1||qty>99)fail('Check your cart');
        count.set(p.id,(count.get(p.id)||0)+qty);
        if(count.get(p.id)>Number(p.stock||0))fail('Insufficient stock',409);
        const colors=(p.colors||[]).map(v=>{
            try{return String(JSON.parse(v)?.name||v).trim()}catch{return v.trim()}
        }).filter(Boolean);
        const color=item.color||'';
        if(colors.length?!colors.includes(color):color!=='')fail('Select an available colour');
        const price=Math.round(Number(p.price)*100);
        if(!Number.isSafeInteger(price)||price<1)fail('Invalid product price');
        return {id:p.id,name:p.name,quantity:qty,color,price:price/100,subtotal:price*qty/100};
    });
    const amount=lines.reduce((sum,i)=>sum+Math.round(i.subtotal*100),0);
    if(!Number.isSafeInteger(amount)||amount<=0||amount+shippingFor(amount)*100!==Math.round(Number(total)*100))fail('Please refresh your cart',409);
    return lines;
}
function charge(row){
    const paise=Math.round(Number(row.total)*100);
    return row.payment_method==='COD50'?Math.ceil(paise/2):paise;
}
const validPayment=(row,p)=>p?.status==='captured'&&p.captured===true&&p.currency==='INR'&&
    p.order_id===row.gateway_order_id&&!!row.gateway_order_id&&p.amount===charge(row)&&/^pay_[a-zA-Z0-9]+$/.test(p.id);
function validProof(row,pid,signature,secret){
    if(!row.gateway_order_id||!/^pay_[a-zA-Z0-9]+$/.test(pid)||!/^[a-f0-9]{64}$/i.test(signature))return false;
    const expected=createHmac('sha256',secret).update(row.gateway_order_id+'|'+pid).digest();
    return timingSafeEqual(expected,Buffer.from(signature,'hex'));
}
async function result(query){
    const {error,data}=await query;
    if(error)throw Error('Database operation failed');
    return data;
}
async function alertOwner(db,row){
    const token=process.env.TELEGRAM_BOT_TOKEN?.trim(),chat_id=process.env.TELEGRAM_CHAT_ID?.trim();
    if(!token||!/^\d+:[\w-]+$/.test(token)||!/^\d+$/.test(chat_id||''))return;
    const claimed=await result(db.from('orders').update({alert_claimed_at:new Date().toISOString()})
        .eq('id',row.id).is('alert_claimed_at',null).not('captured_payment_id','is',null).select('id').maybeSingle());
    if(!claimed)return;
    const headline=row.payment_method==='COD50'?'Spandan | COD · Total ₹'+row.total+'\nAdvance received ₹'+(charge(row)/100).toFixed(2)+' · '+(row.payment_status==='Paid'?'Balance collected':'Collect ₹'+((Math.round(row.total*100)-charge(row))/100).toFixed(2)+' on delivery'):'Spandan | Paid ₹'+row.total;
    const text=[headline,row.order_number,...row.items.map(i=>i.quantity+' × '+[i.name,i.color].filter(Boolean).join(' · ').slice(0,90))].join('\n');
    if(await sendOwner(token,chat_id,row,text)){
        await result(db.from('orders').update({alert_sent_at:new Date().toISOString()}).eq('id',row.id));
    }else{
        await result(db.from('orders').update({alert_claimed_at:null}).eq('id',row.id));
    }
}
async function sendOwner(token,chat_id,row,text){
    const c=row;
    const cleanField=value=>String(value||'').replace(/[\s\u202a-\u202e\u2066-\u2069]+/g,' ').trim();
    const address=[c.address,c.city,c.state,c.pin_code,c.country].map(cleanField).filter(Boolean).join(', ');
    const details=['Customer: '+(cleanField(c.customer_name)||'—'),'Phone: '+(cleanField(c.phone)||'—'),'Delivery: '+(address||'—')].join('\n');
    const summary=text;
    const alertText=(summary.length>3000?summary.slice(0,2999)+'…':summary)+'\n\n'+(details.length>1000?details.slice(0,999)+'…':details);
    const url='https://spandan-3d.onrender.com/admin?order='+encodeURIComponent(row.order_number);
    const response=await fetch('https://api.telegram.org/bot'+token+'/sendMessage',{
        method:'POST',redirect:'manual',signal:AbortSignal.timeout(8000),headers:{'Content-Type':'application/json'},
        body:JSON.stringify({chat_id,text:alertText,protect_content:true,link_preview_options:{is_disabled:true},reply_markup:{inline_keyboard:[[{text:'View order and delivery details',url}]]}})
    });
    return response.ok && (await response.json()).ok;
}

async function dismiss(db,api,body){
    const {orderId,receipt,gatewayOrder}=body;
    if(!Number.isSafeInteger(orderId)||!/^SP-[a-f0-9-]{18}$/.test(receipt)||
        !/^order_[a-zA-Z0-9]+$/.test(gatewayOrder))fail('Invalid checkout');
    const row=await result(db.from('orders').select('*').eq('id',orderId).maybeSingle());
    if(!row||row.order_number!==receipt||row.gateway_order_id!==gatewayOrder||
        row.captured_payment_id||row.order_status!=='Pending'||row.payment_status!=='Pending')return;
    const {items,count}=await api('orders/'+gatewayOrder+'/payments');
    if(!Array.isArray(items)||count!==items.length||
        items.some(p=>p.order_id!==gatewayOrder||p.status!=='failed'||p.captured))return;
    const changed=await result(db.from('orders').update({order_status:'Cancelled',
        ...(items.length?{payment_status:'Failed'}:{}),updated_at:new Date().toISOString()})
        .eq('id',row.id).eq('order_status','Pending').eq('payment_status','Pending')
        .is('captured_payment_id',null).select('id').maybeSingle());
    if(!changed)return;
    const token=process.env.TELEGRAM_BOT_TOKEN?.trim(),chat=process.env.TELEGRAM_CHAT_ID?.trim();
    if(!/^\d+:[\w-]+$/.test(token||'')||!/^\d+$/.test(chat||''))return;
    const text=['Spandan | Checkout cancelled · ₹'+row.total+(row.payment_method==='COD50'?' · COD advance unpaid':''),row.order_number,
        items.length?'Closed after a failed payment':'No payment received',
        ...row.items.map(i=>i.quantity+' × '+[i.name,i.color].filter(Boolean).join(' · ').slice(0,90)),
        'Check for a later payment or new order before following up.'].join('\n');
    if(!await sendOwner(token,chat,row,text))console.error('Checkout alert unconfirmed');
}
async function confirm(db,row,p){
    if(!validPayment(row,p))fail('Payment has not been confirmed yet. Please do not pay again.',409);
    if(row.captured_payment_id===p.id)return;
    const updated=await result(db.from('orders').update({payment_status:row.payment_method==='COD50'?'Part paid':'Paid',order_status:'Confirmed',
        captured_payment_id:p.id,updated_at:new Date().toISOString()}).eq('id',row.id)
        .eq('gateway_order_id',p.order_id).is('captured_payment_id',null).select('id').maybeSingle());
    if(!updated){
        const latest=await result(db.from('orders').select('captured_payment_id').eq('id',row.id).single());
        if(latest.captured_payment_id!==p.id)fail('Payment conflict',409);
        return;
    }
    alertOwner(db,row).catch(()=>console.error('Telegram delivery unconfirmed'));
}
function register(app,db){
    const keyId=process.env.RAZORPAY_KEY_ID?.trim(),secret=process.env.RAZORPAY_KEY_SECRET?.trim();
    const ready=/^rzp_(live|test)_[a-zA-Z0-9]+$/.test(keyId||'')&&!!secret;
    async function api(path,body){
        const response=await fetch('https://api.razorpay.com/v1/'+path,{
            method:body?'POST':'GET',redirect:'manual',signal:AbortSignal.timeout(12000),
            headers:{'Content-Type':'application/json',Authorization:'Basic '+Buffer.from(keyId+':'+secret).toString('base64')},
            body:body?JSON.stringify(body):undefined});
        if(!response.ok)fail('Payment provider unavailable',502);
        return response.json();
    }
    function post(path,handler){
        app.post(path,async(req,res,next)=>{
            try{
                if(!req.is('application/json'))fail('JSON required');
                if(!ready||!db)fail('Checkout unavailable',503);
                await handler(req,res,next);
            }catch(e){
                res.status(e.storeStatus||503).json({success:false,message:e.storeStatus?e.message:'Could not confirm this request. Please contact the store.'});
            }
        });
    }
    app.get('/telegram-test',(req,res)=>{
        res.type('html').send('<meta name="viewport" content="width=device-width"><h2>Spandan · Render</h2><form method="post"><button>Send private Telegram test</button></form><p>No order or payment will be created.</p>');
    });
    app.post('/telegram-test',async(req,res)=>{
        const token=process.env.TELEGRAM_BOT_TOKEN?.trim(), chat_id=process.env.TELEGRAM_CHAT_ID?.trim();
        res.type('text');
        if(!/^\d+:[\w-]+$/.test(token||'')||!/^\d+$/.test(chat_id||''))return res.send('Check Render Telegram settings.');
        try{
            const response=await fetch('https://api.telegram.org/bot'+token+'/sendMessage',{
                method:'POST',redirect:'manual',signal:AbortSignal.timeout(8000),headers:{'Content-Type':'application/json'},
                body:JSON.stringify({chat_id,text:'Spandan store on Render · Test only. No order placed.',protect_content:true})
            });
            res.send(response.ok&&(await response.json()).ok?'Telegram accepted the test. Check your chat.':'Telegram rejected this test. Check the token and personal chat ID in Render.');
        }catch{res.send('Could not confirm delivery. Check your chat.')}
    });
    app.get('/api/razorpay/config',(req,res)=>ready?res.json({success:true,keyId}):res.status(503).json({success:false}));
    post('/api/track',async(req,res)=>{
        res.set('Cache-Control','no-store');
        const number=String(req.body?.orderNumber||'').trim();
        const phone=trackingPhone(req.body?.phone);
        const missing='Check the order number and checkout phone number.';
        if(!/^SP-[a-f0-9-]{18}$/.test(number)||!/^\d{10}$/.test(phone))fail(missing,404);
        const row=await result(db.from('orders').select('phone,order_status,payment_status').eq('order_number',number).maybeSingle());
        if(!row||trackingPhone(row.phone)!==phone)fail(missing,404);
        res.json({orderStatus:row.order_status,paymentStatus:row.payment_status});
    });
    post('/api/orders',async(req,res,next)=>{
        const {customer,items,total}=req.body;
        if(req.body.paymentMethod==='COD50')fail('COD is paused. Refresh checkout to pay online.',409);
        if(req.storeAdmin&&req.get('Origin')==='https://spandan-3d.onrender.com'&&req.body.customPrintId)return next();
        if(!customer||!Array.isArray(items)||!items.length||items.length>30)fail('Check customer and cart details');
        const field=(key,required=false)=>{
            const v=String(customer[key]??'').replace(/[\r\n]+/g,' ').trim();
            if((required&&!v)||v.length>500||/[<>\x00-\x1f]/.test(v))fail('Check delivery information');
            return v;
        };
        const ids=items.map(i=>Number(i?.id));
        if(!ids.every(i=>Number.isSafeInteger(i)&&i>0))fail('Check products');
        const products=await result(db.from('products').select('id,name,price,stock,colors,published').in('id',ids));
        const lines=priceItems(items,products,total);
        const value=lines.reduce((sum,i)=>sum+Math.round(i.subtotal*100),0)/100;
        const shipping=shippingFor(Math.round(value*100));
        const row=await result(db.from('orders').insert({
            created_at:new Date().toISOString(),updated_at:new Date().toISOString(),order_number:'SP-'+randomUUID().slice(0,18),customer_name:field('name',true),phone:field('phone',true),
            email:field('email'),address:field('address',true),city:field('city',true),pin_code:field('pinCode',true),
            state:field('state'),country:field('country')||'India',items:lines,subtotal:value,shipping,total:(Math.round(value*100)+shipping*100)/100,
            payment_method:req.body.paymentMethod==='COD50'?'COD50':'Razorpay',payment_status:'Pending',order_status:'Pending',order_type:'Product'
        }).select('id,order_number').single());
        res.json({success:true,order:{id:row.id,orderNumber:row.order_number}});
    });
    post('/api/razorpay/create-order',async(req,res)=>{
        const receipt=req.body.receipt;
        if(!/^SP-[a-f0-9-]{18}$/.test(receipt))fail('Please refresh checkout');
        const row=await result(db.from('orders').select('*').eq('order_number',receipt).maybeSingle());
        if(!row||row.gateway_order_id||row.payment_status!=='Pending')fail('Order unavailable',409);
        const amount=charge(row);
        const remote=await api('orders',{receipt,amount,currency:'INR'});
        if(!/^order_[a-zA-Z0-9]+$/.test(remote.id)||remote.amount!==amount||remote.currency!=='INR')fail('Order mismatch',502);
        const saved=await result(db.from('orders').update({gateway_order_id:remote.id}).eq('id',row.id)
            .is('gateway_order_id',null).select('id').maybeSingle());
        if(!saved)fail('Payment already started',409);
        res.json({success:true,order:{id:remote.id,amount,currency:'INR'}});
    });
    post('/api/razorpay/dismiss',async(req,res)=>{
        await dismiss(db,api,req.body);
        res.json({success:true});
    });
    post('/api/razorpay/verify',async(req,res)=>{
        const {razorpay_payment_id:pid,razorpay_signature:sig,razorpay_order_id:rid,spandanOrderId:id}=req.body;
        if(!Number.isSafeInteger(Number(id))||typeof sig!=='string'||typeof pid!=='string')fail('Invalid payment');
        const row=await result(db.from('orders').select('*').eq('id',Number(id)).maybeSingle());
        if(!row||row.gateway_order_id!==rid||!validProof(row,pid,sig,secret))fail('Invalid payment proof',403);
        const p=await api('payments/'+pid);
        if(p.id!==pid)fail('Payment mismatch',409);
        await confirm(db,row,p);
        res.json({success:true,verified:true});
    });
    // Recover closed checkout windows on a running server or after a cold start.
    let busy=false;
    async function reconcile(){
        if(busy||!ready||!db)return;
        busy=true;
        try{
            const since=new Date(Date.now()-7*86400000).toISOString();
            const rows=await result(db.from('orders').select('*').gte('created_at',since).not('gateway_order_id','is',null)
                .is('captured_payment_id',null).order('updated_at',{ascending:true}).limit(8));
            for(const row of rows){
                if(!/^order_[a-zA-Z0-9]+$/.test(row.gateway_order_id))continue;
                await result(db.from('orders').update({updated_at:new Date().toISOString()}).eq('id',row.id));
                const data=await api('orders/'+row.gateway_order_id+'/payments');
                const p=data.items?.find(p=>validPayment(row,p));
                if(p)await confirm(db,row,p);
            }
            const alerts=await result(db.from('orders').select('*').gte('created_at',since).not('captured_payment_id','is',null)
                .is('alert_claimed_at',null).in('payment_status',['Paid','Part paid']).limit(8));
            for(const order of alerts)await alertOwner(db,order);
        }catch{console.error('Order reconciliation incomplete')}
        finally{busy=false}
    }
    setTimeout(reconcile,10000).unref();
    setInterval(reconcile,5*60000).unref();
}
module.exports=Object.assign(register,{validProof,validPayment,priceItems,confirm,dismiss});
