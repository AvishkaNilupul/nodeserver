"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { plan, deliver } = require("../scripts/rewards-studio-telegram");
function snapshot() { return { receivedAt: "2026-12-30T10:00:00Z", runner: { enabled: true, status: "completed", lastAttemptAt: "2026-12-30T09:46:00Z", lastCheckedAt: "2026-12-30T09:55:00Z" }, progress: { availablePoints: 275, qualifyingPoints: 275, level: "Member", levelUpCompleted: 0, streaks: { "Bing Search Streak": { days: 2, target: 7 }, "Daily Set Streak": { days: 2, target: 7 } }, nitro: { months: 1, completedTasks: 0, taskCount: 4, searchDays: 0 } } }; }
const baseline = { initialized: true, setupDay: "2026-12-29", summaryDay: "2026-12-29", points: 220 };
test("summary follows a fresh finished earning run, uses real delta and deduplicates", () => {
  const s = snapshot(), now = new Date("2026-12-30T10:01:00Z");
  const p = plan(s, baseline, now); assert.match(p.text, /\+55 points/); assert.match(p.text, /2\/7/);
  assert.equal(plan(s, { ...baseline, summaryDay: "2026-12-30" }, now), null);
  for (const patch of [{status:"running"}, {lastAttemptAt:"2026-12-29T09:46:00Z"}, {lastCheckedAt:"2026-12-30T09:40:00Z"}]) assert.equal(plan({...s,runner:{...s.runner,...patch}},baseline,now),null);
  assert.equal(plan({...s,receivedAt:"2026-12-30T09:00:00Z"},baseline,now),null);
});
test("missed runs alert after 21 JST once, without claiming points", () => {
  const s=snapshot(), now=new Date("2026-12-30T12:00:00Z");
  const p=plan(s,baseline,now);assert.equal(p.kind,"attention");assert.match(p.text,/No new points assumed/);
  assert.equal(plan(s,{...baseline,alertDay:"2026-12-30"},now),null);
  assert.equal(plan(s,{...baseline,setupDay:"2026-12-30"},now),null);
});
test("partial delivery retries only unacknowledged recipients and commits baseline last", async () => {
  const state={...baseline}, event=plan(snapshot(),state,new Date("2026-12-30T10:01:00Z"));const calls=[];
  const send=async id=>{calls.push(id);return{ok:id==='a'}};
  await assert.rejects(deliver(event,state,['a','a','b'],send,()=>{}));assert.equal(state.points,220);assert.equal(state.pending.delivered.length,1);
  await deliver(plan(null,state),state,['a','b'],async id=>{calls.push(id);return{ok:true}},()=>{});
  assert.deepEqual(calls,['a','b','b']);assert.equal(state.points,275);assert.equal(state.pending,undefined);
});
test("new offer alerts deduplicate after delivery and reject stale scans", async () => {
  const s=snapshot(),state={...baseline,summaryDay:'2026-12-30'},now=new Date('2026-12-30T10:01:00Z');
  s.offers={status:'checked',lastSuccessAt:'2026-12-30T09:59:00Z',items:[{title:'Free trial of Example',url:'https://rewards.bing.com/earn/quest/example',kind:'trial'}]};
  const event=plan(s,state,now);assert.equal(event.kind,'offers');assert.match(event.text,/renewal terms/);
  await deliver(event,state,['a'],async()=>({ok:true}),()=>{});assert.equal(plan(s,state,now),null);
  assert.equal(plan({...s,offers:{...s.offers,items:[{...s.offers.items[0],title:'Expires in 3 days Example 1/5 tasks'}]}},state,now),null);
  assert.equal(plan({...s,offers:{...s.offers,lastSuccessAt:'2026-12-27T09:00:00Z'}},{...baseline,summaryDay:'2026-12-30'},now),null);
  assert.equal(plan({...s,offers:{...s.offers,status:'unavailable'}},{...baseline,summaryDay:'2026-12-30'},now),null);
});
test("stored-reward notices reveal no code and deduplicate after delivery",async()=>{
 const s=snapshot(),state={...baseline},now=new Date('2026-12-30T10:01:00Z');s.rewards=[{id:'example',title:'Example reward',code:'MUST-NOT-APPEAR'}];
 const e=plan(s,state,now);assert.equal(e.kind,'rewards');assert(!e.text.includes('MUST-NOT-APPEAR'));
 await deliver(e,state,['a'],async()=>({ok:true}),()=>{});assert.notEqual(plan(s,state,now)?.kind,'rewards');
});
