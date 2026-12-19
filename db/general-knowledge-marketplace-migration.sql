-- GWENO Hub: 20 affordable general-knowledge marketplace tasks.
-- Uses the existing tasks/applications/submissions/approval workflow.
-- Safe to re-run: task IDs are stable and rows are upserted.

insert into tasks (id,title,description,category,poster,location,questions,payment,slots,claimed,active)
values
('gk_01','Prepare a Simple Fact Sheet About Basic Fractions','Create a one-page document explaining what a fraction is. Include three everyday examples (such as sharing food), and show how to identify the numerator and denominator. Submit your document through the normal task submission process.','Basic Mathematics','GWENO Hub','Remote','[]'::jsonb,11,0,0,true),
('gk_02','List Five Everyday Uses of Mathematics','Prepare a short document listing five ways people use mathematics in daily life. Add one simple example for each use. Submit the completed document through the normal task submission process.','Basic Mathematics','GWENO Hub','Remote','[]'::jsonb,12,0,0,true),
('gk_03','Create a Beginner Fact Sheet About the Water Cycle','Prepare a simple one-page fact sheet describing evaporation, condensation and precipitation. Use clear language suitable for a beginner. Submit your work through the normal task submission process.','General Science','GWENO Hub','Remote','[]'::jsonb,13,0,0,true),
('gk_04','Explain Five Ways to Save Electricity at Home','Create a short practical guide with five simple ways a household can reduce electricity use. Include a brief explanation for each suggestion. Submit your guide through the normal task submission process.','Everyday Knowledge','GWENO Hub','Remote','[]'::jsonb,14,0,0,true),
('gk_05','Prepare a Short Profile of the Seven Continents','Create a document naming the seven continents and giving one basic geographical fact about each. Keep it clear and easy to read. Submit your work through the normal task submission process.','Geography','GWENO Hub','Remote','[]'::jsonb,15,0,0,true),
('gk_06','Make a Beginner Guide to the United States Flag','Prepare a short document describing the main colours, stars and stripes on the United States flag and what they represent. Submit your work through the normal task submission process.','USA General Knowledge','GWENO Hub','Remote','[]'::jsonb,16,0,0,true),
('gk_07','Create a List of Ten Useful English Synonyms','Choose ten common English words and provide one suitable synonym for each. Present them in a neat table with the original word and synonym. Submit your document through the normal task submission process.','English Vocabulary','GWENO Hub','Remote','[]'::jsonb,17,0,0,true),
('gk_08','Explain the Main Parts of a Desktop Computer','Prepare a beginner-friendly document identifying the monitor, keyboard, mouse, system unit and speakers. Briefly describe what each part does. Submit your work through the normal task submission process.','Basic Computer Knowledge','GWENO Hub','Remote','[]'::jsonb,18,0,0,true),
('gk_09','Prepare a Short Guide to Safe Internet Browsing','Create a simple guide with five practical tips for staying safe online, including password care and avoiding suspicious links. Submit your guide through the normal task submission process.','Basic Technology','GWENO Hub','Remote','[]'::jsonb,19,0,0,true),
('gk_10','Write a Brief Timeline of Three Ancient Civilisations','Prepare a short timeline featuring Ancient Egypt, Ancient Greece and Ancient Rome. Include one recognised historical fact about each civilisation. Submit your document through the normal task submission process.','History','GWENO Hub','Remote','[]'::jsonb,11,0,0,true),
('gk_11','List Five Simple Ways to Reduce Plastic Waste','Create a short environmental awareness document listing five practical ways individuals can reduce single-use plastic. Add one sentence explaining each action. Submit your work through the normal task submission process.','Environmental Awareness','GWENO Hub','Remote','[]'::jsonb,12,0,0,true),
('gk_12','Prepare a Beginner Guide to Email Attachments','Write a simple step-by-step guide explaining how to attach a file to an email and check it before sending. Do not send an actual email; submit the guide as your task file.','Basic Technology','GWENO Hub','Remote','[]'::jsonb,13,0,0,true),
('gk_13','Create a Short Guide to the Five Senses','Prepare a simple document naming the five human senses and giving one everyday example of how each is used. Submit your document through the normal task submission process.','General Science','GWENO Hub','Remote','[]'::jsonb,14,0,0,true),
('gk_14','Make a Simple World Map Label Checklist','Create a neat checklist naming the seven continents and five oceans for a beginner studying world geography. Submit your checklist through the normal task submission process.','Geography','GWENO Hub','Remote','[]'::jsonb,15,0,0,true),
('gk_15','List Five Well-Known US National Symbols','Prepare a short document listing five recognised symbols or landmarks associated with the United States. Include one brief identifying fact for each. Submit your work through the normal task submission process.','USA General Knowledge','GWENO Hub','Remote','[]'::jsonb,10,0,0,true),
('gk_16','Create a Mini Glossary of Ten Computer Terms','Prepare a glossary defining ten beginner computer terms such as browser, file, folder, software and hardware. Keep each definition to one or two sentences. Submit your glossary through the normal task submission process.','Basic Computer Knowledge','GWENO Hub','Remote','[]'::jsonb,5,0,0,true),
('gk_17','Prepare a Short Guide to Recycling Paper and Glass','Create a simple guide explaining how paper and glass can be sorted for recycling and why recycling is useful. Submit your work through the normal task submission process.','Environmental Awareness','GWENO Hub','Remote','[]'::jsonb,7,0,0,true),
('gk_18','List Eight Common English Words and Their Opposites','Choose eight everyday English words and provide an appropriate opposite for each. Present the pairs in a clear table. Submit your document through the normal task submission process.','English Vocabulary','GWENO Hub','Remote','[]'::jsonb,8,0,0,true),
('gk_19','Create a Simple Guide to Measuring Length','Prepare a short beginner document explaining millimetres, centimetres and metres. Include one everyday example for each unit. Submit your work through the normal task submission process.','Basic Mathematics','GWENO Hub','Remote','[]'::jsonb,9,0,0,true),
('gk_20','Write a Brief Guide to Healthy Water Habits','Prepare a short everyday-awareness guide explaining why clean drinking water matters and list three safe water-handling habits. Submit your guide through the normal task submission process.','Everyday Knowledge','GWENO Hub','Remote','[]'::jsonb,10,0,0,true)
on conflict (id) do update set title=excluded.title, description=excluded.description, category=excluded.category, poster=excluded.poster, location=excluded.location, questions=excluded.questions, payment=excluded.payment, active=true;

