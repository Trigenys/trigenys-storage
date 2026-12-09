import test from "node:test";
import assert from "node:assert/strict";
import { recoveryRateBounds as bounds } from "./recovery-rate-bounds.mjs";
const point=(minute,dailyRequests,minuteRequests)=>({minute,day:Math.floor(minute/1440),dailyRequests,minuteRequests});
test("historical baseline same minute",()=>{
 assert.deepEqual(bounds(point(29946716,7,7),point(29946716,214,214)),{dailyDelta:207,peakMinuteRequests:214,minuteRequestLowerBound:214,minuteRequestUpperBound:214});
});
test("32 MiB observed adjacent windows reached fixture ceiling",()=>{
 assert.deepEqual(bounds(point(29946717,7,7),point(29946718,262,22)),{dailyDelta:255,peakMinuteRequests:240,minuteRequestLowerBound:240,minuteRequestUpperBound:240});
});
test("historical adjacent baseline",()=>{
 assert.equal(bounds(point(29946689,7,7),point(29946690,214,207)).peakMinuteRequests,207);
});
test("multiple windows do not claim exact peak",()=>{
 assert.deepEqual(bounds(point(100,7,7),point(103,262,22)),{dailyDelta:255,peakMinuteRequests:null,minuteRequestLowerBound:22,minuteRequestUpperBound:240});
});
test("day rollover preserves unknown upper bound",()=>{
 assert.deepEqual(bounds(point(1439,100,10),point(1440,12,12)),{dailyDelta:null,peakMinuteRequests:null,minuteRequestLowerBound:12,minuteRequestUpperBound:null});
});
test("inconsistent counters rejected",()=>{
 for(const [a,b] of [[point(100,7,7),point(100,9,8)],[point(100,7,7),point(101,9,8)],[point(100,7,7),point(99,9,8)],[point(100,7,7),point(103,6,2)]])assert.throws(()=>bounds(a,b));
});
