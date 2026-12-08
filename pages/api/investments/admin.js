import { createClient } from '@supabase/supabase-js';
import { createEmailTransport } from '../../../lib/emailTransport';
const db=()=>createClient(process.env.NEXT_PUBLIC_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false}});
const addMonths=(v,n)=>{const d=new Date(v),day=d.getUTCDate();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+n);d.setUTCDate(Math.min(day,new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate()));return d;};
async function send(user,inv){if(!user?.email)return;let t;try{t=createEmailTransport('transactional');await t.sendMail({to:user.email,subject:'Your GWENO investment is confirmed',text:`Dear ${user.full_name||'Client'},\n\nCongratulations! Your investment has been successfully placed.\n\nInvestment ID: ${inv.id}\nPlan: ${inv.plan_name||'Investment'}\nAmount: $${Number(inv.principal).toFixed(2)}\nInterest rate: ${inv.annual_rate}% per annum\nPeriod: ${inv.duration_months} months\nExpected interest: $${Number(inv.expected_interest).toFixed(2)}\nMaturity amount: $${Number(inv.maturity_amount).toFixed(2)}\nInvestment date: ${inv.investment_date}\nMaturity date: ${inv.maturity_date}\n\nWithdrawals are available only after maturity. No withdrawal fee applies.\n\nKind regards,\nCustomer Support Team`});}catch(e){console.error('[investment-confirmation]',e.message)}finally{try{t?.close()}catch{}}}
export default async function handler(req,res){
 if(req.method!=='GET'&&req.method!=='POST')return res.status(405).json({error:'Method not allowed'});
 if(!process.env.ADMIN_SECRET||req.headers['x-admin-secret']!==process.env.ADMIN_SECRET)return res.status(403).json({error:'Unauthorized'});
 if(!process.env.NEXT_PUBLIC_SUPABASE_URL||!process.env.SUPABASE_SERVICE_ROLE_KEY)return res.status(503).json({error:'Database unavailable'});
 const d=db();
 if(req.method==='GET'){
  const q=String(req.query.q||'').trim();
  let query=d.from('users').select('id,full_name,email').order('created_at',{ascending:false}).limit(100);
  if(q) query=query.or(`full_name.ilike.%${q}%,email.ilike.%${q}%,id.eq.${q}`);
  const [{data:users,error:ue},{data:investments,error:ie},{data:withdrawals,error:we}]=await Promise.all([
   query,d.from('investments').select('*,investment_plans(name)').order('created_at',{ascending:false}).limit(1000),
   d.from('investment_withdrawals').select('*').order('requested_at',{ascending:false}).limit(1000)
  ]);
  if(ue||ie||we)return res.status(500).json({error:(ue||ie||we).message});
  return res.json({users:users||[],investments:investments||[],withdrawals:withdrawals||[]});
 }
 const b=req.body||{},action=String(b.action||'');
 if(action==='create'){
  const userId=String(b.userId||''),amount=Number(b.amount),duration=Number(b.duration||3);
  if(!userId||!Number.isFinite(amount)||amount<20||amount>300||duration!==3)return res.status(400).json({error:'Select a client, amount $20–$300 and three-month term.'});
  const {data:user}=await d.from('users').select('id,full_name,email').eq('id',userId).maybeSingle();
  if(!user)return res.status(404).json({error:'Client not found.'});
  const {data:plans}=await d.from('investment_plans').select('*').eq('is_active',true);
  const plan=(plans||[]).find(p=>amount>=Number(p.min_amount)&&amount<=Number(p.max_amount));
  if(!plan)return res.status(400).json({error:'No active plan matches this amount.'});
  const rate=Number(b.rate??plan.annual_interest_rate);
  if(!Number.isFinite(rate)||rate<0||rate>1000)return res.status(400).json({error:'Invalid annual interest rate.'});
  const interest=Math.round(amount*rate/100*duration/12*100)/100;
  const paid=b.paymentStatus==='paid';
  const now=new Date(),maturity=addMonths(now,duration);
  const {data:inv,error}=await d.from('investments').insert({
   user_id:userId,plan_id:plan.id,principal:amount,annual_rate:rate,expected_interest:interest,maturity_amount:amount+interest,
   investment_date:paid?now.toISOString():null,maturity_date:paid?maturity.toISOString():null,duration_months:duration,
   payment_method:String(b.paymentMethod||'Admin credit').slice(0,80),payment_reference:b.paymentReference?String(b.paymentReference).slice(0,120):null,
   payment_status:paid?'paid':'pending',status:paid?'active':'pending_payment',created_by_admin:true,created_by:String(b.adminId||'admin')
  }).select('*').single();
  if(error)return res.status(500).json({error:error.message});
  await d.from('investment_audit_logs').insert({investment_id:inv.id,user_id:userId,action:'admin_created',actor_id:String(b.adminId||'admin'),details:{payment_status:inv.payment_status,reference:b.paymentReference||null}});
  if(paid)await send(user,{...inv,plan_name:plan.name});
  return res.status(201).json({success:true,investment:inv});
 }
 if(action==='confirm_payment'){
  const id=String(b.investmentId||''),reference=String(b.paymentReference||'').trim();
  if(!id||!reference)return res.status(400).json({error:'Investment ID and verified payment reference required.'});
  const {data:inv}=await d.from('investments').select('*').eq('id',id).maybeSingle();
  if(!inv)return res.status(404).json({error:'Investment not found.'});
  if(inv.payment_status==='paid')return res.json({success:true,investment:inv,message:'Already confirmed.'});
  const now=new Date(),mat=addMonths(now,Number(inv.duration_months||3));
  const {data:updated,error}=await d.from('investments').update({payment_status:'paid',status:'active',payment_reference:reference,investment_date:now.toISOString(),maturity_date:mat.toISOString(),updated_at:now.toISOString()}).eq('id',id).select('*').single();
  if(error)return res.status(500).json({error:error.message});
  const {data:user}=await d.from('users').select('full_name,email').eq('id',inv.user_id).maybeSingle();
  await d.from('investment_audit_logs').insert({investment_id:id,user_id:inv.user_id,action:'payment_confirmed_admin',actor_id:String(b.adminId||'admin'),details:{reference}});
  await send(user,updated);return res.json({success:true,investment:updated});
 }
 if(action==='withdrawal_status'){
  const id=String(b.withdrawalId||''),status=String(b.status||'');
  if(!['processing','successful','failed','rejected'].includes(status))return res.status(400).json({error:'Invalid payout status.'});
  const {data:w}=await d.from('investment_withdrawals').select('*').eq('id',id).maybeSingle();
  if(!w)return res.status(404).json({error:'Withdrawal not found.'});
  const {data:updated,error}=await d.from('investment_withdrawals').update({status,payout_reference:b.payoutReference||null,completed_at:status==='successful'?new Date().toISOString():null}).eq('id',id).select('*').single();
  if(error)return res.status(500).json({error:error.message});
  if(status==='successful')await d.from('investments').update({status:'withdrawn',updated_at:new Date().toISOString()}).eq('id',w.investment_id);
  else if(['failed','rejected'].includes(status))await d.from('investments').update({status:'matured',updated_at:new Date().toISOString()}).eq('id',w.investment_id);
  await d.from('investment_audit_logs').insert({investment_id:w.investment_id,user_id:w.user_id,action:'withdrawal_'+status,actor_id:String(b.adminId||'admin'),details:{payout_reference:b.payoutReference||null}});
  const {data:user}=await d.from('users').select('full_name,email').eq('id',w.user_id).maybeSingle();
  if(user?.email){let t;try{t=createEmailTransport('transactional');await t.sendMail({to:user.email,subject:status==='successful'?'Investment withdrawal completed':'Investment withdrawal update',text:`Hello ${user.full_name||'Client'},\n\nYour investment withdrawal ${w.id} status is ${status}. Amount: $${Number(w.payout_amount).toFixed(2)}.\n\nGWENO Support`});}catch(e){console.error(e.message)}finally{try{t?.close()}catch{}}}
  return res.json({success:true,withdrawal:updated});
 }
 return res.status(400).json({error:'Unknown action.'});
}
