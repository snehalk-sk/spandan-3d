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
