// Metadata only through the approved production helper; no provider/config/business values are selected.
const {execFileSync}=require('node:child_process');
const expected={
 chats:'id instance contact_id user_id sector_id bot_id type avatar_url is_finished is_schedule started_at finished_at finished_by result_id',
 contacts:'id instance name phone customer_id',messages:'id instance chat_id contact_id from to body type timestamp sent_at status client_id quoted_id file_name mention_metadata',
 schedules:'id instance chat_id contact_id description scheduled_at schedule_date scheduled_by scheduled_for sector_id',
 internalchats:'id instance user_id sector_id is_finished started_at finished_at finished_by is_group group_name group_description group_image_file_id wpp_group_id',
 internalmessages:'id instance internalchat_id from type body timestamp status client_id quoted_id file_name mention_metadata',internal_chat_members:'internalchatId internalcontactId joined_at last_read_at',
 clients:'id instance name phone is_active'
};
const tables=Object.keys(expected).map(x=>"'"+x+"'").join(',');
const query="SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='inpulse-whatsapp' AND TABLE_NAME IN ("+tables+") ORDER BY TABLE_NAME,ORDINAL_POSITION";
const raw=execFileSync(process.execPath,['C:/Users/rgran/.agents/skills/investigar-producao/scripts/prod-sql.mjs','whatsapp',query,'--json','--max-rows','200'],{encoding:'utf8',windowsHide:true});
const result=JSON.parse(raw);if(result.destino!=='82.25.64.46:3306/inpulse-whatsapp'||result.timeout||result.truncado)throw Error('UNVERIFIED_METADATA_SOURCE');
const missing=[];for(const [table,fields]of Object.entries(expected))for(const field of fields.split(' '))if(!result.rows.some(r=>r.TABLE_NAME===table&&r.COLUMN_NAME===field))missing.push(table+'.'+field);
console.log(JSON.stringify({connection:'whatsapp',database:'inpulse-whatsapp',tables:Object.keys(expected),missing,passed:missing.length===0}));if(missing.length)process.exitCode=1;
