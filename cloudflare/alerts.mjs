export async function notify(env,order){
    const lines=order.items.map(i=>i.quantity+' × '+String(i.name).slice(0,90));
    return sendTelegram(env,['Spandan | Paid ₹'+order.total,order.orderNumber,...lines].join('\n'));
}
export async function sendTelegram(env,text){
    const token=botToken(env), chat_id=env.TELEGRAM_CHAT_ID?.trim();
    if(!token||!chat_id)return;
    if(!/^\d+:[\w-]+$/.test(token)||!/^\d+$/.test(chat_id)){
        console.error('Check Telegram settings');return;
    }
    for(let attempt=0;attempt<3;attempt++){
        try{
            const response=await fetch('https://api.telegram.org/bot'+token+'/sendMessage',{
                method:'POST',redirect:'error',signal:AbortSignal.timeout(4500),
                headers:{'Content-Type':'application/json'},
                body:JSON.stringify({chat_id,text,protect_content:true})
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
            const res=await fetch(base+method,{
                method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
                headers:{'Content-Type':'application/json'},
                body:JSON.stringify(method==='getMe'?{}:{chat_id,protect_content:true,
                    text:'Spandan test alert. Your Telegram connection works. No order was placed.'})
            });
            if([401,404].includes(res.status))return 'Token rejected. Save the current @Spandanordersbot token from BotFather as TELEGRAM_BOT_TOKEN in Production.';
            if(res.status===429)return 'Telegram rate limit. Wait a few minutes before trying again.';
            if(res.status>=500)return 'Telegram service unavailable. Try later.';
            const data=await res.json();
            if(!res.ok||!data.ok){
                if(method==='sendMessage'&&res.status===403)return 'Telegram denied access. Check whether @Spandanordersbot is blocked on your receiving account.';
                if(method==='sendMessage'&&res.status===400)return 'Bot verified. Telegram rejected the destination. Check TELEGRAM_CHAT_ID is your personal numeric ID for the account that started @Spandanordersbot.';
                return 'Telegram rejected the request. HTTP '+res.status;
            }
            if(method==='getMe'){
                if(data.result?.username?.toLowerCase()!=='spandanordersbot')return 'Different bot detected. Set TELEGRAM_BOT_TOKEN to the token for @Spandanordersbot.';
                if(String(data.result.id)===chat_id)return 'TELEGRAM_CHAT_ID contains the bot ID. Replace it with your personal numeric Telegram ID.';
            }
        }catch{return 'No confirmation from Telegram during '+method+'. Check your chat before retrying.'}
    }
    return 'Telegram accepted the test. Check your bot chat.';
}
