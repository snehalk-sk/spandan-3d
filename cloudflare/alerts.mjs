export async function notify(env,order,closed=false){
    const lines=order.items.map(i=>i.quantity+' × '+[i.name,i.color].filter(Boolean).join(' · ').slice(0,90));
    const button={text:'View order and delivery details',
        url:'https://spandan-3d.snehakhodade2005.workers.dev/server/admin/dashboard.html?order='+encodeURIComponent(order.orderNumber)};
    const cod=order.paymentMethod==='COD50',paise=Math.round(order.total*100);
    const headline=cod?'Spandan | COD · Total ₹'+order.total+'\nAdvance received ₹'+(Math.ceil(paise/2)/100).toFixed(2)+' · Collect ₹'+(Math.floor(paise/2)/100).toFixed(2)+' on delivery':'Spandan | Paid ₹'+order.total;
    const message=closed==='pending'?['Spandan | Payment pending · ₹'+order.total,order.orderNumber,
        'Checkout may still be open. Check payment and newer orders before following up.',...lines]:closed?['Spandan | Checkout cancelled · ₹'+order.total+(cod?' · COD advance unpaid':''),order.orderNumber,
        closed==='failed'?'Closed after a failed payment':'No payment received',...lines,
        'Check for a later payment or new order before following up.']:
        [headline,order.orderNumber,...lines];
    const c=order.customer||{};
    const cleanField=value=>String(value||'').replace(/[\s\u202a-\u202e\u2066-\u2069]+/g,' ').trim();
    const address=[c.address,c.city,c.state,c.pinCode,c.country].map(cleanField).filter(Boolean).join(', ');
    const details=['Customer: '+(cleanField(c.name)||'—'),'Phone: '+(cleanField(c.phone)||'—'),'Delivery: '+(address||'—')].join('\n');
    const summary=message.join('\n');
    const alertText=(summary.length>3000?summary.slice(0,2999)+'…':summary)+'\n\n'+(details.length>1000?details.slice(0,999)+'…':details);
    return sendTelegram(env,alertText,{inline_keyboard:[[button]]});
}
export async function sendTelegram(env,text,reply_markup){
    const token=botToken(env), chat_id=env.TELEGRAM_CHAT_ID?.trim();
    if(!token||!chat_id)return;
    if(!/^\d+:[\w-]+$/.test(token)||!/^\d+$/.test(chat_id)){
        console.error('Check Telegram settings');return;
    }
    for(let attempt=0;attempt<3;attempt++){
        try{
            const response=await telegramFetch('https://api.telegram.org/bot'+token+'/sendMessage',4500,{
                method:'POST',redirect:'manual',
                headers:{'Content-Type':'application/json'},
                body:JSON.stringify({chat_id,text,protect_content:true,link_preview_options:{is_disabled:true},reply_markup})
            });
            if(response.ok&&(await response.json()).ok)return true;
            if(response.status<500&&response.status!==429)break;
        }catch{break} // A timeout may mean Telegram already accepted the message.
        if(attempt<2)await new Promise(resolve=>setTimeout(resolve,1000*(attempt+1)));
    }
    console.error('Telegram delivery unconfirmed');
}
export const botToken=env=>env.TELEGRAM_BOT_TOKEN?.trim() || env.telegram?.trim();

// Return only fixed messages. Telegram responses can contain private data.
export async function checkDelivery(env){
    const base='https://api.telegram.org/bot'+botToken(env)+'/';
    const chat_id=env.TELEGRAM_CHAT_ID.trim();
    for(const method of ['getMe','sendMessage']){
        try{
            const res=await telegramFetch(base+method,8000,method==='getMe'?
                {method:'GET',redirect:'manual'}:{
                method:'POST',redirect:'manual',
                headers:{'Content-Type':'application/json'},
                body:JSON.stringify({chat_id,protect_content:true,
                    text:'Spandan test alert. Your Telegram connection works. No order was placed.'})
            });
            if(res.status>=300&&res.status<400)return 'Unexpected redirect blocked during '+method;
            if([401,404].includes(res.status))return 'Token rejected. Save the current @Spandanordersbot token from BotFather as TELEGRAM_BOT_TOKEN in Production.';
            if(res.status===429)return 'Telegram rate limit. Wait a few minutes before trying again.';
            if(res.status>=500)return 'Telegram service unavailable. Try later.';
            const data=await res.json().catch(()=>null);
            if(!data)return 'Unexpected Telegram response during '+method+' (HTTP '+res.status+').';
            if(!res.ok||!data.ok){
                if(method==='sendMessage'&&res.status===403)return 'Telegram denied access. Check whether @Spandanordersbot is blocked on your receiving account.';
                if(method==='sendMessage'&&res.status===400)return 'Bot verified. Telegram rejected the destination. Check TELEGRAM_CHAT_ID is your personal numeric ID for the account that started @Spandanordersbot.';
                return 'Telegram rejected the request. HTTP '+res.status;
            }
            if(method==='getMe'){
                if(data.result?.username?.toLowerCase()!=='spandanordersbot')return 'Different bot detected. Set TELEGRAM_BOT_TOKEN to the token for @Spandanordersbot.';
                if(String(data.result.id)===chat_id)return 'TELEGRAM_CHAT_ID contains the bot ID. Replace it with your personal numeric Telegram ID.';
            }
        }catch(err){
            const kind=err.name==='AbortError'?'Timeout':err.name==='TypeError'?'Request error':'Connection error';
            return kind+' during '+method+(method==='getMe'?'. No message sent.':'. Check your chat before retrying.');
        }
    }
    return 'Telegram accepted the test. Check your bot chat.';
}

async function telegramFetch(url,ms,options){
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),ms);
    try{return await fetch(url,{...options,signal:controller.signal})}
    finally{clearTimeout(timer)}
}
