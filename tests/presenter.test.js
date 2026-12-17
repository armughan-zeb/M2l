'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// Exercise the isolated Muse transport with no provider environment.
delete process.env.OPENROUTER_API_KEY;
const presenter = require('../lib/presenter');
const { storyboard } = require('../lib/animatedPresenter');
const { attachScreens } = require('../lib/presenterSources');
const saasPresenter = require('../adapters/saasPresenter');
const ffmpeg = require('../lib/ffmpeg');

function tmpWorkDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'presenter-test-'));
}

function makeClip(file, { width = 640, height = 360, seconds = 1, freq = 440 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=30:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file,
  ]);
  return file;
}


const timings = [{text:'Open',start:0,end:.42},{text:'Settings.',start:.43,end:1.5},
  {text:'Choose',start:1.6,end:1.8},{text:'audio.',start:1.9,end:2.5}];

test('measured storyboard has contiguous frames, full text and both orientations', () => {
  const scenes = storyboard(timings,2.55);
  assert.equal(scenes.length,2);
  assert.equal(scenes[0].end,scenes[1].from);
  assert.equal(scenes[1].end,77);
  assert.equal(scenes.map(x=>x.text).join(' '),'Open Settings. Choose audio.');
  assert.equal(scenes[1].kind,'sound');
  assert.equal(presenter.presenterRuntimeStatus().available,true);
});

test('real UI search accepts decoded local images and reuses matching receipts',async()=>{
  const workDir=tmpWorkDir();
  let calls=0;
  const go=async()=>{
    const scenes=storyboard(timings,2.55);
    const sources=await attachScreens({job:{jobId:'screen1'},scenes,projectDir:workDir,workDir,onProgress:()=>{},
      options:{inferFn:async req=>{
        calls++;
        assert.equal(req.operation,'saas_ui_sources');
        const {outputDir,beats}=JSON.parse(req.messages[1].content);
        assert.equal(beats[0].i,0);
        execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','testsrc=size=960x540','-frames:v','1',path.join(outputDir,'screen-0.png')]);
        return {sources:[{scene:0,verified:true,sourcePage:'https://docs.example.org/editor',imageUrl:'https://docs.example.org/screen.png',visible:'Test fixture'}]};
      }}});
    assert.equal(sources[0].width,960);
    assert.equal(scenes[0].screen.host,'docs.example.org');
    assert.equal(sources[0].sha256.length,64);
    assert.equal(fs.existsSync(path.join(workDir,'public',scenes[0].screen.file)),true);
  };
  await go();await go();assert.equal(calls,1);
});

test('unverified, private, corrupt or unrelated source images never enter the public project',async()=>{
  const workDir=tmpWorkDir(), scenes=storyboard(timings,2.55);
  const sources=await attachScreens({job:{jobId:'test'}, scenes, projectDir:workDir,workDir,onProgress:()=>{},
    options:{inferFn:async req=>{
      const {outputDir}=JSON.parse(req.messages[1].content);
      fs.writeFileSync(path.join(outputDir,'screen-0.png'),Buffer.alloc(2000));
      const item={scene:0,sourcePage:'https://example.org',imageUrl:'https://example.org/x.png',visible:'test',verified:true};
      return {sources:[{...item,verified:false},{...item,sourcePage:'https://127.0.0.1/image'},{...item,scene:33},item]};
    }}});
  assert.deepEqual(sources,[]);
  assert.equal(scenes[0].screen,undefined);
});

