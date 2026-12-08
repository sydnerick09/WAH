import { createClient } from '@supabase/supabase-js';
import { verifyToken } from '../../../lib/token';
import { createEmailTransport } from '../../../lib/emailTransport';

const PLANS = [
  { name: 'Starter', min: 20, max: 40, rate: 15 },
  { name: 'Intermediate', min: 40.01, max: 70, rate: 20 },
  { name: 'Pro', min: 70.01, max: 100, rate: 35 },
  { name: 'Executive', min: 100.01, max: 300, rate: 50 },
];
const db = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
function addMonths(date, months) {
  const d = new Date(date); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth()+1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day,last)); return d;
}
function planFor(amount) { return PLANS.find(p => amount >= p.min && amount <= p.max); }
async function mail(to, subject, text) {
  if (!to || !process.env.SMTP_PASS) return;
  let t; try { t=createEmailTransport('transactional'); await t.sendMail({to,subject,text}); } catch(e) { console.error('[investment-email]',e.message); } finally { try{t?.close()}catch{} }
}
export default async function handler(req,res) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({error:'Method not allowed'});
  const token = req.headers.authorization?.replace(/^Bearer\s+/i,'') || req.body?.authToken;
  const uid = verifyToken(token);
  if (!uid) return res.status(401).json({error:'Please log in again.'});
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return res.status(503).json({error:'Database is not configured.'});
  const d=db();
  if(req.method==='GET'){
    const [{data:plans,error:pe},{data:investments,error:ie},{data:withdrawals,error:we}] = await Promise.all([
      d.from('investment_plans').select('*').eq('is_active',true).order('min_amount'),
      d.from('investments').select('*,investment_plans(name)').eq('user_id',uid).order('created_at',{ascending:false}),
      d.from('investment_withdrawals').select('*').eq('user_id',uid).order('requested_at',{ascending:false})
    ]);
    if(pe||ie||we) return res.status(500).json({error:(pe||ie||we).message});
    return res.json({plans:plans||[],investments:investments||[],withdrawals:withdrawals||[]});
  }
  const action=String(req.body?.action||'');
  if(action==='create'){
    const amount=Math.round(Number(req.body.amount)*100)/100;
    const p=planFor(amount);
    if(!p) return res.status(400).json({error:'Investment amount must be between $20 and $300 and fit an available plan.'});
    const {data:plan}=await d.from('investment_plans').select('*').eq('name',p.name).eq('is_active',true).maybeSingle();
    if(!plan) return res.status(400).json({error:'This investment plan is unavailable.'});
    const rate=Number(plan.annual_interest_rate);
    const interest=Math.round(amount*(rate/100)*0.25*100)/100;
    const {data:user}=await d.from('users').select('full_name,email').eq('id',uid).maybeSingle();
    const {data:row,error}=await d.from('investments').insert({
      user_id:uid,plan_id:plan.id,principal:amount,annual_rate:rate,
      expected_interest:interest,maturity_amount:Math.round((amount+interest)*100)/100,
      duration_months:3,payment_status:'pending',status:'pending_payment',
      created_by_admin:false
    }).select('*').single();
    if(error) return res.status(500).json({error:error.message});
    // No investment is activated here. It remains pending until a verified gateway payment/admin credit is recorded.
    return res.status(201).json({success:true,investment:row,message:'Investment created as pending payment. It activates only after verified payment.'});
  }
  if(action==='withdraw'){
    const id=String(req.body.investmentId||'');
    const {data:inv,error:lookup}=await d.from('investments').select('*').eq('id',id).eq('user_id',uid).maybeSingle();
    if(lookup||!inv) return res.status(404).json({error:'Investment not found.'});
    if(inv.payment_status!=='paid') return res.status(409).json({error:'This investment has not been paid and activated.'});
    if(new Date(inv.maturity_date)>new Date()) return res.status(409).json({error:'This investment has not matured yet.',maturity_date:inv.maturity_date});
    if(!['matured','active'].includes(inv.status)) return res.status(409).json({error:'Investment is not eligible for withdrawal.'});
    const {data:w,error}=await d.from('investment_withdrawals').insert({
      investment_id:inv.id,user_id:uid,principal:inv.principal,interest:inv.expected_interest,
      withdrawal_fee:0,payout_amount:inv.maturity_amount,status:'pending'
    }).select('*').single();
    if(error) return res.status(409).json({error:error.message.includes('duplicate')?'A withdrawal already exists for this investment.':error.message});
    await d.from('investments').update({status:'withdrawal_pending',updated_at:new Date().toISOString()}).eq('id',inv.id);
    const {data:u}=await d.from('users').select('full_name,email').eq('id',uid).maybeSingle();
    await mail(u?.email,'Investment withdrawal request received',`Hello ${u?.full_name||'Client'},\n\nWe received your withdrawal request for investment ${inv.id}. Amount: $${Number(inv.maturity_amount).toFixed(2)}. The payout is pending processing and is not yet completed.\n\nGWENO Support`);
    return res.status(201).json({success:true,withdrawal:w});
  }
  return res.status(400).json({error:'Unknown action.'});
}
