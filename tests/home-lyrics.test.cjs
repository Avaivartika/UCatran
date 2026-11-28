const {test}=require('node:test');
const assert=require('node:assert/strict');
const {HOME_LYRIC_INTERVAL,homeLyricAt}=require('../renderer/home-lyrics.js');

test('the homepage rotates through 300 unique sourced excerpts across four languages',()=>{
 const counts={zh:0,en:0,ja:0,ko:0};
 const excerpts=new Set();
 for(let slot=0;slot<300;slot++){
  const at=slot*HOME_LYRIC_INTERVAL;
  const result=homeLyricAt(at);
  const {line,language,title,writer,collection,url}=result;
  assert.equal(language,['zh','en','ja','ko'][slot%4]);
  assert.ok(line&&title&&writer&&collection);
  assert.equal(new URL(url).protocol,'https:');
  assert.ok(!excerpts.has(line));
  excerpts.add(line);
  counts[language]++;
  assert.deepEqual(homeLyricAt(at+HOME_LYRIC_INTERVAL-1),result);
 }
 assert.deepEqual(counts,{zh:75,en:75,ja:75,ko:75});
 assert.deepEqual(homeLyricAt(HOME_LYRIC_INTERVAL*300),homeLyricAt(0));
});