for(const mode of ['long','shorts'])test('animated '+mode+' renders without generated video or a working search service',async()=>{
  const workDir=tmpWorkDir();
  const portrait=mode==='shorts',width=portrait?1080:1920,height=portrait?1920:1080;
  const requests=[];
  const result=await saasPresenter.render({jobId:'animated',videoStyle:'saas',videoMode:mode,voice:'en-GB-RyanNeural'},
    'Open Settings. Choose audio.',workDir,{
      skipDependencyInstall:true,
      inferFn:async req=>{requests.push(req.operation);throw new Error('Search unavailable');},
      narrateFn:async({voice})=>{
        assert.equal(voice,'en-GB-RyanNeural');
        const wav=path.join(workDir,'test.wav');
        execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','sine=duration=2.5',wav]);
        return {words:timings,envelope:[0,.8],duration:2.5,wav,hash:'a'.repeat(64)};
      },
      renderFn:async({projectDir,outputPath})=>{
        const data=JSON.parse(fs.readFileSync(path.join(projectDir,'src','job.json')));
        assert.equal(data.width,width);assert.equal(data.height,height);
        assert.ok(fs.existsSync(path.join(projectDir,'src','Host.tsx')));
        assert.ok(fs.existsSync(path.join(projectDir,'tsconfig.json')));
        assert.ok(!fs.existsSync(path.join(projectDir,'public','presenter')));
        makeClip(outputPath,{width,height,seconds:2.5});
      }
    });
  assert.deepEqual(requests,['saas_ui_sources']);
  const manifest=JSON.parse(fs.readFileSync(result.meta.saasManifestPath));
  assert.equal(manifest.presenter,'animated-vector');
  assert.equal(manifest.voice,'en-GB-RyanNeural');
  assert.equal(manifest.demo,false);
  const check = require('../lib/masterManifestGuard').validateMasterManifest;
  const expected = {engine:'saas-presenter',jobId:'animated'};
  assert.ok(check(result.videoPath,expected).ok);
  assert.ok(!check(result.videoPath,{...expected,jobId:'foreign'}).ok);
  assert.ok(!check(result.videoPath,{...expected,engine:'documentary'}).ok);
  fs.writeFileSync(result.meta.saasManifestPath,JSON.stringify({...manifest,demo:true}));
  assert.ok(!check(result.videoPath,expected).ok);
});

test('Chrome resolver skips directories and accepts a working executable', () => {
  const env = { REMOTION_BROWSER_EXECUTABLE: tmpWorkDir(), MUSE_REMOTION_CHROME: process.execPath };
  assert.equal(saasPresenter.browserExecutablePath(env), fs.realpathSync(process.execPath));
});

test('short measured speech expands once, saves the actual script and resumes without inference',async()=>{
  const {timedNarration}=require('../lib/animatedPresenter');
  const workDir=tmpWorkDir();
  const job={jobId:'expand',videoStyle:'saas',title:'Cut the intro',targetDurationMinutes:1};
  const request={script:'Cut the intro.',workDir,voice:'en-US-ChristopherNeural',minimumSeconds:60};
  const expanded='Cut the intro. Open with the finished edit.';
  let calls=0;
  const options={narrateFn: async ({script})=>{
    if(script!==expanded)throw Object.assign(new Error('short'),{code:'SHORT_SPEECH'});
    return {duration:61};
  },inferFn:async r=>{calls++;assert.equal(r.operation,'saas_presenter_script');return expanded;}};
  await timedNarration(job,request,options);
  assert.equal(require('../adapters/script').readSavedScript(workDir),expanded);
  await timedNarration(job,request,options);
  await timedNarration(job,{...request,script:expanded},options);
  assert.equal(calls,1);
});

test('research prioritizes specific product controls and skips narration without UI',async()=>{
  const workDir=tmpWorkDir();
  let request;
  const run = texts => attachScreens({job:{jobId:'components'},scenes:texts.map(text=>({text})),projectDir:workDir,workDir,
    options:{inferFn:async req=>{request=JSON.parse(req.messages[1].content);return {sources:[]};}}});
  await run(['A viewer wants a quick answer.']);
  assert.equal(request,undefined);
  await run(['Open your eyes.','Open your mind.','Find the answer.','Choose the Radix accordion component.','Check the result.']);
  assert.ok(request.beats.some(b=>b.i===3 && b.next==='Check the result.'));
  assert.ok(request.beats.length<=2);
});
