import {createClient} from '@supabase/supabase-js';
export default async function handler(req,res){
 if(req.method!=='GET'&&req.method!=='POST')return res.status(405).end();
 const supplied=req.headers.authorization?.replace(/^Bearer\s+/i,'')||req.query.secret;
 if(!process.env.CRON_SECRET||supplied!==process.env.CRON_SECRET)return res.status(401).json({error:'Unauthorized'});
 const db=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false}});
 const now=new Date().toISOString();
 const {data,error}=await db.from('investments').update({status:'matured',updated_at:now}).eq('payment_status','paid').eq('status','active').lte('maturity_date',now).select('id,user_id');
 if(error)return res.status(500).json({error:error.message});
 return res.json({success:true,matured:(data||[]).length});
}
