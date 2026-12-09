// Pure offline analysis of admitted request counters from an isolated fixture.
// This is not a live quota policy or authorization mechanism.
export function recoveryRateBounds(before, after) {
 const valid = x => x && ["day","minute","dailyRequests","minuteRequests"].every(k => Number.isSafeInteger(x[k]) && x[k]>=0)
  && Math.floor(x.minute/1440)===x.day && x.minuteRequests<=x.dailyRequests;
 if(!valid(before)||!valid(after)||after.minute<before.minute)throw Error("invalid counter observations");
 const dailyDelta=before.day===after.day?after.dailyRequests-before.dailyRequests:null;
 if(dailyDelta!==null&&dailyDelta<0)throw Error("daily counter regressed");
 const gap=after.minute-before.minute;
 const lower=Math.max(before.minuteRequests,after.minuteRequests);
 if(gap===0){
  if(dailyDelta!==after.minuteRequests-before.minuteRequests||after.minuteRequests<before.minuteRequests)throw Error("inconsistent same-minute counters");
  return {dailyDelta,peakMinuteRequests:after.minuteRequests,minuteRequestLowerBound:after.minuteRequests,minuteRequestUpperBound:after.minuteRequests};
 }
 if(gap===1&&dailyDelta!==null){
  const firstFinal=before.minuteRequests+dailyDelta-after.minuteRequests;
  if(!Number.isSafeInteger(firstFinal)||firstFinal<before.minuteRequests)throw Error("inconsistent adjacent-minute counters");
  const peak=Math.max(firstFinal,after.minuteRequests);
  return {dailyDelta,peakMinuteRequests:peak,minuteRequestLowerBound:peak,minuteRequestUpperBound:peak};
 }
 const upper=dailyDelta===null?null:before.minuteRequests+dailyDelta-after.minuteRequests;
 if(upper!==null&&(!Number.isSafeInteger(upper)||upper<before.minuteRequests))throw Error("inconsistent multi-minute counters");
 return {dailyDelta,peakMinuteRequests:null,minuteRequestLowerBound:lower,minuteRequestUpperBound:upper===null?null:Math.max(upper,after.minuteRequests)};
}