create index if not exists submissions_user_status_updated_idx on submissions(user_id,status,updated_at);

-- Transactional approval: serialize by user row so concurrent approvals cannot
-- push a client past three successful GWENO general-knowledge tasks per 24h.
create or replace function gweno_approve_general_knowledge_submission(p_submission_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s submissions%rowtype;
  u users%rowtype;
  recent_count integer;
  new_balance numeric;
  credits jsonb;
  subs jsonb;
  reward_amount numeric;
begin
  select * into s from submissions where id=p_submission_id for update;
  if not found then return jsonb_build_object('success',false,'error','Submission not found.'); end if;
  if s.status='approved' then return jsonb_build_object('success',true,'already_approved',true); end if;
  if s.task_id not like 'gk\_%' escape '\' then return jsonb_build_object('success',false,'error','This is not a designated general-knowledge task.'); end if;
  select * into u from users where id=s.user_id for update;
  if not found then return jsonb_build_object('success',false,'error','Client account not found.'); end if;
  select count(*) into recent_count
    from submissions x join tasks t on t.id=x.task_id
   where x.user_id=s.user_id and x.status='approved'
     and t.id like 'gk\_%' escape '\'
     and coalesce(x.updated_at,x.created_at) >= now()-interval '24 hours'
     and x.id <> s.id;
  if recent_count >= 3 then
    return jsonb_build_object('success',false,'error','You have reached the limit of three general-knowledge tasks within 24 hours. Please wait until your 24-hour limit expires.');
  end if;
  reward_amount := greatest(0,coalesce(s.reward,0));
  new_balance := coalesce(u.balance,0)+reward_amount;
  subs := coalesce(u.task_submissions,'{}'::jsonb);
  credits := coalesce(subs->'_unwithdrawnCredits','[]'::jsonb);
  if not exists (select 1 from jsonb_array_elements(credits) c where c->>'id'=s.id::text) then
    credits := credits || jsonb_build_array(jsonb_build_object('id',s.id::text,'amount',reward_amount,'creditedAt',(extract(epoch from clock_timestamp())*1000)::bigint,'taskId',s.task_id,'sourceType','general_knowledge','reminderSentAt',null));
  end if;
  subs := jsonb_set(subs,'{_unwithdrawnCredits}',credits,true);
  update users set balance=new_balance, completed_tasks=coalesce(completed_tasks,0)+1, task_submissions=subs where id=s.user_id;
  update submissions set status='approved',updated_at=now() where id=s.id;
  update tasks set claimed=coalesce(claimed,0)+1 where id=s.task_id;
  return jsonb_build_object('success',true,'previous_balance',coalesce(u.balance,0),'new_balance',new_balance,'reward',reward_amount);
end;
$$;
revoke all on function gweno_approve_general_knowledge_submission(bigint) from public;
grant execute on function gweno_approve_general_knowledge_submission(bigint) to service_role;
