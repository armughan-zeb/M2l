'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
delete process.env.OPENROUTER_API_KEY;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adaptive-test-'));
process.env.MUSE_WORK_ROOT=dir;
const queue=require('../lib/driveQueue');
const styles=require('../lib/videoStyle');
const adapter=require('../adapters/adaptiveExplainer');
const guard=require('../lib/masterManifestGuard');
const header=['Task ID','Channel ID','Channel','Mode','Channel Sheet ID','Title','Production Engine','Queue Item','Folder ID'];
const data=['AD001','a','A','long','long','One','adaptive-explainer','q','folder'];
const options={workerName:'test-worker',queuedOnly:true,sharedQueueSheetId:'shared',channelDefaults:[
  {channelId:'a',channelName:'A',driveFolderId:'folder',titlesSheetId:'long',shortsTitlesSheetId:'short'},
  {channelId:'b',channelName:'B',driveFolderId:'other',titlesSheetId:'other-long'}]};
async function scan(rows,status='QUEUED') {
  const reads=[];
  const drive={readSpreadsheetValues:async({spreadsheetId:id})=>{
    reads.push(id);
    if(id==='shared'){
      if(!rows)throw new Error('unavailable');
      return {values:[header,...rows]};
    }
    return {values:[['Task ID','Title','Status','Worker','Attempts','Lease Expiry','Video Link','Progress','Error'],
      ['AD001','One',id==='long'?status:'PLANNED','','0','','','',''],
      ['AD002','Unlisted','PLANNED','','0','','','','']]};
  }};
  return {result:await queue.selectNextRootChannelCandidate(drive,'root',options),reads};
}
test('one discovery read plus one authoritative read, even with duplicate hints',async()=>{
  const {result,reads}=await scan([data,data]);
  assert.deepEqual(reads,['shared','long']);
  assert.equal(result.pickedEntry.row.taskId,'AD001');
  assert.equal(result.channelFolderId,'folder');
});
test('stale, empty and untrusted shared rows never authorize work',async()=>{
  assert.equal((await scan([data],'PLANNED')).result,null);
  assert.equal((await scan([data],'COMPLETED')).result,null);
  assert.deepEqual((await scan([])).reads,['shared']);
  const forged=data.slice();forged[4]='other-long';
  assert.deepEqual((await scan([forged])).reads,['shared']);
});
test('shared read outage falls back to channel catalog',async()=>{
  const {result,reads}=await scan(null);
  assert.equal(result.pickedEntry.row.taskId,'AD001');
  assert.equal(reads.length,4);
});
test('Drive jobs preserve Adaptive style, voice, minimum and orientation',()=>{
  for(const mode of ['long','shorts']){
    const job=queue.buildOfflineDriveJob({row:{taskId:'AD001',title:'One',productionEngine:'adaptive-explainer',durationMinutes:.5},
      target:{channelFolder:{name:'A',id:'folder'},sheetFile:{id:'sheet'},videosFolder:{id:'videos'},videoMode:mode}});
    assert.equal(styles.resolveVideoStyle(job).engine,'adaptive-explainer');
    assert.equal(styles.resolveVideoMode(job).mode,mode);
    assert.equal(styles.defaultVoiceForStyle(job),styles.ADAPTIVE_VOICE);
    assert.equal(job.targetDurationMinutes,mode==='shorts'?.5:1);
    assert.match(require('../adapters/script').buildScriptMessages(job)[0].content,/Adaptive Explainer/);
    assert.throws(()=>styles.resolveVideoStyle({...job,productionEngine:'vidzeo'}),/conflict/i);
    assert.throws(()=>styles.assertPresenterAllowed({...job,presenter:true}),/presenter/i);
  }
});
test('custom layouts use declarative graphics only, saved plan resumes',async()=>{
  const job={jobId:'demo',title:'Animate the cut'};
  const scene={from:0,end:60,text:'Trim.',words:[{at:0,text:'Trim.'}]};
  const label={type:'text',text:'Trim',color:'#ffffff',x:50,y:20,w:60,h:12,cue:0,motion:'pop'};
  const bar={...label,type:'rect',y:68,motion:'grow'};
  const design={id:0,layers:[label,bar]};
  assert.throws(()=>adapter.validateDesign(scene,{layers:[label,{...bar,type:'iframe'}]}),/Invalid/);
  let calls=0;
  const opts={inferFn:async req=>{calls++;assert.equal(req.operation,'adaptive_explainer_storyboard');return {beats:[design]};}};
  await adapter.plan(job,[{...scene}],{mode:'shorts'},dir,opts);
  await adapter.plan(job,[{...scene}],{mode:'shorts'},dir,opts);
  assert.equal(calls,1);
  assert.ok(!guard.validateMasterManifest(path.join(dir,'video.mp4'),{jobId:'demo',engine:'adaptive-explainer'}).ok);
});
test('workers without the speech runtime leave adaptive tasks in the queue',t=>{
  const client=require('../lib/driveClient');
  const candidates=['adaptive-explainer','vidzeo'].map((productionEngine,i)=>({
    row:{productionEngine,taskId:'T'+i,status:'QUEUED'},classification:{category:'PENDING',queuedPriority:true}
  }));
  const status=t.mock.method(adapter,'available',()=>false);
  assert.deepEqual(client.orderedSheetCandidates(candidates).map(e=>e.row.taskId),['T1']);
  status.mock.mockImplementation(()=>true);
  assert.equal(client.orderedSheetCandidates(candidates).length,2);
});
test('Adaptive Explainer script targets silence-trimmed word count and expands beyond a single sentence',async()=>{
  const script=require('../adapters/script');
  const {timedNarration}=require('../lib/animatedPresenter');
  const job={jobId:'ad-short-1',title:'Shorts Retention',productionEngine:'adaptive-explainer',videoMode:'shorts',targetDurationMinutes:1};
  const msgs=script.buildScriptMessages(job);
  assert.match(msgs[0].content,/target ~185 words, minimum 165 words/);
  assert.match(msgs[1].content,/TARGET_DURATION_MINUTES: 1 \(~185 words target, >= 165 words\)/);
  let expandPayload=null;
  const workDir=fs.mkdtempSync(path.join(dir,'expand-'));
  const initial='Short opening hook sentence.';
  const expanded=Array.from({length:195},(_,i)=>'word'+i).join(' ')+'.';
  await timedNarration(job,{script:initial,voice:styles.ADAPTIVE_VOICE,minimumSeconds:60,workDir,engine:'adaptive-explainer'},{
    narrateFn:async({script:s})=>{
      if(s!==expanded)throw Object.assign(new Error('short'),{code:'SHORT_SPEECH'});
      return {wav:path.join(workDir,'speech.wav'),duration:61,words:[{text:'word0',start:0,end:1}],speed:100,hash:'h'};
    },
    inferFn:async req=>{
      expandPayload=JSON.parse(req.messages.at(-1).content);
      return expanded;
    }
  });
  assert.ok(expandPayload.targetWords>=189);
  assert.doesNotMatch(expandPayload.request,/add one useful grounded sentence/i);
});
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
